//! Group policies (docs/family-sharing-design.md 1), the twin of
//! `packages/crypto/src/groups/policies.ts`: settings a group keeps in its
//! signed member list, from roster format 3 on, as `policies =
//! [[name,value],...]` sorted by name, each name once. Every client checks
//! them along the chain, so the server can neither set one nor widen it.
//!
//! [`GROUP_POLICIES`] is the one registry: the web's crypto, the server
//! (which reads the web's) and this core hold the same entries, pinned by
//! `fixtures/group-policies.json`. A name defines, once and for good: the
//! group kinds that may carry it, its values (or that it names a member), its
//! default when absent (every policy of a format 1 or 2 roster), the role that
//! changes it, and what the server enforces of it.
//!
//! A name this core does not know is carried as it stands: the roster still
//! verifies, and a roster this core builds keeps it unchanged. It refuses to
//! change any policy while one is unknown ([`UNKNOWN_POLICY`]): the entry may
//! govern something the newer client that wrote it reads the others by.

use crate::groups::groups::{GroupKind, GroupRole, MemberStatus, Roster, RosterMember};
use crate::primitives::canonical::uuid;
use crate::primitives::error::{input, CoreResult};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap};

/// One policy a roster lists, as its statement carries it: known or not.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct RosterPolicy {
    pub name: String,
    pub value: String,
}

/// Who may share from a family's folders with people outside the family and
/// by link (the `sharing` policy): nobody, the family's managers (`members`),
/// or every member. `Off` when the member list sets nothing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum SharingPolicy {
    Off,
    Managers,
    Everyone,
}

impl SharingPolicy {
    fn parse(value: &str) -> SharingPolicy {
        match value {
            "managers" => SharingPolicy::Managers,
            "everyone" => SharingPolicy::Everyone,
            _ => SharingPolicy::Off,
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            SharingPolicy::Off => "off",
            SharingPolicy::Managers => "managers",
            SharingPolicy::Everyone => "everyone",
        }
    }
}

/// A group's policies as its member list sets them (the web's `GroupView`
/// `policies` and `unknownPolicies`): every registered one at its value or
/// default, and whether the list carries a policy this core does not know,
/// which it then refuses to change.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct GroupPolicies {
    pub sharing: SharingPolicy,
    pub unknown_policies: bool,
    /// The account id of the member who may take over once nobody manages the
    /// family any more (docs/groups-design.md 3.7); none when nobody is named.
    #[cfg_attr(feature = "uniffi", uniffi(default = None))]
    pub stand_in: Option<String>,
}

/* What a policy may say: one of its values, or `none` or the account id of one member (a lowercase uuid). */
pub(crate) enum PolicyValues {
    OneOf(&'static [&'static str]),
    Member,
}

/* One registry entry: as `PolicyDefinition` in policies.ts. */
pub(crate) struct PolicyDefinition {
    pub(crate) name: &'static str,
    pub(crate) kinds: &'static [GroupKind],
    pub(crate) values: PolicyValues,
    pub(crate) default: &'static str,
    /* The role a roster's signer holds, on the roster before, to change it. */
    pub(crate) changed_by: GroupRole,
    /* What the server enforces of it, by route; empty when it can enforce nothing. */
    pub(crate) server: &'static [&'static str],
}

/// The registry, as `GROUP_POLICIES` in policies.ts and
/// `fixtures/group-policies.json`.
pub(crate) const GROUP_POLICIES: &[PolicyDefinition] = &[
    // Who may share from a family's folders with people outside the family and by link:
    // nobody, the family's managers (`members`), or every member.
    PolicyDefinition {
        name: "sharing",
        kinds: &[GroupKind::Family],
        values: PolicyValues::OneOf(&["off", "managers", "everyone"]),
        default: "off",
        changed_by: GroupRole::Members,
        server: &["drive.share", "drive.link", "groups.roster"],
    },
    // The member who may take over a family nobody manages any more (docs/groups-design.md 3.7):
    // active and without `members` on every list that names them (check_stand_in).
    PolicyDefinition {
        name: STAND_IN,
        kinds: &[GroupKind::Family],
        values: PolicyValues::Member,
        default: NOBODY,
        changed_by: GroupRole::Members,
        server: &[],
    },
];
const STAND_IN: &str = "standIn";
const NOBODY: &str = "none";

/// The most policies one roster may list.
pub const MAX_ROSTER_POLICIES: usize = 64;
/// A policy change while the member list carries a policy this core does not know, or one naming such a policy.
pub const UNKNOWN_POLICY: &str = "Update HushOS to change these settings.";
const BAD_POLICY: &str = "Invalid group policy.";
const NOT_ALLOWED: &str = "This setting can’t be changed by the person who signed this member list.";
/* A list that names as its stand-in somebody who isn't an active member, or who manages the group. */
pub(crate) const NOT_A_STAND_IN: &str = "The stand-in has to be a member who doesn’t manage the family.";

pub(crate) fn known_policy(name: &str) -> Option<&'static PolicyDefinition> {
    GROUP_POLICIES.iter().find(|definition| definition.name == name)
}

/* `^[a-z][a-zA-Z0-9]{0,31}$`, as policies.ts's NAME. */
fn grammatical_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    (1..=32).contains(&bytes.len())
        && bytes[0].is_ascii_lowercase()
        && bytes[1..].iter().all(|c| c.is_ascii_alphanumeric())
}

/* Printable ASCII without `"` or `\`, 1 to 1024 characters: the statement grammar's strings, as VALUE. */
fn grammatical_value(value: &str) -> bool {
    (1..=1024).contains(&value.len())
        && value.bytes().all(|c| (0x20..=0x7e).contains(&c) && c != b'"' && c != b'\\')
}

fn allows(definition: &PolicyDefinition, value: &str) -> bool {
    match definition.values {
        PolicyValues::OneOf(values) => values.contains(&value),
        PolicyValues::Member => value == NOBODY || uuid(value, "user id").is_ok(),
    }
}

/*
 * A roster's policy list as its statement carries it: sorted by name, each
 * once, at most MAX_ROSTER_POLICIES, every name and value in the grammar, and
 * every known policy one its group's kind may carry, at a value it allows. An
 * unknown name passes with any value the grammar allows.
 */
pub(crate) fn policy_parts(policies: &[RosterPolicy], kind: GroupKind) -> CoreResult<Value> {
    if policies.len() > MAX_ROSTER_POLICIES {
        return Err(input(BAD_POLICY));
    }
    let mut rows = Vec::with_capacity(policies.len());
    for policy in policies {
        if !grammatical_name(&policy.name) || !grammatical_value(&policy.value) {
            return Err(input(BAD_POLICY));
        }
        if let Some(definition) = known_policy(&policy.name) {
            if !definition.kinds.contains(&kind) || !allows(definition, &policy.value) {
                return Err(input(BAD_POLICY));
            }
        }
        rows.push(json!([policy.name, policy.value]));
    }
    if !policies.windows(2).all(|pair| pair[0].name.as_bytes() < pair[1].name.as_bytes()) {
        return Err(input(BAD_POLICY));
    }
    Ok(Value::Array(rows))
}

/* A known policy's value on `roster`: as listed, else the registry's default (every format 1 or 2 roster). */
pub(crate) fn policy_of<'a>(roster: &'a Roster, definition: &'static PolicyDefinition) -> &'a str {
    roster
        .policies
        .iter()
        .find(|policy| policy.name == definition.name)
        .map_or(definition.default, |policy| policy.value.as_str())
}

fn sharing_definition() -> &'static PolicyDefinition {
    known_policy("sharing").expect("the registry holds sharing")
}

pub(crate) fn sharing_of(roster: &Roster) -> SharingPolicy {
    SharingPolicy::parse(policy_of(roster, sharing_definition()))
}

/* The account id a policy list names as the stand-in, or none for nobody. */
fn named_in(policies: &[RosterPolicy]) -> Option<&str> {
    let named = policies.iter().find(|policy| policy.name == STAND_IN)?.value.as_str();
    (named != NOBODY).then_some(named)
}

/* The account id of the stand-in `roster` names, or none for nobody. */
pub(crate) fn stand_in_of(roster: &Roster) -> Option<&str> {
    named_in(&roster.policies)
}

/* Whether the person `user_id` may be named the stand-in on a list with `members`. */
fn may_stand_in(members: &[RosterMember], user_id: &str) -> bool {
    members.iter().find(|entry| entry.user_id == user_id).is_some_and(|entry| {
        entry.status == MemberStatus::Active && !entry.roles.contains(&GroupRole::Members)
    })
}

/*
 * The rule every list that names a stand-in keeps: they are active on that same list and don't
 * hold `members`. So a list that takes them off, or lets them manage, names nobody, and somebody
 * let in again later isn't the stand-in unasked.
 */
pub(crate) fn check_stand_in(roster: &Roster) -> CoreResult<()> {
    match stand_in_of(roster) {
        Some(named) if !may_stand_in(&roster.members, named) => Err(input(NOT_A_STAND_IN)),
        _ => Ok(()),
    }
}

/*
 * The one list a stand-in may sign (docs/groups-design.md 3.7): `last` as it stands, one version on
 * and under the key they bring, with `members` on their own entry beside the roles it had, the name
 * cleared, and no folder's row. Their entry's keys are the ones `signed` gives them, a claim like
 * any entry's. The caller compares the bytes, so nothing else can differ.
 */
pub(crate) fn takeover_roster(
    last: &Roster,
    last_digest: &str,
    group_key_version: u64,
    signed: &Roster,
) -> Roster {
    let version = last.roster_version + 1;
    let mut next = Roster {
        roster_version: version,
        previous_roster_digest: last_digest.into(),
        group_key_version,
        signer_user_id: signed.signer_user_id.clone(),
        areas: vec![],
        policies: without_lost_stand_in(last.policies.clone(), &last.members, true),
        ..last.clone()
    };
    for entry in next.members.iter_mut().filter(|entry| entry.user_id == signed.signer_user_id) {
        if let Some(theirs) = signed.entry(&entry.user_id) {
            entry.key_version = theirs.key_version;
            entry.encryption_public_key = theirs.encryption_public_key.clone();
            entry.signing_public_key = theirs.signing_public_key.clone();
            entry.ml_dsa_public_key_digest = theirs.ml_dsa_public_key_digest.clone();
            entry.kem_public_key_digest = theirs.kem_public_key_digest.clone();
        }
        if !entry.roles.contains(&GroupRole::Members) {
            entry.roles.push(GroupRole::Members);
            entry.roles.sort();
        }
        entry.since_version = version;
    }
    next
}

/* Whether `roster` lists a policy this core does not know. */
pub(crate) fn has_unknown_policies(roster: &Roster) -> bool {
    roster.policies.iter().any(|policy| known_policy(&policy.name).is_none())
}

pub(crate) fn policies_of(roster: &Roster) -> GroupPolicies {
    GroupPolicies {
        sharing: sharing_of(roster),
        unknown_policies: has_unknown_policies(roster),
        stand_in: stand_in_of(roster).map(str::to_string),
    }
}

/*
 * The names whose value differs between two policy lists, an absent entry
 * read as its default for a known name and as no value for an unknown one.
 * Sorted.
 */
pub(crate) fn changed_policies(before: &[RosterPolicy], after: &[RosterPolicy]) -> Vec<String> {
    let value = |list: &[RosterPolicy], name: &str| -> Option<String> {
        if let Some(listed) = list.iter().find(|policy| policy.name == name) {
            return Some(listed.value.clone());
        }
        known_policy(name).map(|definition| definition.default.to_string())
    };
    let names: BTreeSet<&str> = before.iter().chain(after).map(|policy| policy.name.as_str()).collect();
    names.into_iter().filter(|name| value(before, name) != value(after, name)).map(str::to_string).collect()
}

/*
 * The chain's rule for a roster's policies: each one that changed from the
 * roster before is changed by a signer active on that roster with the role
 * the registry names. An unknown name's change is the newer client's to
 * judge; every roster's signer holds `members` already.
 */
pub(crate) fn check_policy_change(previous: Option<&Roster>, next: &Roster) -> CoreResult<()> {
    let Some(previous) = previous else { return Ok(()) };
    let signer = previous.entry(&next.signer_user_id);
    for name in changed_policies(&previous.policies, &next.policies) {
        let Some(definition) = known_policy(&name) else { continue };
        if !signer.is_some_and(|entry| {
            entry.status == MemberStatus::Active && entry.roles.contains(&definition.changed_by)
        }) {
            return Err(input(NOT_ALLOWED));
        }
    }
    Ok(())
}

/*
 * The policy list a signer's next roster carries: the chain's own, unchanged,
 * when nothing is asked; otherwise `changes` over it, refused when the chain
 * lists a policy this core does not know or a change names one. Sorted by
 * name.
 */
pub(crate) fn next_policies(
    current: &[RosterPolicy],
    changes: Option<&HashMap<String, String>>,
) -> CoreResult<Vec<RosterPolicy>> {
    let Some(changes) = changes.filter(|changes| !changes.is_empty()) else {
        return Ok(current.to_vec());
    };
    if current.iter().any(|policy| known_policy(&policy.name).is_none()) {
        return Err(input(UNKNOWN_POLICY));
    }
    let mut next: BTreeMap<String, String> =
        current.iter().map(|policy| (policy.name.clone(), policy.value.clone())).collect();
    for (name, value) in changes {
        if known_policy(name).is_none() {
            return Err(input(UNKNOWN_POLICY));
        }
        next.insert(name.clone(), value.clone());
    }
    // A BTreeMap orders by bytes, as the web's sort compares these ASCII names.
    Ok(next.into_iter().map(|(name, value)| RosterPolicy { name, value }).collect())
}

/*
 * `policies`, a next roster's, with `none` where they name a stand-in its `members` no longer allow
 * (check_stand_in), or one the caller says to `drop`. Not a change anybody asks for: it is done
 * beside a policy this core does not know too, since a removal never waits for an update.
 */
pub(crate) fn without_lost_stand_in(
    mut policies: Vec<RosterPolicy>,
    members: &[RosterMember],
    drop: bool,
) -> Vec<RosterPolicy> {
    if named_in(&policies).is_some_and(|named| drop || !may_stand_in(members, named)) {
        for policy in policies.iter_mut().filter(|policy| policy.name == STAND_IN) {
            policy.value = NOBODY.into();
        }
    }
    policies
}

/*
 * Whether `entry` may share from the group's folders under `roster`'s sharing
 * policy, by their roles there. `active` asks that they are active too: a new
 * share, and a record judged at the roster it names. Without it a former
 * member is judged by the roles their entry kept, as a key change and the
 * server judge shares made before (decision 3: a share outlives the sharer,
 * unless the setting no longer allows what they were).
 */
pub(crate) fn may_share_policy(roster: &Roster, entry: Option<&RosterMember>, active: bool) -> bool {
    let Some(entry) = entry else { return false };
    if active && entry.status != MemberStatus::Active {
        return false;
    }
    match sharing_of(roster) {
        SharingPolicy::Everyone => true,
        SharingPolicy::Managers => entry.roles.contains(&GroupRole::Members),
        SharingPolicy::Off => false,
    }
}

/// The registry as JSON, in the shape of `fixtures/group-policies.json`: what
/// the shared fixture holds this core to. Not exported to the apps.
#[doc(hidden)]
pub fn group_policies_registry() -> String {
    let mut out = serde_json::Map::new();
    for definition in GROUP_POLICIES {
        out.insert(
            definition.name.into(),
            json!({
                "kinds": definition.kinds.iter().map(|kind| kind.as_str()).collect::<Vec<_>>(),
                "values": match definition.values {
                    PolicyValues::OneOf(values) => json!(values),
                    PolicyValues::Member => json!("member"),
                },
                "default": definition.default,
                "changedBy": definition.changed_by.as_str(),
                "server": definition.server,
            }),
        );
    }
    Value::Object(out).to_string()
}

/// The sharing setting's statement value, as a policy change names it
/// (`AreaLedger::policies_body`): `"off"`, `"managers"` or `"everyone"`.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn sharing_policy_value(policy: SharingPolicy) -> String {
    policy.as_str().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(n: u8, roles: &[GroupRole], status: MemberStatus) -> RosterMember {
        RosterMember {
            user_id: format!("{n:08x}-abcd-4abc-8abc-abcdefabcdef"),
            key_version: 1,
            encryption_public_key: String::new(),
            signing_public_key: String::new(),
            ml_dsa_public_key_digest: String::new(),
            kem_public_key_digest: String::new(),
            status,
            roles: roles.to_vec(),
            since_version: 1,
        }
    }

    fn roster(policies: &[(&str, &str)]) -> Roster {
        Roster {
            group_id: "0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a".into(),
            kind: GroupKind::Family,
            roster_version: 1,
            previous_roster_digest: String::new(),
            group_key_version: 1,
            signer_user_id: entry(1, &[], MemberStatus::Active).user_id,
            members: vec![],
            areas: vec![],
            format: 3,
            policies: policies
                .iter()
                .map(|(name, value)| RosterPolicy { name: name.to_string(), value: value.to_string() })
                .collect(),
        }
    }

    #[test]
    fn each_sharing_setting_allows_exactly_whom_it_names() {
        let manager = entry(1, &[GroupRole::Members], MemberStatus::Active);
        let member = entry(2, &[], MemberStatus::Active);
        let left = entry(3, &[GroupRole::Members], MemberStatus::Left);
        let allowed = |value: &str, active: bool| -> Vec<bool> {
            let at = roster(&[("sharing", value)]);
            [&manager, &member, &left]
                .iter()
                .map(|entry| may_share_policy(&at, Some(entry), active))
                .collect()
        };
        assert_eq!(allowed("off", true), [false, false, false]);
        assert_eq!(allowed("managers", true), [true, false, false]);
        assert_eq!(allowed("everyone", true), [true, true, false]);
        // A former member is judged by the roles their entry kept, when asked to be.
        assert_eq!(allowed("managers", false), [true, false, true]);
        // A roster listing nothing (formats 1 and 2) reads as off.
        assert!(!may_share_policy(&roster(&[]), Some(&manager), true));
        assert!(!may_share_policy(&roster(&[("sharing", "everyone")]), None, false));
    }

    #[test]
    fn changes_only_known_policies_and_nothing_while_one_is_unknown() {
        let asked = |pairs: &[(&str, &str)]| -> HashMap<String, String> {
            pairs.iter().map(|(name, value)| (name.to_string(), value.to_string())).collect()
        };
        let none: &[RosterPolicy] = &[];
        assert_eq!(
            next_policies(none, Some(&asked(&[("sharing", "everyone")]))).unwrap(),
            roster(&[("sharing", "everyone")]).policies
        );
        assert_eq!(
            next_policies(none, Some(&asked(&[("downloads", "off")]))).unwrap_err().to_string(),
            UNKNOWN_POLICY
        );
        let newer = roster(&[("downloads", "off")]).policies;
        assert_eq!(next_policies(&newer, None).unwrap(), newer);
        assert_eq!(next_policies(&newer, Some(&HashMap::new())).unwrap(), newer);
        assert_eq!(
            next_policies(&newer, Some(&asked(&[("sharing", "off")]))).unwrap_err().to_string(),
            UNKNOWN_POLICY
        );
        // An explicit default is no change; dropping an unknown one is.
        assert!(changed_policies(none, &roster(&[("sharing", "off")]).policies).is_empty());
        assert_eq!(changed_policies(&newer, none), ["downloads"]);
    }

    #[test]
    fn a_policy_changes_only_by_a_signer_holding_the_registry_role() {
        let manager = entry(1, &[GroupRole::Members], MemberStatus::Active);
        let member = entry(2, &[], MemberStatus::Active);
        let before = Roster { members: vec![manager.clone(), member.clone()], ..roster(&[]) };
        let widened = |signer: &RosterMember| Roster {
            signer_user_id: signer.user_id.clone(),
            ..roster(&[("sharing", "everyone")])
        };
        assert!(check_policy_change(Some(&before), &widened(&manager)).is_ok());
        assert_eq!(
            check_policy_change(Some(&before), &widened(&member)).unwrap_err().to_string(),
            NOT_ALLOWED
        );
        // Nor does a stand-in take their own name off the list.
        let named = Roster { policies: roster(&[(STAND_IN, &member.user_id)]).policies, ..before.clone() };
        let cleared =
            |signer: &RosterMember| Roster { signer_user_id: signer.user_id.clone(), ..roster(&[]) };
        assert!(check_policy_change(Some(&named), &cleared(&manager)).is_ok());
        assert_eq!(
            check_policy_change(Some(&named), &cleared(&member)).unwrap_err().to_string(),
            NOT_ALLOWED
        );
        // An unknown policy's change is the newer client's to judge.
        let unknown = Roster { signer_user_id: member.user_id.clone(), ..roster(&[("downloads", "off")]) };
        assert!(check_policy_change(Some(&before), &unknown).is_ok());
    }

    #[test]
    fn refuses_a_value_or_kind_the_registry_does_not_allow_and_passes_an_unknown_policy() {
        let parts = |pairs: &[(&str, &str)], kind| policy_parts(&roster(pairs).policies, kind);
        assert!(parts(&[("sharing", "all")], GroupKind::Family).is_err());
        assert!(parts(&[("sharing", "off")], GroupKind::Org).is_err());
        assert!(parts(&[("sharing", "off"), ("sharing", "off")], GroupKind::Family).is_err());
        assert!(parts(&[("sharing", "off"), ("publicLinks", "never")], GroupKind::Family).is_err());
        assert!(parts(&[("Sharing", "off")], GroupKind::Family).is_err());
        assert!(parts(&[("note", "a \"quote\"")], GroupKind::Family).is_err());
        assert!(parts(&[("note", "")], GroupKind::Family).is_err());
        assert_eq!(
            parts(&[("publicLinks", "only with a password"), ("sharing", "managers")], GroupKind::Family)
                .unwrap()
                .to_string(),
            r#"[["publicLinks","only with a password"],["sharing","managers"]]"#
        );
        let many: Vec<(String, String)> =
            (0..=MAX_ROSTER_POLICIES).map(|i| (format!("p{i:03}"), "x".into())).collect();
        let many: Vec<RosterPolicy> =
            many.into_iter().map(|(name, value)| RosterPolicy { name, value }).collect();
        assert!(policy_parts(&many, GroupKind::Family).is_err());
        assert!(policy_parts(&many[..MAX_ROSTER_POLICIES], GroupKind::Family).is_ok());
    }

    #[test]
    fn is_the_shared_registry() {
        let shared: Value = serde_json::from_str(include_str!("../../fixtures/group-policies.json")).unwrap();
        let ours: Value = serde_json::from_str(&group_policies_registry()).unwrap();
        assert_eq!(ours, shared);
    }
}
