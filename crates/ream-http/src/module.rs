//! The native half of a package, asked before JavaScript.
//!
//! A package that ships its own `.node` binary can answer a request from Rust:
//! the binary exports `ream_module`, which returns a [`Table`] of C functions.
//! Calling it skips V8 entirely, and the C layout, checked by [`VERSION`], lets
//! the package and Ream be built by different Rust compilers.
//!
//! Neither side depends on the other: Ream knows no package by name, and a
//! package writes these types out instead of importing them. They only ever
//! grow: a new field goes at the end of its type and raises [`VERSION`], what
//! is there never moves. A package built for an earlier version keeps working.

use crate::{ReamRequest, ReamResponse};
use std::ffi::c_void;

/// Raised whenever a type of this interface gains a field.
pub const VERSION: u32 = 1;

/// The symbol a module exports: `extern "C" fn() -> *const Table`.
const ENTRY: &[u8] = b"ream_module";

/// Borrowed UTF-8, for the time of one call. An absent value has a null `ptr`.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Str {
    pub ptr: *const u8,
    pub len: usize,
}

impl Str {
    const NONE: Str = Str {
        ptr: std::ptr::null(),
        len: 0,
    };

    fn lend(text: &str) -> Self {
        Self {
            ptr: text.as_ptr(),
            len: text.len(),
        }
    }

    /// Copy what the module lent. Bytes that are not UTF-8 are replaced.
    ///
    /// # Safety
    /// `ptr` is null, or points to `len` readable bytes.
    unsafe fn to_owned(self) -> String {
        if self.ptr.is_null() {
            return String::new();
        }
        // SAFETY: the caller's contract.
        let bytes = unsafe { std::slice::from_raw_parts(self.ptr, self.len) };
        String::from_utf8_lossy(bytes).into_owned()
    }
}

/// One request, and how to answer it. Everything is valid until `on_request`
/// returns, and only on the thread that called it.
#[repr(C)]
pub struct Call {
    pub method: Str,
    pub path: Str,
    /// Without its leading `?`.
    pub query: Str,
    /// The client address, resolved through the trusted proxies.
    pub ip: Str,
    pub request: *const c_void,
    /// A request header by its lowercase name.
    pub header: unsafe extern "C" fn(request: *const c_void, name: Str) -> Str,
    pub reply: *mut c_void,
    pub set_status: unsafe extern "C" fn(reply: *mut c_void, status: u16),
    /// Set a response header, under its lowercase name.
    pub set_header: unsafe extern "C" fn(reply: *mut c_void, name: Str, value: Str),
    pub set_body: unsafe extern "C" fn(reply: *mut c_void, body: Str),
}

/// `on_request` leaves the request to JavaScript.
pub const PASS: u32 = 0;
/// `on_request` answered through the [`Call`].
pub const ANSWERED: u32 = 1;

/// What a module exports.
#[repr(C)]
pub struct Table {
    /// [`VERSION`] as the module knows it. First, so it can be read whatever
    /// the rest looks like.
    pub version: u32,
    /// Start with the configuration the package's JavaScript wrote. Null when
    /// it is refused, the reason given to `fail`.
    pub load: unsafe extern "C" fn(
        config: Str,
        fail: unsafe extern "C" fn(sink: *mut c_void, reason: Str),
        sink: *mut c_void,
    ) -> *mut c_void,
    pub unload: unsafe extern "C" fn(state: *mut c_void),
    /// [`PASS`], [`ANSWERED`], or anything else when the module failed. Called
    /// from several threads at once; it must neither block nor unwind.
    pub on_request: unsafe extern "C" fn(state: *mut c_void, call: *const Call) -> u32,
}

/// A started module.
pub struct Module {
    table: &'static Table,
    state: *mut c_void,
}

// SAFETY: the interface requires `on_request` to be callable from any thread,
// several at once; `state` is only ever handed back to the module.
unsafe impl Send for Module {}
// SAFETY: as above.
unsafe impl Sync for Module {}

impl Module {
    /// Load the module `file` holds and start it with `config`.
    ///
    /// The library is never unloaded: Node holds the same file, and code of it
    /// may still be on a thread's stack.
    pub fn load(file: &str, config: &str) -> Result<Self, String> {
        // SAFETY: the file is the binary of a package the application installed
        // and already runs in this process.
        let library = unsafe { libloading::Library::new(file) }
            .map_err(|error| format!("{file} cannot be loaded: {error}"))?;
        // SAFETY: a library that exports this name is a Ream module, whose
        // entry point has this type in every version.
        let table = unsafe {
            let entry = library
                .get::<unsafe extern "C" fn() -> *const Table>(ENTRY)
                .map_err(|_| format!("{file} is not a Ream module"))?;
            entry()
        };
        std::mem::forget(library);
        // SAFETY: what the entry point gives is null or a table that lives as
        // long as the library, which stays loaded.
        unsafe { Self::start(table, config) }.map_err(|reason| format!("{file}: {reason}"))
    }

    /// # Safety
    /// `table` is null, or points to a `u32` version and, when that is between
    /// 1 and [`VERSION`], to the [`Table`] of that version, valid for the life
    /// of the process.
    unsafe fn start(table: *const Table, config: &str) -> Result<Self, String> {
        unsafe extern "C" fn fail(sink: *mut c_void, reason: Str) {
            // SAFETY: `sink` is the `String` below, lent for the call.
            unsafe { *sink.cast::<String>() = reason.to_owned() };
        }
        if table.is_null() {
            return Err("it gave no function table".to_owned());
        }
        // SAFETY: not null, and the version comes first in every layout.
        let version = unsafe { *table.cast::<u32>() };
        if version == 0 || version > VERSION {
            return Err(format!(
                "it needs version {version} of the module interface, this Ream has version {VERSION}: update Ream"
            ));
        }
        // SAFETY: a version this Ream knows; every one so far has this layout.
        let table: &'static Table = unsafe { &*table };
        let mut reason = String::new();
        let sink = std::ptr::from_mut(&mut reason).cast::<c_void>();
        // SAFETY: the arguments live through the call.
        let state = unsafe { (table.load)(Str::lend(config), fail, sink) };
        if state.is_null() {
            return Err(if reason.is_empty() {
                "the module did not start".to_owned()
            } else {
                reason
            });
        }
        Ok(Self { table, state })
    }

    /// The module's answer, or `None` to leave the request to JavaScript. A
    /// module that failed answers 500: going on could skip a check it makes.
    pub fn ask(&self, request: &ReamRequest) -> Option<ReamResponse> {
        let mut reply = ReamResponse::default();
        let call = Call {
            method: Str::lend(&request.method),
            path: Str::lend(&request.path),
            query: Str::lend(&request.query),
            ip: Str::lend(&request.ip),
            request: std::ptr::from_ref(request).cast(),
            header,
            reply: std::ptr::from_mut(&mut reply).cast(),
            set_status,
            set_header,
            set_body,
        };
        // SAFETY: `state` came from this table's `load`, and `call` borrows
        // `request` and `reply`, which outlive the call.
        let mut answer = match unsafe { (self.table.on_request)(self.state, &call) } {
            PASS => return None,
            ANSWERED => reply,
            _ => ReamResponse::json(
                500,
                r#"{"error":{"code":"E_NATIVE_MODULE_FAILED","message":"An internal error occurred"}}"#,
            ),
        };
        // As `Response.setRequestId` does on every answer of the kernel.
        if let Some(id) = request
            .headers
            .get("x-request-id")
            .filter(|id| !id.is_empty())
        {
            answer.headers.insert("x-request-id".to_owned(), id.clone());
        }
        Some(answer)
    }
}

impl Drop for Module {
    fn drop(&mut self) {
        // SAFETY: the last use of `state`, which this table's `load` gave.
        unsafe { (self.table.unload)(self.state) };
    }
}

unsafe extern "C" fn header(request: *const c_void, name: Str) -> Str {
    // SAFETY: `request` is the one `ask` lent, and `name` what the module did.
    let (request, name) = unsafe { (&*request.cast::<ReamRequest>(), name.to_owned()) };
    request
        .headers
        .get(&name)
        .map_or(Str::NONE, |value| Str::lend(value))
}

unsafe extern "C" fn set_status(reply: *mut c_void, status: u16) {
    // SAFETY: `reply` is the one `ask` lent, used by no one else meanwhile.
    unsafe { (*reply.cast::<ReamResponse>()).status = status };
}

unsafe extern "C" fn set_header(reply: *mut c_void, name: Str, value: Str) {
    // SAFETY: as above; the strings are the module's, valid for the call.
    unsafe {
        (*reply.cast::<ReamResponse>())
            .headers
            .insert(name.to_owned(), value.to_owned())
    };
}

unsafe extern "C" fn set_body(reply: *mut c_void, body: Str) {
    // SAFETY: as above.
    unsafe { (*reply.cast::<ReamResponse>()).body = body.to_owned() };
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU32, Ordering};

    static UNLOADED: AtomicU32 = AtomicU32::new(0);

    unsafe extern "C" fn load(
        config: Str,
        fail: unsafe extern "C" fn(*mut c_void, Str),
        sink: *mut c_void,
    ) -> *mut c_void {
        // SAFETY: lent by `start`.
        let config = unsafe { config.to_owned() };
        if config == "bad" {
            // SAFETY: as `load` is told to.
            unsafe { fail(sink, Str::lend("no such engine")) };
            return std::ptr::null_mut();
        }
        Box::into_raw(Box::new(config)).cast()
    }

    unsafe extern "C" fn unload(state: *mut c_void) {
        // SAFETY: the box `load` leaked.
        drop(unsafe { Box::from_raw(state.cast::<String>()) });
        UNLOADED.fetch_add(1, Ordering::SeqCst);
    }

    /// Refuses `/no`, naming what it read; fails on `/boom`; passes the rest.
    unsafe extern "C" fn on_request(state: *mut c_void, call: *const Call) -> u32 {
        // SAFETY: lent by `ask`.
        unsafe {
            let call = &*call;
            match call.path.to_owned().as_str() {
                "/no" => {
                    let seen = format!(
                        "{} {} {} {} {} [{}]",
                        *state.cast::<String>(),
                        call.method.to_owned(),
                        call.query.to_owned(),
                        call.ip.to_owned(),
                        (call.header)(call.request, Str::lend("x-a")).to_owned(),
                        (call.header)(call.request, Str::lend("x-none")).to_owned(),
                    );
                    (call.set_status)(call.reply, 418);
                    (call.set_header)(call.reply, Str::lend("x-by"), Str::lend("rust"));
                    (call.set_body)(call.reply, Str::lend(&seen));
                    ANSWERED
                }
                "/boom" => 2,
                _ => PASS,
            }
        }
    }

    static TABLE: Table = Table {
        version: VERSION,
        load,
        unload,
        on_request,
    };

    fn request(path: &str) -> ReamRequest {
        let headers = [("x-a".to_owned(), "é".to_owned())].into();
        let mut request = ReamRequest::from_hyper("GET", path, headers, String::new());
        request.ip = "192.0.2.1".to_owned();
        request
    }

    #[test]
    fn answers_passes_and_fails() -> Result<(), String> {
        // SAFETY: a table of this version, in a static.
        let module = unsafe { Module::start(&TABLE, "cfg") }?;
        let answer = module.ask(&request("/no?a=1")).ok_or("no answer")?;
        assert_eq!(answer.status, 418);
        assert_eq!(answer.headers.get("x-by").map(String::as_str), Some("rust"));
        assert_eq!(answer.body, "cfg GET a=1 192.0.2.1 é []");
        assert_eq!(answer.headers.get("x-request-id"), None);
        let mut with_id = request("/no");
        with_id
            .headers
            .insert("x-request-id".to_owned(), "an id".to_owned());
        let answer = module.ask(&with_id).ok_or("no answer")?;
        assert_eq!(
            answer.headers.get("x-request-id").map(String::as_str),
            Some("an id")
        );
        assert!(module.ask(&request("/yes")).is_none());
        let failed = module.ask(&request("/boom")).ok_or("no answer")?;
        assert_eq!(failed.status, 500);
        assert!(failed.body.contains("E_NATIVE_MODULE_FAILED"));
        drop(module);
        assert_eq!(UNLOADED.load(Ordering::SeqCst), 1);
        Ok(())
    }

    #[test]
    fn a_refused_start_gives_its_reason() {
        // SAFETY: as above.
        let error = unsafe { Module::start(&TABLE, "bad") }.err();
        assert_eq!(error.as_deref(), Some("no such engine"));
    }

    #[test]
    fn a_later_version_is_refused_before_anything_else_is_read() {
        static UNKNOWN: [u32; 2] = [0, VERSION + 1];
        for version in &UNKNOWN {
            // SAFETY: a version alone, which is all that may be read of it.
            let error = unsafe { Module::start(std::ptr::from_ref(version).cast(), "") }.err();
            let needs = format!("it needs version {version} of the module interface");
            assert!(error.is_some_and(|e| e.starts_with(&needs)));
        }
    }

    #[test]
    fn a_file_that_is_not_there_is_named() {
        let error = Module::load("/nowhere/x.node", "").err();
        assert!(error.is_some_and(|e| e.starts_with("/nowhere/x.node cannot be loaded")));
    }
}
