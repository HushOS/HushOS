//! Invitation statements as the Rust core signs them, for the web to rebuild byte for byte and
//! judge the same way, the mirror of `packages/crypto/scripts/invitation-fixtures.ts`. Writes
//! `packages/crypto/src/__fixtures__/core-invitations.json`; `bun run fixtures:groups` at the
//! repository root runs both directions. Signatures differ on every run.

#[path = "../tests/common/groups.rs"]
mod groups;

use groups::*;
use hushos_core::*;
use serde_json::json;
use std::fs;
use std::path::PathBuf;

const INVITATION: &str = "1b1b1b1b-1b1b-4b1b-8b1b-1b1b1b1b1b1b";
const EMAIL: &str = "sam@example.com";
/* The invitation's expiry and the admitting device's clock, a day before it. */
const EXPIRES: u64 = 1_800_000_000;
const NOW: u64 = EXPIRES - 86_400;

fn main() {
    let people: Vec<Person> = (1..=3).map(person).collect();
    let (organizer, adult, holder) = (&people[0], &people[1], &people[2]);
    let mut members = vec![
        organizer.entry(
            &[GroupRole::Billing, GroupRole::Guardian, GroupRole::Members],
            1,
            MemberStatus::Active,
        ),
        adult.entry(&[], 1, MemberStatus::Active),
        holder.entry(&[GroupRole::Members], 1, MemberStatus::Left),
    ];
    members.sort_by(|a, b| a.user_id.cmp(&b.user_id));
    let roster = Roster {
        group_id: GROUP.into(),
        kind: GroupKind::Family,
        roster_version: 1,
        previous_roster_digest: String::new(),
        group_key_version: 1,
        signer_user_id: organizer.user_id.clone(),
        members,
        areas: vec![],
        format: 1,
        policies: vec![],
    };
    let invitation = |by: &Person, roles: Vec<GroupRole>| GroupInvitation {
        group_id: GROUP.into(),
        invitation_id: INVITATION.into(),
        email_digest: group_invitation_email_digest(EMAIL.into()),
        roles,
        inviter_user_id: by.user_id.clone(),
        inviter_key_version: 1,
        expires_at: EXPIRES,
    };
    let signed = |by: &Person, roles: Vec<GroupRole>| {
        group_invitation_sign(invitation(by, roles), by.keys.clone()).unwrap()
    };
    let asked = signed(organizer, vec![GroupRole::Members]);
    let plain = signed(organizer, vec![]);
    let raised = SignedInvitation {
        statement: e(&group_invitation_statement(invitation(organizer, vec![GroupRole::Members])).unwrap()),
        ..plain.clone()
    };
    let cases = [
        ("manager-asks-to-manage", asked.clone(), organizer, NOW),
        ("manager-asks-for-nothing", plain, organizer, NOW),
        ("roles-raised-after-signing", raised, organizer, NOW),
        ("a-member-without-the-role-signed", signed(adult, vec![GroupRole::Members]), adult, NOW),
        ("a-former-manager-signed", signed(holder, vec![GroupRole::Members]), holder, NOW),
        (
            "organizer-asked-for-too",
            signed(organizer, vec![GroupRole::Billing, GroupRole::Members]),
            organizer,
            NOW,
        ),
        ("guardian-asked-for", signed(organizer, vec![GroupRole::Guardian]), organizer, NOW),
        ("expired-at-the-second", asked.clone(), organizer, EXPIRES),
        ("a-second-before-expiry", asked, organizer, EXPIRES - 1),
    ];
    let out: Vec<_> = cases
        .iter()
        .map(|(name, signed, by, now)| {
            let given = AdmitInvitation {
                invitation_id: INVITATION.into(),
                statement: signed.statement.clone(),
                signature: signed.signature.clone(),
                inviter_ml_dsa_public_key: by.served.ml_dsa_public_key.clone(),
                email: EMAIL.into(),
                now: *now,
            };
            let roles = group_invited_roles_on(roster.clone(), given.clone());
            json!({
                "name": name,
                "statement": given.statement,
                "signature": given.signature,
                "inviterMlDsaPublicKey": given.inviter_ml_dsa_public_key,
                "invitationId": INVITATION,
                "email": EMAIL,
                "now": now,
                "expected": roles.map(|roles| roles.iter().map(|role| match role {
                    GroupRole::Members => "members",
                    GroupRole::Billing => "billing",
                    GroupRole::Guardian => "guardian",
                    GroupRole::DataAdmin => "data_admin",
                    GroupRole::Recovery => "recovery",
                }).collect::<Vec<_>>()),
            })
        })
        .collect();
    let applied: Vec<&str> =
        out.iter().filter(|c| !c["expected"].is_null()).map(|c| c["name"].as_str().unwrap()).collect();
    assert_eq!(applied, ["manager-asks-to-manage", "manager-asks-for-nothing", "a-second-before-expiry"]);
    let fixture = json!({
        "generatedBy": "crates/hushos-core/examples/invitation_fixtures.rs",
        "roster": e(&roster_statement(roster).unwrap()),
        "cases": out,
    });
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../packages/crypto/src/__fixtures__/core-invitations.json");
    fs::write(&path, format!("{}\n", serde_json::to_string_pretty(&fixture).unwrap()))
        .expect("write the fixture");
    println!("wrote packages/crypto/src/__fixtures__/core-invitations.json");
}
