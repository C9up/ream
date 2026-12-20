//! # ream-http-napi
//!
//! NAPI bindings for the Ream Hyper HTTP server and security primitives.
//!
//! @implements FR23, FR52

mod crypto;

use napi::bindgen_prelude::{Function, Object, Promise, Uint8Array, Unknown};
use napi::threadsafe_function::{ThreadsafeCallContext, ThreadsafeFunctionCallMode};
use napi::JsValue;
use napi_derive::napi;
use ream_http::{
    BodyLimit, BodyLimits, ConnectionLimits, GrpcCall, GrpcLimits, GrpcReply, MessageData,
    MultipartCounts, OriginPolicy, RateLimitConfig, RateLimiter, ReamRequest, ReamResponse,
    ReamServer, SendError, ShieldConfig, ShieldFilter, StreamRegistry, TrustedProxies,
    WebSocketEvent, WebSocketLimits, WebSocketRegistry,
};
use ream_napi_core::callback::{callback_failed, FatalThreadsafeFunction};
use ream_napi_core::catch_unwind_napi;
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Mutex as TokioMutex;

/// The request object the handler receives, built field by field on the JS
/// thread straight from the request struct. It has the shape the struct's serde
/// form had, so `bodyTooLarge`, `multipart` and `websocket` exist only when set.
/// No intermediate `serde_json::Value` tree is allocated on the tokio thread and
/// freed on this one.
fn request_to_js(env: &napi::Env, req: ReamRequest) -> napi::Result<Object<'_>> {
    let mut obj = Object::new(env)?;
    obj.set("method", req.method)?;
    obj.set("path", req.path)?;
    obj.set("query", req.query)?;
    obj.set("headers", req.headers)?;
    obj.set("body", req.body)?;
    obj.set("bodyEncoding", req.body_encoding)?;
    obj.set("remoteAddr", req.remote_addr)?;
    obj.set("ip", req.ip)?;
    obj.set("ips", req.ips)?;
    obj.set("peerTrusted", req.peer_trusted)?;
    if req.body_too_large {
        obj.set("bodyTooLarge", true)?;
    }
    if let Some(multipart) = &req.multipart {
        obj.set("multipart", env.to_js_value(multipart)?)?;
    }
    obj.set("cookies", req.cookies)?;
    if req.websocket {
        obj.set("websocket", true)?;
    }
    Ok(obj)
}

/// Typed response object crossing the TS→NAPI→Rust boundary.
///
/// Using `#[napi(object)]` (instead of `String` carrying JSON) means napi-rs
/// walks the JS object tree directly into Rust fields — zero JSON parse overhead.
///
/// When `stream_id` is set, `body` is ignored and the hyper response is fed
/// from the matching entry in the shared `StreamRegistry`. The handler must
/// have called [`HyperServer::register_stream`] with that id BEFORE
/// returning, otherwise the response collapses to a 500 (E_STREAM_UNKNOWN).
#[napi(object)]
pub struct NapiResponse {
    pub status: u32,
    pub headers: HashMap<String, String>,
    pub body: String,
    pub stream_id: Option<String>,
    /// With status 101: the socket registered with `registerWebSocket` that
    /// this answer opens.
    pub websocket_id: Option<String>,
}

impl From<NapiResponse> for ReamResponse {
    fn from(r: NapiResponse) -> Self {
        ReamResponse {
            status: r.status as u16,
            headers: r.headers,
            body: r.body,
            stream_id: r.stream_id,
            websocket_id: r.websocket_id.map(String::into_boxed_str),
        }
    }
}

/// One gRPC call, handed to the JS handler registered with `onGrpc`.
///
/// The message crosses as BYTES — never through the `String` (base64 for
/// binary) body of the HTTP path.
#[napi(object)]
pub struct NapiGrpcCall {
    /// This call, in the ids `onGrpcCancel` reports. Increasing, in the order
    /// the calls reach JavaScript.
    pub id: i64,
    /// `/package.Service/Method`.
    pub path: String,
    /// Request metadata: the request headers, every value of a repeated one
    /// in order, names lowercased.
    pub metadata: HashMap<String, Vec<String>>,
    /// The request message, still encoded.
    pub message: Uint8Array,
    /// Resolved client IP, by the same trusted-proxy rules as `request.ip`.
    pub ip: String,
}

/// What the gRPC handler answers: a reply `message`, or a status `code`
/// (with its `details`) instead of one.
#[napi(object)]
pub struct NapiGrpcReply {
    pub message: Option<Uint8Array>,
    pub code: Option<i32>,
    pub details: Option<String>,
}

impl From<NapiGrpcReply> for GrpcReply {
    fn from(reply: NapiGrpcReply) -> Self {
        match (reply.message, reply.code) {
            (Some(message), _) => GrpcReply::Message(message.to_vec().into()),
            (None, Some(code)) => GrpcReply::Status {
                code,
                details: reply.details.unwrap_or_default(),
            },
            (None, None) => GrpcReply::Status {
                code: 13,
                details: "The handler answered neither a message nor a status".into(),
            },
        }
    }
}

type GrpcCancel = FatalThreadsafeFunction<i64, i64, ()>;

/// Tells JavaScript that a call was given up — the client reset its stream or
/// the connection closed — when the future serving it is dropped before the
/// handler answered.
struct CancelOnDrop {
    id: i64,
    cancel: Option<Arc<GrpcCancel>>,
}

impl CancelOnDrop {
    /// The handler answered: nothing to cancel any more.
    fn disarm(&mut self) {
        self.cancel = None;
    }
}

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        if let Some(cancel) = self.cancel.take() {
            cancel.call(self.id, ThreadsafeFunctionCallMode::NonBlocking);
        }
    }
}

/// Message size bounds of the gRPC calls, in bytes; `-1` for none. Omitted:
/// 4 MiB received, no bound sent.
#[napi(object)]
pub struct NapiGrpcLimits {
    pub max_receive_message_length: Option<f64>,
    pub max_send_message_length: Option<f64>,
}

/// `E_SERVER_GRPC_INVALID_LIMIT`, with the option and the value as context:
/// the TypeScript class takes both.
fn invalid_grpc_limit(name: &str, value: f64) -> napi::Error {
    ream_napi_core::ReamError::new(
        "E_SERVER_GRPC_INVALID_LIMIT",
        format!("`{name}` must be a whole number of bytes, or -1 for no limit, got {value}"),
    )
    .with_context("name", name)
    .with_context("value", value.to_string())
    .into()
}

/// A byte count, or `-1` for no bound — a JS number, so NaN, infinities and
/// fractions are refused rather than truncated.
fn grpc_limit(name: &str, value: Option<f64>, default: usize) -> napi::Result<usize> {
    const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;
    match value {
        None => Ok(default),
        Some(-1.0) => Ok(usize::MAX),
        Some(v) if v.is_finite() && v.fract() == 0.0 && (0.0..=MAX_SAFE_INTEGER).contains(&v) => {
            usize::try_from(v as u64).map_err(|_| invalid_grpc_limit(name, v))
        }
        Some(v) => Err(invalid_grpc_limit(name, v)),
    }
}

/// Configuration for the wire-level shield filter. Mirrors the Rust
/// `ShieldConfig` shape; the JS layer constructs it from `ShieldMiddleware`
/// options at boot and hands it off to `HyperServer.configureShield`.
#[napi(object)]
pub struct NapiShieldConfig {
    pub path_traversal: bool,
    pub param_pollution: bool,
}

/// Configuration for the wire-level rate limiter. `windowSecs` is the size
/// of the fixed window in seconds; `max` is the request budget per key
/// (resolved client IP) per window.
#[napi(object)]
pub struct NapiRateLimitConfig {
    pub max: u32,
    pub window_secs: u32,
}

/// The limit of one body parser and the content types it claims. `limit` is
/// in bytes; an omitted field keeps the default.
#[napi(object)]
pub struct NapiBodyLimit {
    pub limit: Option<i64>,
    pub types: Option<Vec<String>>,
}

/// Request-body limits per content type, the body parser's sections. Each
/// omitted section keeps the `@adonisjs/bodyparser` default: json, form and
/// raw (`text/*`) 1 MB, multipart 20 MB. A content type no section claims
/// gets the raw limit.
#[napi(object)]
pub struct NapiBodyLimits {
    pub json: Option<NapiBodyLimit>,
    pub form: Option<NapiBodyLimit>,
    pub raw: Option<NapiBodyLimit>,
    pub multipart: Option<NapiMultipartLimit>,
}

/// The multipart section: its size limit and types, and how many fields
/// and files a body may carry (default 1000 each), enforced while the body
/// is parsed.
#[napi(object)]
pub struct NapiMultipartLimit {
    pub limit: Option<i64>,
    pub types: Option<Vec<String>>,
    pub max_fields: Option<i64>,
    pub max_files: Option<i64>,
}

/// Timeouts (milliseconds) and the connection cap, named after the Node
/// `http.Server` settings an Adonis app configures. `0` disables a bound;
/// an omitted field keeps the default: `headersTimeout` 60 000,
/// `requestTimeout` 300 000, `keepAliveTimeout` 5 000, `maxConnections`
/// 10 000.
#[napi(object)]
pub struct NapiConnectionConfig {
    pub headers_timeout: Option<u32>,
    pub request_timeout: Option<u32>,
    pub keep_alive_timeout: Option<u32>,
    pub max_connections: Option<u32>,
}

/// A refusal under its code, as ream's JSON error: the TypeScript side reads
/// the code back and raises the matching `errors` class.
fn coded(code: &str, message: impl Into<String>) -> napi::Error {
    ream_napi_core::ReamError::new(code, message).into()
}

/// A lock a panic left poisoned: `E_SERVER_LOCK_POISONED`.
fn poisoned(what: &str) -> napi::Error {
    coded("E_SERVER_LOCK_POISONED", format!("{what} mutex poisoned"))
}

fn merge_body_limit(
    section: &str,
    base: BodyLimit,
    given: Option<NapiBodyLimit>,
) -> napi::Result<BodyLimit> {
    let Some(given) = given else {
        return Ok(base);
    };
    let limit = match given.limit {
        None => base.limit,
        Some(bytes) => u64::try_from(bytes).map_err(|_| {
            coded(
                "E_SERVER_INVALID_BODY_LIMIT",
                format!("`{section}.limit` must be a byte count of zero or more, got {bytes}"),
            )
        })?,
    };
    Ok(BodyLimit {
        limit,
        types: given.types.unwrap_or(base.types),
    })
}

/// A multipart part count: a whole number of zero or more.
fn part_count(name: &str, given: Option<i64>, default: usize) -> napi::Result<usize> {
    match given {
        None => Ok(default),
        Some(count) => usize::try_from(count).map_err(|_| {
            coded(
                "E_SERVER_INVALID_BODY_LIMIT",
                format!("`multipart.{name}` must be a count of zero or more, got {count}"),
            )
        }),
    }
}

/// A bind address: an IPv4 or IPv6 literal, an IPv6 one possibly in the
/// bracketed form a URL writes it in (`[::1]`).
fn parse_bind_host(host: &str) -> Option<std::net::IpAddr> {
    match host
        .strip_prefix('[')
        .and_then(|rest| rest.strip_suffix(']'))
    {
        Some(v6) => v6
            .parse::<std::net::Ipv6Addr>()
            .ok()
            .map(std::net::IpAddr::V6),
        None => host.parse().ok(),
    }
}

fn optional_millis(value: Option<u32>, default: Option<Duration>) -> Option<Duration> {
    match value {
        None => default,
        Some(0) => None,
        Some(ms) => Some(Duration::from_millis(u64::from(ms))),
    }
}

/// Limits of every WebSocket connection. Omitted fields keep their default.
#[napi(object)]
pub struct NapiWebSocketConfig {
    /// Largest incoming frame payload, bytes. Default 1 MiB.
    pub max_frame_size: Option<u32>,
    /// Largest incoming message, bytes. Default 1 MiB.
    pub max_message_size: Option<u32>,
    /// Silence before the connection is closed, ms; a ping goes out at half.
    /// `0` never closes. Default 60 000.
    pub idle_timeout: Option<u32>,
    /// Bytes allowed to wait for a slow client, and for JavaScript, per
    /// connection. Default 4 MiB.
    pub max_buffered_bytes: Option<u32>,
    /// Browser origins allowed to connect (`https://app.example.com`), or
    /// `["*"]` for any. Omitted: same origin as the request's `Host` only.
    pub allowed_origins: Option<Vec<String>>,
}

/// What a socket reports: a message (`text` or `binary`) or its close.
#[napi(object)]
pub struct NapiWebSocketEvent {
    pub id: String,
    /// `message` or `close`.
    pub kind: String,
    pub text: Option<String>,
    pub binary: Option<Uint8Array>,
    pub code: Option<u32>,
    pub reason: Option<String>,
}

fn websocket_size(name: &str, value: Option<u32>, default: usize) -> napi::Result<usize> {
    match value {
        None => Ok(default),
        Some(0) => Err(coded(
            "E_INVALID_WEBSOCKET_CONFIG",
            format!("`{name}` must be at least 1 byte"),
        )),
        Some(bytes) => Ok(bytes as usize),
    }
}

/// NAPI-exposed Hyper HTTP server.
#[napi]
pub struct HyperServer {
    port: u16,
    host: std::net::IpAddr,
    handler: Arc<std::sync::Mutex<Option<ream_http::RequestHandler>>>,
    /// Same lifecycle as `handler`: set before `listen()`, cleared by
    /// `close()` so its threadsafe function stops pinning the event loop.
    grpc_handler: Arc<std::sync::Mutex<Option<ream_http::GrpcHandler>>>,
    grpc_limits: Arc<std::sync::Mutex<GrpcLimits>>,
    /// Set by `onGrpcCancel`; read by every call, cleared by `close()`.
    grpc_cancel: Arc<std::sync::Mutex<Option<Arc<GrpcCancel>>>>,
    server: Arc<TokioMutex<Option<ream_http::ReamServer>>>,
    shield: Arc<std::sync::Mutex<Option<ShieldConfig>>>,
    trusted_proxies: Arc<std::sync::Mutex<TrustedProxies>>,
    body_limits: Arc<std::sync::Mutex<BodyLimits>>,
    connection_limits: Arc<std::sync::Mutex<ConnectionLimits>>,
    rate_limiter: Arc<std::sync::Mutex<Option<Arc<RateLimiter>>>>,
    /// Streaming bodies registry. Owned by `HyperServer` so JS can call
    /// `registerStream` / `writeStream` BEFORE `listen()` has wired the
    /// inner `ReamServer` (which clones the same handle on boot). Avoids
    /// "server not started" surprises for ahead-of-time stream setup.
    stream_registry: StreamRegistry,
    /// WebSocket sockets, owned here for the same reason as the stream
    /// registry: JS registers a socket from inside the request handler.
    websockets: WebSocketRegistry,
    /// Set by `onWebSocketEvent`; cleared by `close()` so it stops pinning
    /// the event loop.
    websocket_events: Arc<std::sync::Mutex<Option<Arc<WebSocketEvents>>>>,
}

type WebSocketEvents = FatalThreadsafeFunction<WebSocketEvent, NapiWebSocketEvent, ()>;

#[napi]
impl HyperServer {
    /// `host` is the bind address: an IPv4 or IPv6 literal (`0.0.0.0` or `::`
    /// to accept from every interface, a bracketed `[::1]` too) or the
    /// `localhost` alias. Omitted → loopback only, the safe default for a dev
    /// machine.
    #[napi(constructor)]
    pub fn new(port: Option<u32>, host: Option<String>) -> napi::Result<Self> {
        catch_unwind_napi(|| {
            let port_val = port.unwrap_or(0);
            if port_val > 65535 {
                return Err(coded(
                    "E_SERVER_INVALID_PORT",
                    format!("Port {} exceeds maximum 65535", port_val),
                ));
            }
            let port = port_val as u16;
            let host = match host.as_deref() {
                None | Some("localhost") => std::net::IpAddr::from([127, 0, 0, 1]),
                Some(h) => match parse_bind_host(h) {
                    Some(addr) => addr,
                    None => {
                        return Err(coded(
                            "E_SERVER_INVALID_HOST",
                            format!(
                                "Invalid host '{}' — expected an IPv4 or IPv6 address or 'localhost'",
                                h
                            ),
                        ));
                    }
                },
            };
            Ok(Self {
                port,
                host,
                handler: Arc::new(std::sync::Mutex::new(None)),
                grpc_handler: Arc::new(std::sync::Mutex::new(None)),
                grpc_limits: Arc::new(std::sync::Mutex::new(GrpcLimits::default())),
                grpc_cancel: Arc::new(std::sync::Mutex::new(None)),
                server: Arc::new(TokioMutex::new(None)),
                shield: Arc::new(std::sync::Mutex::new(None)),
                trusted_proxies: Arc::new(std::sync::Mutex::new(TrustedProxies::default())),
                body_limits: Arc::new(std::sync::Mutex::new(BodyLimits::default())),
                connection_limits: Arc::new(std::sync::Mutex::new(ConnectionLimits::default())),
                rate_limiter: Arc::new(std::sync::Mutex::new(None)),
                stream_registry: StreamRegistry::new(),
                websockets: WebSocketRegistry::new(),
                websocket_events: Arc::new(std::sync::Mutex::new(None)),
            })
        })
    }

    /// Register the request handler.
    ///
    /// The request arrives as an OBJECT (`serde_json::Value` → `JsObject`) and
    /// the handler answers with a `NapiResponse` object — not the JSON strings
    /// this comment described until the boundary stopped carrying them.
    #[napi]
    pub fn on_request(
        &self,
        // The promise the handler returns is part of the FUNCTION's type in
        // napi 3, where napi 2 named it at the `call_async` call site.
        callback: Function<'static, Unknown<'static>, Promise<NapiResponse>>,
    ) -> napi::Result<()> {
        // Pass request as serde_json::Value → JsObject (no string serialization).
        // Response comes back as JSON string (TS side still stringifies for now).
        // `CalleeHandled = false`, like every other threadsafe function here:
        // napi 3 implements `call_async` for BOTH modes — the `false` variant
        // takes the value directly where the `true` one takes a `Result` — so
        // awaiting the handler's promise costs nothing here. Taking `true`
        // would have prepended a `null` and changed `onRequest(request => …)`
        // into `(err, request) => …` for every caller.
        //
        // The argument type is the RAW `napi_value`: a `Unknown<'a>` produced
        // from the callback's own `Env` cannot satisfy the `'static` bound the
        // argument type carries. It is a pointer, and napi converts it back
        // before the scope ends.
        let tsfn: FatalThreadsafeFunction<ReamRequest, napi::sys::napi_value, Promise<NapiResponse>> =
            callback
                .build_threadsafe_function::<ReamRequest>()
                .callee_handled::<false>()
                .build_callback(|ctx: ThreadsafeCallContext<ReamRequest>| {
                    Ok(request_to_js(&ctx.env, ctx.value)?.value().value)
                })
                .map_err(callback_failed)?;

        let tsfn = Arc::new(tsfn);

        let handler: ream_http::RequestHandler = Arc::new(move |req: ReamRequest| {
            let tsfn = tsfn.clone();
            Box::pin(async move {
                // Outbound: typed NapiResponse — napi-rs walks the JS object tree
                // straight into the Rust struct, no JSON.stringify on JS side
                // and no serde_json::from_str on Rust side. Zero JSON ops per request.
                // The return type is on the ThreadsafeFunction now, where
                // napi 2 named it at this call site.
                match tsfn.call_async(req).await {
                    Ok(promise) => match promise.await {
                        Ok(napi_res) => napi_res.into(),
                        Err(_) => ReamResponse::text(500, "Handler rejected"),
                    },
                    Err(_) => ReamResponse::text(500, "Failed to call handler"),
                }
            })
        });

        // Store handler directly — std::sync::Mutex, no async needed
        let mut guard = self.handler.lock().map_err(|_| poisoned("Handler"))?;
        *guard = Some(handler);

        Ok(())
    }

    /// Register the gRPC handler. From `listen()` on, `application/grpc`
    /// requests on this port are gRPC calls handed to it; without it they stay
    /// HTTP requests. Must be called BEFORE `listen()`.
    ///
    /// A rejected promise is answered `INTERNAL`, with nothing of the error
    /// sent to the client. `limits` bounds the request and reply messages;
    /// a request is read, and refused, before the handler is called.
    #[napi]
    pub fn on_grpc(
        &self,
        callback: Function<'static, NapiGrpcCall, Promise<NapiGrpcReply>>,
        limits: Option<NapiGrpcLimits>,
    ) -> napi::Result<()> {
        let defaults = GrpcLimits::default();
        let limits = match limits {
            None => defaults,
            Some(given) => GrpcLimits {
                max_receive_message_length: grpc_limit(
                    "maxReceiveMessageLength",
                    given.max_receive_message_length,
                    defaults.max_receive_message_length,
                )?,
                max_send_message_length: grpc_limit(
                    "maxSendMessageLength",
                    given.max_send_message_length,
                    defaults.max_send_message_length,
                )?,
            },
        };
        *self
            .grpc_limits
            .lock()
            .map_err(|_| poisoned("gRPC limits"))? = limits;
        let tsfn: FatalThreadsafeFunction<(i64, GrpcCall), NapiGrpcCall, Promise<NapiGrpcReply>> =
            callback
                .build_threadsafe_function::<(i64, GrpcCall)>()
                .callee_handled::<false>()
                .build_callback(|ctx: ThreadsafeCallContext<(i64, GrpcCall)>| {
                    let (id, call) = ctx.value;
                    Ok(NapiGrpcCall {
                        id,
                        path: call.path,
                        metadata: call.metadata,
                        message: Uint8Array::from(call.message.to_vec()),
                        ip: call.ip,
                    })
                })
                .map_err(callback_failed)?;
        let tsfn = Arc::new(tsfn);
        let cancel_slot = self.grpc_cancel.clone();
        // Ids are taken and queued under one lock, so JavaScript receives the
        // calls in id order — what lets it tell a cancel that arrived before
        // its call from one that arrived after the call ended.
        let queue = Arc::new(std::sync::Mutex::new(0_i64));

        let handler: ream_http::GrpcHandler = Arc::new(move |call: GrpcCall| {
            let internal = |details: &str| GrpcReply::Status {
                code: 13,
                details: details.into(),
            };
            let (sender, receiver) = tokio::sync::oneshot::channel();
            let queued = queue.lock().ok().map(|mut last| {
                *last += 1;
                let id = *last;
                let status = tsfn.call_with_return_value(
                    (id, call),
                    ThreadsafeFunctionCallMode::NonBlocking,
                    move |result, _env| {
                        let _ = sender.send(result);
                        Ok(())
                    },
                );
                (id, status)
            });
            let Some((id, napi::Status::Ok)) = queued else {
                return Box::pin(async move { internal("Failed to call the gRPC handler") });
            };
            let cancel = cancel_slot.lock().ok().and_then(|slot| slot.clone());
            let on_drop = CancelOnDrop { id, cancel };
            Box::pin(async move {
                let mut on_drop = on_drop;
                let reply = match receiver.await {
                    Ok(Ok(promise)) => match promise.await {
                        Ok(reply) => reply.into(),
                        Err(_) => internal("Internal error"),
                    },
                    _ => internal("Failed to call the gRPC handler"),
                };
                on_drop.disarm();
                reply
            })
        });

        let mut guard = self
            .grpc_handler
            .lock()
            .map_err(|_| poisoned("gRPC handler"))?;
        *guard = Some(handler);
        Ok(())
    }

    /// Register the function told, with its `id`, about a gRPC call the
    /// client gave up on — a reset stream or a closed connection — before the
    /// handler answered. A cancel can reach JavaScript before its call does.
    #[napi]
    pub fn on_grpc_cancel(&self, callback: Function<'static, i64, ()>) -> napi::Result<()> {
        let tsfn: GrpcCancel = callback
            .build_threadsafe_function::<i64>()
            .callee_handled::<false>()
            .build_callback(|ctx: ThreadsafeCallContext<i64>| Ok(ctx.value))
            .map_err(callback_failed)?;
        *self
            .grpc_cancel
            .lock()
            .map_err(|_| poisoned("gRPC cancel"))? = Some(Arc::new(tsfn));
        Ok(())
    }

    /// Configure the trusted proxies used by `request.ip` / `request.ips`
    /// resolution. Must be called BEFORE `listen()`. Entries are addresses,
    /// CIDR ranges (IPv4 or IPv6), IPv4 netmask ranges, the named ranges
    /// `loopback` / `linklocal` / `uniquelocal`, or `"*"` (trust every hop).
    /// Empty list (the default) = `X-Forwarded-For` ignored, the socket peer
    /// is the client. Throws on an entry that is none of these.
    #[napi]
    pub fn configure_trusted_proxies(&self, cidrs: Vec<String>) -> napi::Result<()> {
        let compiled = TrustedProxies::compile(&cidrs)
            .map_err(|error| coded("E_SERVER_INVALID_TRUSTED_PROXY", error.to_string()))?;
        let mut guard = self
            .trusted_proxies
            .lock()
            .map_err(|_| poisoned("Trusted-proxies"))?;
        *guard = compiled;
        Ok(())
    }

    /// Configure the request-body limits, applied while the body is read:
    /// nothing past a limit is kept, and the request reaches JS without its
    /// body and with `bodyTooLarge` set, for the body parser to answer 413
    /// once the route is known. Must be called BEFORE `listen()`.
    #[napi]
    pub fn configure_body_limits(&self, config: NapiBodyLimits) -> napi::Result<()> {
        let defaults = BodyLimits::default();
        let (multipart, multipart_counts) = match config.multipart {
            None => (defaults.multipart, defaults.multipart_counts),
            Some(given) => {
                let counts = MultipartCounts {
                    max_fields: part_count("maxFields", given.max_fields, 1000)?,
                    max_files: part_count("maxFiles", given.max_files, 1000)?,
                };
                let limit = NapiBodyLimit {
                    limit: given.limit,
                    types: given.types,
                };
                (
                    merge_body_limit("multipart", defaults.multipart, Some(limit))?,
                    counts,
                )
            }
        };
        let limits = BodyLimits {
            json: merge_body_limit("json", defaults.json, config.json)?,
            form: merge_body_limit("form", defaults.form, config.form)?,
            raw: merge_body_limit("raw", defaults.raw, config.raw)?,
            multipart,
            multipart_counts,
        };
        let mut guard = self
            .body_limits
            .lock()
            .map_err(|_| poisoned("Body-limits"))?;
        *guard = limits;
        Ok(())
    }

    /// Configure the header / body / keep-alive timeouts and the connection
    /// cap. Must be called BEFORE `listen()`.
    #[napi]
    pub fn configure_connections(&self, config: NapiConnectionConfig) -> napi::Result<()> {
        let defaults = ConnectionLimits::default();
        let limits = ConnectionLimits {
            headers_timeout: optional_millis(config.headers_timeout, defaults.headers_timeout),
            request_timeout: optional_millis(config.request_timeout, defaults.request_timeout),
            keep_alive_timeout: optional_millis(
                config.keep_alive_timeout,
                defaults.keep_alive_timeout,
            ),
            max_connections: config
                .max_connections
                .map_or(defaults.max_connections, |max| max as usize),
        };
        let mut guard = self
            .connection_limits
            .lock()
            .map_err(|_| poisoned("Connection-limits"))?;
        *guard = limits;
        Ok(())
    }

    /// Install (or replace) the wire-level rate limiter. Pass `None` to
    /// disable. Must be called BEFORE `listen()`.
    #[napi]
    pub fn configure_rate_limit(&self, config: Option<NapiRateLimitConfig>) -> napi::Result<()> {
        let mut guard = self
            .rate_limiter
            .lock()
            .map_err(|_| poisoned("Rate-limiter"))?;
        *guard = config.map(|c| {
            Arc::new(RateLimiter::new(RateLimitConfig {
                max: c.max,
                window: Duration::from_secs(c.window_secs as u64),
            }))
        });
        Ok(())
    }

    /// Configure the wire-level security shield. Must be called BEFORE
    /// `listen()` — the configuration is captured into the security filter
    /// when the server starts. Calling after `listen()` has no effect.
    #[napi]
    pub fn configure_shield(&self, config: NapiShieldConfig) -> napi::Result<()> {
        let mut guard = self.shield.lock().map_err(|_| poisoned("Shield"))?;
        *guard = Some(ShieldConfig {
            path_traversal: config.path_traversal,
            param_pollution: config.param_pollution,
        });
        Ok(())
    }

    /// Start the HTTP server.
    #[napi]
    pub async fn listen(&self) -> napi::Result<()> {
        let handler = {
            let guard = self.handler.lock().map_err(|_| poisoned("Handler"))?;
            guard.clone().ok_or_else(|| {
                coded(
                    "E_SERVER_NO_HANDLER",
                    "No handler registered. Call onRequest() before listen()",
                )
            })?
        };

        let port = self.port;
        let server_ref = self.server.clone();

        // Use shared Tokio runtime instead of creating a new one (PERF-3)
        let rt_ref = ream_napi_core::shared_runtime();

        // Create server, configure, and listen
        let mut srv = ReamServer::new(port).with_host(self.host);
        srv.on_request(handler);
        let grpc_handler = {
            let guard = self
                .grpc_handler
                .lock()
                .map_err(|_| poisoned("gRPC handler"))?;
            guard.clone()
        };
        if let Some(grpc) = grpc_handler {
            srv.on_grpc(grpc);
        }
        let grpc_limits = *self
            .grpc_limits
            .lock()
            .map_err(|_| poisoned("gRPC limits"))?;
        srv.set_grpc_limits(grpc_limits);
        srv.set_stream_registry(self.stream_registry.clone());
        srv.set_websockets(self.websockets.clone());

        // Wire the shield filter if the JS side configured it before boot.
        // No call → no filter installed (server runs with `NoopFilter`).
        let shield = {
            let guard = self.shield.lock().map_err(|_| poisoned("Shield"))?;
            *guard
        };
        if let Some(config) = shield {
            srv.set_security_filter(Arc::new(ShieldFilter::new(config)));
        }

        // Wire trusted-proxy CIDR list — drives `request.ip` resolution.
        let trusted = {
            let guard = self
                .trusted_proxies
                .lock()
                .map_err(|_| poisoned("Trusted-proxies"))?;
            guard.clone()
        };
        srv.set_trusted_proxies(trusted);

        // Body limits and connection limits — applied at the socket.
        let body_limits = {
            let guard = self
                .body_limits
                .lock()
                .map_err(|_| poisoned("Body-limits"))?;
            guard.clone()
        };
        srv.set_body_limits(body_limits);
        let connection_limits = {
            let guard = self
                .connection_limits
                .lock()
                .map_err(|_| poisoned("Connection-limits"))?;
            *guard
        };
        srv.set_connection_limits(connection_limits);

        // Wire rate limiter — pre-NAPI throttle keyed by `request.ip`.
        let limiter = {
            let guard = self
                .rate_limiter
                .lock()
                .map_err(|_| poisoned("Rate-limiter"))?;
            guard.clone()
        };
        srv.set_rate_limiter(limiter);

        // Use a oneshot channel to signal when the server is ready
        let (ready_tx, ready_rx) = tokio::sync::oneshot::channel::<Option<String>>();
        let server_ref_clone = server_ref.clone();

        rt_ref.spawn(async move {
            match srv.listen().await {
                Ok(()) => {
                    // Store the server BEFORE signaling ready — prevents race where
                    // port()/close() is called between ready_tx.send and the store.
                    *server_ref_clone.lock().await = Some(srv);
                    let _ = ready_tx.send(None); // None = success
                }
                Err(e) => {
                    let _ = ready_tx.send(Some(format!("{}", e))); // Some = error
                }
            }
        });

        // Wait for the server to bind (no sleep — proper signal)
        match ready_rx.await {
            Ok(None) => {} // Success
            Ok(Some(e)) => {
                return Err(coded(
                    "E_SERVER_BIND_FAILED",
                    format!("Server bind failed: {}", e),
                ))
            }
            Err(_) => {
                return Err(coded(
                    "E_SERVER_BIND_FAILED",
                    "Server startup channel closed",
                ))
            }
        }

        // Shared runtime — no need to store (it's static)
        Ok(())
    }

    /// Get the actual bound port.
    #[napi]
    pub async fn port(&self) -> napi::Result<u32> {
        let srv = self.server.lock().await;
        match srv.as_ref() {
            Some(s) => Ok(s.actual_port().await as u32),
            None => Err(coded("E_SERVER_NOT_STARTED", "Server not started")),
        }
    }

    /// Shut down the server and release the handles that keep the host's event
    /// loop alive.
    ///
    /// `listen()` registers the JS callback as a `ThreadsafeFunction` (which
    /// holds a libuv ref so `ream start` stays alive). Three `Arc` clones of the
    /// request handler capture it: this struct's `self.handler`, the inner
    /// `ReamServer.handler`, and the accept-loop task's clone. ALL three must
    /// drop for napi-rs to release the tsfn on `Drop` (refcount → 0). The old
    /// `close()` only signalled shutdown, leaving every clone alive — so an
    /// in-process host (test harness) leaked the handle and never drained.
    #[napi]
    pub async fn close(&self) -> napi::Result<()> {
        {
            let mut srv = self.server.lock().await;
            if let Some(mut s) = srv.take() {
                // Signal the accept loop AND await its end (drops its handler
                // clone); `s` then drops here, releasing ReamServer's clone.
                s.shutdown().await;
            }
        }
        // Drop the original handler held on this struct → the last Arc clone
        // goes, the captured ThreadsafeFunction's refcount hits zero, and
        // napi-rs releases its libuv handle on Drop.
        if let Ok(mut guard) = self.handler.lock() {
            *guard = None;
        }
        if let Ok(mut guard) = self.grpc_handler.lock() {
            *guard = None;
        }
        if let Ok(mut guard) = self.grpc_cancel.lock() {
            *guard = None;
        }
        self.websockets.set_event_sink(None);
        if let Ok(mut guard) = self.websocket_events.lock() {
            *guard = None;
        }
        // Shared runtime is static — not dropped on close (reused by other crates)
        Ok(())
    }

    // ─── Streaming response API (SSE etc.) ─────────────────────
    //
    // The buffered request/response path (`onRequest` → return body) covers
    // the common case. SSE and chunked downloads need an open connection
    // that JS keeps feeding for minutes or hours. Those four methods stitch
    // that into the buffered path without breaking the existing contract:
    //
    //   1. The handler picks a fresh `stream_id` (UUID), calls
    //      `registerStream(id)` (synchronous from JS — awaited promise),
    //      and returns a `NapiResponse` carrying that id.
    //   2. Hyper sees the id and feeds the response body from the matching
    //      `StreamRegistry` entry instead of the buffered string.
    //   3. JS calls `writeStream(id, chunk)` repeatedly. Returns `false`
    //      once the client has disconnected — caller stops pushing.
    //   4. `onDisconnect(id, cb)` registers a one-shot callback fired the
    //      moment the receiver side of the mpsc is dropped (i.e. the
    //      client closed the connection or `closeStream` was called).
    //   5. `closeStream(id)` ends the response normally from the server
    //      side. Idempotent — safe to call twice or after a disconnect.

    /// Reserve a slot in the stream registry. Returns `false` if the id
    /// already exists (caller picked a colliding UUID). Always returns
    /// before `listen()` need have run.
    #[napi]
    pub async fn register_stream(&self, stream_id: String) -> napi::Result<bool> {
        Ok(self.stream_registry.register(stream_id).await)
    }

    /// Push a chunk onto a registered stream. Returns `false` when the
    /// stream has already finished (receiver dropped — client gone or
    /// `closeStream` called) so the caller can bail out of its push
    /// loop. Backpressure is handled silently: a full buffer drops the
    /// frame rather than awaiting — SSE is fire-and-forget by design.
    #[napi]
    pub async fn write_stream(&self, stream_id: String, chunk: String) -> napi::Result<bool> {
        Ok(self
            .stream_registry
            .send_chunk(&stream_id, chunk.into_bytes().into())
            .await)
    }

    /// Push a BINARY chunk onto a registered stream, waiting for room.
    ///
    /// The counterpart of [`write_stream`](Self::write_stream) for a body the
    /// client reassembles — a file, an export, an archive. Two differences,
    /// both required there and both wrong for SSE:
    ///
    /// * it takes bytes, not a `String`, so a payload that is not valid UTF-8
    ///   survives the crossing intact;
    /// * it AWAITS when the channel is full instead of dropping the frame, so
    ///   a slow client slows the producer rather than silently receiving a
    ///   truncated file.
    ///
    /// Returns `false` when the receiver is gone (client disconnected or the
    /// stream was closed), so the caller can stop reading its source.
    #[napi]
    pub async fn write_stream_bytes(
        &self,
        stream_id: String,
        chunk: napi::bindgen_prelude::Uint8Array,
    ) -> napi::Result<bool> {
        // Copied once out of the JS-owned buffer: the caller may reuse or free
        // it the moment this returns, and the frame outlives the call.
        Ok(self
            .stream_registry
            .send_chunk_awaiting(&stream_id, chunk.to_vec())
            .await)
    }

    /// Close a stream from the server side. The matching response body
    /// finishes cleanly (hyper writes the final chunk + `0\r\n\r\n` for
    /// HTTP/1.1 chunked encoding). Idempotent.
    #[napi]
    pub async fn close_stream(&self, stream_id: String) -> napi::Result<bool> {
        Ok(self.stream_registry.close(&stream_id).await)
    }

    /// Install a one-shot callback fired the moment the matching stream
    /// receiver is dropped — i.e. the client disconnected or
    /// `closeStream` was called. Used by the JS SDK to drop subscription
    /// bookkeeping when an SSE viewer leaves.
    ///
    /// The callback runs on the libuv loop via the threadsafe-function
    /// machinery, so JS code in the callback uses regular await /
    /// reentrant container calls without crossing-thread surprises.
    #[napi]
    pub fn on_stream_disconnect(
        &self,
        stream_id: String,
        callback: Function<'static, Unknown<'static>, Unknown<'static>>,
    ) -> napi::Result<()> {
        // No payload: napi 3 maps the unit type to `undefined`, so the
        // hand-built `get_undefined()` this needed is gone.
        let tsfn: FatalThreadsafeFunction<(), ()> = callback
            .build_threadsafe_function::<()>()
            .callee_handled::<false>()
            .build_callback(|_ctx: ThreadsafeCallContext<()>| Ok(()))
            .map_err(callback_failed)?;
        let registry = self.stream_registry.clone();
        let rt = ream_napi_core::shared_runtime();
        rt.spawn(async move {
            registry.wait_for_disconnect(&stream_id).await;
            tsfn.call((), ThreadsafeFunctionCallMode::NonBlocking);
        });
        Ok(())
    }

    // ─── WebSocket API ─────────────────────────────────────────
    //
    // An upgrade request reaches the request handler with `websocket: true`.
    // To accept it the handler calls `registerWebSocket(id)` and answers 101
    // with `websocketId: id`; anything else is sent as plain HTTP. Messages
    // and the close arrive through the one `onWebSocketEvent` callback.

    /// Limits of every WebSocket connection. Must be called BEFORE `listen()`.
    #[napi]
    pub fn configure_web_sockets(&self, config: NapiWebSocketConfig) -> napi::Result<()> {
        let defaults = WebSocketLimits::default();
        let max_message_size = websocket_size(
            "maxMessageSize",
            config.max_message_size,
            defaults.max_message_size,
        )?;
        let max_frame_size = websocket_size(
            "maxFrameSize",
            config.max_frame_size,
            defaults.max_frame_size.min(max_message_size),
        )?;
        let origins = match config.allowed_origins {
            None => OriginPolicy::SameOrigin,
            Some(list) if list.iter().any(|origin| origin == "*") => OriginPolicy::Any,
            Some(list) => OriginPolicy::List(list),
        };
        self.websockets.configure(WebSocketLimits {
            max_frame_size,
            max_message_size,
            idle_timeout: match config.idle_timeout {
                None => defaults.idle_timeout,
                Some(0) => None,
                Some(ms) => Some(Duration::from_millis(u64::from(ms))),
            },
            max_buffered_bytes: websocket_size(
                "maxBufferedBytes",
                config.max_buffered_bytes,
                defaults.max_buffered_bytes,
            )?,
            origins,
        });
        Ok(())
    }

    /// Register the callback told about every message and every close.
    /// A message's bytes count against its socket's budget until this
    /// callback has been called with it.
    #[napi]
    pub fn on_web_socket_event(
        &self,
        callback: Function<'static, NapiWebSocketEvent, ()>,
    ) -> napi::Result<()> {
        let tsfn: WebSocketEvents = callback
            .build_threadsafe_function::<WebSocketEvent>()
            .callee_handled::<false>()
            .build_callback(|ctx: ThreadsafeCallContext<WebSocketEvent>| {
                Ok(match ctx.value {
                    WebSocketEvent::Message { id, data, permit } => {
                        // The message is in JavaScript's hands from here on.
                        drop(permit);
                        let (text, binary) = match data {
                            MessageData::Text(text) => (Some(text), None),
                            MessageData::Binary(bytes) => (None, Some(Uint8Array::from(bytes))),
                        };
                        NapiWebSocketEvent {
                            id,
                            kind: "message".into(),
                            text,
                            binary,
                            code: None,
                            reason: None,
                        }
                    }
                    WebSocketEvent::Close { id, code, reason } => NapiWebSocketEvent {
                        id,
                        kind: "close".into(),
                        text: None,
                        binary: None,
                        code: Some(u32::from(code)),
                        reason: Some(reason),
                    },
                })
            })
            .map_err(callback_failed)?;
        let tsfn = Arc::new(tsfn);
        let sink_tsfn = tsfn.clone();
        self.websockets
            .set_event_sink(Some(Arc::new(move |event: WebSocketEvent| {
                sink_tsfn.call(event, ThreadsafeFunctionCallMode::NonBlocking);
            })));
        *self
            .websocket_events
            .lock()
            .map_err(|_| poisoned("WebSocket events"))? = Some(tsfn);
        Ok(())
    }

    /// Reserve a socket ahead of answering 101. `false` when the id is taken.
    #[napi]
    pub fn register_web_socket(&self, id: String) -> bool {
        self.websockets.register(id)
    }

    /// Forget a socket whose 101 will not be sent.
    #[napi]
    pub fn discard_web_socket(&self, id: String) {
        self.websockets.discard(&id);
    }

    /// Queue a text message. Returns the bytes now waiting for the client,
    /// `-1` when the socket is closed or closing, `-2` when this message
    /// would pass `maxBufferedBytes` — the socket is then closed with 1013.
    #[napi]
    pub fn web_socket_send_text(&self, id: String, text: String) -> i64 {
        send_outcome(self.websockets.send_text(&id, text))
    }

    /// Queue a binary message; same answer as `webSocketSendText`.
    #[napi]
    pub fn web_socket_send_binary(&self, id: String, data: Uint8Array) -> i64 {
        send_outcome(self.websockets.send_binary(&id, data.to_vec()))
    }

    /// Bytes waiting for the client, `-1` for an unknown socket.
    #[napi]
    pub fn web_socket_buffered_amount(&self, id: String) -> i64 {
        self.websockets
            .buffered_amount(&id)
            .map_or(-1, |bytes| i64::try_from(bytes).unwrap_or(i64::MAX))
    }

    /// Start the closing handshake after what is queued. `false` when the
    /// socket is unknown or already closing. Throws on a code a close frame
    /// may not carry (RFC 6455 §7.4) or a reason over 123 bytes.
    #[napi]
    pub fn web_socket_close(
        &self,
        id: String,
        code: Option<u32>,
        reason: Option<String>,
    ) -> napi::Result<bool> {
        let code = code.unwrap_or(1000);
        let sendable = code == 1000
            || ((1001..=1014).contains(&code) && ![1004, 1005, 1006].contains(&code))
            || (3000..=4999).contains(&code);
        if !sendable {
            return Err(coded(
                "E_WEBSOCKET_CLOSE_CODE",
                format!("{code} is not a close code an endpoint may send"),
            ));
        }
        let reason = reason.unwrap_or_default();
        if reason.len() > 123 {
            return Err(coded(
                "E_WEBSOCKET_CLOSE_REASON",
                "A close reason is at most 123 bytes of UTF-8",
            ));
        }
        // `code` was range-checked above.
        Ok(self
            .websockets
            .close(&id, u16::try_from(code).unwrap_or(1000), reason))
    }
}

fn send_outcome(result: Result<usize, SendError>) -> i64 {
    match result {
        Ok(bytes) => i64::try_from(bytes).unwrap_or(i64::MAX),
        Err(SendError::Closed) => -1,
        Err(SendError::Overflow) => -2,
    }
}

// ─── Security bindings ──────────────────────────────────────

/// Constant-time string comparison.
#[napi]
pub fn constant_time_eq(a: String, b: String) -> napi::Result<bool> {
    catch_unwind_napi(|| Ok(warden_engine::constant_time_eq(a.as_bytes(), b.as_bytes())))
}

/// HMAC-SHA256 sign. Returns base64url signature.
#[napi]
pub fn hmac_sign(data: String, secret: String) -> napi::Result<String> {
    catch_unwind_napi(|| {
        crypto::hmac_sign(&data, secret.as_bytes()).map_err(|e| coded("E_CRYPTO_FAILED", e))
    })
}

/// HMAC-SHA256 verify (constant-time).
#[napi]
pub fn hmac_verify(data: String, signature: String, secret: String) -> napi::Result<bool> {
    catch_unwind_napi(|| {
        // A signature that is not base64url is one that does not verify:
        // `false`, as the Node fallback answers, never an error a caller
        // could mistake for a server fault. The engine's only other refusal,
        // a key HMAC cannot take, cannot happen: HMAC accepts any key length.
        Ok(crypto::hmac_verify(&data, &signature, secret.as_bytes()).unwrap_or(false))
    })
}

/// Generate cryptographically secure random bytes as base64url.
#[napi]
pub fn random_bytes_base64(len: u32) -> napi::Result<String> {
    catch_unwind_napi(|| Ok(crypto::random_bytes(len as usize)))
}

/// Generate cryptographically secure random bytes as hex.
#[napi]
pub fn random_hex(len: u32) -> napi::Result<String> {
    catch_unwind_napi(|| Ok(crypto::random_hex(len as usize)))
}

// ─── GraphQL bindings ──────────────────────────────────────

/// What `graphqlParse` runs and how far it may expand.
#[napi(object)]
pub struct GraphqlParseOptions {
    /// The operation to run, as the request's `operationName`.
    pub operation_name: Option<String>,
    /// Deepest field nesting allowed (default 12).
    pub max_depth: Option<u32>,
    /// Most fields — and most fragment expansions — allowed (default 1000).
    pub max_complexity: Option<u32>,
    /// Most validation errors collected before the parse stops (default 100).
    pub max_errors: Option<u32>,
}

/// Parse a GraphQL query using the Rust graphql-parser crate.
/// Returns JSON: { operation_type, operation_name, fields, variables,
/// type_names, type_conditions, errors }.
/// Invalid queries are rejected here — they never reach the TypeScript resolver layer.
///
/// The limits are applied while fragments are expanded, so a small document
/// of nested spreads cannot build a tree of millions of fields first, and the
/// errors stop at `maxErrors`.
#[napi]
pub fn graphql_parse(query: String, options: Option<GraphqlParseOptions>) -> napi::Result<String> {
    catch_unwind_napi(|| {
        let defaults = ream_graphql::ParseLimits::default();
        let (operation_name, limits) = match options {
            Some(options) => (
                options.operation_name,
                ream_graphql::ParseLimits {
                    max_depth: options
                        .max_depth
                        .map_or(defaults.max_depth, |depth| depth as usize),
                    max_fields: options
                        .max_complexity
                        .map_or(defaults.max_fields, |fields| fields as usize),
                    max_errors: options
                        .max_errors
                        .map_or(defaults.max_errors, |errors| errors as usize),
                },
            ),
            None => (None, defaults),
        };
        let result =
            ream_graphql::parse_graphql_operation(&query, operation_name.as_deref(), limits);
        serde_json::to_string(&result)
            .map_err(|e| coded("E_GRAPHQL_SERIALIZE_FAILED", e.to_string()))
    })
}

/// Validate a GraphQL query string. Returns JSON array of error strings (empty = valid).
#[napi]
pub fn graphql_validate(query: String) -> napi::Result<String> {
    catch_unwind_napi(|| {
        let errors = ream_graphql::validate_query(&query);
        serde_json::to_string(&errors)
            .map_err(|e| coded("E_GRAPHQL_SERIALIZE_FAILED", e.to_string()))
    })
}

/// Extract the types of a GraphQL SDL schema.
/// Returns JSON: `{ "Type": { kind, fields: { "field": { type, named_type,
/// args: { "argName": { type, named_type, required, default_value } } } },
/// interfaces, members } }` — what the TypeScript engine checks every
/// selection against, coerces argument values with and reads a resolver's
/// result by. Throws when the SDL does not parse or names a type it does not
/// declare.
#[napi]
pub fn graphql_schema_types(sdl: String) -> napi::Result<String> {
    catch_unwind_napi(|| {
        let types = ream_graphql::parse_schema_types(&sdl)
            .map_err(|e| coded("E_GRAPHQL_INVALID_SCHEMA", e))?;
        serde_json::to_string(&types)
            .map_err(|e| coded("E_GRAPHQL_SERIALIZE_FAILED", e.to_string()))
    })
}
