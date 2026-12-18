//! Lightweight per-provider circuit breaker (`providers::circuit_breaker`).
//!
//! Opens for `OPEN_DURATION` (`15s`) after `FAILURE_THRESHOLD` (`3`) consecutive
//! transport, timeout, or 5xx upstream failures so requests fail fast instead of
//! stacking 15-second timeouts during an upstream outage. Once `OPEN_DURATION`
//! elapses, one half-open probe is permitted to test recovery.
//!
//! Callers acquire an RAII [`CircuitBreakerPermit`] via [`ProviderCircuitBreaker::try_acquire`].
//! If a half-open probe future is cancelled or dropped before settling, the permit's
//! `Drop` implementation clears `half_open_probe_in_flight` so the breaker can never
//! wedge open permanently.

use std::sync::Mutex;
use std::time::{Duration, Instant};

const FAILURE_THRESHOLD: u32 = 3;
const OPEN_DURATION: Duration = Duration::from_secs(15);

#[derive(Debug, Default)]
struct State {
    consecutive_failures: u32,
    opened_until: Option<Instant>,
    half_open_probe_in_flight: bool,
}

#[derive(Debug)]
pub struct ProviderCircuitBreaker {
    state: Mutex<State>,
    open_duration: Duration,
}

impl Default for ProviderCircuitBreaker {
    fn default() -> Self {
        Self::new()
    }
}

/// RAII permit returned by [`ProviderCircuitBreaker::try_acquire`].
///
/// Releases a half-open probe slot automatically on drop if the owning async
/// request is cancelled before calling [`Self::record_success`] or [`Self::record_failure`].
#[derive(Debug)]
pub struct CircuitBreakerPermit<'a> {
    breaker: &'a ProviderCircuitBreaker,
    is_half_open_probe: bool,
    settled: bool,
}

impl CircuitBreakerPermit<'_> {
    /// Marks the upstream request as successful and closes the breaker.
    pub fn record_success(mut self) {
        self.settled = true;
        self.breaker.record_success();
    }

    /// Marks the upstream request as a transport/timeout/5xx failure.
    pub fn record_failure(mut self) {
        self.settled = true;
        self.breaker.record_failure();
    }
}

impl Drop for CircuitBreakerPermit<'_> {
    fn drop(&mut self) {
        if self.is_half_open_probe && !self.settled {
            if let Ok(mut guard) = self.breaker.state.lock() {
                guard.half_open_probe_in_flight = false;
            }
        }
    }
}

impl ProviderCircuitBreaker {
    #[must_use]
    pub fn new() -> Self {
        Self::with_open_duration(OPEN_DURATION)
    }

    #[must_use]
    pub fn with_open_duration(open_duration: Duration) -> Self {
        Self {
            state: Mutex::new(State::default()),
            open_duration,
        }
    }

    /// Attempts to acquire an RAII permit for an upstream request, returning `None`
    /// when the circuit is currently open or another half-open probe is already running.
    #[must_use]
    pub fn try_acquire(&self) -> Option<CircuitBreakerPermit<'_>> {
        let Ok(mut guard) = self.state.lock() else {
            return Some(CircuitBreakerPermit {
                breaker: self,
                is_half_open_probe: false,
                settled: false,
            });
        };
        let Some(until) = guard.opened_until else {
            return Some(CircuitBreakerPermit {
                breaker: self,
                is_half_open_probe: false,
                settled: false,
            });
        };
        if Instant::now() < until {
            return None;
        }
        if guard.half_open_probe_in_flight {
            return None;
        }
        guard.half_open_probe_in_flight = true;
        Some(CircuitBreakerPermit {
            breaker: self,
            is_half_open_probe: true,
            settled: false,
        })
    }

    /// Resets an open or half-open circuit breaker so an explicit manual scan or
    /// health probe can immediately test a recovered provider.
    pub fn reset(&self) {
        self.record_success();
    }

    /// Resets the breaker to closed after any valid HTTP response (including 4xx client errors).
    pub fn record_success(&self) {
        if let Ok(mut guard) = self.state.lock() {
            guard.consecutive_failures = 0;
            guard.opened_until = None;
            guard.half_open_probe_in_flight = false;
        }
    }

    /// Records a transport, timeout, or 5xx failure; opens the breaker once the threshold is reached.
    pub fn record_failure(&self) {
        if let Ok(mut guard) = self.state.lock() {
            guard.half_open_probe_in_flight = false;
            guard.consecutive_failures = guard.consecutive_failures.saturating_add(1);
            if guard.consecutive_failures >= FAILURE_THRESHOLD {
                guard.opened_until = Some(Instant::now() + self.open_duration);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dropped_half_open_probe_releases_slot_and_allows_recovery() {
        let breaker = ProviderCircuitBreaker::with_open_duration(Duration::from_millis(15));
        for _ in 0..FAILURE_THRESHOLD {
            let permit = breaker.try_acquire().expect("closed breaker allows request");
            permit.record_failure();
        }
        assert!(breaker.try_acquire().is_none(), "breaker must open after threshold failures");

        std::thread::sleep(Duration::from_millis(25));

        // Simulate a half-open probe whose future is cancelled/dropped before settling.
        let cancelled_probe = breaker.try_acquire().expect("half-open probe should be admitted");
        assert!(
            breaker.try_acquire().is_none(),
            "concurrent second probe must be blocked while first probe is in flight"
        );
        drop(cancelled_probe);

        // Dropping the unsettled permit must clear half_open_probe_in_flight instead of wedging open.
        let recovery_probe = breaker
            .try_acquire()
            .expect("cancelled half-open probe must release slot for retry");
        recovery_probe.record_success();

        // Breaker is closed again and admits concurrent traffic freely.
        let p1 = breaker.try_acquire().expect("closed breaker admits p1");
        let p2 = breaker.try_acquire().expect("closed breaker admits p2");
        p1.record_success();
        p2.record_success();
    }

    #[test]
    fn failed_half_open_probe_reopens_circuit() {
        let breaker = ProviderCircuitBreaker::with_open_duration(Duration::from_millis(20));
        for _ in 0..FAILURE_THRESHOLD {
            breaker.try_acquire().unwrap().record_failure();
        }
        std::thread::sleep(Duration::from_millis(30));

        let probe = breaker.try_acquire().expect("half-open probe admitted");
        probe.record_failure();
        assert!(
            breaker.try_acquire().is_none(),
            "failed half-open probe must reopen circuit for another open_duration"
        );
    }

    #[test]
    fn reset_clears_open_circuit_for_immediate_probe() {
        let breaker = ProviderCircuitBreaker::with_open_duration(Duration::from_secs(60));
        for _ in 0..FAILURE_THRESHOLD {
            breaker.try_acquire().expect("permit").record_failure();
        }
        assert!(breaker.try_acquire().is_none(), "circuit must be open");
        breaker.reset();
        let permit = breaker
            .try_acquire()
            .expect("manual reset must allow immediate recovery probe");
        permit.record_success();
    }
}
