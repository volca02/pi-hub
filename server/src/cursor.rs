/// Per-runtime contiguous durable cursor logic.
///
/// `last_seq` is the highest sequence the server has durably received **and**
/// which the hub can consider contiguous: any sequence above it that is missing
/// may have been lost, so the cursor must stop below the hole.
///
/// * `last_seq`  – stored cursor (monotonic).
/// * `incoming`  – sequence of the event just durably inserted.
/// * `gap_from`  – stored unresolved gap marker (None = no gap).
/// * `has_history_gap_at` – the inserted event was `history.gap` for `seq`.
#[derive(Debug, Clone, Copy)]
pub struct CursorInputBase {
    pub last_seq: i64,
    pub incoming: i64,
    pub gap_from: Option<i64>,
    pub has_history_gap_at: Option<i64>,
}

#[derive(Debug, Clone)]
pub struct CursorInput<S: StoredSeqs> {
    pub base: CursorInputBase,
    /// Sequences already durably stored for this runtime at or above the cursor.
    pub stored: S,
}

impl<S: StoredSeqs> CursorInput<S> {
    pub fn new(
        last_seq: i64,
        incoming: i64,
        gap_from: Option<i64>,
        has_history_gap_at: Option<i64>,
        stored: S,
    ) -> Self {
        Self {
            base: CursorInputBase {
                last_seq,
                incoming,
                gap_from,
                has_history_gap_at,
            },
            stored,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CursorOutput {
    /// New stored cursor.
    pub last_seq: i64,
    /// New gap marker.
    pub gap_from: Option<i64>,
    /// Cursor advanced relative to input.
    pub advanced: bool,
    /// A *new* gap was detected on this event (send `snapshot.request`).
    pub new_gap: bool,
    /// The event filled the head of a gap (cursor moved past `gap_from`).
    pub gap_resolved: bool,
    /// `incoming` was not contiguous with the cursor.
    pub stale: bool,
}

pub fn ingest<S: StoredSeqs>(i: &CursorInput<S>) -> CursorOutput {
    let b = &i.base;
    let base = b.last_seq;

    // Duplicate or already-covered event.
    if b.incoming <= base {
        return CursorOutput {
            last_seq: base,
            gap_from: b.gap_from,
            advanced: false,
            new_gap: false,
            gap_resolved: false,
            stale: true,
        };
    }

    // Explicit loss marker: never advances the cursor, opens a gap at `seq`.
    if let Some(g) = b.has_history_gap_at {
        let new_gap = b.gap_from.is_none();
        return CursorOutput {
            last_seq: base,
            gap_from: Some(b.gap_from.unwrap_or(g)),
            advanced: false,
            new_gap,
            gap_resolved: false,
            stale: false,
        };
    }

    if b.incoming != base + 1 && !b.gap_from.map(|g| b.incoming == g).unwrap_or(false) {
        // Hole detected at base+1: hold the ack, open/relocate the gap marker.
        let new_gap = b.gap_from.is_none();
        return CursorOutput {
            last_seq: base,
            gap_from: Some(b.gap_from.unwrap_or(base + 1)),
            advanced: false,
            new_gap,
            gap_resolved: false,
            stale: true,
        };
    }

    // Contiguous insert: walk forward over sequences already stored above us.
    let mut cur = b.incoming;
    while i.stored.contains(cur + 1) {
        cur += 1;
    }
    let gap_resolved = b.gap_from.map(|g| cur > g).unwrap_or(false);
    CursorOutput {
        last_seq: cur,
        // A gap can only be closed by the sequences it covers.
        gap_from: if gap_resolved { None } else { b.gap_from },
        advanced: cur > base,
        new_gap: false,
        gap_resolved,
        stale: false,
    }
}

/// Sequences known to be durably stored above `incoming` (out-of-order buffer).
pub trait StoredSeqs {
    fn contains(&self, seq: i64) -> bool;
}

impl StoredSeqs for std::collections::HashSet<i64> {
    fn contains(&self, seq: i64) -> bool {
        std::collections::HashSet::contains(self, &seq)
    }
}

impl StoredSeqs for Vec<i64> {
    fn contains(&self, seq: i64) -> bool {
        self.iter().any(|s| *s == seq)
    }
}

impl StoredSeqs for &Vec<i64> {
    fn contains(&self, seq: i64) -> bool {
        self.iter().any(|s| *s == seq)
    }
}

impl StoredSeqs for &std::collections::HashSet<i64> {
    fn contains(&self, seq: i64) -> bool {
        std::collections::HashSet::contains(*self, &seq)
    }
}

/// Empty stored set (no out-of-order buffer above the cursor).
#[derive(Debug, Clone, Copy, Default)]
pub struct NoneStored;
impl StoredSeqs for NoneStored {
    fn contains(&self, _seq: i64) -> bool {
        false
    }
}

/// `true` when the hub has no usable transcript for a session and should ask
/// the extension for a `history.snapshot`.
pub fn needs_snapshot(event_count: i64, gap_from: Option<i64>) -> bool {
    gap_from.is_some() || event_count == 0
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    fn inp(last: i64, incoming: i64, gap: Option<i64>, stored: &[i64]) -> CursorInput<Vec<i64>> {
        CursorInput::new(last, incoming, gap, None, stored.to_vec())
    }

    #[test]
    fn advances_contiguously() {
        let o = ingest(&inp(0, 1, None, &[]));
        assert_eq!((o.last_seq, o.advanced, o.gap_from), (1, true, None));
        let o = ingest(&inp(1, 2, None, &[]));
        assert_eq!((o.last_seq, o.advanced), (2, true));
    }

    #[test]
    fn duplicate_is_stale_and_idempotent() {
        let o = ingest(&inp(5, 5, None, &[5]));
        assert_eq!((o.last_seq, o.advanced, o.stale), (5, false, true));
        let o = ingest(&inp(5, 3, None, &[3]));
        assert_eq!((o.last_seq, o.stale), (5, true));
    }

    #[test]
    fn gap_detected_on_hole() {
        let o = ingest(&inp(5, 7, None, &[]));
        assert_eq!((o.last_seq, o.gap_from, o.new_gap, o.advanced), (5, Some(6), true, false));
        // A second hole must not move an open gap marker.
        let o = ingest(&inp(5, 9, Some(6), &[]));
        assert_eq!((o.last_seq, o.gap_from, o.new_gap), (5, Some(6), false));
    }

    #[test]
    fn gap_repaired_by_fill_then_walk_forward() {
        // seq 6 arrived (replayed out of order): stored above cursor is 6,7.
        let o = ingest(&inp(5, 6, Some(6), &[7]));
        assert_eq!((o.last_seq, o.gap_from, o.gap_resolved, o.advanced), (7, None, true, true));
    }

    #[test]
    fn out_of_order_above_cursor_opens_gap() {
        let o = ingest(&inp(0, 3, None, &[3]));
        assert_eq!((o.last_seq, o.gap_from, o.new_gap), (0, Some(1), true));
    }

    #[test]
    fn history_gap_marker_holds_cursor() {
        let i = CursorInput::new(4, 5, None, Some(5), NoneStored);
        let o = ingest(&i);
        assert_eq!((o.last_seq, o.gap_from, o.new_gap), (4, Some(5), true));
        // A later explicit marker does not open a second gap.
        let i2 = CursorInput::new(4, 6, Some(5), Some(6), NoneStored);
        let o2 = ingest(&i2);
        assert_eq!((o2.last_seq, o2.gap_from, o2.new_gap), (4, Some(5), false));
    }

    #[test]
    fn explicit_history_gap_at_cursor_position_holds() {
        let i = CursorInput::new(4, 5, None, Some(5), HashSet::<i64>::new());
        let o = ingest(&i);
        assert_eq!(o.last_seq, 4);
    }

    #[test]
    fn snapshot_clears_gap() {
        assert!(needs_snapshot(0, Some(11)));
        assert!(!needs_snapshot(12, None));
        assert!(needs_snapshot(12, Some(3)));
    }
}

