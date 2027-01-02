//! Groups: the group core, area ledgers and grants, joins, roster calls, rotations and successions.

pub(crate) mod area_batch;
pub(crate) mod area_ledger;
pub(crate) mod area_open;
pub(crate) mod device_ledger;
pub(crate) mod device_people;
pub(crate) mod family_shares;
#[cfg(test)]
mod family_v3_cases_tests;
#[cfg(test)]
mod family_v3_tests;
pub(crate) mod group_trust;
pub(crate) mod group_verdicts;
// `groups::groups` on purpose: the group is named after the module it grew from.
#[allow(clippy::module_inception)]
pub(crate) mod groups;
pub(crate) mod invitation;
pub(crate) mod join;
pub(crate) mod kept_records;
pub(crate) mod ledger_settings;
pub(crate) mod outbox_upgrade;
pub(crate) mod policies;
pub(crate) mod replaced_look;
pub(crate) mod roster_calls;
pub(crate) mod rotation_records;
#[cfg(test)]
mod stand_in_cases_tests;
pub(crate) mod stored_family;
pub(crate) mod succession_path;
#[cfg(test)]
mod version_two_family_cases_tests;
