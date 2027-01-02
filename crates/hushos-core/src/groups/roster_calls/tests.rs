use super::*;
use crate::account::device_record::{FamilyGuard, ServedAcceptance, ServedChain};
use crate::account::identity::{identity_create, identity_open};
use crate::drive::add_links::LinksRead;
use crate::drive::drive::{metadata_open, node_open, WorkspaceGrant};
use crate::groups::group_trust::{
    accept_rosters, pin_after, roster_check_next, GroupAnchor, GroupPin, RosterChain, VerifiedPin,
};
use crate::groups::groups::tests::{
    accepted_of, area_key_at, group_seed_at, ml_dsa_keys, reader, History, Person, AREA, AREA_KEY, AREA_SEED,
    GROUP,
};
use crate::groups::groups::{
    area_grant_open, area_key_commitment, area_root_commitment, group_public_key, MemberStatus, RosterArea,
};
use crate::groups::join::code_at;
use crate::groups::policies::RosterPolicy;
use crate::groups::rotation_records::RotatingNode;
use crate::primitives::ids::{derive_id, IdKind};
use crate::trust::contacts::{identity_fingerprint_of_keys, key_digest};

const CHECKED: &str = "2026-10-18T00:00:00.000Z";
/* The invitation person 5 accepted, its expiry, and the admitting device's clock (an hour before it). */
const INVITATION: &str = "1b1b1b1b-1b1b-4b1b-8b1b-1b1b1b1b1b1b";
const EXPIRES: u64 = 1_800_000_000;
const NOW: u64 = EXPIRES - 3_600;
/* A second family folder on roster 1, deleted (its tombstone) on roster 2: granted to nobody after. */
const SECOND: &str = "b0558a81-8dfc-4914-8447-0417b55e2ec5";
/* A third, live, derived under GROUP from this seed, rotated to key version 2 on roster 2. */
const THIRD_SEED: &str = "AAECAwQFBgcICQoLDA0ODw";

fn third() -> String {
    derive_id(IdKind::Workspace, GROUP.into(), THIRD_SEED.into()).unwrap()
}
fn third_key(version: u64) -> Vec<u8> {
    vec![140 + version as u8; 32]
}

/*
 * The family every test here manages: person 1 organizes it (billing,
 * members), person 2 is a member, person 3 holds members (or not, for the
 * last-holder case), persons 4 and 5 are waiting to be let in. Roster 1 has
 * AREA, SECOND and THIRD (format 2); roster 2 lets 2 and 3 in, deletes SECOND
 * and rotates THIRD to key version 2. `extra` adds rosters after it (each a
 * list of entries, signed by person 1).
 */
struct Family {
    p: Vec<Person>,
    h: History,
}

fn key_row(workspace_id: &str, version: u64, key: &[u8], root: &[u8]) -> RosterArea {
    RosterArea {
        workspace_id: workspace_id.into(),
        workspace_key_version: version,
        commitment: area_key_commitment(key).unwrap(),
        root_commitment: Some(area_root_commitment(root).unwrap()),
        retired: false,
    }
}

/* A later roster's entries, from the family's people. */
type Entries = fn(&[Person]) -> Vec<RosterMember>;

fn family_with(p3_roles: &[GroupRole], extra: &[Entries]) -> Family {
    family_in(History { format: 2, ..History::new() }, p3_roles, extra)
}

/* The same family on format 3, where everyone may share (docs/family-sharing-design.md 1). */
fn sharing_family() -> Family {
    let everyone = crate::groups::policies::RosterPolicy { name: "sharing".into(), value: "everyone".into() };
    family_in(History { format: 3, policies: vec![everyone], ..History::new() }, &[GroupRole::Members], &[])
}

fn family_in(mut h: History, p3_roles: &[GroupRole], extra: &[Entries]) -> Family {
    let p: Vec<Person> = (1..=5).map(Person::new).collect();
    let owner = p[0].entry(&[GroupRole::Billing, GroupRole::Members], 1, MemberStatus::Active);
    h.roster_with(
        &p[0],
        vec![owner.clone()],
        None,
        Some(vec![
            key_row(AREA, 1, &AREA_KEY, &[61; 32]),
            key_row(SECOND, 1, &area_key_at(SECOND, 1), &[62; 32]),
            key_row(&third(), 1, &third_key(1), &[63; 32]),
        ]),
    );
    h.roster_with(
        &p[0],
        vec![owner, p[1].entry(&[], 1, MemberStatus::Active), p[2].entry(p3_roles, 1, MemberStatus::Active)],
        None,
        Some(vec![
            RosterArea {
                workspace_id: SECOND.into(),
                workspace_key_version: 2,
                commitment: String::new(),
                root_commitment: None,
                retired: true,
            },
            key_row(&third(), 2, &third_key(2), &[64; 32]),
        ]),
    );
    for members in extra {
        h.roster_with(&p[0], members(&p), None, Some(vec![]));
    }
    Family { p, h }
}

fn family() -> Family {
    family_with(&[GroupRole::Members], &[])
}

/*
 * A family of `n` people, all in: person 1 manages it, as `family()`'s roster 1 and 2 with
 * everyone else let in as a plain member (with `last_manages`, person `n` manages it too). For
 * the grant cap's boundaries.
 */
fn family_of(n: u32, last_manages: bool) -> Family {
    let p: Vec<Person> = (1..=n).map(Person::new).collect();
    let mut h = History { format: 2, ..History::new() };
    let owner = p[0].entry(&[GroupRole::Billing, GroupRole::Members], 1, MemberStatus::Active);
    h.roster_with(
        &p[0],
        vec![owner.clone()],
        None,
        Some(vec![
            key_row(AREA, 1, &AREA_KEY, &[61; 32]),
            key_row(SECOND, 1, &area_key_at(SECOND, 1), &[62; 32]),
            key_row(&third(), 1, &third_key(1), &[63; 32]),
        ]),
    );
    let mut everyone = vec![owner];
    everyone.extend(p[1..].iter().enumerate().map(|(at, person)| {
        let manages = last_manages && at + 2 == p.len();
        person.entry(if manages { &[GroupRole::Members] } else { &[] }, 1, MemberStatus::Active)
    }));
    h.roster_with(
        &p[0],
        everyone,
        None,
        Some(vec![
            RosterArea {
                workspace_id: SECOND.into(),
                workspace_key_version: 2,
                commitment: String::new(),
                root_commitment: None,
                retired: true,
            },
            key_row(&third(), 2, &third_key(2), &[64; 32]),
        ]),
    );
    Family { p, h }
}

impl Family {
    fn people(&self) -> Vec<&Person> {
        self.p.iter().collect()
    }
    fn chain(&self) -> Arc<AcceptedRosters> {
        accepted_of(&self.h, &self.people())
    }
    fn me_of(&self, who: usize) -> OwnIdentities {
        OwnIdentities {
            user_id: self.p[who - 1].user_id.clone(),
            identities: vec![self.p[who - 1].served_keys()],
        }
    }
    fn me(&self) -> OwnIdentities {
        self.me_of(1)
    }
    fn served(&self, rosters: Vec<SignedGroupStatement>) -> ServedChain {
        ServedChain {
            after: 0,
            first_keys: self.h.key(1),
            rosters,
            successions: self.h.successions.clone(),
            signer_keys: ml_dsa_keys(&self.people()),
        }
    }
    fn pin(&self) -> GroupPin {
        pin_after(vec![], self.chain(), CHECKED.into()).unwrap()
    }
    /* Person 1's contact pins: everyone else's words checked. */
    fn contacts(&self) -> HashMap<String, VerifiedPin> {
        self.p[1..].iter().map(|p| (p.user_id.clone(), pin_of(p))).collect()
    }

    /*
     * Person `who`'s ledger: the account open under their root, the settings (the group pin at the
     * head, `contacts`), the served chain accepted and committed; with `seed`, the group key opened
     * from person 1's seal to them (holders only); with `area`, AREA and THIRD opened.
     */
    fn ledger_of(
        &self,
        who: usize,
        contacts: HashMap<String, VerifiedPin>,
        seed: bool,
        area: bool,
    ) -> Arc<AreaLedger> {
        let ledger = AreaLedger::new();
        let p = &self.p[who - 1];
        let signing = decode("k", &p.keys.signing_public_key, None).unwrap();
        ledger.open_account(p.user_id.clone(), signing, p.root.clone()).unwrap();
        let pins = [(GROUP.to_string(), self.pin())].into();
        ledger.use_settings(p.user_id.clone(), Some(pins), contacts).unwrap();
        let accepted = ledger.accept_served(
            self.me_of(who),
            GROUP.into(),
            None,
            self.served(self.h.rosters.clone()),
            FamilyGuard::Absent,
            CHECKED.into(),
        );
        assert!(matches!(accepted, Ok(ServedAcceptance::Accepted { .. })), "{accepted:?}");
        if seed {
            ledger
                .open_group_key(
                    self.me_of(who),
                    GROUP.into(),
                    self.seal_to(who),
                    self.p[0].ml_dsa(),
                    None,
                    p.envelope.clone(),
                )
                .unwrap();
        }
        if area {
            ledger.open_area(GROUP.into(), AREA.into(), AREA_SEED.into(), 1, AREA_KEY.to_vec(), 1).unwrap();
            ledger.open_area(GROUP.into(), third(), THIRD_SEED.into(), 2, third_key(2), 2).unwrap();
        }
        ledger
    }

    fn ledger(&self, seed: bool, area: bool) -> Arc<AreaLedger> {
        self.ledger_of(1, self.contacts(), seed, area)
    }

    /* Person 1's seal of the current group key to person `who`, at the head. */
    fn seal_to(&self, who: usize) -> ServedKeySeal {
        let chain = self.chain();
        let (p1, holder) = (&self.p[0], &self.p[who - 1]);
        let version = chain.group_key_version;
        let ctx = GroupKeySealContext {
            group_id: GROUP.into(),
            group_key_version: version,
            holder_user_id: holder.user_id.clone(),
            holder_key_version: 1,
            sealer_user_id: p1.user_id.clone(),
            roster_version: chain.roster.roster_version,
            roster_digest: chain.roster_digest.clone(),
        };
        let envelope = group_key_seal(
            group_seed_at(version),
            ctx.clone(),
            Arc::clone(&chain),
            holder.kem(),
            p1.keys.clone(),
        )
        .unwrap();
        ServedKeySeal {
            group_key_version: version,
            holder_key_version: 1,
            sealer_user_id: ctx.sealer_user_id,
            roster_version: ctx.roster_version,
            roster_digest: ctx.roster_digest,
            envelope,
        }
    }

    fn own_seal(&self) -> ServedKeySeal {
        self.seal_to(1)
    }

    fn kems(&self) -> HashMap<String, String> {
        self.p.iter().map(|p| (p.user_id.clone(), p.keys.kem_public_key.clone().unwrap())).collect()
    }

    fn admit(&self, ledger: &AreaLedger, who: usize, roles: Vec<GroupRole>) -> CoreResult<RosterCall> {
        self.admit_with(ledger, who, roles, None)
    }

    fn admit_with(
        &self,
        ledger: &AreaLedger,
        who: usize,
        roles: Vec<GroupRole>,
        invitation: Option<AdmitInvitation>,
    ) -> CoreResult<RosterCall> {
        let newcomer = &self.p[who - 1];
        ledger.admit_body(
            self.me(),
            self.p[0].envelope.clone(),
            GROUP.into(),
            7,
            newcomer.user_id.clone(),
            newcomer.served(),
            roles,
            invitation,
            HashMap::new(),
        )
    }

    /* Person `by`'s signed invitation of person `who`'s address, as route 16 serves it with them. */
    fn invitation(&self, by: usize, who: usize, roles: Vec<GroupRole>) -> AdmitInvitation {
        self.invitation_of(by, &format!("{who}@example.com"), INVITATION, GROUP, roles)
    }

    fn invitation_of(
        &self,
        by: usize,
        email: &str,
        invitation_id: &str,
        group_id: &str,
        roles: Vec<GroupRole>,
    ) -> AdmitInvitation {
        let inviter = &self.p[by - 1];
        let signed = crate::groups::invitation::sign_invitation(
            &GroupInvitation {
                group_id: group_id.into(),
                invitation_id: invitation_id.into(),
                email_digest: crate::group_invitation_email_digest(email.into()),
                roles,
                inviter_user_id: inviter.user_id.clone(),
                inviter_key_version: inviter.keys.key_version,
                expires_at: EXPIRES,
            },
            &inviter.keys,
        )
        .unwrap();
        AdmitInvitation {
            invitation_id: INVITATION.into(),
            statement: signed.statement,
            signature: signed.signature,
            inviter_ml_dsa_public_key: inviter.served().ml_dsa_public_key,
            email: email.into(),
            now: NOW,
        }
    }

    fn roles_as(
        &self,
        by: usize,
        ledger: &AreaLedger,
        who: usize,
        change: MembersRole,
    ) -> CoreResult<RosterCall> {
        let user = self.p[who - 1].user_id.clone();
        ledger.roles_body(
            self.me_of(by),
            self.p[by - 1].envelope.clone(),
            GROUP.into(),
            7,
            user,
            change,
            self.kems(),
        )
    }

    fn roles(&self, ledger: &AreaLedger, who: usize, change: MembersRole) -> CoreResult<RosterCall> {
        self.roles_as(1, ledger, who, change)
    }

    fn handover_as(&self, by: usize, ledger: &AreaLedger, step: Handover) -> CoreResult<RosterCall> {
        ledger.handover_body(
            self.me_of(by),
            self.p[by - 1].envelope.clone(),
            GROUP.into(),
            7,
            step,
            self.kems(),
        )
    }

    fn handover(&self, ledger: &AreaLedger, step: Handover) -> CoreResult<RosterCall> {
        self.handover_as(1, ledger, step)
    }

    fn open(&self, ledger: &AreaLedger, call: &StagedCall) -> CoreResult<OutboxCall> {
        ledger.outbox_open(
            GROUP.into(),
            call.outbox_id.clone(),
            self.p[0].user_id.clone(),
            call.entry.clone(),
        )
    }
}

/* A version 3 pin of the person, as comparing their words writes it. */
fn pin_of(p: &Person) -> VerifiedPin {
    let ml_dsa = key_digest(p.ml_dsa());
    let kem = key_digest(p.kem());
    VerifiedPin {
        user_id: p.user_id.clone(),
        key_version: p.keys.key_version,
        encryption_public_key: p.keys.encryption_public_key.clone(),
        signing_public_key: p.keys.signing_public_key.clone(),
        fingerprint: identity_fingerprint_of_keys(
            decode("k", &p.keys.encryption_public_key, None).unwrap(),
            decode("k", &p.keys.signing_public_key, None).unwrap(),
            p.ml_dsa(),
            p.kem(),
        )
        .unwrap(),
        ml_dsa_public_key_hash: ml_dsa,
        kem_public_key_hash: kem,
        trusted_via: None,
    }
}

fn signed_of(wire: &Value) -> SignedGroupStatement {
    let d = |key: &Value| decode("k", key.as_str().unwrap(), None).unwrap();
    SignedGroupStatement {
        statement: d(&wire["statement"]),
        signature: crate::groups::groups::GroupSignature {
            ed25519: d(&wire["signature"]["ed25519"]),
            ml_dsa: d(&wire["signature"]["mlDsa"]),
        },
        signer_signature: d(&wire["signerSignature"]),
    }
}

/* The chain after the body: its roster (and succession) accepted from version 1, as every member does. */
fn after_body(f: &Family, body: &Value) -> Arc<AcceptedRosters> {
    let mut rosters = f.h.rosters.clone();
    rosters.push(signed_of(&body["roster"]));
    let mut successions = f.h.successions.clone();
    if !body["succession"].is_null() {
        successions.push(signed_of(&body["succession"]));
    }
    match accept_rosters(
        GROUP.into(),
        f.h.key(1),
        Some(GroupAnchor::Created),
        vec![],
        rosters,
        successions,
        ml_dsa_keys(&f.people()),
        reader(),
        None,
    )
    .unwrap()
    {
        RosterChain::Accepted { chain } => chain,
        fork => panic!("{fork:?}"),
    }
}

/* What a seal in the body opens to, with the holder's own keys. */
fn open_seal(f: &Family, chain: &Arc<AcceptedRosters>, seal: &Value, holder: usize) -> CoreResult<Vec<u8>> {
    let p = &f.p[holder - 1];
    let ctx = GroupKeySealContext {
        group_id: GROUP.into(),
        group_key_version: seal["groupKeyVersion"].as_u64().unwrap(),
        holder_user_id: seal["holderUserId"].as_str().unwrap().into(),
        holder_key_version: seal["holderKeyVersion"].as_u64().unwrap(),
        sealer_user_id: f.p[0].user_id.clone(),
        roster_version: seal["rosterVersion"].as_u64().unwrap(),
        roster_digest: seal["rosterDigest"].as_str().unwrap().into(),
    };
    let envelope = decode("k", seal["envelope"].as_str().unwrap(), None).unwrap();
    group_key_open(
        envelope,
        ctx,
        Arc::clone(chain),
        f.p[0].ml_dsa(),
        None,
        p.user_id.clone(),
        p.keys.key_version,
        p.keys.clone(),
    )
    .map(|seed| seed.to_vec())
}

/* Each grant in `grants` opened by its grantee: (grantee, folder, version, key). */
fn open_grants(
    f: &Family,
    chain: &Arc<AcceptedRosters>,
    grants: &Value,
) -> Vec<(String, String, u64, Vec<u8>)> {
    grants
        .as_array()
        .unwrap()
        .iter()
        .map(|grant| {
            let grantee = f.p.iter().find(|p| grant["granteeUserId"] == json!(p.user_id)).unwrap();
            let workspace_id = grant["workspaceId"].as_str().unwrap().to_string();
            let version = grant["workspaceKeyVersion"].as_u64().unwrap();
            let seed = if workspace_id == AREA { AREA_SEED } else { THIRD_SEED };
            let key = area_grant_open(
                decode("k", grant["envelope"].as_str().unwrap(), None).unwrap(),
                AreaGrantContext {
                    group_id: GROUP.into(),
                    workspace_id: workspace_id.clone(),
                    workspace_key_version: version,
                    grantee_user_id: grantee.user_id.clone(),
                    grantee_key_version: grant["granteeKeyVersion"].as_u64().unwrap(),
                    granter_user_id: grant_granter(grant, f),
                    roster_version: grant["rosterVersion"].as_u64().unwrap(),
                    roster_digest: grant["rosterDigest"].as_str().unwrap().into(),
                },
                Arc::clone(chain),
                seed.into(),
                f.p[0].ml_dsa(),
                None,
                grantee.user_id.clone(),
                grantee.keys.key_version,
                grantee.keys.clone(),
            )
            .unwrap();
            (grantee.user_id.clone(), workspace_id, version, key.to_vec())
        })
        .collect()
}

/* Every grant here is person 1's. */
fn grant_granter(_: &Value, f: &Family) -> String {
    f.p[0].user_id.clone()
}

fn body_of(call: &StagedCall) -> Value {
    serde_json::from_str(&call.body).unwrap()
}

/* The signed call of a builder's answer. */
fn staged(result: CoreResult<RosterCall>) -> CoreResult<StagedCall> {
    match result? {
        RosterCall::Staged { call } => Ok(call),
        other => panic!("not staged: {other:?}"),
    }
}

fn message(result: CoreResult<RosterCall>) -> String {
    result.unwrap_err().to_string()
}

#[test]
fn an_admission_grants_exactly_each_live_folder_at_its_key_and_is_a_roster_every_member_takes() {
    let f = family();
    let ledger = f.ledger(true, true);
    let call = staged(f.admit(&ledger, 4, vec![])).unwrap();
    assert_eq!(call.route, ChainRoute::Admit { user_id: f.p[3].user_id.clone() });
    let body = body_of(&call);
    assert_eq!(body["expectedRevision"], json!(7));
    // As the server checks it: the next roster on the chain, and the newcomer's entry their keys.
    let identities = [(f.p[3].user_id.clone(), vec![f.p[3].served()])].into();
    roster_check_next(f.chain(), signed_of(&body["roster"]), ml_dsa_keys(&f.people()), Some(identities))
        .unwrap();
    let after = after_body(&f, &body);
    assert_eq!(after.roster.roster_version, 3);
    let entry = after.roster.entry(&f.p[3].user_id).unwrap();
    assert!(entry.active_with(None) && entry.roles.is_empty() && entry.since_version == 3);
    // Exactly AREA at 1 and THIRD at its current 2, each opening to that version's key; the deleted folder
    // is granted to nobody (the web asked for its key, and threw, before this release).
    let mut opened = open_grants(&f, &after, &body["grants"]);
    opened.sort();
    let mut expected = vec![
        (f.p[3].user_id.clone(), AREA.to_string(), 1, AREA_KEY.to_vec()),
        (f.p[3].user_id.clone(), third(), 2, third_key(2)),
    ];
    expected.sort();
    assert_eq!(opened, expected);
    // No `members`: no seal, no succession.
    assert!(body.get("keySeal").is_none() && body.get("seals").is_none() && body.get("succession").is_none());
}

#[test]
fn an_admission_never_carries_a_role_of_the_callers_own() {
    let f = family();
    let ledger = f.ledger(true, true);
    // Every role an invitation can carry, named by the caller over a checked pin: refused before
    // anything is signed, signed invitation or not. Roles come only from the inviter's statement.
    for role in [GroupRole::Members, GroupRole::Billing, GroupRole::Guardian] {
        assert_eq!(message(f.admit(&ledger, 5, vec![role])), ADMIT_AS_MEMBER);
        let signed = Some(f.invitation(1, 5, vec![GroupRole::Members]));
        assert_eq!(message(f.admit_with(&ledger, 5, vec![role], signed)), ADMIT_AS_MEMBER);
    }
    // With no invitation it goes as a plain member, with no group key sealed to them.
    let body = body_of(&staged(f.admit(&ledger, 5, vec![])).unwrap());
    assert_eq!(body["keySeal"], Value::Null);
}

/* The roles person 5's entry has after the call, and whether its key seal opens to the family's key. */
fn admitted(f: &Family, call: CoreResult<RosterCall>) -> (Vec<GroupRole>, bool) {
    let body = body_of(&staged(call).unwrap());
    let after = after_body(f, &body);
    let roles = after.roster.entry(&f.p[4].user_id).unwrap().roles.clone();
    let sealed = !body["keySeal"].is_null();
    if sealed {
        // Sealed to them, by person 1, opening with their own keys to the family's current key.
        assert_eq!(body["keySeal"]["holderUserId"], json!(f.p[4].user_id));
        let seed = open_seal(f, &after, &body["keySeal"], 5).unwrap();
        assert_eq!(group_public_key(seed).unwrap(), after.group_key);
    }
    (roles, sealed)
}

#[test]
fn an_invitation_a_manager_signed_to_manage_lets_them_in_as_a_manager_with_the_familys_key_in_the_same_call()
{
    let f = family();
    let ledger = f.ledger(true, true);
    let asked = f.invitation(1, 5, vec![GroupRole::Members]);
    assert_eq!(ledger.invited_roles(GROUP.into(), asked.clone()), Some(vec![GroupRole::Members]));
    assert_eq!(admitted(&f, f.admit_with(&ledger, 5, vec![], Some(asked))), (vec![GroupRole::Members], true));
    // Another manager's invitation counts the same (person 3 holds `members`).
    let by_three = f.invitation(3, 5, vec![GroupRole::Members]);
    assert_eq!(
        admitted(&f, f.admit_with(&ledger, 5, vec![], Some(by_three))),
        (vec![GroupRole::Members], true)
    );
    // An invitation that asked for no role: a plain member, no seal.
    let plain = f.invitation(1, 5, vec![]);
    assert_eq!(admitted(&f, f.admit_with(&ledger, 5, vec![], Some(plain))), (vec![], false));
}

#[test]
fn a_phone_signs_an_invitation_only_as_a_manager_and_any_manager_s_device_then_applies_it() {
    let f = family();
    let sign = |by: usize, ledger: &AreaLedger| {
        ledger.invitation_sign(
            f.me_of(by),
            f.p[by - 1].envelope.clone(),
            GROUP.into(),
            INVITATION.into(),
            " 5@Example.com".into(),
            vec![GroupRole::Members, GroupRole::Members],
            EXPIRES,
        )
    };
    let InvitationSigned::Signed { invitation } = sign(1, &f.ledger(true, true)).unwrap() else {
        panic!("not signed")
    };
    let parsed = crate::group_invitation_parse(decode("s", &invitation.statement, None).unwrap()).unwrap();
    assert_eq!(parsed.roles, vec![GroupRole::Members]);
    assert_eq!(parsed.inviter_user_id, f.p[0].user_id);
    assert_eq!(parsed.expires_at, EXPIRES);
    let given = AdmitInvitation {
        invitation_id: INVITATION.into(),
        statement: invitation.statement,
        signature: invitation.signature,
        inviter_ml_dsa_public_key: f.p[0].served().ml_dsa_public_key,
        email: "5@example.com".into(),
        now: NOW,
    };
    // Person 3, another manager, applies it on their own device.
    let three = f.ledger_of(3, f.contacts(), true, true);
    assert_eq!(three.invited_roles(GROUP.into(), given), Some(vec![GroupRole::Members]));
    // A member without `members` signs nothing, and with no chain committed it waits for a sync.
    let member = f.ledger_of(2, HashMap::new(), false, true);
    assert_eq!(sign(2, &member).unwrap_err().to_string(), NOT_MANAGER);
    let uncommitted = f.ledger(true, true);
    uncommitted.uncommit(GROUP.into(), true);
    assert_eq!(sign(1, &uncommitted).unwrap(), InvitationSigned::SyncFirst);
}

#[test]
fn an_invitation_that_does_not_hold_on_the_committed_chain_lets_them_in_as_a_plain_member() {
    let f = family();
    let ledger = f.ledger(true, true);
    let plain = |invitation: AdmitInvitation| {
        assert_eq!(ledger.invited_roles(GROUP.into(), invitation.clone()), None);
        assert_eq!(admitted(&f, f.admit_with(&ledger, 5, vec![], Some(invitation))), (vec![], false));
    };
    let asked = f.invitation(1, 5, vec![GroupRole::Members]);
    // The roles changed after signing (the server adding `members` to a plain invitation).
    let plain_one = f.invitation(1, 5, vec![]);
    let raised = String::from_utf8(decode("s", &plain_one.statement, None).unwrap()).unwrap().replacen(
        "[]",
        r#"["members"]"#,
        1,
    );
    plain(AdmitInvitation { statement: encode(raised.as_bytes()), ..plain_one });
    // Another family's, another invitation's, another address's statement.
    plain(f.invitation_of(
        1,
        "5@example.com",
        INVITATION,
        "0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b",
        vec![GroupRole::Members],
    ));
    plain(f.invitation_of(
        1,
        "5@example.com",
        "2c2c2c2c-2c2c-4c2c-8c2c-2c2c2c2c2c2c",
        GROUP,
        vec![GroupRole::Members],
    ));
    plain(AdmitInvitation { email: "4@example.com".into(), ..asked.clone() });
    // Signed by someone the family lists without `members` (person 2), or not at all (person 4).
    plain(f.invitation(2, 5, vec![GroupRole::Members]));
    plain(f.invitation(4, 5, vec![GroupRole::Members]));
    // The inviter's ML-DSA key served as someone else's, and a signature that does not hold.
    plain(AdmitInvitation { inviter_ml_dsa_public_key: f.p[2].served().ml_dsa_public_key, ..asked.clone() });
    let mut signature = decode("s", &asked.signature, None).unwrap();
    signature[10] ^= 1;
    plain(AdmitInvitation { signature: encode(&signature), ..asked.clone() });
    // A role no family has, and family roles other than managing it, which Let them in never says.
    plain(f.invitation(1, 5, vec![GroupRole::Recovery]));
    plain(f.invitation(1, 5, vec![GroupRole::Billing, GroupRole::Members]));
    plain(f.invitation(1, 5, vec![GroupRole::Guardian]));
    // Let in the second it expires, or later: an earlier invitation's statement served again.
    plain(AdmitInvitation { now: EXPIRES, ..asked.clone() });
    plain(AdmitInvitation { now: EXPIRES + 30 * 86_400, ..asked.clone() });
    // A second before, it still gives the role.
    let last = AdmitInvitation { now: EXPIRES - 1, ..asked.clone() };
    assert_eq!(ledger.invited_roles(GROUP.into(), last), Some(vec![GroupRole::Members]));
}

#[test]
fn an_admission_takes_the_pin_only_from_the_settings_and_refuses_a_member_unchecked_keys_and_closed_folders()
{
    let f = family();
    let ledger = f.ledger(true, true);
    assert_eq!(message(f.admit(&ledger, 2, vec![])), ALREADY_IN);
    // No contact pin of person 4 in the settings opened: nobody is added, whatever the app has.
    let unchecked = f.ledger_of(1, HashMap::new(), true, true);
    assert_eq!(message(f.admit(&unchecked, 4, vec![])), NOT_CHECKED);
    // A pin filed for person 4 that holds person 5's keys, or one trusted through a group: nobody is added.
    let wrong = VerifiedPin { user_id: f.p[3].user_id.clone(), ..pin_of(&f.p[4]) };
    let planted = f.ledger_of(1, [(f.p[3].user_id.clone(), wrong)].into(), true, true);
    assert_eq!(message(f.admit(&planted, 4, vec![])), "These are not the keys whose words were checked.");
    let via = VerifiedPin { trusted_via: Some(GROUP.into()), ..pin_of(&f.p[3]) };
    let trusted = f.ledger_of(1, [(f.p[3].user_id.clone(), via)].into(), true, true);
    assert_eq!(message(f.admit(&trusted, 4, vec![])), "These are not the keys whose words were checked.");
    // A first-seen pin of the newcomer's very keys (no words compared): let in over it as over a
    // verified one (design 3.2, the worker since #231), as a plain member.
    let seen = VerifiedPin { fingerprint: String::new(), ..pin_of(&f.p[3]) };
    let first_seen = f.ledger_of(1, [(f.p[3].user_id.clone(), seen)].into(), true, true);
    assert!(matches!(f.admit(&first_seen, 4, vec![]).unwrap(), RosterCall::Staged { .. }));
    // A first-seen pin filed for them over someone else's keys still admits nobody.
    let other_seen =
        VerifiedPin { user_id: f.p[3].user_id.clone(), fingerprint: String::new(), ..pin_of(&f.p[4]) };
    let other_first_seen = f.ledger_of(1, [(f.p[3].user_id.clone(), other_seen)].into(), true, true);
    assert_eq!(
        message(f.admit(&other_first_seen, 4, vec![])),
        "These are not the keys whose words were checked."
    );
    // A live folder not opened here: answered before anything is signed.
    assert_eq!(f.admit(&f.ledger(true, false), 4, vec![]).unwrap(), RosterCall::OpenFoldersFirst);
    // Settings that file a pin under another person are refused outright.
    let misfiled = AreaLedger::new();
    let p1 = &f.p[0];
    misfiled
        .open_account(
            p1.user_id.clone(),
            decode("k", &p1.keys.signing_public_key, None).unwrap(),
            p1.root.clone(),
        )
        .unwrap();
    let filed = [(f.p[3].user_id.clone(), pin_of(&f.p[4]))].into();
    assert!(misfiled.use_settings(p1.user_id.clone(), Some(HashMap::new()), filed).is_err());
}

#[test]
fn a_call_needs_the_account_the_committed_chain_members_the_seed_and_the_open_identity_in_that_order() {
    let f = family();
    // Locked.
    assert_eq!(message(f.admit(&AreaLedger::new(), 4, vec![])), NO_ACCOUNT);
    // Another account than the one unlocked.
    let ledger = f.ledger(true, true);
    let refused = ledger.roles_body(
        f.me_of(2),
        f.p[1].envelope.clone(),
        GROUP.into(),
        7,
        f.p[1].user_id.clone(),
        MembersRole::Grant,
        f.kems(),
    );
    assert_eq!(message(refused), NO_ACCOUNT);
    // No chain committed for the family (a refusal or a fork uncommitted it): sync first.
    let uncommitted = f.ledger(true, true);
    uncommitted.uncommit(GROUP.into(), true);
    assert_eq!(f.roles(&uncommitted, 2, MembersRole::Grant).unwrap(), RosterCall::SyncFirst);
    // Someone without `members` (person 2): refused before any key is asked for.
    let member = f.ledger_of(2, HashMap::new(), false, true);
    assert_eq!(message(f.roles_as(2, &member, 3, MembersRole::Take)), NOT_MANAGER);
    let as_two = member.admit_body(
        f.me_of(2),
        f.p[1].envelope.clone(),
        GROUP.into(),
        7,
        f.p[3].user_id.clone(),
        f.p[3].served(),
        vec![],
        None,
        HashMap::new(),
    );
    assert_eq!(message(as_two), NOT_MANAGER);
    // The family's key not opened here.
    assert_eq!(f.roles(&f.ledger(false, true), 2, MembersRole::Grant).unwrap(), RosterCall::OpenKeyFirst);
    // Another identity than the account's open one, or the right one under another root.
    let wrong = ledger.roles_body(
        f.me(),
        f.p[1].envelope.clone(),
        GROUP.into(),
        7,
        f.p[1].user_id.clone(),
        MembersRole::Grant,
        f.kems(),
    );
    assert_eq!(message(wrong), OPEN_IDENTITY);
    let elsewhere = identity_create(f.p[0].user_id.clone(), vec![3; 32], 1).unwrap();
    let foreign = ledger.roles_body(
        f.me(),
        elsewhere,
        GROUP.into(),
        7,
        f.p[1].user_id.clone(),
        MembersRole::Grant,
        f.kems(),
    );
    assert_eq!(message(foreign), OPEN_IDENTITY);
    // The account's keys from before an upgrade already opened here: its signing key stays, and they sign nothing more.
    for (later, ml_dsa) in [(1, "newer"), (0, "beside")] {
        let mut me = f.me();
        let mut now = f.p[0].served_keys();
        now.key_version += later;
        now.ml_dsa_public_key = ml_dsa.into();
        me.identities = if later == 0 { vec![now] } else { vec![now, f.p[0].served_keys()] };
        let kept = f.p[0].envelope.clone();
        let (who, kems) = (f.p[1].user_id.clone(), f.kems());
        let before = ledger.roles_body(me, kept, GROUP.into(), 7, who, MembersRole::Grant, kems);
        assert_eq!(message(before), OPEN_IDENTITY);
    }
    // A user id in capitals is the same person; one that is no id is refused before anything.
    let upper = f.p[1].user_id.to_uppercase();
    let call = staged(ledger.roles_body(
        f.me(),
        f.p[0].envelope.clone(),
        GROUP.into(),
        7,
        upper,
        MembersRole::Grant,
        f.kems(),
    ))
    .unwrap();
    assert_eq!(call.route, ChainRoute::Member { user_id: f.p[1].user_id.clone() });
    assert!(ledger
        .roles_body(
            f.me(),
            f.p[0].envelope.clone(),
            GROUP.into(),
            7,
            "nobody".into(),
            MembersRole::Grant,
            f.kems()
        )
        .is_err());
}

#[test]
fn granting_members_seals_the_current_key_to_them_and_nothing_else_changes() {
    let f = family();
    let ledger = f.ledger(true, true);
    let call = staged(f.roles(&ledger, 2, MembersRole::Grant)).unwrap();
    assert_eq!(call.route, ChainRoute::Member { user_id: f.p[1].user_id.clone() });
    let body = body_of(&call);
    let after = after_body(&f, &body);
    assert_eq!(after.group_key_version, 1);
    assert_eq!(after.roster.entry(&f.p[1].user_id).unwrap().roles, vec![GroupRole::Members]);
    assert_eq!(open_seal(&f, &after, &body["keySeal"], 2).unwrap(), group_seed_at(1));
    assert!(body.get("grants").is_none() && body.get("succession").is_none());
    // Their KEM key as route 6 served it is needed to seal to them.
    let refused = ledger.roles_body(
        f.me(),
        f.p[0].envelope.clone(),
        GROUP.into(),
        7,
        f.p[1].user_id.clone(),
        MembersRole::Grant,
        HashMap::new(),
    );
    assert_eq!(message(refused), KEYS_MISSING);
}

#[test]
fn members_is_given_with_no_check_first_and_seals_the_familys_key_to_their_entry() {
    // The manager rule was dropped 2026-12-01 (docs/optional-verification.md 3.6): a first-seen pin,
    // or none at all, gives the role as a verified one does, with the key sealed in the same call.
    let f = family();
    let two = f.p[1].user_id.clone();
    let with = |pin: Option<VerifiedPin>| {
        let mut contacts = f.contacts();
        match pin {
            Some(pin) => contacts.insert(two.clone(), pin),
            None => contacts.remove(&two),
        };
        f.ledger_of(1, contacts, true, true)
    };
    let seen = VerifiedPin { fingerprint: String::new(), ..pin_of(&f.p[1]) };
    for ledger in [with(None), with(Some(seen)), with(Some(pin_of(&f.p[1])))] {
        let body = body_of(&staged(f.roles(&ledger, 2, MembersRole::Grant)).unwrap());
        let after = after_body(&f, &body);
        assert!(after.roster.entry(&two).unwrap().active_with(Some(GroupRole::Members)));
        assert_eq!(body["keySeal"]["holderUserId"], json!(two));
        let seed = open_seal(&f, &after, &body["keySeal"], 2).unwrap();
        assert_eq!(group_public_key(seed).unwrap(), after.group_key);
    }
}

#[test]
fn taking_members_away_replaces_the_group_key_and_seals_it_only_to_those_who_keep_it() {
    let f = family();
    let ledger = f.ledger(true, true);
    let body = body_of(&staged(f.roles(&ledger, 3, MembersRole::Take)).unwrap());
    let after = after_body(&f, &body);
    assert_eq!(after.group_key_version, 2);
    assert!(!after.succession_due);
    let seals = body["seals"].as_array().unwrap();
    // Person 1 alone holds it now: person 3 gets no seal of the new key.
    assert_eq!(seals.len(), 1);
    assert_eq!(seals[0]["holderUserId"], json!(f.p[0].user_id));
    assert_eq!(seals[0]["groupKeyVersion"], json!(2));
    let seed = open_seal(&f, &after, &seals[0], 1).unwrap();
    assert_eq!(group_public_key(seed).unwrap(), after.group_key);
    assert!(body.get("keySeal").is_none());
}

#[test]
fn a_role_change_that_changes_nothing_or_takes_members_from_oneself_is_refused_before_signing() {
    let f = family();
    let ledger = f.ledger(true, true);
    // A grant to a holder, a take from someone without it, billing to the organizer.
    assert_eq!(message(f.roles(&ledger, 3, MembersRole::Grant)), UNCHANGED);
    assert_eq!(message(f.roles(&ledger, 2, MembersRole::Take)), UNCHANGED);
    assert_eq!(message(f.handover(&ledger, Handover::To { user_id: f.p[0].user_id.clone() })), UNCHANGED);
    // A manager who is not the organizer stepping down from billing they do not hold.
    let three = f.ledger_of(3, HashMap::new(), true, true);
    assert_eq!(message(f.handover_as(3, &three, Handover::StepDown)), UNCHANGED);
    // Taking `members` from oneself: another holder must sign the succession.
    assert_eq!(message(f.roles(&ledger, 1, MembersRole::Take)), SELF_TAKE);
}

#[test]
fn the_last_holder_is_never_let_go_of_and_someone_not_in_is_refused() {
    let f = family_with(&[], &[]);
    let ledger = f.ledger(true, true);
    assert!(f.roles(&ledger, 1, MembersRole::Take).is_err());
    let outsider = ledger.roles_body(
        f.me(),
        f.p[0].envelope.clone(),
        GROUP.into(),
        7,
        f.p[3].user_id.clone(),
        MembersRole::Grant,
        f.kems(),
    );
    assert_eq!(message(outsider), NOT_IN);
}

#[test]
fn the_handover_gives_billing_first_and_the_organizer_steps_down_only_once_someone_else_holds_it() {
    let f = family();
    let ledger = f.ledger(true, true);
    assert_eq!(message(f.handover(&ledger, Handover::StepDown)), ORGANIZER_FIRST);
    let body =
        body_of(&staged(f.handover(&ledger, Handover::To { user_id: f.p[1].user_id.clone() })).unwrap());
    let after = after_body(&f, &body);
    assert_eq!(after.roster.entry(&f.p[1].user_id).unwrap().roles, vec![GroupRole::Billing]);
    // Once that landed: person 2 bills, and person 1 lets go of it, keeping members.
    let handed = family_with(
        &[GroupRole::Members],
        &[|p| {
            vec![
                p[0].entry(&[GroupRole::Billing, GroupRole::Members], 1, MemberStatus::Active),
                p[1].entry(&[GroupRole::Billing], 1, MemberStatus::Active),
                p[2].entry(&[GroupRole::Members], 1, MemberStatus::Active),
            ]
        }],
    );
    let ledger = handed.ledger(true, true);
    let body = body_of(&staged(handed.handover(&ledger, Handover::StepDown)).unwrap());
    let after = after_body(&handed, &body);
    assert_eq!(after.roster.entry(&handed.p[0].user_id).unwrap().roles, vec![GroupRole::Members]);
    assert_eq!(after.group_key_version, 1);
}

#[test]
fn a_staged_chain_is_never_committed_cached_or_a_mark() {
    let f = family();
    let ledger = f.ledger(true, true);
    let before = f.chain();
    let own = staged(f.admit(&ledger, 4, vec![])).unwrap();
    // Nothing moved: the committed chain is still roster 2, and so is the floor a later run is held to.
    assert_eq!(ledger.call_state(GROUP).chain.unwrap().roster_digest, before.roster_digest);
    assert_eq!(ledger.floor(GROUP).unwrap().roster_digest, before.roster_digest);
    // Another manager's roster 3 wins: it is taken as the family's, never a fork with this device's own
    // signed, unsent one.
    let mut won = f.h.clone();
    won.roster_with(
        &f.p[0],
        vec![
            f.p[0].entry(&[GroupRole::Billing, GroupRole::Members], 1, MemberStatus::Active),
            f.p[1].entry(&[], 1, MemberStatus::Active),
            f.p[2].entry(&[GroupRole::Members], 1, MemberStatus::Active),
            f.p[4].entry(&[], 3, MemberStatus::Active),
        ],
        None,
        Some(vec![]),
    );
    let served = f.served(won.rosters.clone());
    match ledger
        .accept_served(f.me(), GROUP.into(), None, served, FamilyGuard::Absent, CHECKED.into())
        .unwrap()
    {
        ServedAcceptance::Accepted { chain, pin, .. } => {
            assert_eq!(chain.roster.roster_version, 3);
            assert_eq!(pin.roster_digest, chain.roster_digest);
            assert_ne!(chain.roster_digest, roster_digest(signed_of(&body_of(&own)["roster"]).statement));
        }
        other => panic!("{other:?}"),
    }
    // And this device's own call, read back now, can never land: superseded, nothing sent.
    assert_eq!(
        f.open(&ledger, &own).unwrap(),
        OutboxCall::Superseded { outbox_id: own.outbox_id.clone(), route: own.route.clone() }
    );
    // The served chain without either is still the family's (no mark of roster 3 to fall short of).
    let fresh = f.ledger(true, true);
    let _ = staged(f.admit(&fresh, 4, vec![])).unwrap();
    let again = fresh.accept_served(
        f.me(),
        GROUP.into(),
        None,
        f.served(f.h.rosters.clone()),
        FamilyGuard::Absent,
        CHECKED.into(),
    );
    match again.unwrap() {
        ServedAcceptance::Accepted { chain, .. } => assert_eq!(chain.roster_digest, before.roster_digest),
        other => panic!("{other:?}"),
    }
}

/*
 * A manager comes back after a take-over (docs/groups-design.md 3.7), and their device had made the
 * next member list itself: never sent, or sent with the answer lost. It was never a mark, so the family
 * opens as anybody's does, and never as a fork.
 */
#[test]
fn a_manager_s_own_next_list_unanswered_is_no_fork_after_a_take_over() {
    let mut f = family_in(History { format: 3, ..History::new() }, &[GroupRole::Members], &[]);
    f.h.policies = vec![RosterPolicy { name: "standIn".into(), value: f.p[1].user_id.clone() }];
    let members = f.chain().roster.members.clone();
    f.h.roster_with(&f.p[0], members, None, Some(vec![]));
    // One list that keeps the family's key, and one with a new key of its own: the two forms a change has.
    for replaces_key in [false, true] {
        let ledger = f.ledger(true, true);
        let own = staged(if replaces_key {
            f.roles(&ledger, 3, MembersRole::Take)
        } else {
            f.admit(&ledger, 4, vec![])
        })
        .unwrap();
        let mut h = f.h.clone();
        h.take_over(&f.p[1], &f.p[1]);
        let mut served = f.served(h.rosters.clone());
        served.successions = h.successions.clone();
        match ledger
            .accept_served(f.me(), GROUP.into(), None, served, FamilyGuard::Absent, CHECKED.into())
            .unwrap()
        {
            ServedAcceptance::Accepted { chain, pin, .. } => {
                assert_eq!((chain.roster.roster_version, chain.roster.group_key_version), (4, 2));
                assert_eq!(pin.roster_digest, chain.roster_digest);
                for who in &f.p[..3] {
                    let entry = chain.roster.entry(&who.user_id).unwrap();
                    assert!(entry.roles.contains(&GroupRole::Members), "{}", who.user_id);
                }
            }
            other => panic!("{other:?}"),
        }
        // The list they made follows one that is no longer the last: it is never sent as it is.
        assert_eq!(
            f.open(&ledger, &own).unwrap(),
            OutboxCall::Superseded { outbox_id: own.outbox_id.clone(), route: own.route.clone() }
        );
    }
}

#[test]
fn a_kept_call_whose_roster_the_family_now_holds_reads_as_landed() {
    let f = family();
    let ledger = f.ledger(true, true);
    let call = staged(f.roles(&ledger, 2, MembersRole::Grant)).unwrap();
    // The server stored it (this send, or a resend another device answered) and the family synced.
    let mut rosters = f.h.rosters.clone();
    rosters.push(signed_of(&body_of(&call)["roster"]));
    assert!(matches!(
        ledger
            .accept_served(f.me(), GROUP.into(), None, f.served(rosters), FamilyGuard::Absent, CHECKED.into())
            .unwrap(),
        ServedAcceptance::Accepted { .. }
    ));
    assert_eq!(
        f.open(&ledger, &call).unwrap(),
        OutboxCall::Landed { outbox_id: call.outbox_id.clone(), route: call.route.clone() }
    );
}

#[test]
fn a_lock_another_account_or_a_commit_while_signing_keeps_nothing() {
    let set = |hook: LedgerHook| AFTER_SIGNING.with(|cell| *cell.borrow_mut() = hook);
    let f = Arc::new(family());
    // A lock and an unlock of the same account while the call was signed.
    let ledger = f.ledger(true, true);
    let ff = Arc::clone(&f);
    set(Some(Box::new(move |ledger: &AreaLedger| {
        ledger.clear();
        let p1 = &ff.p[0];
        let signing = decode("k", &p1.keys.signing_public_key, None).unwrap();
        ledger.open_account(p1.user_id.clone(), signing, p1.root.clone()).unwrap();
    })));
    let locked = f.admit(&ledger, 4, vec![]);
    set(None);
    assert_eq!(message(locked), NOT_THIS_ACCOUNT);
    // A later chain committed meanwhile (a background sync): built on a head that is gone.
    let ledger = f.ledger(true, true);
    let ff = Arc::clone(&f);
    set(Some(Box::new(move |ledger: &AreaLedger| {
        let mut later = ff.h.clone();
        later.roster_with(
            &ff.p[0],
            vec![
                ff.p[0].entry(&[GroupRole::Billing, GroupRole::Members], 1, MemberStatus::Active),
                ff.p[1].entry(&[GroupRole::Billing], 1, MemberStatus::Active),
                ff.p[2].entry(&[GroupRole::Members], 1, MemberStatus::Active),
            ],
            None,
            Some(vec![]),
        );
        ledger.commit(accepted_of(&later, &ff.people())).unwrap();
    })));
    let moved = f.admit(&ledger, 4, vec![]);
    set(None);
    assert_eq!(moved.unwrap(), RosterCall::SyncFirst);
    // Only the family's key replaced meanwhile: the list made is signed with the one before it.
    let ledger = f.ledger(true, true);
    let ff = Arc::clone(&f);
    set(Some(Box::new(move |ledger: &AreaLedger| {
        let mut replaced = ff.h.clone();
        replaced.succession(&ff.p[0]);
        ledger.commit(accepted_of(&replaced, &ff.people())).unwrap();
    })));
    let replaced = f.admit(&ledger, 4, vec![]);
    set(None);
    assert_eq!(replaced.unwrap(), RosterCall::SyncFirst);
}

/* `h` as it goes on while a call built on it is signed: one more list, and its key replaced alone. */
fn moved_on(h: &History, signer: &Person, people: &[&Person]) -> [Arc<AcceptedRosters>; 2] {
    let (mut later, mut replaced) = (h.clone(), h.clone());
    later.roster_with(signer, h.statements.last().unwrap().members.clone(), None, Some(vec![]));
    replaced.succession(signer);
    [accepted_of(&later, people), accepted_of(&replaced, people)]
}

/* What `call` comes to when `happens` in the ledger right after it was signed. */
fn meanwhile<T>(happens: impl Fn(&AreaLedger) + 'static, call: impl FnOnce() -> T) -> T {
    AFTER_SIGNING.with(|cell| *cell.borrow_mut() = Some(Box::new(happens)));
    let made = call();
    AFTER_SIGNING.with(|cell| *cell.borrow_mut() = None);
    made
}

#[test]
fn owed_grants_are_not_given_back_once_the_list_or_the_key_moved_on_or_the_account_locked() {
    let f = family();
    let owed = OwedGrant {
        workspace_id: AREA.into(),
        user_id: f.p[1].user_id.clone(),
        kem_public_key: f.p[1].keys.kem_public_key.clone().unwrap(),
    };
    let grants = |ledger: &AreaLedger| {
        ledger.grants_body(f.me(), f.p[0].envelope.clone(), GROUP.into(), vec![owed.clone()])
    };
    for chain in moved_on(&f.h, &f.p[0], &f.people()) {
        let ledger = f.ledger(false, true);
        let made = meanwhile(move |at| at.commit(Arc::clone(&chain)).unwrap(), || grants(&ledger));
        assert_eq!(made.unwrap(), GrantsCall::SyncFirst);
    }
    let ledger = f.ledger(false, true);
    let locked = meanwhile(|at| at.clear(), || grants(&ledger));
    assert_eq!(locked.unwrap_err().to_string(), NOT_THIS_ACCOUNT);
}

#[test]
fn a_rebuilt_call_is_not_given_back_once_the_list_or_the_key_moved_on_or_the_account_locked() {
    let f = family();
    let rebuild = |happens: Box<dyn Fn(&AreaLedger)>| {
        let ledger = f.ledger(true, true);
        let call = staged(f.remove(&ledger, 2, rotations())).unwrap();
        let again = || {
            ledger.outbox_rebuild(
                f.me(),
                f.p[0].envelope.clone(),
                GROUP.into(),
                call.outbox_id.clone(),
                call.entry.clone(),
                vec![rotations().remove(0)],
            )
        };
        meanwhile(happens, again).unwrap_err().to_string()
    };
    for chain in moved_on(&f.h, &f.p[0], &f.people()) {
        assert_eq!(rebuild(Box::new(move |at| at.commit(Arc::clone(&chain)).unwrap())), NOT_FOLLOWING);
    }
    assert_eq!(rebuild(Box::new(|at| at.clear())), NOT_THIS_ACCOUNT);
}

#[test]
fn the_seed_is_kept_for_the_key_the_family_is_under_whatever_roster_and_never_across_a_lock() {
    let set = |hook: LedgerHook| AFTER_OPENING.with(|cell| *cell.borrow_mut() = hook);
    let f = Arc::new(family());
    // A later roster under the same key committed while the seal was opened: still that key's seed.
    let ledger = f.ledger(false, false);
    let ff = Arc::clone(&f);
    set(Some(Box::new(move |ledger: &AreaLedger| {
        let mut later = ff.h.clone();
        later.roster_with(
            &ff.p[0],
            vec![
                ff.p[0].entry(&[GroupRole::Billing, GroupRole::Members], 1, MemberStatus::Active),
                ff.p[1].entry(&[GroupRole::Billing], 1, MemberStatus::Active),
                ff.p[2].entry(&[GroupRole::Members], 1, MemberStatus::Active),
            ],
            None,
            Some(vec![]),
        );
        ledger.commit(accepted_of(&later, &ff.people())).unwrap();
    })));
    let opened = ledger.open_group_key(
        f.me(),
        GROUP.into(),
        f.own_seal(),
        f.p[0].ml_dsa(),
        None,
        f.p[0].envelope.clone(),
    );
    set(None);
    assert_eq!(opened.unwrap(), 1);
    assert_eq!(ledger.held_seed_versions(GROUP), vec![1]);
    // A lock and an unlock while it was opened: refused, nothing kept.
    let ledger = f.ledger(false, false);
    let ff = Arc::clone(&f);
    set(Some(Box::new(move |ledger: &AreaLedger| {
        ledger.clear();
        let p1 = &ff.p[0];
        ledger
            .open_account(
                p1.user_id.clone(),
                decode("k", &p1.keys.signing_public_key, None).unwrap(),
                p1.root.clone(),
            )
            .unwrap();
    })));
    let locked = ledger.open_group_key(
        f.me(),
        GROUP.into(),
        f.own_seal(),
        f.p[0].ml_dsa(),
        None,
        f.p[0].envelope.clone(),
    );
    set(None);
    assert_eq!(locked.unwrap_err().to_string(), NOT_THIS_ACCOUNT);
    assert!(ledger.held_seed_versions(GROUP).is_empty());
}

#[test]
fn the_outbox_entry_reads_back_as_the_same_bytes_after_a_relaunch_and_only_as_kept() {
    let f = family();
    let ledger = f.ledger(true, true);
    let call = staged(f.admit(&ledger, 4, vec![])).unwrap();
    let expected = OutboxCall::Send {
        outbox_id: call.outbox_id.clone(),
        route: call.route.clone(),
        body: call.body.clone(),
    };
    assert_eq!(f.open(&ledger, &call).unwrap(), expected);
    // A relaunch: a fresh ledger of the same account and settings reads the very same bytes, whatever
    // the family's chain (none committed yet: nothing to answer locally).
    let relaunched = AreaLedger::new();
    let p1 = &f.p[0];
    let signing = decode("k", &p1.keys.signing_public_key, None).unwrap();
    relaunched.open_account(p1.user_id.clone(), signing.clone(), p1.root.clone()).unwrap();
    relaunched.use_settings(p1.user_id.clone(), Some(HashMap::new()), f.contacts()).unwrap();
    assert_eq!(f.open(&relaunched, &call).unwrap(), expected);
    // The admin's pin of them changed (re-checked keys), or there is none: held, never sent.
    let changed = VerifiedPin { user_id: f.p[3].user_id.clone(), ..pin_of(&f.p[4]) };
    let rechecked = f.ledger_of(1, [(f.p[3].user_id.clone(), changed)].into(), true, true);
    let held = OutboxCall::Hold {
        outbox_id: call.outbox_id.clone(),
        route: call.route.clone(),
        reason: OutboxHold::OtherKeys,
    };
    assert_eq!(f.open(&rechecked, &call).unwrap(), held);
    assert_eq!(f.open(&f.ledger_of(1, HashMap::new(), true, true), &call).unwrap(), held);
    // Kept under another id: not this entry, deleted.
    let other_id = ledger.outbox_open(
        GROUP.into(),
        "f0f0f0f0-0000-4000-8000-000000000001".into(),
        p1.user_id.clone(),
        call.entry.clone(),
    );
    assert!(matches!(other_id, Err(CoreError::Sealed(_))));
    // Another family, another root (a master-key rotation): unreadable, deleted.
    let elsewhere = ledger.outbox_open(
        "0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b".into(),
        call.outbox_id.clone(),
        p1.user_id.clone(),
        call.entry.clone(),
    );
    assert!(matches!(elsewhere, Err(CoreError::Sealed(_))));
    let rotated = AreaLedger::new();
    rotated.open_account(p1.user_id.clone(), signing, vec![4; 32]).unwrap();
    assert!(matches!(f.open(&rotated, &call), Err(CoreError::Sealed(_))));
    // Asked for another account (an app's mistake), or locked: an input error, and the entry stays.
    let theirs =
        ledger.outbox_open(GROUP.into(), call.outbox_id.clone(), f.p[1].user_id.clone(), call.entry.clone());
    assert!(matches!(theirs, Err(CoreError::Input(_))));
    assert!(matches!(f.open(&AreaLedger::new(), &call), Err(CoreError::Input(_))));
}

#[test]
fn an_outbox_entry_is_held_or_lost_as_the_web_s_outbox_reads_it() {
    let f = family();
    let ledger = f.ledger(true, true);
    let call = staged(f.roles(&ledger, 2, MembersRole::Grant)).unwrap();
    let p1 = &f.p[0];
    let open = |value: &Value| {
        let sealed = outbox_entry_seal(&p1.root, &p1.user_id, GROUP, value).unwrap();
        ledger.outbox_open(GROUP.into(), call.outbox_id.clone(), p1.user_id.clone(), sealed)
    };
    let entry = crate::account::device_record::device_store_open_value(
        &p1.root,
        &p1.user_id,
        GROUP,
        OUTBOX,
        &call.entry,
    )
    .unwrap();
    let with = |key: &str, value: Value| {
        let mut out = entry.clone();
        out[key] = value;
        out
    };
    // The exact text is kept and given back; a web entry's object body reads too.
    assert_eq!(entry["body"], json!(call.body));
    assert!(matches!(open(&entry), Ok(OutboxCall::Send { .. })));
    let object = with("body", serde_json::from_str::<Value>(&call.body).unwrap());
    assert!(matches!(open(&object), Ok(OutboxCall::Send { .. })));
    let id = call.outbox_id.clone();
    let route = call.route.clone();
    assert_eq!(
        open(&with("state", json!("awaiting-check"))).unwrap(),
        OutboxCall::Hold { outbox_id: id.clone(), route: route.clone(), reason: OutboxHold::AwaitingCheck }
    );
    assert_eq!(
        open(&with("state", json!("committed"))).unwrap(),
        OutboxCall::Hold { outbox_id: id, route, reason: OutboxHold::Committed }
    );
    // Not an entry: another version, id or family, no body, a body that is no object, an unknown route.
    for broken in [
        with("v", json!(2)),
        with("id", json!("")),
        with("id", json!(7)),
        with("groupId", json!("0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b")),
        with("state", json!("sent")),
        with("body", json!(null)),
        with("body", json!("[1]")),
        with("stagedEnvelope", json!(null)),
        with("route", json!({ "kind": "join", "userId": f.p[1].user_id })),
        with("route", json!({ "kind": "member", "userId": "Not-An-Id" })),
    ] {
        assert!(matches!(open(&broken), Err(CoreError::Sealed(_))), "{broken}");
    }
}

#[test]
fn the_answer_table_moves_an_entry_only_on_a_definite_answer() {
    let at = |status, code: Option<&str>| outbox_step(status, code.map(str::to_string));
    assert_eq!(at(200, None), OutboxStep::Landed);
    assert_eq!(at(299, None), OutboxStep::Landed);
    assert_eq!(at(300, None), OutboxStep::Resend);
    assert_eq!(at(400, None), OutboxStep::Resend);
    assert_eq!(at(401, Some("signed-out")), OutboxStep::Resend);
    assert_eq!(at(429, Some("rate-limited")), OutboxStep::Resend);
    assert_eq!(at(499, Some("held")), OutboxStep::Refused);
    assert_eq!(at(500, Some("invalid")), OutboxStep::Resend);
    assert_eq!(at(409, Some("members-changed")), OutboxStep::MembershipMoved);
    assert_eq!(at(409, Some("left-due")), OutboxStep::MembershipMoved);
    assert_eq!(at(409, Some("rotating")), OutboxStep::Rebuild);
    assert_eq!(at(403, Some("forbidden")), OutboxStep::Refused);
    assert_eq!(at(404, Some("not-member")), OutboxStep::Wiped);
    assert_eq!(at(410, Some("not-member")), OutboxStep::Refused);
}

#[test]
fn the_admin_s_join_code_is_the_admitting_roster_s_and_only_for_the_keys_they_checked() {
    let f = family();
    let ledger = f.ledger(false, false);
    let chain = f.chain();
    let code = |ledger: &AreaLedger, who: usize, rosters: Vec<SignedGroupStatement>| {
        ledger.member_join_code(GROUP.into(), f.p[who - 1].user_id.clone(), rosters)
    };
    let all = f.h.rosters.clone();
    assert_eq!(
        code(&ledger, 2, all.clone()).unwrap(),
        MemberJoinCode::Code { roster_version: 2, code: code_at(&chain, 2).unwrap() }
    );
    // Never checked here: no code.
    assert_eq!(
        code(&f.ledger_of(1, HashMap::new(), false, false), 2, all.clone()).unwrap(),
        MemberJoinCode::NotPinned
    );
    // A pin of person 2 that holds person 3's keys: no code.
    let wrong = VerifiedPin { user_id: f.p[1].user_id.clone(), ..pin_of(&f.p[2]) };
    let other = f.ledger_of(1, [(f.p[1].user_id.clone(), wrong)].into(), false, false);
    assert_eq!(code(&other, 2, all.clone()).unwrap(), MemberJoinCode::OtherKeys { roster_version: 2 });
    assert_eq!(code(&ledger, 4, all.clone()).unwrap(), MemberJoinCode::NotAdmitted);
    // A roster beside the chain changes nothing; one of the run left out is refused.
    let mut beside = all.clone();
    let mut fork = f.h.clone();
    fork.statements.pop();
    fork.rosters.pop();
    fork.roster_with(
        &f.p[0],
        vec![
            f.p[0].entry(&[GroupRole::Billing, GroupRole::Members], 1, MemberStatus::Active),
            f.p[1].entry(&[GroupRole::Billing], 1, MemberStatus::Active),
        ],
        None,
        Some(vec![]),
    );
    beside.push(fork.rosters[1].clone());
    assert_eq!(
        code(&ledger, 2, beside).unwrap(),
        MemberJoinCode::Code { roster_version: 2, code: code_at(&chain, 2).unwrap() }
    );
    assert!(code(&ledger, 2, vec![all[0].clone()]).is_err());
    // Nothing committed: sync first, no code.
    let uncommitted = f.ledger(false, false);
    uncommitted.uncommit(GROUP.into(), false);
    assert_eq!(code(&uncommitted, 2, all).unwrap(), MemberJoinCode::SyncFirst);
}

#[test]
fn owed_grants_are_each_folder_s_current_key_from_any_active_member() {
    let f = family();
    // Person 2, a plain member, owes person 3 both live folders (route 3's due.grants).
    let ledger = f.ledger_of(2, HashMap::new(), false, true);
    let owed = |workspace_id: &str, who: usize| OwedGrant {
        workspace_id: workspace_id.into(),
        user_id: f.p[who - 1].user_id.clone(),
        kem_public_key: f.p[who - 1].keys.kem_public_key.clone().unwrap(),
    };
    let grants = |ledger: &AreaLedger, missing| {
        ledger.grants_body(f.me_of(2), f.p[1].envelope.clone(), GROUP.into(), missing)
    };
    let GrantsCall::Grants { requests } = grants(&ledger, vec![owed(AREA, 3), owed(&third(), 3)]).unwrap()
    else {
        panic!("granted");
    };
    assert_eq!(
        requests.iter().map(|r| r.workspace_id.clone()).collect::<Vec<_>>(),
        vec![AREA.to_string(), third()]
    );
    let chain = f.chain();
    let mut opened = vec![];
    for request in &requests {
        let body: Value = serde_json::from_str(&request.body).unwrap();
        for grant in body["grants"].as_array().unwrap() {
            assert_eq!(grant["workspaceId"], json!(request.workspace_id));
        }
        // Granted by person 2: opened under their keys.
        for grant in body["grants"].as_array().unwrap() {
            let grantee = &f.p[2];
            let ws = grant["workspaceId"].as_str().unwrap().to_string();
            let key = area_grant_open(
                decode("k", grant["envelope"].as_str().unwrap(), None).unwrap(),
                AreaGrantContext {
                    group_id: GROUP.into(),
                    workspace_id: ws.clone(),
                    workspace_key_version: grant["workspaceKeyVersion"].as_u64().unwrap(),
                    grantee_user_id: grantee.user_id.clone(),
                    grantee_key_version: 1,
                    granter_user_id: f.p[1].user_id.clone(),
                    roster_version: 2,
                    roster_digest: chain.roster_digest.clone(),
                },
                Arc::clone(&chain),
                if ws == AREA { AREA_SEED.into() } else { THIRD_SEED.into() },
                f.p[1].ml_dsa(),
                None,
                grantee.user_id.clone(),
                1,
                grantee.keys.clone(),
            )
            .unwrap();
            opened.push((ws, grant["workspaceKeyVersion"].as_u64().unwrap(), key.to_vec()));
        }
    }
    opened.sort();
    let mut expected = vec![(AREA.to_string(), 1, AREA_KEY.to_vec()), (third(), 2, third_key(2))];
    expected.sort();
    assert_eq!(opened, expected);
    // A folder this device has not opened, beside one it has: open it first, never another folder's key.
    let only_area = f.ledger_of(2, HashMap::new(), false, false);
    only_area.open_area(GROUP.into(), AREA.into(), AREA_SEED.into(), 1, AREA_KEY.to_vec(), 1).unwrap();
    assert_eq!(grants(&only_area, vec![owed(&third(), 3)]).unwrap(), GrantsCall::OpenFoldersFirst);
    // Someone not in the family now: refused; a folder not opened here: open it first; no chain: sync.
    assert!(grants(&ledger, vec![owed(AREA, 4)]).is_err());
    assert_eq!(
        grants(&f.ledger_of(2, HashMap::new(), false, false), vec![owed(AREA, 3)]).unwrap(),
        GrantsCall::OpenFoldersFirst
    );
    let uncommitted = f.ledger_of(2, HashMap::new(), false, true);
    uncommitted.uncommit(GROUP.into(), false);
    assert_eq!(grants(&uncommitted, vec![owed(AREA, 3)]).unwrap(), GrantsCall::SyncFirst);
}

#[test]
fn only_the_current_group_key_s_seed_is_kept_and_a_later_key_or_a_forget_drops_it() {
    let f = family();
    let ledger = f.ledger(true, false);
    assert_eq!(ledger.held_seed_versions(GROUP), vec![1]);
    // Sealed to another identity than the one given: refused, nothing kept.
    let fresh = f.ledger(false, false);
    let refused = fresh.open_group_key(
        f.me(),
        GROUP.into(),
        f.own_seal(),
        f.p[0].ml_dsa(),
        None,
        f.p[1].envelope.clone(),
    );
    assert!(refused.is_err());
    assert!(fresh.held_seed_versions(GROUP).is_empty());
    // A commit that replaces the key drops the seed of the old one.
    let mut later = f.h.clone();
    later.roster_with(
        &f.p[0],
        vec![
            f.p[0].entry(&[GroupRole::Billing, GroupRole::Members], 1, MemberStatus::Active),
            f.p[1].entry(&[], 1, MemberStatus::Active),
            f.p[2].entry(&[], 1, MemberStatus::Active),
        ],
        None,
        Some(vec![]),
    );
    later.succession(&f.p[0]);
    ledger.commit(accepted_of(&later, &f.people())).unwrap();
    assert!(ledger.held_seed_versions(GROUP).is_empty());
    // A seal of a key the family has replaced opens, but its seed is not kept: it signs nothing now.
    let at_two = AreaLedger::new();
    let p1 = &f.p[0];
    at_two
        .open_account(
            p1.user_id.clone(),
            decode("k", &p1.keys.signing_public_key, None).unwrap(),
            p1.root.clone(),
        )
        .unwrap();
    at_two.commit(accepted_of(&later, &f.people())).unwrap();
    assert_eq!(
        at_two
            .open_group_key(f.me(), GROUP.into(), f.own_seal(), p1.ml_dsa(), None, p1.envelope.clone())
            .unwrap(),
        1
    );
    assert!(at_two.held_seed_versions(GROUP).is_empty());
    let kept = f.ledger(true, false);
    crate::groups::area_ledger::forget_fully(&kept, GROUP);
    assert!(kept.held_seed_versions(GROUP).is_empty());
    let cleared = f.ledger(true, false);
    cleared.clear();
    assert!(cleared.held_seed_versions(GROUP).is_empty());
}

#[test]
fn a_member_whose_entry_still_names_their_earlier_keys_folds_them_in_before_any_other_call() {
    let f = family();
    let (next, _) = f.p[0].succeed();
    // The account unlocked with its new identity; the family's entry still names the earlier one.
    let ledger = AreaLedger::new();
    let signing = decode("k", &next.keys.signing_public_key, None).unwrap();
    ledger.open_account(next.user_id.clone(), signing, next.root.clone()).unwrap();
    ledger
        .use_settings(next.user_id.clone(), Some([(GROUP.to_string(), f.pin())].into()), f.contacts())
        .unwrap();
    let me = OwnIdentities {
        user_id: next.user_id.clone(),
        identities: vec![f.p[0].served_keys(), next.served_keys()],
    };
    let accepted = ledger.accept_served(
        me.clone(),
        GROUP.into(),
        None,
        f.served(f.h.rosters.clone()),
        FamilyGuard::Absent,
        CHECKED.into(),
    );
    assert!(matches!(accepted, Ok(ServedAcceptance::Accepted { .. })), "{accepted:?}");
    ledger
        .open_group_key(
            me.clone(),
            GROUP.into(),
            f.own_seal(),
            f.p[0].ml_dsa(),
            None,
            f.p[0].envelope.clone(),
        )
        .unwrap();
    let refused = ledger.roles_body(
        me,
        next.envelope.clone(),
        GROUP.into(),
        7,
        f.p[1].user_id.clone(),
        MembersRole::Grant,
        f.kems(),
    );
    assert_eq!(message(refused), STALE_ENTRY);
}

#[test]
fn an_entry_is_superseded_only_by_a_head_that_passed_through_its_own_and_its_id_compares_without_case() {
    let f = family();
    let ledger = f.ledger(true, true);
    let call = staged(f.roles(&ledger, 2, MembersRole::Grant)).unwrap();
    let p1 = &f.p[0];
    let entry = crate::account::device_record::device_store_open_value(
        &p1.root,
        &p1.user_id,
        GROUP,
        OUTBOX,
        &call.entry,
    )
    .unwrap();
    let previous = entry["previousRosterDigest"].as_str().unwrap().to_string();
    let read = |id: &str, head: Vec<String>| outbox_entry_read(&entry, GROUP, Some(id), None, Some(&head));
    // A head that never held the call's own head (another history, a cut): no local answer, the bytes go.
    assert!(matches!(read(&call.outbox_id, vec!["elsewhere".into()]), Some(OutboxCall::Send { .. })));
    // One that passed through it and moved on: superseded.
    assert!(matches!(
        read(&call.outbox_id, vec![previous.clone(), "later".into()]),
        Some(OutboxCall::Superseded { .. })
    ));
    // The kept id in capitals is the same entry.
    assert!(matches!(read(&call.outbox_id.to_uppercase(), vec![previous]), Some(OutboxCall::Send { .. })));
}

#[test]
fn owed_grants_are_made_once_whatever_the_case_of_their_ids() {
    let f = family();
    let ledger = f.ledger_of(2, HashMap::new(), false, true);
    let owed = OwedGrant {
        workspace_id: AREA.to_uppercase(),
        user_id: f.p[2].user_id.to_uppercase(),
        kem_public_key: f.p[2].keys.kem_public_key.clone().unwrap(),
    };
    let GrantsCall::Grants { requests } = ledger
        .grants_body(f.me_of(2), f.p[1].envelope.clone(), GROUP.into(), vec![owed.clone(), owed])
        .unwrap()
    else {
        panic!("granted");
    };
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].workspace_id, AREA);
    let body: Value = serde_json::from_str(&requests[0].body).unwrap();
    assert_eq!(body["grants"].as_array().unwrap().len(), 1);
}

/*
 * First-seen pins all hold "" as their fingerprint, so an admission is told by
 * the key commitment it was staged over (docs/optional-verification.md 2.2):
 * a Continue between staging and sending moves the pin to other keys, and the
 * grants sealed to the old ones must never go, here or after a relaunch.
 */
#[test]
fn a_kept_admission_goes_only_to_the_keys_it_was_staged_over_by_their_commitment() {
    let f = family();
    let ledger = f.ledger(true, true);
    let call = staged(f.admit(&ledger, 4, vec![])).unwrap();
    let p1 = &f.p[0];
    let staged_pin = pin_of(&f.p[3]);
    let commitment = |pin: &VerifiedPin| {
        crate::key_commitment(crate::PinKeys {
            key_version: Some(pin.key_version),
            encryption_public_key: pin.encryption_public_key.clone(),
            signing_public_key: pin.signing_public_key.clone(),
            ml_dsa_public_key_hash: Some(pin.ml_dsa_public_key_hash.clone()),
            kem_public_key_hash: Some(pin.kem_public_key_hash.clone()),
            fingerprint: String::new(),
            only_version2: vec![],
        })
        .unwrap()
    };
    // The entry names the keys by their commitment, and not by the pin's fingerprint.
    let entry = crate::account::device_record::device_store_open_value(
        &p1.root,
        &p1.user_id,
        GROUP,
        OUTBOX,
        &call.entry,
    )
    .unwrap();
    assert_eq!(entry["admits"], json!({ "userId": f.p[3].user_id, "keys": commitment(&staged_pin) }));
    let send = OutboxCall::Send {
        outbox_id: call.outbox_id.clone(),
        route: call.route.clone(),
        body: call.body.clone(),
    };
    let held = OutboxCall::Hold {
        outbox_id: call.outbox_id.clone(),
        route: call.route.clone(),
        reason: OutboxHold::OtherKeys,
    };
    // After a relaunch with the admin's pin of them first-seen over other keys: held, never sent.
    let other = pin_of(&f.p[4]);
    let first_seen = VerifiedPin { fingerprint: String::new(), ..staged_pin.clone() };
    let moved = [
        (
            "their X25519 and Ed25519 keys",
            VerifiedPin {
                encryption_public_key: other.encryption_public_key.clone(),
                signing_public_key: other.signing_public_key.clone(),
                ..first_seen.clone()
            },
        ),
        (
            "only their ML-DSA and ML-KEM keys",
            VerifiedPin {
                ml_dsa_public_key_hash: other.ml_dsa_public_key_hash.clone(),
                kem_public_key_hash: other.kem_public_key_hash.clone(),
                ..first_seen.clone()
            },
        ),
        (
            "only their ML-KEM key",
            VerifiedPin { kem_public_key_hash: other.kem_public_key_hash.clone(), ..first_seen.clone() },
        ),
    ];
    for (what, pin) in moved {
        let relaunched = f.ledger_of(1, [(f.p[3].user_id.clone(), pin)].into(), true, true);
        assert_eq!(f.open(&relaunched, &call).unwrap(), held, "{what}");
    }
    // The same keys, first-seen now: still the keys it was staged over.
    let same = f.ledger_of(1, [(f.p[3].user_id.clone(), first_seen)].into(), true, true);
    assert_eq!(f.open(&same, &call).unwrap(), send);

    // Entries as other versions kept them, read with the admin's pin by its commitment.
    let user = f.p[3].user_id.as_str();
    let read = |admits: Value, keys: &str| {
        let mut kept = entry.clone();
        kept["admits"] = admits;
        outbox_entry_read(&kept, GROUP, Some(&call.outbox_id), Some((user, keys)), None)
    };
    let (theirs, others) = (commitment(&staged_pin), commitment(&other));
    // From before: only `fingerprint`, sent exactly when the pin's key commitment is it.
    let older = json!({ "userId": user, "fingerprint": staged_pin.fingerprint });
    assert_eq!(read(older.clone(), &theirs), Some(send.clone()));
    assert_eq!(read(older, &others), Some(held.clone()));
    // A first-seen pin's "" matches nothing, not even another "".
    let blank = json!({ "userId": user, "fingerprint": "" });
    assert_eq!(read(blank.clone(), ""), Some(held.clone()));
    assert_eq!(read(blank, &theirs), Some(held.clone()));
    // Both fields: `keys` decides, `fingerprint` is ignored; `keys` not a string holds.
    let both = json!({ "userId": user, "keys": others, "fingerprint": staged_pin.fingerprint });
    assert_eq!(read(both.clone(), &theirs), Some(held.clone()));
    assert_eq!(read(both, &others), Some(send.clone()));
    let broken = json!({ "userId": user, "keys": null, "fingerprint": staged_pin.fingerprint });
    assert_eq!(read(broken, &theirs), Some(held));
}

/* Core 5b ------------------------------------------------------------------- */

const AREA_ROOT: &str = "0e0e0e0e-0000-4000-8000-0000000000a1";
const THIRD_ROOT: &str = "0e0e0e0e-0000-4000-8000-0000000000a3";
const AREA_ROOT_KEY: [u8; 32] = [61; 32];
const THIRD_ROOT_KEY: [u8; 32] = [64; 32];
/* Person 1's account key, rotated once: its self-grants name 2 while their identity is still at 1. */
const ACCOUNT_KEY: u64 = 2;
const TAGS: &str = r#"{"version":2,"tags":[{"id":"t1","name":"Recipes"}],"items":{}}"#;

/* A folder's root as the rotation work serves it: its key under the area key at `version`, its name under its key. */
fn root_at(
    workspace_id: &str,
    node_id: &str,
    version: u64,
    area_key: &[u8],
    root_key: &[u8],
) -> RotatingNode {
    let ctx = crate::drive::drive::NodeKeyContext {
        workspace_id: workspace_id.into(),
        node_id: node_id.into(),
        parent_id: workspace_id.into(),
        parent_key_epoch: version,
        key_epoch: version,
    };
    let metadata = crate::drive::drive::metadata_seal(
        crate::drive::drive::MetadataContext {
            workspace_id: workspace_id.into(),
            node_id: node_id.into(),
            metadata_version: 1,
        },
        root_key.to_vec(),
        crate::drive::drive::NodeMetadata {
            name: "Family".into(),
            mime: None,
            size: None,
            modified: None,
            attributes: Default::default(),
        },
    )
    .unwrap();
    RotatingNode {
        node_id: node_id.into(),
        parent_id: workspace_id.into(),
        parent_key_epoch: version + 1,
        key_epoch: version,
        wrapped_parent_key_epoch: version,
        key_envelope: crate::drive::drive::node_wrap(ctx, area_key.to_vec(), root_key.to_vec()).unwrap(),
        kind: crate::NodeKind::Folder,
        metadata_version: 1,
        metadata_envelope: metadata,
        metadata_signer: None,
        metadata_signature: None,
        metadata_rekey: None,
        versions: vec![],
        share_ids: vec![],
        link_ids: vec![],
        shares: vec![],
        links: vec![],
        metadata_unopened: false,
        again_at: None,
        name_before: None,
        parts: None,
        change_seq: None,
        history: None,
    }
}

fn document(workspace_id: &str, kind: &str, version: u64, key: &[u8], text: &str) -> ServedDocument {
    let ctx = crate::drive::drive::DocumentContext {
        workspace_id: workspace_id.into(),
        kind: kind.into(),
        version,
    };
    ServedDocument {
        kind: kind.into(),
        version,
        envelope: crate::drive::drive::document_seal(ctx, key.to_vec(), text.into()).unwrap(),
    }
}

/* Every live folder's rotation: AREA (key 1) with its tags, THIRD (key 2) with tags nobody can open. */
fn rotations() -> Vec<AreaRotation> {
    vec![
        AreaRotation {
            workspace_id: AREA.into(),
            target_epoch: 9,
            root: root_at(AREA, AREA_ROOT, 1, &AREA_KEY, &AREA_ROOT_KEY),
            change_seq: 4,
            documents: vec![document(AREA, "tags", 3, &AREA_KEY, TAGS)],
            family_shares: None,
            links_seen: 0,
        },
        AreaRotation {
            workspace_id: third(),
            target_epoch: 9,
            root: root_at(&third(), THIRD_ROOT, 2, &third_key(2), &THIRD_ROOT_KEY),
            change_seq: 5,
            documents: vec![ServedDocument { kind: "tags".into(), version: 1, envelope: vec![7; 80] }],
            family_shares: None,
            links_seen: 0,
        },
    ]
}

impl Family {
    fn remove(
        &self,
        ledger: &AreaLedger,
        who: usize,
        rotations: Vec<AreaRotation>,
    ) -> CoreResult<RosterCall> {
        ledger.removal_body(
            self.me(),
            self.p[0].envelope.clone(),
            GROUP.into(),
            7,
            self.p[who - 1].user_id.clone(),
            rotations,
            vec![],
            AlsoOnList::default(),
            ACCOUNT_KEY,
            self.kems(),
        )
    }
}

/* What a rotation wire opens to with the folder's new key: (new root key, previous root key, root name, documents). */
type OpenedRotation = (Vec<u8>, Vec<u8>, String, Vec<(String, u64, String)>);

fn opened_rotation(wire: &Value, area_key: &[u8]) -> OpenedRotation {
    let workspace_id = wire["workspaceId"].as_str().unwrap();
    let node_id = wire["root"]["id"].as_str().unwrap();
    let to_version = wire["toVersion"].as_u64().unwrap();
    let target = wire["targetEpoch"].as_u64().unwrap();
    let d = |value: &Value| decode("k", value.as_str().unwrap(), None).unwrap();
    let ctx = |key_epoch| crate::drive::drive::NodeKeyContext {
        workspace_id: workspace_id.into(),
        node_id: node_id.into(),
        parent_id: workspace_id.into(),
        parent_key_epoch: to_version,
        key_epoch,
    };
    let root =
        crate::drive::drive::node_open(ctx(target), area_key.to_vec(), d(&wire["root"]["keyEnvelope"]))
            .unwrap();
    let previous_epoch = if workspace_id == AREA { 1 } else { 2 };
    let previous = crate::drive::drive::previous_root_key_open(
        ctx(previous_epoch),
        area_key.to_vec(),
        d(&wire["previousRootKeyEnvelope"]),
    )
    .unwrap();
    let name = crate::drive::drive::metadata_open(
        crate::drive::drive::MetadataContext {
            workspace_id: workspace_id.into(),
            node_id: node_id.into(),
            metadata_version: 1,
        },
        root.clone(),
        d(&wire["root"]["rotated"]["metadataEnvelope"]),
    )
    .unwrap()
    .name;
    let documents = wire["documents"]
        .as_array()
        .unwrap()
        .iter()
        .map(|doc| {
            let version = doc["version"].as_u64().unwrap() + 1;
            let kind = doc["kind"].as_str().unwrap().to_string();
            let ctx = crate::drive::drive::DocumentContext {
                workspace_id: workspace_id.into(),
                kind: kind.clone(),
                version,
            };
            (
                kind,
                version,
                crate::drive::drive::document_open(ctx, area_key.to_vec(), d(&doc["envelope"])).unwrap(),
            )
        })
        .collect();
    (root, previous, name, documents)
}

#[test]
fn a_removal_rotates_every_live_folder_and_grants_the_new_keys_only_to_those_who_stay() {
    let f = family();
    let ledger = f.ledger(true, true);
    let call = staged(f.remove(&ledger, 2, rotations())).unwrap();
    assert_eq!(call.route, ChainRoute::Remove { user_id: f.p[1].user_id.clone(), ends_lapsed: vec![] });
    // THIRD's tags never opened: carried on empty, and said.
    assert_eq!(call.replaced, vec![ReplacedDocument { workspace_id: third(), kind: "tags".into() }]);
    let body = body_of(&call);
    let after = after_body(&f, &body);
    assert_eq!(after.roster.entry(&f.p[1].user_id).unwrap().status, MemberStatus::Left);
    // Person 2 held no `members`: no succession, the family key stays.
    assert!(body.get("succession").is_none() && body.get("seals").is_none());
    // Each new key to persons 1 and 3 (everyone active after), never to person 2.
    let grants = open_grants(&f, &after, &body["grants"]);
    let mut to: Vec<(String, String, u64)> =
        grants.iter().map(|(who, at, version, _)| (who.clone(), at.clone(), *version)).collect();
    to.sort();
    let mut expected = vec![
        (f.p[0].user_id.clone(), AREA.to_string(), 2),
        (f.p[2].user_id.clone(), AREA.to_string(), 2),
        (f.p[0].user_id.clone(), third(), 3),
        (f.p[2].user_id.clone(), third(), 3),
    ];
    expected.sort();
    assert_eq!(to, expected);
    let key_of = |at: &str| grants.iter().find(|(_, ws, _, _)| ws == at).unwrap().3.clone();
    assert!(grants.iter().all(|(_, ws, _, key)| *key == key_of(ws)));
    for wire in body["rotations"].as_array().unwrap() {
        let workspace_id = wire["workspaceId"].as_str().unwrap();
        let (root, previous, name, documents) = opened_rotation(wire, &key_of(workspace_id));
        // The root under its new key (the roster's root commitment), the old one wrapped as its previous.
        assert_eq!(
            after.area_roots.get(workspace_id).unwrap().last(),
            Some(&Some(area_root_commitment(&root).unwrap()))
        );
        let old = if workspace_id == AREA { AREA_ROOT_KEY.to_vec() } else { THIRD_ROOT_KEY.to_vec() };
        assert_eq!(previous, old);
        assert_eq!(name, "Family");
        if workspace_id == AREA {
            assert_eq!(documents, vec![("tags".to_string(), 4, TAGS.to_string())]);
        } else {
            assert_eq!(
                documents,
                vec![("tags".to_string(), 2, r#"{"version":2,"tags":[],"items":{}}"#.to_string())]
            );
        }
        // The self-grant names the account key (2), never the identity's key version (1).
        assert_eq!(wire["selfGrant"]["keyVersion"], json!(ACCOUNT_KEY));
        assert!(wire["selfGrant"]["encryptedKey"].is_string());
    }
    assert!(body["grants"].as_array().unwrap().iter().all(|grant| grant["granteeKeyVersion"] == json!(1)));
    // An account key version no self-grant can name is refused before anything is built.
    for version in [0, 1 << 53] {
        let refused = ledger.removal_body(
            f.me(),
            f.p[0].envelope.clone(),
            GROUP.into(),
            7,
            f.p[1].user_id.clone(),
            rotations(),
            vec![],
            AlsoOnList::default(),
            version,
            f.kems(),
        );
        assert_eq!(message(refused), "Invalid account key version.");
    }
}

/*
 * A document the web reads goes on as written, whatever a serde_json::Value would refuse (a tag
 * named by a lone surrogate, a number past an f64); one JSON.parse refuses (a trailing no-break
 * space is no JSON whitespace) goes on empty, as the worker carries it.
 */
#[test]
fn a_rotation_carries_every_document_the_web_reads_as_written() {
    const ODD: &str = r#"{"version":2,"tags":[{"id":"t1","name":"\ud800"}],"items":{},"n":1e400}"#;
    let f = family();
    let ledger = f.ledger(true, true);
    let mut all = rotations();
    all[0].documents = vec![document(AREA, "tags", 3, &AREA_KEY, ODD)];
    all[1].documents = vec![document(&third(), "tags", 1, &third_key(2), "{\"version\":2}\u{a0}")];
    let call = staged(f.remove(&ledger, 2, all)).unwrap();
    assert_eq!(call.replaced, vec![ReplacedDocument { workspace_id: third(), kind: "tags".into() }]);
    let body = body_of(&call);
    let after = after_body(&f, &body);
    let grants = open_grants(&f, &after, &body["grants"]);
    let key_of = |at: &str| grants.iter().find(|(_, ws, _, _)| ws == at).unwrap().3.clone();
    let wire =
        body["rotations"].as_array().unwrap().iter().find(|w| w["workspaceId"] == json!(AREA)).unwrap();
    let (_, _, _, documents) = opened_rotation(wire, &key_of(AREA));
    assert_eq!(documents, vec![("tags".to_string(), 4, ODD.to_string())]);
}

/* What opens a folder's links goes on as it is; what opens for nobody must not keep a member in. */
#[test]
fn a_removal_carries_the_folder_s_links_and_is_not_stopped_by_junk_in_their_place() {
    const LINKS: &str = r#"{"format":2,"links":"a newer app’s"}"#;
    let f = family();
    let ledger = f.ledger(true, true);
    let mut all = rotations();
    all[0].documents = vec![document(AREA, "add-links", 3, &AREA_KEY, LINKS)];
    all[1].documents = vec![ServedDocument { kind: "add-links".into(), version: 8, envelope: vec![7; 300] }];
    let call = staged(f.remove(&ledger, 2, all)).unwrap();
    assert_eq!(call.replaced, vec![ReplacedDocument { workspace_id: third(), kind: "add-links".into() }]);
    // What opened counts as read here, whatever comes of the removal; junk says nothing of how new the list is.
    let read = vec![LinksRead { workspace_id: AREA.into(), version: 3 }];
    assert_eq!(ledger.links_read_here(), read);
    // Also where the call then can't be made.
    let ledger = f.ledger(true, true);
    let mut all = rotations();
    all[0].documents = vec![document(AREA, "add-links", 3, &AREA_KEY, LINKS)];
    all[1].documents = vec![ServedDocument { kind: "settings".into(), version: 8, envelope: vec![7; 300] }];
    assert!(f.remove(&ledger, 2, all).is_err());
    assert_eq!(ledger.links_read_here(), read);
    let body = body_of(&call);
    let grants = open_grants(&f, &after_body(&f, &body), &body["grants"]);
    for (area, version, text) in [(AREA.to_string(), 4, LINKS), (third(), 9, r#"{"format":1,"links":{}}"#)] {
        let key = &grants.iter().find(|(_, ws, _, _)| *ws == area).unwrap().3;
        let wires = body["rotations"].as_array().unwrap();
        let wire = wires.iter().find(|wire| wire["workspaceId"] == json!(area)).unwrap();
        let (_, _, _, documents) = opened_rotation(wire, key);
        assert_eq!(documents, vec![("add-links".to_string(), version, text.to_string())]);
    }
}

/* Sealed again as the next version, an older list would pass for the newest, with links that were taken out. */
#[test]
fn a_removal_carries_no_list_of_links_older_than_the_one_read_here() {
    const LINKS: &str = r#"{"format":1,"links":{},"of":"before"}"#;
    let f = family();
    const NONE: &str = r#"{"format":1,"links":{}}"#;
    // Read since the unlock, or kept by the app from before it: either counts.
    for (here, kept, goes_on) in [(3, 0, LINKS), (4, 0, NONE), (0, 3, LINKS), (0, 4, NONE), (4, 3, NONE)] {
        let seen = format!("{here} here, {kept} kept");
        let ledger = f.ledger(true, true);
        ledger.links_seen(AREA, here);
        let mut all = rotations();
        all[0].documents = vec![document(AREA, "add-links", 3, &AREA_KEY, LINKS)];
        all[0].links_seen = kept;
        let call = staged(f.remove(&ledger, 2, all)).unwrap();
        let emptied = call.replaced.iter().any(|one| one.workspace_id == AREA);
        assert_eq!(emptied, goes_on != LINKS, "{seen}");
        let body = body_of(&call);
        let grants = open_grants(&f, &after_body(&f, &body), &body["grants"]);
        let key = &grants.iter().find(|(_, ws, _, _)| *ws == AREA).unwrap().3;
        let wires = body["rotations"].as_array().unwrap();
        let wire = wires.iter().find(|wire| wire["workspaceId"] == json!(AREA)).unwrap();
        let (_, _, _, documents) = opened_rotation(wire, key);
        assert_eq!(documents, vec![("add-links".to_string(), 4, goes_on.to_string())], "{seen}");
    }
}

/* A call says only what it was given: what it lacks is for the server to name and for the app to read. */
#[test]
fn a_removal_given_no_list_of_links_names_none_and_makes_none_of_what_was_read_before() {
    let f = family();
    let ledger = f.ledger(true, true);
    ledger.links_seen(AREA, 4);
    let mut all = rotations();
    all[0].links_seen = 5;
    let call = staged(f.remove(&ledger, 2, all)).unwrap();
    assert_eq!(ledger.links_read_here(), vec![LinksRead { workspace_id: AREA.into(), version: 4 }]);
    assert!(call.replaced.iter().all(|one| one.kind == "tags"));
    for wire in body_of(&call)["rotations"].as_array().unwrap() {
        let kinds: Vec<_> = wire["documents"].as_array().unwrap().iter().map(|one| &one["kind"]).collect();
        assert_eq!(kinds, ["tags"]);
    }
}

#[test]
fn a_removal_that_leaves_a_live_folder_unrotated_is_refused_before_anything_is_signed() {
    let f = family();
    let ledger = f.ledger(true, true);
    let all = rotations();
    // THIRD left out, AREA twice, and none at all: refused alike.
    assert_eq!(message(f.remove(&ledger, 2, vec![all[0].clone()])), EVERY_FOLDER);
    assert_eq!(message(f.remove(&ledger, 2, vec![all[0].clone(), all[0].clone()])), EVERY_FOLDER);
    assert_eq!(message(f.remove(&ledger, 2, vec![])), EVERY_FOLDER);
    // The deleted folder named in THIRD's place.
    let mut deleted = all[1].clone();
    deleted.workspace_id = SECOND.into();
    assert_eq!(message(f.remove(&ledger, 2, vec![all[0].clone(), deleted])), EVERY_FOLDER);
    // Someone not in the family now.
    assert_eq!(message(f.remove(&ledger, 4, rotations())), NOT_IN);
    // A folder not open here: asked for first, before anything is signed.
    assert_eq!(f.remove(&f.ledger(true, false), 2, rotations()).unwrap(), RosterCall::OpenFoldersFirst);
}

#[test]
fn removing_a_manager_replaces_the_family_key_and_seals_it_only_to_those_who_keep_it() {
    let f = family();
    let ledger = f.ledger(true, true);
    let body = body_of(&staged(f.remove(&ledger, 3, rotations())).unwrap());
    let after = after_body(&f, &body);
    assert_eq!(after.group_key_version, 2);
    let seals = body["seals"].as_array().unwrap();
    assert_eq!(seals.len(), 1);
    assert_eq!(seals[0]["holderUserId"], json!(f.p[0].user_id));
}

/* A manager on version 2, in a family whose key another manager already made larger (docs/identity-v3-design.md 3). */
#[test]
fn a_manager_on_version_2_replaces_a_larger_family_key_by_another_larger_one() {
    let larger = History { format: 2, larger_from: Some(1), ..History::new() };
    let f = family_in(larger, &[GroupRole::Members], &[]);
    let ledger = f.ledger(true, true);
    let body = body_of(&staged(f.remove(&ledger, 3, rotations())).unwrap());
    let after = after_body(&f, &body);
    assert_eq!(after.group_key_version, 2);
    assert_eq!(decode("k", &after.group_key.ml_dsa_public_key, None).unwrap().len(), 2592);
    let seed = open_seal(&f, &after, &body["seals"][0], 1).unwrap();
    assert_ne!(seed, f.h.seeds[0]);
}

#[test]
fn a_deletion_carries_exactly_one_tombstone_and_nothing_else() {
    let f = family();
    let ledger = f.ledger(true, true);
    let call = staged(ledger.area_delete_body(
        f.me(),
        f.p[0].envelope.clone(),
        GROUP.into(),
        7,
        AREA.into(),
        None,
        f.kems(),
    ))
    .unwrap();
    assert_eq!(call.route, ChainRoute::Delete { workspace_id: AREA.into() });
    let body = body_of(&call);
    let mut keys: Vec<&String> = body.as_object().unwrap().keys().collect();
    keys.sort();
    assert_eq!(keys, vec!["expectedRevision", "roster"]);
    let roster = parse_roster(&signed_of(&body["roster"]).statement).unwrap();
    assert_eq!(roster.areas.len(), 1);
    assert!(roster.areas[0].retired && roster.areas[0].workspace_id == AREA);
    assert!(after_body(&f, &body).retired_areas.contains(&AREA.to_string()));
    // A folder already deleted, or never the family's: refused before signing.
    let delete = |workspace_id: &str| {
        message(ledger.area_delete_body(
            f.me(),
            f.p[0].envelope.clone(),
            GROUP.into(),
            7,
            workspace_id.into(),
            None,
            f.kems(),
        ))
    };
    assert_eq!(delete(SECOND), NOT_ON_LIST);
    assert_eq!(delete("f0f0f0f0-0000-4000-8000-00000000000f"), NOT_ON_LIST);
}

/* The server deletes nothing where more waits than the body says, and a deletion kept offline is sent from its entry. */
#[test]
fn a_deletion_says_what_waited_there_and_says_it_again_from_its_entry() {
    let f = family();
    let ledger = f.ledger(true, true);
    let delete = |waiting: Vec<WaitingTold>| {
        let (me, identity) = (f.me(), f.p[0].envelope.clone());
        let call =
            ledger.area_delete_body(me, identity, GROUP.into(), 7, AREA.into(), Some(waiting), f.kems());
        staged(call).unwrap()
    };
    let link = |link_id: &str, files: u32, until: &str| WaitingTold {
        link_id: link_id.into(),
        files,
        until: until.into(),
    };
    let call = delete(vec![
        link("0c0c0c0c-0000-4000-8000-000000000001", 3, "2027-01-02T09:00:00.123450Z"),
        link("0c0c0c0c-0000-4000-8000-000000000002", 1, "2026-12-30T23:59:59.000000Z"),
    ]);
    // As the web's client sends it on the same route, and as the server's schema takes it.
    assert_eq!(
        body_of(&call)["waiting"],
        json!([
            { "linkId": "0c0c0c0c-0000-4000-8000-000000000001", "files": 3, "until": "2027-01-02T09:00:00.123450Z" },
            { "linkId": "0c0c0c0c-0000-4000-8000-000000000002", "files": 1, "until": "2026-12-30T23:59:59.000000Z" },
        ])
    );
    let OutboxCall::Send { body, .. } = f.open(&ledger, &call).unwrap() else { panic!("not sent again") };
    assert_eq!(body, call.body);
    // Asked, and nothing waits: said as well. Left out, the server takes the app for one that can't ask.
    assert_eq!(body_of(&delete(vec![]))["waiting"], json!([]));
}

/*
 * After `document-stale` (or `root-moved`, `epoch-stale`) the folder is gathered again and only its
 * rotation is made again: the same signed roster, grants and self-grants, the same new keys, its
 * documents at their new versions; the kept entry becomes the rebuilt call.
 */
#[test]
fn a_rebuild_reseals_what_was_gathered_again_under_the_same_keys_and_roster() {
    const NEWER: &str = r#"{"version":2,"tags":[{"id":"t2","name":"Trips"}],"items":{}}"#;
    let f = family();
    let ledger = f.ledger(true, true);
    let call = staged(f.remove(&ledger, 2, rotations())).unwrap();
    let body = body_of(&call);
    let after = after_body(&f, &body);
    let grants = open_grants(&f, &after, &body["grants"]);
    let key_of = |at: &str| grants.iter().find(|(_, ws, _, _)| ws == at).unwrap().3.clone();
    let rebuild = |outbox_id: &str, entry: &str, rotations: Vec<AreaRotation>| {
        ledger.outbox_rebuild(
            f.me(),
            f.p[0].envelope.clone(),
            GROUP.into(),
            outbox_id.into(),
            entry.into(),
            rotations,
        )
    };
    // A member wrote AREA's tags after the call was built: gathered again at version 4.
    let mut again = rotations().remove(0);
    again.documents = vec![document(AREA, "tags", 4, &AREA_KEY, NEWER)];
    let rebuilt = rebuild(&call.outbox_id, &call.entry, vec![again.clone()]).unwrap();
    assert_eq!((&rebuilt.outbox_id, &rebuilt.route), (&call.outbox_id, &call.route));
    assert!(rebuilt.replaced.is_empty());
    let next = body_of(&rebuilt);
    let wire_of = |b: &Value, ws: &str| {
        b["rotations"].as_array().unwrap().iter().find(|w| w["workspaceId"] == json!(ws)).unwrap().clone()
    };
    // Only AREA's rotation is made again: the roster, grants, THIRD and the self-grant byte for byte.
    assert_eq!((&next["roster"], &next["grants"]), (&body["roster"], &body["grants"]));
    assert_eq!(wire_of(&next, &third()), wire_of(&body, &third()));
    assert_eq!(wire_of(&next, AREA)["selfGrant"], wire_of(&body, AREA)["selfGrant"]);
    // Under the new key the grants hand out: the root key the roster commits to, the tags at 5.
    let (root, previous, _, documents) = opened_rotation(&wire_of(&next, AREA), &key_of(AREA));
    assert_eq!(after.area_roots.get(AREA).unwrap().last(), Some(&Some(area_root_commitment(&root).unwrap())));
    assert_eq!(previous, AREA_ROOT_KEY.to_vec());
    assert_eq!(documents, vec![("tags".to_string(), 5, NEWER.to_string())]);
    // The rebuilt entry sends the rebuilt body.
    match ledger
        .outbox_open(GROUP.into(), call.outbox_id.clone(), f.p[0].user_id.clone(), rebuilt.entry.clone())
        .unwrap()
    {
        OutboxCall::Send { body, .. } => assert_eq!(body, rebuilt.body),
        other => panic!("{other:?}"),
    }
    // Kept under another id: no entry. A folder the call does not rotate: refused.
    assert!(matches!(
        rebuild("f0f0f0f0-0000-4000-8000-000000000001", &call.entry, vec![again.clone()]),
        Err(CoreError::Sealed(_))
    ));
    let one = staged(ledger.area_rotation_body(
        f.me(),
        f.p[0].envelope.clone(),
        GROUP.into(),
        7,
        rotations().remove(1),
        ACCOUNT_KEY,
        f.kems(),
    ))
    .unwrap();
    assert_eq!(rebuild(&one.outbox_id, &one.entry, vec![again]).unwrap_err().to_string(), NOT_ROTATED_HERE);
}

#[test]
fn a_key_replacement_rotates_the_one_folder_it_names() {
    let f = family();
    let ledger = f.ledger(true, true);
    let rotation = rotations().remove(0);
    let call = staged(ledger.area_rotation_body(
        f.me(),
        f.p[0].envelope.clone(),
        GROUP.into(),
        7,
        rotation,
        ACCOUNT_KEY,
        f.kems(),
    ))
    .unwrap();
    assert_eq!(call.route, ChainRoute::Rotation { workspace_id: AREA.into() });
    let body = body_of(&call);
    assert!(body.get("rotations").is_none() && body["rotation"]["workspaceId"] == json!(AREA));
    let after = after_body(&f, &body);
    assert_eq!(after.area_keys.get(AREA).map(Vec::len), Some(2));
    assert_eq!(after.area_keys.get(&third()).map(Vec::len), Some(2), "THIRD untouched");
    // Every member active, the remover included, gets the new key.
    assert_eq!(open_grants(&f, &after, &body["grants"]).len(), 3);
}

#[test]
fn a_repair_never_uses_a_served_previous_envelope_s_key() {
    let f = family();
    let ledger = f.ledger(true, true);
    let ctx = crate::drive::drive::NodeKeyContext {
        workspace_id: AREA.into(),
        node_id: AREA_ROOT.into(),
        parent_id: AREA.into(),
        parent_key_epoch: 1,
        key_epoch: 4,
    };
    let wrapped = |key: &[u8]| {
        crate::drive::drive::previous_root_key_wrap(ctx.clone(), AREA_KEY.to_vec(), key.to_vec()).unwrap()
    };
    let root = |envelope: Option<Vec<u8>>| PreviousRoot {
        node_id: AREA_ROOT.into(),
        parent_key_epoch: 1,
        prev_key_envelope: envelope,
        prev_key_epoch: Some(4),
        prev_parent_key_epoch: Some(1),
    };
    let check = |envelope| ledger.previous_root_repair(GROUP.into(), AREA.into(), root(envelope)).unwrap();
    let own = vec![70u8; 32];
    let other = vec![71u8; 32];
    // This device never held the old key: an envelope that opens is taken as it is, one that does not can't be fixed.
    assert_eq!(check(Some(wrapped(&other))), PreviousRootRepair::Opens);
    assert_eq!(check(Some(vec![1; 72])), PreviousRootRepair::Cannot);
    // A key a served envelope gave (not this device's own) repairs nothing.
    ledger.hold_previous_node_key(AREA, AREA_ROOT, other.clone(), 4, false);
    assert_eq!(check(Some(vec![1; 72])), PreviousRootRepair::Cannot);
    // Its own key: the envelope that opens to it is fine; one that opens to another key, or not at all, is wrapped
    // again from its own key, never from the served one.
    ledger.hold_previous_node_key(AREA, AREA_ROOT, own.clone(), 4, true);
    assert_eq!(check(Some(wrapped(&own))), PreviousRootRepair::Opens);
    for served in [Some(wrapped(&other)), Some(vec![1; 72])] {
        let PreviousRootRepair::Repair { previous_root_key_envelope } = check(served) else {
            panic!("no repair")
        };
        assert_eq!(
            crate::drive::drive::previous_root_key_open(
                ctx.clone(),
                AREA_KEY.to_vec(),
                previous_root_key_envelope
            )
            .unwrap(),
            own
        );
    }
    // No envelope (an empty one is none, as the worker reads ""), or one not under the current key:
    // nothing to check.
    assert_eq!(check(None), PreviousRootRepair::None);
    assert_eq!(check(Some(vec![])), PreviousRootRepair::None);
    let stale = PreviousRoot { prev_parent_key_epoch: Some(0), ..root(Some(wrapped(&own))) };
    assert_eq!(
        ledger.previous_root_repair(GROUP.into(), AREA.into(), stale).unwrap(),
        PreviousRootRepair::None
    );
}

/* What a new folder's body carries, opened as each member and the server would: (folder id, its key, the root's key). */
fn open_new_folder(f: &Family, body: &Value) -> (String, Vec<u8>, Vec<u8>) {
    let area = &body["area"];
    let workspace_id = area["workspaceId"].as_str().unwrap().to_string();
    let id_seed = area["idSeed"].as_str().unwrap().to_string();
    let after = after_body(f, body);
    // Every member active on the roster that lists it gets its key at version 1, and only they do.
    let active: Vec<&Person> =
        f.p.iter().filter(|p| after.roster.entry(&p.user_id).is_some_and(|e| e.active_with(None))).collect();
    let grants = body["grants"].as_array().unwrap();
    assert_eq!(grants.len(), active.len());
    let mut keys = vec![];
    for p in &active {
        let grant = grants.iter().find(|g| g["granteeUserId"] == json!(p.user_id)).unwrap();
        assert_eq!(
            (grant["workspaceId"].as_str().unwrap(), grant["workspaceKeyVersion"].as_u64()),
            (workspace_id.as_str(), Some(1))
        );
        let key = area_grant_open(
            decode("k", grant["envelope"].as_str().unwrap(), None).unwrap(),
            AreaGrantContext {
                group_id: GROUP.into(),
                workspace_id: workspace_id.clone(),
                workspace_key_version: 1,
                grantee_user_id: p.user_id.clone(),
                grantee_key_version: 1,
                granter_user_id: f.p[0].user_id.clone(),
                roster_version: grant["rosterVersion"].as_u64().unwrap(),
                roster_digest: grant["rosterDigest"].as_str().unwrap().into(),
            },
            Arc::clone(&after),
            id_seed.clone(),
            f.p[0].ml_dsa(),
            None,
            p.user_id.clone(),
            1,
            p.keys.clone(),
        )
        .unwrap();
        keys.push(key.to_vec());
    }
    assert!(keys.windows(2).all(|pair| pair[0] == pair[1]));
    let key = keys.remove(0);
    let root = &area["root"];
    let node_id = root["id"].as_str().unwrap().to_string();
    let root_key = node_open(
        NodeKeyContext {
            workspace_id: workspace_id.clone(),
            node_id: node_id.clone(),
            parent_id: workspace_id.clone(),
            parent_key_epoch: 1,
            key_epoch: 1,
        },
        key.clone(),
        decode("k", root["keyEnvelope"].as_str().unwrap(), None).unwrap(),
    )
    .unwrap();
    (workspace_id, key, root_key)
}

#[test]
fn a_new_folder_lists_its_key_grants_it_to_every_member_and_lands_with_a_root_only_its_key_opens() {
    let f = family();
    let ledger = f.ledger(true, true);
    let create = |name: &str| {
        ledger.area_create_body(f.me(), f.p[0].envelope.clone(), GROUP.into(), 7, name.into(), 1, f.kems())
    };
    let call = staged(create("Trips")).unwrap();
    assert_eq!(call.route, ChainRoute::Areas);
    let body = body_of(&call);
    let mut fields: Vec<&String> = body.as_object().unwrap().keys().collect();
    fields.sort();
    assert_eq!(fields, vec!["area", "expectedRevision", "grants", "roster"]);
    let area = &body["area"];
    let (workspace_id, key, root_key) = open_new_folder(&f, &body);
    // Ids the server can derive from the seeds sent beside them (it refuses any other), never another family's.
    assert_eq!(
        derive_id(IdKind::Workspace, GROUP.into(), area["idSeed"].as_str().unwrap().into()).unwrap(),
        workspace_id
    );
    let node_id = area["root"]["id"].as_str().unwrap().to_string();
    assert_eq!(
        derive_id(IdKind::Node, workspace_id.clone(), area["root"]["idSeed"].as_str().unwrap().into())
            .unwrap(),
        node_id
    );
    // The roster every member accepts lists exactly this folder, at version 1, committed to the key and root key granted.
    let roster = parse_roster(&signed_of(&body["roster"]).statement).unwrap();
    assert_eq!(roster.areas.len(), 1);
    assert_eq!(roster.areas[0], key_row(&workspace_id, 1, &key, &root_key));
    assert_eq!(after_body(&f, &body).area_keys[&workspace_id].len(), 1);
    // The root is named in a record its own key opens, signed by its creator.
    let metadata = decode("k", area["root"]["metadataEnvelope"].as_str().unwrap(), None).unwrap();
    let ctx =
        MetadataContext { workspace_id: workspace_id.clone(), node_id: node_id.clone(), metadata_version: 1 };
    assert_eq!(metadata_open(ctx.clone(), root_key.clone(), metadata.clone()).unwrap().name, "Trips");
    assert!(metadata_open(ctx, key.clone(), metadata.clone()).is_err());
    let statement = MetadataStatement {
        workspace_id: workspace_id.clone(),
        node_id,
        kind: NodeKind::Folder,
        metadata_version: 1,
    };
    let signature = decode("k", area["root"]["metadataSignature"].as_str().unwrap(), None).unwrap();
    let signer = decode("k", &f.p[0].keys.signing_public_key, None).unwrap();
    assert!(crate::primitives::signatures::metadata_verify(signer, statement, metadata, signature));
    // The creator's own copy of the key, under this account's root and key version, opens to the same key.
    let grant = &area["selfGrant"];
    let opened = crate::groups::area_open::self_grant_open(
        &f.p[0].root,
        &f.p[0].user_id,
        GROUP,
        &WorkspaceGrant {
            version: grant["version"].as_u64().unwrap() as u32,
            workspace_id: grant["workspaceId"].as_str().unwrap().into(),
            key_version: grant["keyVersion"].as_u64().unwrap(),
            workspace_key_version: grant["workspaceKeyVersion"].as_u64().unwrap(),
            wrapping_salt: grant["wrappingSalt"].as_str().unwrap().into(),
            wrapping_nonce: grant["wrappingNonce"].as_str().unwrap().into(),
            encrypted_key: grant["encryptedKey"].as_str().unwrap().into(),
        },
    )
    .unwrap();
    assert_eq!(
        (opened.to_vec(), grant["workspaceId"].as_str().unwrap()),
        (key.clone(), workspace_id.as_str())
    );
    // A second folder is another folder: fresh ids and fresh keys.
    let again = body_of(&staged(create("Trips")).unwrap());
    let (other, other_key, other_root) = open_new_folder(&f, &again);
    assert!(other != workspace_id && other_key != key && other_root != root_key);
}

#[test]
fn a_new_folder_with_a_bad_name_or_a_member_whose_key_is_missing_is_refused_and_nothing_is_kept() {
    let f = family();
    let ledger = f.ledger(true, true);
    let create = |name: &str, kems: HashMap<String, String>| {
        ledger.area_create_body(f.me(), f.p[0].envelope.clone(), GROUP.into(), 7, name.into(), 1, kems)
    };
    assert_eq!(message(create("", f.kems())), "Use a name of 1 to 255 characters.");
    assert_eq!(message(create("a/b", f.kems())), "A name cannot be . or .. or contain a slash.");
    assert_eq!(message(create(&"x".repeat(256), f.kems())), "Use a name of 1 to 255 characters.");
    // Every active member is granted it: one whose ML-KEM key wasn't served leaves the call unsigned, never short a grant.
    let mut kems = f.kems();
    kems.remove(&f.p[1].user_id);
    assert_eq!(message(create("Trips", kems)), KEYS_MISSING);
    // The account key's version names the self-grant: outside 1 to 2^53 - 1 it is refused.
    let refused = ledger.area_create_body(
        f.me(),
        f.p[0].envelope.clone(),
        GROUP.into(),
        7,
        "Trips".into(),
        0,
        f.kems(),
    );
    assert_eq!(message(refused), "Invalid account key version.");
}

#[test]
fn only_someone_who_manages_the_family_makes_a_folder() {
    let f = family();
    // Person 2 is a member without `members`.
    let ledger = f.ledger_of(2, HashMap::new(), false, true);
    let refused = ledger.area_create_body(
        f.me_of(2),
        f.p[1].envelope.clone(),
        GROUP.into(),
        7,
        "Trips".into(),
        1,
        f.kems(),
    );
    assert_eq!(message(refused), NOT_MANAGER);
}

/*
 * Route 22's cap of 256 grants holds for a roster call too. A new folder in a family of 256 owes
 * 256 grants and carries them all; in a family of 257 it carries a full 256, the first as built
 * (person 1 to 256, in roster order), and person 257's is left for route 22. A removal of one of
 * 129 owes 2 folders x 128 = 256; of one of 130, 258, cut to 256 the same way. Only the grants carried are sealed:
 * those left out are sealed when route 22 sends them, never twice.
 */
#[test]
fn a_call_owing_more_than_256_grants_carries_a_full_256_the_first_as_built() {
    for (n, carried) in [(256u32, 256usize), (257, 256)] {
        let f = family_of(n, false);
        let ledger = f.ledger(true, true);
        GRANTS_SEALED.with(|sealed| sealed.set(0));
        let call = staged(ledger.area_create_body(
            f.me(),
            f.p[0].envelope.clone(),
            GROUP.into(),
            7,
            "Trips".into(),
            1,
            f.kems(),
        ))
        .unwrap();
        let body = body_of(&call);
        let grants = body["grants"].as_array().unwrap();
        assert_eq!(grants.len(), carried, "a family of {n}");
        let to: Vec<String> =
            grants.iter().map(|g| g["granteeUserId"].as_str().unwrap().to_string()).collect();
        let first: Vec<String> = f.p[..carried].iter().map(|p| p.user_id.clone()).collect();
        assert_eq!(to, first, "a family of {n}: the first {carried} as built");
        assert_eq!(
            GRANTS_SEALED.with(|sealed| sealed.get()),
            carried,
            "a family of {n}: sealed only what is carried"
        );
    }
    for (n, carried) in [(129u32, 256usize), (130, 256)] {
        let f = family_of(n, false);
        let ledger = f.ledger(true, true);
        GRANTS_SEALED.with(|sealed| sealed.set(0));
        let body = body_of(&staged(f.remove(&ledger, n as usize, rotations())).unwrap());
        let grants = body["grants"].as_array().unwrap();
        assert_eq!(grants.len(), carried, "a removal from a family of {n}");
        assert_eq!(
            GRANTS_SEALED.with(|sealed| sealed.get()),
            carried,
            "a removal from {n}: sealed only what is carried"
        );
        // Every grant carried is of a folder the call rotates, to someone who stays.
        let leaving = &f.p[n as usize - 1].user_id;
        assert!(grants.iter().all(|g| g["granteeUserId"].as_str() != Some(leaving.as_str())));
    }
}

/*
 * The member a full call leaves for route 22 still has their key checked against the roster before anything is sent:
 * route 22 fills a grant only to the key the roster lists, so a call that landed owing one to a changed identity would
 * leave that member without the folder for good. In a family of 257, person 257 (left out of a new folder's call) is
 * served someone else's KEM key: the call is refused, nothing staged.
 */
#[test]
fn a_full_call_refuses_a_left_out_member_whose_key_isnt_the_listed_one() {
    let f = family_of(257, false);
    let ledger = f.ledger(true, true);
    let mut kems = f.kems();
    kems.insert(f.p[256].user_id.clone(), f.p[1].keys.kem_public_key.clone().unwrap());
    let refused =
        ledger.area_create_body(f.me(), f.p[0].envelope.clone(), GROUP.into(), 7, "Trips".into(), 1, kems);
    assert_eq!(message(refused), "This person’s keys are not the ones on the group’s member list.");
}

/*
 * The grants left out of a full call are filled on route 22 by the device that sent it, and
 * route 22 refuses a grant to oneself: so this account's own grant is never the one left out.
 * Person 257 manages the family and sorts last on its member list: making a folder, their grant
 * is carried and person 256's (the last of the others) is left for route 22.
 */
#[test]
fn a_full_call_never_leaves_out_its_senders_own_grant() {
    let f = family_of(257, true);
    let me = &f.p[256];
    let contacts =
        f.p.iter().filter(|p| p.user_id != me.user_id).map(|p| (p.user_id.clone(), pin_of(p))).collect();
    let ledger = f.ledger_of(257, contacts, true, true);
    let call = staged(ledger.area_create_body(
        f.me_of(257),
        me.envelope.clone(),
        GROUP.into(),
        7,
        "Trips".into(),
        1,
        f.kems(),
    ))
    .unwrap();
    let to: Vec<String> = body_of(&call)["grants"]
        .as_array()
        .unwrap()
        .iter()
        .map(|g| g["granteeUserId"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(to.len(), 256);
    assert_eq!(to[0], me.user_id, "this account's own grant first");
    assert!(!to.contains(&f.p[255].user_id), "the last of the others is left for route 22");
}

/* ------------------------------------------------------------------------ */
/* Sharing from family folders (docs/family-sharing-design.md)              */
/* ------------------------------------------------------------------------ */

#[test]
fn a_manager_sets_the_sharing_policy_on_a_format_3_roster_and_nobody_else_can() {
    use crate::groups::policies::{SharingPolicy, UNKNOWN_POLICY};
    let f = family();
    let ledger = f.ledger(true, false);
    let asked = |name: &str, value: &str| HashMap::from([(name.to_string(), value.to_string())]);
    let set = |ledger: &AreaLedger, by: usize, policies| {
        ledger.policies_body(f.me_of(by), f.p[by - 1].envelope.clone(), GROUP.into(), 7, policies)
    };
    let call = staged(set(&ledger, 1, asked("sharing", "managers"))).unwrap();
    assert_eq!(call.route, ChainRoute::Rosters);
    let after = after_body(&f, &body_of(&call));
    assert_eq!((after.roster.format, after.policies().sharing), (3, SharingPolicy::Managers));
    assert!(after.may_share(f.p[0].user_id.clone()) && !after.may_share(f.p[1].user_id.clone()));
    // Every member's entry is as it was: only the setting changed.
    assert_eq!(after.roster.members, f.chain().roster.members);
    // Off is what a list that sets nothing reads as already.
    assert_eq!(message(set(&ledger, 1, asked("sharing", "off"))), SETTINGS_UNCHANGED);
    assert_eq!(message(set(&ledger, 1, asked("downloads", "never"))), UNKNOWN_POLICY);
    assert!(set(&ledger, 1, asked("sharing", "all")).is_err());
    // A member who does not manage the family signs nothing.
    let theirs = f.ledger_of(2, f.contacts(), false, false);
    assert_eq!(message(set(&theirs, 2, asked("sharing", "everyone"))), NOT_MANAGER);
}

#[test]
fn a_removal_carries_the_root_s_listed_shares_and_ends_the_rest() {
    use crate::drive::shares::{share_open, ShareContext};
    use crate::groups::family_shares::{
        sign_share_record, write_family_shares, CarryReason, EndedShare, ShareGrantee, ShareRole,
        FAMILY_SHARES_DOCUMENT,
    };
    use crate::groups::rotation_records::RotatingShare;
    use crate::primitives::signatures::HybridPublicKey;
    let f = sharing_family();
    let ledger = f.ledger(true, true);
    let chain = f.chain();
    // Person 3 shares the folder's top level with person 4 (outside the family), and so does person 2,
    // whom the call removes; the server adds a share by person 1 that no list holds.
    let outsider = &f.p[3];
    let to_outsider = ShareGrantee::User {
        user_id: outsider.user_id.clone(),
        encryption_public_key: decode("k", &outsider.keys.encryption_public_key, None).unwrap(),
        kem_public_key: outsider.kem(),
    };
    let record = |who: usize| {
        sign_share_record(
            &chain,
            AREA,
            AREA_ROOT,
            &to_outsider,
            ShareRole::Viewer,
            &f.p[who - 1].user_id,
            &f.p[who - 1].keys,
        )
        .unwrap()
    };
    let (stays, leaves, planted) = (record(3), record(2), record(1));
    let entries = [&stays, &leaves].map(|r| crate::groups::family_shares::family_list_entry(r).unwrap());
    let (list, _) = write_family_shares(&chain, AREA, None, &entries, &f.p[2].user_id, &f.p[2].keys).unwrap();
    let share = |id: &str, record: &crate::groups::family_shares::SignedShareRecord| RotatingShare {
        id: id.into(),
        grantee_user_id: outsider.user_id.clone(),
        grantee_public_key: decode("k", &outsider.keys.encryption_public_key, None).unwrap(),
        grantee_kem_public_key: Some(outsider.kem()),
        grantee_key_version: None,
        record: Some(record.clone()),
    };
    let mut all = rotations();
    all[0].root.shares = vec![share("stays", &stays), share("leaves", &leaves), share("planted", &planted)];
    all[0].documents.push(document(AREA, FAMILY_SHARES_DOCUMENT, 1, &AREA_KEY, &list));
    // Without the means to judge them, the root's shares stop the removal.
    assert_eq!(message(f.remove(&ledger, 2, all.clone())), crate::groups::area_ledger::SHARED_IN_FAMILY);
    // The list names roster 2, which the server serves beside it; the staged head alone would not do.
    let served: Vec<String> =
        f.h.rosters.iter().map(|r| crate::primitives::bytes::encode(&r.statement)).collect();
    // Without roster 2 the list does not verify: read as unreadable, it carries none of them and
    // is written again, empty (the call never stalls on it).
    all[0].family_shares = Some(FamilySharesRotation { rosters: vec![], mark: None });
    let unread = staged(f.remove(&ledger, 2, all.clone())).unwrap();
    assert_eq!(
        unread.carries[0].ended.iter().map(|end| end.reason).collect::<Vec<_>>(),
        [CarryReason::ListUnreadable; 3]
    );
    assert!(unread.replaced.iter().any(|doc| doc.kind == FAMILY_SHARES_DOCUMENT));
    // Nor does a list that does not open under the folder's key at all, rosters or none.
    let mut junk = all.clone();
    let at = junk[0].documents.iter().position(|doc| doc.kind == FAMILY_SHARES_DOCUMENT).unwrap();
    junk[0].documents[at].envelope = vec![7; 96];
    junk[0].family_shares = None;
    let unopened = staged(f.remove(&ledger, 2, junk.clone())).unwrap();
    assert_eq!(
        unopened.carries[0].ended.iter().map(|end| end.reason).collect::<Vec<_>>(),
        [CarryReason::ListUnreadable; 3]
    );
    assert!(unopened.carries[0].mark.is_some(), "the mark of the list it wrote in its place");
    // Nor for a device whose mark holds a version no list could have: that row goes with it.
    let planted = crate::groups::family_shares::FamilySharesMark {
        seen: vec![crate::groups::family_shares::SeenList {
            roster_version: 1,
            list_version: (1 << 52) - 1,
            digest: crate::primitives::bytes::encode(&[9u8; 32]),
            records: Some(vec![]),
        }],
        document_version: Some(1),
    };
    junk[0].family_shares = Some(FamilySharesRotation { rosters: vec![], mark: Some(planted) });
    let past = staged(f.remove(&ledger, 2, junk)).unwrap();
    let mark = past.carries[0].mark.as_ref().unwrap();
    assert_eq!(mark.seen.iter().map(|row| row.list_version).collect::<Vec<_>>(), [2]);
    // A list this device can't vouch for by its mark (one behind it) never stops the removal: the
    // root's shares end with the old key instead, and the list goes on sealed as it is.
    let behind = crate::groups::family_shares::FamilySharesMark {
        seen: vec![crate::groups::family_shares::SeenList {
            roster_version: 2,
            list_version: 9,
            digest: crate::primitives::bytes::encode(&[9u8; 32]),
            records: Some(vec![]),
        }],
        document_version: Some(9),
    };
    let mut refused = all.clone();
    refused[0].family_shares =
        Some(FamilySharesRotation { rosters: served.clone(), mark: Some(behind.clone()) });
    let unvouched = staged(f.remove(&ledger, 2, refused)).unwrap();
    assert_eq!(
        unvouched.carries[0].ended.iter().map(|end| end.reason).collect::<Vec<_>>(),
        [CarryReason::ListUnreadable; 3]
    );
    assert!(unvouched.carries[0].mark.is_none());
    assert!(!unvouched.replaced.iter().any(|doc| doc.kind == FAMILY_SHARES_DOCUMENT));
    // Nor does a mark this device can't read, nor a list it has seen and the server left out.
    let mut damaged = behind.clone();
    damaged.seen[0].digest = "not a digest".into();
    let mut left_out = all.clone();
    left_out[0].documents.retain(|doc| doc.kind != FAMILY_SHARES_DOCUMENT);
    for (mut rotations, mark) in [(all.clone(), damaged), (left_out, behind)] {
        rotations[0].family_shares = Some(FamilySharesRotation { rosters: served.clone(), mark: Some(mark) });
        let ended = staged(f.remove(&ledger, 2, rotations)).unwrap();
        assert_eq!(
            ended.carries[0].ended.iter().map(|end| end.reason).collect::<Vec<_>>(),
            [CarryReason::ListUnreadable; 3]
        );
    }
    all[0].family_shares = Some(FamilySharesRotation { rosters: served, mark: None });
    let call = staged(f.remove(&ledger, 2, all)).unwrap();
    let mark = call.carries[0].mark.clone();
    assert!(mark.is_some(), "the mark after the list it read");
    assert_eq!(
        call.carries,
        vec![FamilyCarryReport {
            workspace_id: AREA.into(),
            carried: 2,
            ended: vec![EndedShare { id: "planted".into(), reason: CarryReason::NotListed }],
            // This device never saw the list before the removal: the removed sharer's share is said.
            from_removed: 1,
            mark,
        }]
    );
    let body = body_of(&call);
    let after = after_body(&f, &body);
    let grants = open_grants(&f, &after, &body["grants"]);
    let area_key = grants.iter().find(|(_, ws, _, _)| ws == AREA).unwrap().3.clone();
    let wire =
        body["rotations"].as_array().unwrap().iter().find(|w| w["workspaceId"] == json!(AREA)).unwrap();
    let (root, previous_root, ..) = opened_rotation(wire, &area_key);
    let shares = wire["root"]["rotated"]["shares"].as_array().unwrap();
    let ids: Vec<&str> = shares.iter().map(|s| s["id"].as_str().unwrap()).collect();
    assert_eq!(ids, ["stays", "leaves"]);
    // Each opens for the outsider to the root's new key, sealed by the manager who ran the removal.
    let walker = &f.p[0].keys;
    for sealed in shares {
        let opened = share_open(
            decode("k", sealed["shareEnvelope"].as_str().unwrap(), None).unwrap(),
            HybridPublicKey {
                signing_public_key: decode("k", &walker.signing_public_key, None).unwrap(),
                ml_dsa_public_key: f.p[0].ml_dsa(),
            },
            outsider.keys.clone(),
            ShareContext {
                workspace_id: AREA.into(),
                node_id: AREA_ROOT.into(),
                key_epoch: wire["targetEpoch"].as_u64().unwrap(),
                grantee_user_id: outsider.user_id.clone(),
                granter_user_id: f.p[0].user_id.clone(),
            },
        )
        .unwrap();
        assert_eq!(opened, root);
        // Neither share is the manager's: each also carries the root's old key, sealed by them at
        // the old epoch, for what is still under it while the walk runs.
        let opened_old = share_open(
            decode("k", sealed["prevShareEnvelope"].as_str().unwrap(), None).unwrap(),
            HybridPublicKey {
                signing_public_key: decode("k", &walker.signing_public_key, None).unwrap(),
                ml_dsa_public_key: f.p[0].ml_dsa(),
            },
            outsider.keys.clone(),
            ShareContext {
                workspace_id: AREA.into(),
                node_id: AREA_ROOT.into(),
                key_epoch: 1,
                grantee_user_id: outsider.user_id.clone(),
                granter_user_id: f.p[0].user_id.clone(),
            },
        )
        .unwrap();
        assert_eq!(opened_old, previous_root);
    }
}

/* New keys on the member list, and a departure beside them ---------------- */

/*
 * A family whose people replaced their keys after the list was made: `f` as the list has it, `now`
 * with the people's keys as they are, and the links route 6 serves (all but `unlinked`'s).
 */
struct Moved {
    f: Family,
    now: Family,
    members: Vec<MemberKeys>,
}

fn moved(f: Family, who: &[usize], unlinked: &[usize]) -> Moved {
    moved_by(f, who, unlinked, |person| {
        let (next, link) = person.succeed();
        (next, link.into())
    })
}

/* The same, each to the identity and by the link `next` makes. */
fn moved_by(
    f: Family,
    who: &[usize],
    unlinked: &[usize],
    next: fn(&Person) -> (Person, IdentityLink),
) -> Moved {
    let mut now = Family { p: vec![], h: History { format: 2, ..History::new() } };
    let mut members = vec![];
    for (at, person) in f.p.iter().enumerate() {
        let in_family = f.chain().roster.entry(&person.user_id).is_some();
        let (keys, links) = if who.contains(&(at + 1)) {
            let (next, link) = next(person);
            let links = if unlinked.contains(&(at + 1)) { vec![] } else { vec![link] };
            (next, links)
        } else {
            let (user_id, root, envelope) =
                (person.user_id.clone(), person.root.clone(), person.envelope.clone());
            let keys = identity_open(user_id.clone(), root.clone(), envelope.clone()).unwrap();
            (Person { user_id, keys, root, envelope }, vec![])
        };
        if in_family {
            members.push(MemberKeys { user_id: keys.user_id.clone(), identity: keys.served(), links });
        }
        now.p.push(keys);
    }
    Moved { f, now, members }
}

impl Moved {
    fn me(&self) -> OwnIdentities {
        OwnIdentities {
            user_id: self.f.p[0].user_id.clone(),
            identities: vec![self.f.p[0].served_keys(), self.now.p[0].served_keys()],
        }
    }
    fn signer_keys(&self) -> HashMap<String, String> {
        ml_dsa_keys(&self.f.p.iter().chain(&self.now.p).collect::<Vec<_>>())
    }
    fn served(&self, body: Option<&Value>) -> ServedChain {
        let mut served = self.f.served(self.f.h.rosters.clone());
        served.signer_keys = self.signer_keys();
        if let Some(body) = body {
            served.rosters.push(signed_of(&body["roster"]));
        }
        served
    }
    fn accept(&self, ledger: &AreaLedger, body: Option<&Value>) {
        let accepted = ledger.accept_served(
            self.me(),
            GROUP.into(),
            None,
            self.served(body),
            FamilyGuard::Absent,
            CHECKED.into(),
        );
        assert!(matches!(accepted, Ok(ServedAcceptance::Accepted { .. })), "{accepted:?}");
    }
    /* Person 1's ledger, unlocked with the keys they have now. */
    fn ledger(&self) -> Arc<AreaLedger> {
        self.ledger_with(self.f.contacts())
    }
    fn ledger_with(&self, contacts: HashMap<String, VerifiedPin>) -> Arc<AreaLedger> {
        let ledger = AreaLedger::new();
        let me = &self.now.p[0];
        let signing = decode("k", &me.keys.signing_public_key, None).unwrap();
        ledger.open_account(me.user_id.clone(), signing, me.root.clone()).unwrap();
        let pins = [(GROUP.to_string(), self.f.pin())].into();
        ledger.use_settings(me.user_id.clone(), Some(pins), contacts).unwrap();
        self.accept(&ledger, None);
        let holder = self.f.p[0].envelope.clone();
        ledger
            .open_group_key(self.me(), GROUP.into(), self.f.own_seal(), self.f.p[0].ml_dsa(), None, holder)
            .unwrap();
        ledger.open_area(GROUP.into(), AREA.into(), AREA_SEED.into(), 1, AREA_KEY.to_vec(), 1).unwrap();
        ledger.open_area(GROUP.into(), third(), THIRD_SEED.into(), 2, third_key(2), 2).unwrap();
        ledger
    }
    fn call(
        &self,
        ledger: &AreaLedger,
        history: Vec<IdentityEnvelope>,
        left: &[usize],
    ) -> CoreResult<RosterCall> {
        self.call_with(ledger, history, &[], left)
    }
    fn call_with(
        &self,
        ledger: &AreaLedger,
        history: Vec<IdentityEnvelope>,
        continued: &[usize],
        left: &[usize],
    ) -> CoreResult<RosterCall> {
        let named = if left.is_empty() && continued.is_empty() { vec![] } else { rotations() };
        self.call_naming(ledger, history, continued, left, named)
    }
    fn call_naming(
        &self,
        ledger: &AreaLedger,
        history: Vec<IdentityEnvelope>,
        continued: &[usize],
        left: &[usize],
        named: Vec<AreaRotation>,
    ) -> CoreResult<RosterCall> {
        let ids = |who: &[usize]| who.iter().map(|at| self.f.p[at - 1].user_id.clone()).collect();
        ledger.new_keys_body(
            self.me(),
            self.now.p[0].envelope.clone(),
            history,
            GROUP.into(),
            7,
            self.members.clone(),
            ids(continued),
            ids(left),
            named,
            ACCOUNT_KEY,
            HashMap::new(),
        )
    }
    fn earlier(&self) -> Vec<IdentityEnvelope> {
        vec![self.f.p[0].envelope.clone()]
    }
    /* The chain after the body, as somebody outside the family accepts it from version 1. */
    fn after(&self, body: &Value) -> Arc<AcceptedRosters> {
        let mut rosters = self.f.h.rosters.clone();
        rosters.push(signed_of(&body["roster"]));
        let successions = match &body["succession"] {
            Value::Null => vec![],
            succession => vec![signed_of(succession)],
        };
        let accepted = accept_rosters(
            GROUP.into(),
            self.f.h.key(1),
            Some(GroupAnchor::Created),
            vec![],
            rosters,
            successions,
            self.signer_keys(),
            reader(),
            None,
        );
        match accepted.unwrap() {
            RosterChain::Accepted { chain } => chain,
            fork => panic!("{fork:?}"),
        }
    }
    /* Whom the body seals the family's key to beside a list that keeps it, each opened with the keys they have now. */
    fn sealed(&self, after: &Arc<AcceptedRosters>, body: &Value) -> Vec<usize> {
        assert_eq!(after.group_key_version, 1);
        let of = |seal: &Value| {
            let who = self.now.p.iter().position(|p| json!(p.user_id) == seal["holderUserId"]).unwrap() + 1;
            assert_eq!(open_seal(&self.now, after, seal, who).unwrap(), group_seed_at(1));
            who
        };
        body["seals"].as_array().into_iter().flatten().map(of).collect()
    }
    /* Who has which folder's key at which version by the body, each opened with the keys they have now. */
    fn granted(&self, after: &Arc<AcceptedRosters>, body: &Value) -> Vec<(usize, String, u64)> {
        let number = |user: &str| self.now.p.iter().position(|p| p.user_id == user).unwrap() + 1;
        let mut out: Vec<_> = open_grants(&self.now, after, &body["grants"])
            .into_iter()
            .map(|(user, at, version, _)| (number(&user), at, version))
            .collect();
        out.sort();
        out
    }
}

fn each(people: &[usize], versions: (u64, u64)) -> Vec<(usize, String, u64)> {
    let mut out: Vec<_> = people
        .iter()
        .flat_map(|who| [(*who, AREA.to_string(), versions.0), (*who, third(), versions.1)])
        .collect();
    out.sort();
    out
}

#[test]
fn new_keys_go_into_the_list_with_every_folder_s_present_key_and_a_manager_s_with_the_family_s() {
    let m = moved(family(), &[2, 3], &[]);
    let ledger = m.ledger();
    let call = staged(m.call(&ledger, vec![], &[])).unwrap();
    assert_eq!(call.route, ChainRoute::Rosters);
    let body = body_of(&call);
    let after = m.after(&body);
    for who in [1, 2] {
        let entry = after.roster.entry(&m.now.p[who].user_id).unwrap();
        assert!(entry_names(Some(entry), &m.now.p[who].served_keys()));
        assert_eq!((entry.key_version, entry.since_version), (2, 3));
    }
    // Nothing gets a new key, and nobody else is granted anything.
    assert!(body.get("rotations").is_none() && body.get("succession").is_none());
    assert_eq!(m.granted(&after, &body), each(&[2, 3], (1, 2)));
    // With them the family's key to person 3, who manages it, and to nobody else.
    assert_eq!(m.sealed(&after, &body), [3]);
}

#[test]
fn a_departure_and_the_only_manager_s_own_new_keys_are_one_list_signed_with_the_earlier_ones() {
    let m = moved(family_with(&[], &[]), &[1, 3], &[]);
    let ledger = m.ledger();
    // The list names the earlier identity, which alone can sign the one that takes the new keys.
    assert_eq!(message(m.call(&ledger, vec![], &[2])), EARLIER_KEYS_NEEDED);
    let body = body_of(&staged(m.call(&ledger, m.earlier(), &[2])).unwrap());
    let after = m.after(&body);
    assert_eq!(after.roster.entry(&m.f.p[1].user_id).unwrap().status, MemberStatus::Left);
    for who in [0, 2] {
        let entry = after.roster.entry(&m.now.p[who].user_id);
        assert!(entry_names(entry, &m.now.p[who].served_keys()));
    }
    // Every folder's new key to those who stay, under the keys they have now, and none of the old.
    assert_eq!(body["rotations"].as_array().unwrap().len(), 2);
    assert_eq!(m.granted(&after, &body), each(&[1, 3], (2, 3)));
}

#[test]
fn a_manager_who_left_takes_the_family_s_key_with_them_beside_new_keys_too() {
    let m = moved(family(), &[1], &[]);
    let body = body_of(&staged(m.call(&m.ledger(), m.earlier(), &[3])).unwrap());
    let after = m.after(&body);
    assert_eq!(after.group_key_version, 2);
    let seals = body["seals"].as_array().unwrap();
    assert_eq!(seals.len(), 1);
    let seed = open_seal(&m.now, &after, &seals[0], 1).unwrap();
    assert_eq!(group_public_key(seed).unwrap(), after.group_key);
}

#[test]
fn someone_no_link_reaches_is_asked_about_and_holds_up_only_what_needs_their_keys() {
    let asked = |m: &Moved, left: &[usize]| m.call(&m.ledger(), vec![], left);
    let unlinked = moved(family(), &[2], &[2]);
    let named = vec![unlinked.f.p[1].user_id.clone()];
    assert_eq!(asked(&unlinked, &[]).unwrap(), RosterCall::NeedsCheck { user_ids: named.clone() });
    assert_eq!(asked(&unlinked, &[3]).unwrap(), RosterCall::NeedsCheck { user_ids: named });
    // Their own departure needs nothing of them.
    let after = unlinked.after(&body_of(&staged(asked(&unlinked, &[2])).unwrap()));
    assert_eq!(after.roster.entry(&unlinked.f.p[1].user_id).unwrap().status, MemberStatus::Left);
    // Somebody else's new keys don't wait for them.
    let both = moved(family(), &[2, 3], &[2]);
    let body = body_of(&staged(asked(&both, &[])).unwrap());
    let after = both.after(&body);
    let entry = |at: usize| after.roster.entry(&both.f.p[at].user_id);
    assert!(entry_names(entry(1), &both.f.p[1].served_keys()));
    assert!(entry_names(entry(2), &both.now.p[2].served_keys()));
}

/* Persons 2 and 3 manage the family beside person 1. */
fn three_managers() -> Family {
    family_with(
        &[GroupRole::Members],
        &[|p| {
            vec![
                p[0].entry(&[GroupRole::Billing, GroupRole::Members], 1, MemberStatus::Active),
                p[1].entry(&[GroupRole::Members], 1, MemberStatus::Active),
                p[2].entry(&[GroupRole::Members], 1, MemberStatus::Active),
            ]
        }],
    )
}

#[test]
fn a_manager_whose_new_keys_did_not_go_in_keeps_nobody_else_from_the_family_s_key() {
    // A link leads to person 2's new keys, none to person 3's: only person 2's go into the list.
    let m = moved(three_managers(), &[2, 3], &[3]);
    let body = body_of(&staged(m.call(&m.ledger(), vec![], &[])).unwrap());
    assert_eq!(m.sealed(&m.after(&body), &body), [2]);
}

#[test]
fn a_list_that_would_name_other_keys_of_one_s_own_than_the_open_ones_is_never_signed() {
    // Replaced twice: this device opened the newest, and the server still serves the ones between.
    let m = moved(family(), &[1], &[]);
    let ledger = m.ledger();
    let (newest, _) = m.now.p[0].succeed();
    let signing = decode("k", &newest.keys.signing_public_key, None).unwrap();
    ledger.open_account(newest.user_id.clone(), signing, newest.root.clone()).unwrap();
    let me = OwnIdentities {
        user_id: newest.user_id.clone(),
        identities: vec![m.f.p[0].served_keys(), m.now.p[0].served_keys(), newest.served_keys()],
    };
    let call = ledger.new_keys_body(
        me,
        newest.envelope.clone(),
        vec![m.f.p[0].envelope.clone(), m.now.p[0].envelope.clone()],
        GROUP.into(),
        7,
        m.members.clone(),
        vec![],
        vec![],
        vec![],
        ACCOUNT_KEY,
        HashMap::new(),
    );
    assert_eq!(message(call), STALE_ENTRY);
}

/* Person 1's contacts after Continue on `who`: a pin of the keys served now, checked or not. */
fn continued(m: &Moved, who: &[usize], checked: bool) -> HashMap<String, VerifiedPin> {
    let mut contacts = m.f.contacts();
    for at in who {
        let mut pin = pin_of(&m.now.p[at - 1]);
        if !checked {
            pin.fingerprint = String::new();
        }
        contacts.insert(pin.user_id.clone(), pin);
    }
    contacts
}

#[test]
fn a_manager_let_back_in_keeps_the_family_s_key_only_over_a_checked_pin() {
    for checked in [false, true] {
        let m = moved(family(), &[3], &[3]);
        let ledger = m.ledger_with(continued(&m, &[3], checked));
        let body = body_of(&staged(m.call_with(&ledger, vec![], &[3], &[])).unwrap());
        let after = m.after(&body);
        let entry = after.roster.entry(&m.now.p[2].user_id).unwrap();
        assert!(entry_names(Some(entry), &m.now.p[2].served_keys()));
        assert_eq!(entry.roles.contains(&GroupRole::Members), checked);
        // Every folder's new key to everyone, under the keys they have now.
        assert_eq!(body["rotations"].as_array().unwrap().len(), 2);
        assert_eq!(m.granted(&after, &body), each(&[1, 2, 3], (2, 3)));
        // Somebody who had the family's key and may not have it any more: it is replaced.
        assert_eq!(after.group_key_version, if checked { 1 } else { 2 });
        if checked {
            // One call: the list brings the family's key for the keys they have now, so no old seal stays in use.
            assert_eq!(m.sealed(&after, &body), [3]);
        } else {
            let seals = body["seals"].as_array().unwrap();
            assert_eq!(seals.len(), 1);
            assert_eq!(seals[0]["holderUserId"], json!(m.now.p[0].user_id));
        }
    }
}

#[test]
fn a_stand_in_let_back_in_stays_named_only_over_a_checked_pin() {
    let named = |name: &str, value: &str| RosterPolicy { name: name.into(), value: value.into() };
    for (checked, newer) in [(false, false), (true, false), (false, true)] {
        let mut f = family_in(History { format: 3, ..History::new() }, &[GroupRole::Members], &[]);
        let sam = f.p[1].user_id.clone();
        // A policy this core doesn't know changes nothing about it.
        let beside = if newer { vec![named("publicLinks", "never")] } else { vec![] };
        f.h.policies = [beside.clone(), vec![named("standIn", &sam)]].concat();
        let members = f.chain().roster.members.clone();
        f.h.roster_with(&f.p[0], members, None, Some(vec![]));
        assert_eq!(f.chain().policies().stand_in.as_ref(), Some(&sam));
        let m = moved(f, &[2], &[2]);
        let ledger = m.ledger_with(continued(&m, &[2], checked));
        let after = m.after(&body_of(&staged(m.call_with(&ledger, vec![], &[2], &[])).unwrap()));
        assert!(entry_names(after.roster.entry(&sam), &m.now.p[1].served_keys()));
        assert_eq!(after.policies().stand_in, checked.then_some(sam.clone()));
        let left = named("standIn", if checked { &sam } else { "none" });
        assert_eq!(after.roster.policies, [beside, vec![left]].concat());
    }
}

#[test]
fn somebody_else_let_back_in_leaves_the_stand_in_named() {
    let mut f = family_in(History { format: 3, ..History::new() }, &[], &[]);
    let sam = f.p[1].user_id.clone();
    f.h.policies = vec![RosterPolicy { name: "standIn".into(), value: sam.clone() }];
    let members = f.chain().roster.members.clone();
    f.h.roster_with(&f.p[0], members, None, Some(vec![]));
    let m = moved(f, &[3], &[3]);
    let ledger = m.ledger_with(continued(&m, &[3], false));
    let after = m.after(&body_of(&staged(m.call_with(&ledger, vec![], &[3], &[])).unwrap()));
    assert_eq!(after.policies().stand_in, Some(sam));
}

#[test]
fn nobody_is_let_back_in_on_the_server_s_word_or_the_caller_s() {
    let m = moved(family(), &[2], &[2]);
    let back = |contacts| m.call_with(&m.ledger_with(contacts), vec![], &[2], &[]);
    // The pin is still the one of the keys before; there is none; it is a family's word.
    assert_eq!(message(back(m.f.contacts())), "These are not the keys whose words were checked.");
    let id = m.now.p[1].user_id.clone();
    let mut none = m.f.contacts();
    none.remove(&id);
    assert_eq!(message(back(none)), NOT_CHECKED);
    let mut vouched = continued(&m, &[2], true);
    vouched.get_mut(&id).unwrap().trusted_via = Some(GROUP.into());
    assert_eq!(message(back(vouched)), NOT_THE_PINNED_KEYS);
    // Nor somebody else than the one Continue was pressed for.
    let both = moved(family(), &[2, 3], &[2, 3]);
    let ledger = both.ledger_with(continued(&both, &[2, 3], true));
    assert_eq!(
        both.call_with(&ledger, vec![], &[2], &[]).unwrap(),
        RosterCall::NeedsCheck { user_ids: vec![both.f.p[2].user_id.clone()] }
    );
}

#[test]
fn letting_someone_back_in_marks_a_departure_and_takes_linked_keys_on_the_same_list() {
    let m = moved(family(), &[1, 2], &[2]);
    let ledger = m.ledger_with(continued(&m, &[2], false));
    let body = body_of(&staged(m.call_with(&ledger, m.earlier(), &[2], &[3])).unwrap());
    let after = m.after(&body);
    assert_eq!(after.roster.entry(&m.f.p[2].user_id).unwrap().status, MemberStatus::Left);
    for who in [0, 1] {
        assert!(entry_names(after.roster.entry(&m.now.p[who].user_id), &m.now.p[who].served_keys()));
    }
    assert_eq!(m.granted(&after, &body), each(&[1, 2], (2, 3)));
}

#[test]
fn continue_for_someone_whose_own_link_leads_there_gives_no_folder_a_new_key() {
    let m = moved(family(), &[2], &[]);
    let ledger = m.ledger_with(continued(&m, &[2], false));
    let body = body_of(&staged(m.call_with(&ledger, vec![], &[2], &[])).unwrap());
    assert!(body.get("rotations").is_none());
    assert_eq!(m.granted(&m.after(&body), &body), each(&[2], (1, 2)));
}

#[test]
fn nothing_is_signed_when_the_list_names_everyone_s_keys() {
    let m = moved(family(), &[], &[]);
    assert_eq!(message(m.call(&m.ledger(), vec![], &[])), KEYS_UNCHANGED);
}

#[test]
fn grants_no_one_could_name_again_are_never_cut_to_fit() {
    // 129 people under new keys, two folders each: 258 of route 22's 256.
    let everyone: Vec<usize> = (2..=130).collect();
    let mut m = moved(family_of(130, false), &everyone, &[]);
    let ledger = m.ledger();
    assert_eq!(message(m.call(&ledger, vec![], &[])), TOO_MANY_AT_ONCE);
    // Named the folders, it gives each a new key, whose other grants are named again once it lands.
    let call = |m: &Moved| m.call_naming(&ledger, vec![], &[], &[], rotations());
    let body = body_of(&staged(call(&m)).unwrap());
    assert_eq!(body["rotations"].as_array().unwrap().len(), 2);
    assert_eq!(body["grants"].as_array().unwrap().len(), 256);
    for who in 1..130 {
        assert!(entry_names(m.after(&body).roster.entry(&m.now.p[who].user_id), &m.now.p[who].served_keys()));
        if who > 3 {
            break;
        }
    }
    // One that fits keeps the folders' keys, whatever was named.
    m.members.truncate(129);
    for body in [m.call(&ledger, vec![], &[]), call(&m)] {
        let body = body_of(&staged(body).unwrap());
        assert_eq!(body["grants"].as_array().unwrap().len(), 256);
        assert!(body.get("rotations").is_none());
    }
}

#[test]
fn new_folder_keys_for_too_many_wait_for_whoever_no_link_leads_to() {
    let everyone: Vec<usize> = (2..=131).collect();
    let m = moved(family_of(131, false), &everyone, &[131]);
    let ledger = m.ledger();
    assert_eq!(
        m.call_naming(&ledger, vec![], &[], &[], rotations()).unwrap(),
        RosterCall::NeedsCheck { user_ids: vec![m.f.p[130].user_id.clone()] }
    );
}

/* What a removal's own list takes beside the removal ---------------------- */

impl Moved {
    /* Person `who` removed, with every member's served keys beside it. */
    fn remove(&self, ledger: &AreaLedger, who: usize, left: &[usize]) -> CoreResult<RosterCall> {
        ledger.removal_body(
            self.me(),
            self.now.p[0].envelope.clone(),
            GROUP.into(),
            7,
            self.f.p[who - 1].user_id.clone(),
            rotations(),
            vec![],
            AlsoOnList {
                left: left.iter().map(|who| self.f.p[who - 1].user_id.clone()).collect(),
                members: self.members.clone(),
                history: self.earlier(),
            },
            ACCOUNT_KEY,
            HashMap::new(),
        )
    }
}

#[test]
fn somebody_is_removed_without_judging_their_new_keys_and_a_departure_marked_beside_it() {
    // Person 2 made their account anew, person 4 managed the family and left, person 1 has new keys.
    let m = moved(family_of(4, true), &[1, 2, 3], &[2]);
    let call = staged(m.remove(&m.ledger(), 2, &[4])).unwrap();
    assert_eq!(call.route, ChainRoute::Remove { user_id: m.f.p[1].user_id.clone(), ends_lapsed: vec![] });
    let body = body_of(&call);
    let after = m.after(&body);
    for who in [1, 3] {
        assert_eq!(after.roster.entry(&m.f.p[who].user_id).unwrap().status, MemberStatus::Left);
    }
    for who in [0, 2] {
        assert!(entry_names(after.roster.entry(&m.now.p[who].user_id), &m.now.p[who].served_keys()));
    }
    assert_eq!(after.group_key_version, 2);
    assert_eq!(m.granted(&after, &body), each(&[1, 3], (2, 3)));
    let seals = body["seals"].as_array().unwrap();
    assert_eq!(seals.len(), 1);
    assert!(open_seal(&m.now, &after, &seals[0], 1).is_ok());
    // The family's key stays: a manager's new keys get it with the removal.
    let m = moved(family(), &[3], &[]);
    let body = body_of(&staged(m.remove(&m.ledger(), 2, &[])).unwrap());
    assert_eq!(m.sealed(&m.after(&body), &body), [3]);
}

#[test]
fn a_departure_waits_for_a_member_no_link_reaches_whoever_else_could_go_in() {
    // Person 4 left; a link leads to person 2's new keys, none to person 3's.
    let four = family_with(
        &[],
        &[|p| {
            let manager = p[0].entry(&[GroupRole::Billing, GroupRole::Members], 1, MemberStatus::Active);
            [vec![manager], p[1..4].iter().map(|p| p.entry(&[], 1, MemberStatus::Active)).collect()].concat()
        }],
    );
    let m = moved(four, &[2, 3], &[3]);
    let named = vec![m.f.p[2].user_id.clone()];
    assert_eq!(m.call(&m.ledger(), vec![], &[4]).unwrap(), RosterCall::NeedsCheck { user_ids: named });
}

#[test]
fn a_removal_waits_for_another_member_no_link_reaches() {
    let m = moved(family(), &[2, 3], &[2, 3]);
    let named = vec![m.f.p[2].user_id.clone()];
    assert_eq!(m.remove(&m.ledger(), 2, &[]).unwrap(), RosterCall::NeedsCheck { user_ids: named });
}

#[test]
fn nobody_marks_their_own_departure() {
    // No reader takes a list whose signer left on it: refused here, before anything is kept or sent.
    let m = moved(family(), &[], &[]);
    let own = "A member list is signed by a member who stays on it: another holder signs a departure.";
    assert_eq!(message(m.call(&m.ledger(), vec![], &[1])), own);
    assert_eq!(message(m.remove(&m.ledger(), 2, &[1])), own);
}

mod larger_key;
mod takeover;
