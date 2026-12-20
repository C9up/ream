//! # ream-bus-napi
//!
//! NAPI bindings for the event bus.
//! Uses shared Tokio runtime — no block_on (PERF-2, PERF-3).
//!
//! @implements FR1, FR2, FR3, FR9

use napi::bindgen_prelude::{FnArgs, Function, Unknown};
use napi::sys;
use napi::threadsafe_function::ThreadsafeCallContext;
use napi::JsValue;
use napi::Status;

/// napi 2's `ErrorStrategy::Fatal`, which napi 3 spells as a const generic —
/// and does NOT default to. The default prepends a `null` so JavaScript is
/// called as `(err, payload)`; every listener registered through here takes
/// the payload first.
/// `Args` is what the callback hands to JavaScript: one value for a plain
/// event, a pair for a request that also passes a `reply` function.
///
/// WEAK (the sixth parameter): a `ThreadsafeFunction` keeps Node's event loop
/// referenced for as long as it lives, and a subscription or a request handler
/// lives in the Rust router until it is removed. A strong one meant that an app
/// registering `onAny` or `onRequest` at preload never exited: every console
/// command ran to completion and then hung, with
/// `process.getActiveResourcesInfo()` showing nothing. A listener is not a
/// reason for a process to exist — a server is held open by its socket, as the
/// scheduler's task callbacks already are (ream-scheduler-napi).
type FatalTsfn<T, Args = Unknown<'static>> = napi::threadsafe_function::ThreadsafeFunction<
    T,
    Unknown<'static>,
    Args,
    Status,
    false,
    true,
    0,
>;
use napi_derive::napi;
use ream_events::{Bus, Event, RequestError};
use ream_napi_core::callback::callback_failed;
use ream_napi_core::{catch_unwind_napi, ReamError};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration as StdDuration;

const DEFAULT_REQUEST_HANDLER_TIMEOUT_MS: u64 = 5_000;

/// The bus itself failed (its task panicked or was cancelled, or an event
/// would not serialize): `E_EVENTS_BUS_FAILED`, carried as ream's JSON error.
fn bus_failed(error: impl std::fmt::Display) -> napi::Error {
    ReamError::new("E_EVENTS_BUS_FAILED", error.to_string()).into()
}

/// A request that got no reply, under the code of its kind. A missing
/// handler also carries the request's name, which its TypeScript class takes.
fn request_failed(error: RequestError) -> napi::Error {
    let coded = ReamError::new(error.code(), error.to_string());
    match &error {
        RequestError::NoHandler(name) => coded.with_context("name", name.as_str()),
        _ => coded,
    }
    .into()
}

/// NAPI-exposed event bus.
/// Uses shared Tokio runtime (no per-instance runtime).
#[napi]
pub struct EventBus {
    bus: Arc<Bus>,
    request_handler_timeout_ms: u64,
}

/// What a request handler sends back: its reply, or why it failed.
type HandlerOutcome = Result<String, String>;

/// Shared state for passing reply channels from Rust to JS.
struct RequestContext {
    event_json: String,
    reply_tx: Arc<Mutex<Option<mpsc::SyncSender<HandlerOutcome>>>>,
}

/// Send the handler's outcome, once: the first of `reply` / `fail` wins and
/// later calls are ignored.
fn settle(reply_tx: &Mutex<Option<mpsc::SyncSender<HandlerOutcome>>>, outcome: HandlerOutcome) {
    if let Ok(mut guard) = reply_tx.lock() {
        if let Some(tx) = guard.take() {
            let _ = tx.send(outcome);
        }
    }
}

#[napi]
impl EventBus {
    #[napi(constructor)]
    pub fn new(request_handler_timeout_ms: Option<f64>) -> napi::Result<Self> {
        catch_unwind_napi(|| {
            Ok(Self {
                bus: Arc::new(Bus::new()),
                request_handler_timeout_ms: request_handler_timeout_ms
                    .map(|ms| ms as u64)
                    .unwrap_or(DEFAULT_REQUEST_HANDLER_TIMEOUT_MS),
            })
        })
    }

    /// Emit an event (async — does NOT block Node.js thread).
    ///
    /// `correlation_id` is carried on the envelope, out of band: the payload is
    /// the caller's and is delivered as it was given. Without one the event
    /// starts its own chain (its id), as `Event::new` does.
    #[napi]
    pub async fn emit(
        &self,
        name: String,
        data: String,
        correlation_id: Option<String>,
    ) -> napi::Result<String> {
        let bus = self.bus.clone();
        let rt = ream_napi_core::shared_runtime();
        let event = rt
            .spawn(async move {
                let mut event = Event::new(name, data);
                if let Some(id) = correlation_id {
                    event.correlation_id = id;
                }
                bus.emit_event(&event).await;
                event
            })
            .await
            .map_err(bus_failed)?;

        serde_json::to_string(&event).map_err(bus_failed)
    }

    /// Subscribe to events matching a pattern. Callback receives event JSON string.
    /// Returns subscription ID.
    ///
    /// NOTE: This is `pub fn` (sync) — napi-rs cannot make `async fn` capture
    /// `JsFunction` because JsFunction isn't Send. The block_on here runs on the
    /// JS thread (no async context above), so it doesn't deadlock the runtime.
    #[napi]
    pub fn subscribe(
        &self,
        pattern: String,
        callback: Function<'static, Unknown<'static>, Unknown<'static>>,
    ) -> napi::Result<f64> {
        // The payload IS the argument: napi 3 converts a `String` on its own,
        // so the hand-rolled `create_string_from_std(...).into_unknown()` the
        // napi 2 version needed is gone.
        let tsfn: FatalTsfn<String, String> = callback
            .build_threadsafe_function::<String>()
            .callee_handled::<false>()
            .weak::<true>()
            .build_callback(|ctx: ThreadsafeCallContext<String>| Ok(ctx.value))
            .map_err(callback_failed)?;

        let tsfn = Arc::new(tsfn);
        let bus = self.bus.clone();
        let rt = ream_napi_core::shared_runtime();

        let sub_id = rt.block_on(async move {
            bus.subscribe(
                &pattern,
                Arc::new(move |event: Event| {
                    let json = serde_json::to_string(&event).unwrap_or_default();
                    let _ = tsfn.call(
                        json,
                        napi::threadsafe_function::ThreadsafeFunctionCallMode::NonBlocking,
                    );
                }),
            )
            .await
        });

        Ok(sub_id as f64)
    }

    /// Unsubscribe by subscription ID.
    #[napi]
    pub async fn unsubscribe(&self, sub_id: f64) -> napi::Result<()> {
        let bus = self.bus.clone();
        let id = sub_id as u64;
        let rt = ream_napi_core::shared_runtime();
        rt.spawn(async move {
            bus.unsubscribe(id).await;
        })
        .await
        .map_err(bus_failed)?;
        Ok(())
    }

    /// Drop every subscription and request handler.
    ///
    /// The shutdown path: once it resolves, no JavaScript callback is held by
    /// the bus any more.
    #[napi]
    pub async fn clear(&self) -> napi::Result<()> {
        let bus = self.bus.clone();
        let rt = ream_napi_core::shared_runtime();
        rt.spawn(async move { bus.clear().await })
            .await
            .map_err(bus_failed)
    }

    /// Register a request handler.
    #[napi]
    pub fn on_request(
        &self,
        name: String,
        callback: Function<'static, Unknown<'static>, Unknown<'static>>,
    ) -> napi::Result<()> {
        let tsfn: FatalTsfn<RequestContext, FnArgs<(String, sys::napi_value, sys::napi_value)>> =
            callback
                .build_threadsafe_function::<RequestContext>()
                .callee_handled::<false>()
                .weak::<true>()
                .build_callback(|ctx: ThreadsafeCallContext<RequestContext>| {
                    let event_json = ctx.value.event_json;
                    let reply_tx = ctx.value.reply_tx;

                    // The argument type has to be spelled now: napi 3 infers the
                    // closure's parameters from it, and `reply(response: string)`
                    // is the JS signature this hands back.
                    let reply_sink = reply_tx.clone();
                    let reply_fn: Function<'_, String, ()> =
                        ctx.env.create_function_from_closure("reply", move |ctx| {
                            let response: String = ctx
                                .get::<napi::JsString>(0)?
                                .into_utf8()?
                                .as_str()?
                                .to_string();
                            settle(&reply_sink, Ok(response));
                            // napi 3 maps the unit type to `undefined`; `Env::get_undefined`
                            // is gone.
                            Ok(())
                        })?;

                    // `fail(message)`: the handler threw or rejected. The request
                    // ends at once with `E_EVENTS_HANDLER_FAILED` instead of
                    // waiting out the handler timeout.
                    let fail_fn: Function<'_, String, ()> =
                        ctx.env.create_function_from_closure("fail", move |ctx| {
                            let message: String = ctx
                                .get::<napi::JsString>(0)?
                                .into_utf8()?
                                .as_str()?
                                .to_string();
                            settle(&reply_tx, Err(message));
                            Ok(())
                        })?;

                    // The RAW value, not the typed `Function`: napi 3 requires a
                    // callback's arguments to be `'static`, and a `Function<'a>`
                    // built from this callback's own `Env` is not. `napi_value` is
                    // a pointer, so it satisfies that — and it is valid exactly as
                    // long as it needs to be, since napi converts it back and hands
                    // it to JavaScript before this scope ends.
                    Ok(FnArgs::from((
                        event_json,
                        reply_fn.value().value,
                        fail_fn.value().value,
                    )))
                })
                .map_err(callback_failed)?;

        let tsfn = Arc::new(tsfn);
        let bus = self.bus.clone();
        let timeout_ms = self.request_handler_timeout_ms;

        // Registered inline, NOT spawned onto the runtime. Spawning made this
        // return before the handler existed, so `onRequest(name, ...)` followed
        // by `request(name, ...)` raced the scheduler — it passed in isolation
        // and failed under load with "No request handler for '<name>'".
        bus.on_request(
            &name,
            Arc::new(move |event| {
                let json = serde_json::to_string(&event).unwrap_or_default();
                let (tx, rx) = mpsc::sync_channel::<HandlerOutcome>(1);

                let ctx = RequestContext {
                    event_json: json,
                    reply_tx: Arc::new(Mutex::new(Some(tx))),
                };

                let _ = tsfn.call(
                    ctx,
                    napi::threadsafe_function::ThreadsafeFunctionCallMode::Blocking,
                );

                match rx.recv_timeout(StdDuration::from_millis(timeout_ms)) {
                    Ok(Ok(response)) => Ok(response),
                    Ok(Err(message)) => Err(RequestError::Failed(message)),
                    Err(_) => Err(RequestError::Timeout(format!(
                        "request handler timed out after {}ms",
                        timeout_ms
                    ))),
                }
            }),
        );

        Ok(())
    }

    /// Send a request and get a response (async with timeout).
    ///
    /// `correlation_id` rides on the envelope, as for [`EventBus::emit`].
    #[napi]
    pub async fn request(
        &self,
        name: String,
        data: String,
        timeout_ms: Option<f64>,
        correlation_id: Option<String>,
    ) -> napi::Result<String> {
        let bus = self.bus.clone();
        let timeout = timeout_ms.unwrap_or(5000.0) as u64;
        let rt = ream_napi_core::shared_runtime();

        let result = rt
            .spawn(async move {
                let mut event = Event::new(name, data);
                if let Some(id) = correlation_id {
                    event.correlation_id = id;
                }
                bus.request_event(event, timeout).await
            })
            .await
            .map_err(bus_failed)?;

        result.map_err(request_failed)
    }

    /// Whether any subscription is registered. Synchronous and lock-free: an
    /// emitter asks it per event to skip a bus round trip nobody would hear.
    #[napi]
    pub fn has_subscribers(&self) -> bool {
        self.bus.has_subscriptions()
    }

    /// Check if a pattern matches an event name (wildcard matching via Rust).
    #[napi]
    pub fn matches_wildcard(&self, pattern: String, event_name: String) -> napi::Result<bool> {
        Ok(ream_events::wildcard_matches(&pattern, &event_name))
    }

    /// Get subscription count.
    #[napi]
    pub async fn subscription_count(&self) -> napi::Result<f64> {
        let bus = self.bus.clone();
        let rt = ream_napi_core::shared_runtime();
        let count = rt
            .spawn(async move { bus.subscription_count().await })
            .await
            .map_err(bus_failed)?;
        Ok(count as f64)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn payload(error: napi::Error) -> serde_json::Value {
        serde_json::from_str(&error.reason).unwrap()
    }

    #[test]
    fn a_request_error_crosses_under_its_code() {
        let error = payload(request_failed(RequestError::NoHandler("q".to_string())));
        assert_eq!(error["code"], "E_EVENTS_NO_REQUEST_HANDLER");
        assert_eq!(error["message"], "No request handler for 'q'");
        assert_eq!(error["context"]["name"], "q");

        let error = payload(request_failed(RequestError::Timeout("late".to_string())));
        assert_eq!(error["code"], "E_EVENTS_TIMEOUT");
        assert_eq!(error["message"], "late");
    }

    #[test]
    fn a_bus_failure_crosses_as_e_events_bus_failed() {
        let error = payload(bus_failed("task cancelled"));
        assert_eq!(error["code"], "E_EVENTS_BUS_FAILED");
        assert_eq!(error["message"], "task cancelled");
    }
}
