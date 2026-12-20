//! Shared Tokio runtime for all NAPI crates.
//!
//! All Ream NAPI bindings share a single Tokio multi-thread runtime
//! instead of each creating their own. This reduces thread overhead
//! and enables cross-crate async coordination.
//!
//! @implements PERF-3

use std::sync::OnceLock;
use tokio::runtime::Runtime;

static SHARED_RUNTIME: OnceLock<Runtime> = OnceLock::new();

/// Get or create the shared Tokio runtime.
///
/// One worker thread by default: the JavaScript thread is the bottleneck of
/// a Ream process, and extra workers only compete with it for the same cores
/// (measured, story 78-09). `REAM_WORKER_THREADS` holds a positive integer
/// that raises the count.
/// Thread-safe: OnceLock ensures single initialization.
pub fn shared_runtime() -> &'static Runtime {
    SHARED_RUNTIME.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(worker_threads(
                std::env::var(WORKER_THREADS_ENV).ok().as_deref(),
            ))
            .enable_all()
            .thread_name("ream-worker")
            .build()
            .expect("Failed to create shared Tokio runtime")
    })
}

/// Environment variable that overrides the number of runtime workers.
pub const WORKER_THREADS_ENV: &str = "REAM_WORKER_THREADS";

/// Worker count when `REAM_WORKER_THREADS` is unset or invalid.
const DEFAULT_WORKER_THREADS: usize = 1;

fn worker_threads(requested: Option<&str>) -> usize {
    requested
        .and_then(|value| value.trim().parse::<usize>().ok())
        .filter(|count| *count > 0)
        .unwrap_or(DEFAULT_WORKER_THREADS)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_shared_runtime_returns_same_instance() {
        let rt1 = shared_runtime();
        let rt2 = shared_runtime();
        // Same pointer — OnceLock guarantees single init
        assert!(std::ptr::eq(rt1, rt2));
    }

    #[test]
    fn test_worker_threads_defaults_to_one() {
        assert_eq!(DEFAULT_WORKER_THREADS, 1);
        assert_eq!(worker_threads(None), 1);
    }

    #[test]
    fn test_worker_threads_honours_a_positive_override() {
        assert_eq!(worker_threads(Some("1")), 1);
        assert_eq!(worker_threads(Some(" 3 ")), 3);
    }

    #[test]
    fn test_worker_threads_ignores_an_invalid_override() {
        for bad in ["0", "-1", "two", ""] {
            assert_eq!(worker_threads(Some(bad)), DEFAULT_WORKER_THREADS);
        }
        assert_eq!(worker_threads(None), DEFAULT_WORKER_THREADS);
    }

    #[test]
    fn test_shared_runtime_can_spawn() {
        let rt = shared_runtime();
        let result = rt.block_on(async { 42 });
        assert_eq!(result, 42);
    }
}
