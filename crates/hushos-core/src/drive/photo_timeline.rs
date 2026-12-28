//! The photos of several indexes in one order, and how many each month has (rules 7 and 8 of
//! `fixtures/photo-index-cases.md`): one pass over what is held, so a jump to any year reads nothing more.
//! The web's twin is `timelineOf` in `packages/crypto/src/drive/photo-index.ts`.

use std::sync::Arc;

use crate::drive::photo_index::{id_text, Entry, PhotoIndex, SHOWN, YOURS};
use crate::primitives::canonical::uuid;

const MINUTE: i64 = 60_000;
const DAY: i64 = 86_400_000;

/// An index whose photos are drawn.
#[derive(Debug, Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct PhotoSpace {
    pub index: Arc<PhotoIndex>,
    /// Only what this account put there, and not into an album: a family's photos among one's own.
    pub own_only: bool,
}

/// How far this phone's clock is from UTC, from a moment on.
#[derive(Debug, Clone, Copy)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct PhotoZone {
    /// In milliseconds since 1970; `None` for as long ago as there is.
    pub from: Option<i64>,
    /// Minutes east.
    pub offset_minutes: i32,
}

/// A month that has photos, as they stand in the order.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct PhotoMonth {
    pub year: i32,
    /// 1 to 12.
    pub month: u8,
    /// Where its photos begin.
    pub first: u32,
    pub count: u32,
}

/// A photo as it is drawn. The index is only a copy of what the tree said, so nothing is done with a photo
/// before the tree still has it with this version.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct Photo {
    /// Which of the spaces it is in.
    pub space: u32,
    pub id: String,
    pub version_id: String,
    pub video: bool,
    /// A video's, where that is known.
    pub length_ms: Option<u32>,
    pub thumbnail: bool,
    /// What the clock said when it was taken, in milliseconds as if that were UTC: where it stands.
    pub clock: i64,
    /// Whether the file says so itself; else that is when it was last changed.
    pub dated: bool,
}

struct Placed {
    clock: i64,
    space: u32,
    slot: u32,
}

/// The photos of a page, newest first, as they were when it was asked for: what the indexes learn
/// afterwards is in the next one.
#[cfg_attr(feature = "uniffi", derive(uniffi::Object))]
pub struct PhotoTimeline {
    tables: Vec<Arc<Vec<Entry>>>,
    order: Vec<Placed>,
    months: Vec<PhotoMonth>,
}

impl std::fmt::Debug for PhotoTimeline {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PhotoTimeline").field("count", &self.order.len()).finish_non_exhaustive()
    }
}

/* The year and the month of a day, counted from 1 January 1970, in years that begin in March. */
fn month_of(day: i64) -> (i32, u8) {
    let day = day + 719_468;
    let era = day.div_euclid(146_097);
    let of_era = day.rem_euclid(146_097);
    let year = (of_era - of_era / 1460 + of_era / 36_524 - of_era / 146_096) / 365;
    let month = (5 * (of_era - (365 * year + year / 4 - year / 100)) + 2) / 153;
    let month = if month < 10 { month + 3 } else { month - 9 };
    ((year + era * 400 + i64::from(month <= 2)) as i32, month as u8)
}

/// The photos of `spaces` in order. A photo stands at what the camera's clock said where it was taken; at
/// what this phone's clock said then, where only the moment itself is known. `zone`: this phone's, by the
/// moments its clock was changed. Before the first of them it is the part without one's, or UTC.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn photo_timeline(spaces: Vec<PhotoSpace>, zone: Vec<PhotoZone>) -> Arc<PhotoTimeline> {
    let ahead = |part: &PhotoZone| i64::from(part.offset_minutes) * MINUTE;
    let first = zone.iter().find(|part| part.from.is_none()).map_or(0, ahead);
    let mut changes: Vec<(i64, i64)> =
        zone.iter().filter_map(|part| Some((part.from?, ahead(part)))).collect();
    changes.sort_by_key(|(from, _)| *from);
    let offset = |at: i64| {
        let passed = changes.partition_point(|(from, _)| *from <= at);
        changes[..passed].last().map_or(first, |(_, ahead)| *ahead)
    };
    let tables: Vec<Arc<Vec<Entry>>> = spaces.iter().map(|space| space.index.shown_now()).collect();
    let mut order = Vec::new();
    for (at, (table, space)) in tables.iter().zip(&spaces).enumerate() {
        let wanted = if space.own_only { SHOWN | YOURS } else { SHOWN };
        for (slot, entry) in table.iter().enumerate() {
            if entry.marks() & wanted == wanted {
                let time = entry.time();
                let clock = if entry.is_local() { time } else { time.saturating_add(offset(time)) };
                order.push(Placed { clock, space: at as u32, slot: slot as u32 });
            }
        }
    }
    // By id where two are of one moment (a burst), so that every device has them in one order.
    let id = |placed: &Placed| tables[placed.space as usize][placed.slot as usize].id();
    order.sort_unstable_by(|a, b| b.clock.cmp(&a.clock).then_with(|| id(a).cmp(&id(b))));
    let mut months: Vec<PhotoMonth> = Vec::new();
    for (first, placed) in order.iter().enumerate() {
        let (year, month) = month_of(placed.clock.div_euclid(DAY));
        match months.last_mut() {
            Some(last) if (last.year, last.month) == (year, month) => last.count += 1,
            _ => months.push(PhotoMonth { year, month, first: first as u32, count: 1 }),
        }
    }
    Arc::new(PhotoTimeline { tables, order, months })
}

impl PhotoTimeline {
    fn entry(&self, placed: &Placed) -> &Entry {
        &self.tables[placed.space as usize][placed.slot as usize]
    }
    /* As many as there are from `first` on. */
    fn some(&self, first: u32, count: u32) -> &[Placed] {
        let first = self.order.len().min(first as usize);
        let end = self.order.len().min(first.saturating_add(count as usize));
        &self.order[first..end]
    }
}

#[cfg_attr(feature = "uniffi", uniffi::export)]
impl PhotoTimeline {
    pub fn count(&self) -> u32 {
        self.order.len() as u32
    }

    /// The months that have photos, newest first.
    pub fn months(&self) -> Vec<PhotoMonth> {
        self.months.clone()
    }

    /// The photos to draw, from `first` on; fewer than `count` at the end.
    pub fn photos(&self, first: u32, count: u32) -> Vec<Photo> {
        self.some(first, count)
            .iter()
            .map(|placed| {
                let entry = self.entry(placed);
                Photo {
                    space: placed.space,
                    id: id_text(&entry.id()),
                    version_id: id_text(&entry.version()),
                    video: entry.is_video(),
                    length_ms: entry.length_ms(),
                    thumbnail: entry.has_thumbnail(),
                    clock: placed.clock,
                    dated: entry.is_dated(),
                }
            })
            .collect()
    }

    /// Their ids alone, for a selection.
    pub fn ids(&self, first: u32, count: u32) -> Vec<String> {
        self.some(first, count).iter().map(|placed| id_text(&self.entry(placed).id())).collect()
    }

    /// Where a photo stands in the order; `None` for one that isn't in it.
    pub fn index_of(&self, id: String) -> Option<u32> {
        let id = id.to_ascii_lowercase();
        let hex = uuid(&id, "file id").ok()?.replace('-', "");
        let id = u128::from_str_radix(&hex, 16).ok()?.to_be_bytes();
        self.order.iter().position(|placed| self.entry(placed).id() == id).map(|at| at as u32)
    }
}
