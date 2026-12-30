//! Limits the number of note requests that run at the same time. Other requests wait for their turn.

use std::collections::{HashSet, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard};

use super::note_scan_contract::contract;

type Key = (String, String);

#[derive(Default)]
struct State {
    next_ticket: u64,
    active: HashSet<Key>,
    waiting: VecDeque<(u64, Key)>,
}

/// Runs one request for each site and drive. Waiting requests start in the order of their arrival.
#[derive(Clone)]
pub(super) struct NoteScanAdmission {
    maximum: usize,
    state: Arc<Mutex<State>>,
}

impl Default for NoteScanAdmission {
    fn default() -> Self {
        Self::with_maximum(contract().limits.concurrent_requests)
    }
}

impl NoteScanAdmission {
    pub(super) fn with_maximum(maximum: usize) -> Self {
        Self {
            maximum,
            state: Arc::default(),
        }
    }

    pub(super) fn enter(&self, origin: &str, drive: &str) -> NoteScanTicket {
        let mut state = self.lock();
        let ticket = state.next_ticket;
        state.next_ticket += 1;
        state.waiting.push_back((ticket, (origin.to_owned(), drive.to_owned())));
        NoteScanTicket {
            admission: self.clone(),
            ticket,
        }
    }

    /// The state has no steps that can fail in the middle, so it is still correct after a panic in another thread.
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|error| error.into_inner())
    }
}

/// A place in the queue. Dropping it leaves the queue.
pub(super) struct NoteScanTicket {
    admission: NoteScanAdmission,
    ticket: u64,
}

impl NoteScanTicket {
    /// Returns the lease for the request, or `None` if the request must wait.
    pub(super) fn try_start(&self) -> Option<NoteScanLease> {
        let mut state = self.admission.lock();
        let position = state.waiting.iter().position(|(ticket, _)| *ticket == self.ticket)?;
        let key = state.waiting[position].1.clone();
        let earlier: HashSet<_> = state.waiting.iter().take(position).map(|(_, key)| key).collect();
        let ready = earlier.iter().filter(|key| !state.active.contains(**key)).count();
        if state.active.contains(&key) || earlier.contains(&key) || state.active.len() + ready >= self.admission.maximum {
            return None;
        }
        state.waiting.remove(position);
        state.active.insert(key.clone());
        Some(NoteScanLease {
            admission: self.admission.clone(),
            key,
        })
    }
}

impl Drop for NoteScanTicket {
    fn drop(&mut self) {
        self.admission.lock().waiting.retain(|(ticket, _)| *ticket != self.ticket);
    }
}

/// The worker keeps this lease until it finished.
pub(super) struct NoteScanLease {
    admission: NoteScanAdmission,
    key: Key,
}

impl Drop for NoteScanLease {
    fn drop(&mut self) {
        self.admission.lock().active.remove(&self.key);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_the_order_and_the_limits() {
        let admission = NoteScanAdmission::with_maximum(2);
        let first = admission.enter("site", "a");
        let same_drive = admission.enter("site", "a");
        let second = admission.enter("site", "b");
        let third = admission.enter("site", "c");
        let first_lease = first.try_start().unwrap();
        assert!(same_drive.try_start().is_none());
        let _second_lease = second.try_start().unwrap();
        assert!(third.try_start().is_none());
        drop(first_lease);
        // The earlier request can start now, so the later one must not take its place.
        assert!(third.try_start().is_none());
        drop(same_drive);
        assert!(third.try_start().is_some());
    }
}
