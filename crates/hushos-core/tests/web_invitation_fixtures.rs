//! The invitation statements the web signed (`packages/crypto/scripts/invitation-fixtures.ts`)
//! must rebuild here byte for byte and be judged the same way: the roles each gives an admission
//! on the same member list, or none. The other direction is
//! `packages/crypto/src/groups/invitation.test.ts`, over `examples/invitation_fixtures.rs`.
//! Regenerate both with `bun run fixtures:groups`.

mod common;

use common::groups::*;
use hushos_core::*;
use serde_json::Value;

fn fixture() -> Value {
    serde_json::from_str(include_str!("../fixtures/web-invitations.json"))
        .expect("fixtures/web-invitations.json is JSON")
}

fn role(value: &Value) -> GroupRole {
    match value.as_str().unwrap() {
        "billing" => GroupRole::Billing,
        "guardian" => GroupRole::Guardian,
        "members" => GroupRole::Members,
        "data_admin" => GroupRole::DataAdmin,
        "recovery" => GroupRole::Recovery,
        other => panic!("unknown role {other}"),
    }
}

#[test]
fn the_web_s_member_list_is_the_one_built_here_from_the_same_people() {
    let fixture = fixture();
    let roster = roster_parse(b(&fixture, "roster")).expect("the web's roster parses here");
    let people: Vec<Person> = (1..=3).map(person).collect();
    let mut want = vec![
        people[0].entry(
            &[GroupRole::Billing, GroupRole::Guardian, GroupRole::Members],
            1,
            MemberStatus::Active,
        ),
        people[1].entry(&[], 1, MemberStatus::Active),
        people[2].entry(&[GroupRole::Members], 1, MemberStatus::Left),
    ];
    want.sort_by(|a, b| a.user_id.cmp(&b.user_id));
    assert_eq!(roster.members, want);
    let digest = &fixture["emailDigest"];
    assert_eq!(group_invitation_email_digest(s(digest, "email")), s(digest, "digest"));
    assert_eq!(
        group_invitation_email_digest(format!("  {} ", s(digest, "email").to_uppercase())),
        s(digest, "digest")
    );
}

#[test]
fn every_web_invitation_gives_here_exactly_the_roles_it_gives_on_the_web() {
    let fixture = fixture();
    let roster = roster_parse(b(&fixture, "roster")).unwrap();
    let cases = fixture["cases"].as_array().unwrap();
    assert!(cases.len() >= 12);
    for c in cases {
        let name = s(c, "name");
        let given = AdmitInvitation {
            invitation_id: s(c, "invitationId"),
            statement: s(c, "statement"),
            signature: s(c, "signature"),
            inviter_ml_dsa_public_key: s(c, "inviterMlDsaPublicKey"),
            email: s(c, "email"),
            now: n(c, "now"),
        };
        let expected = c["expected"].as_array().map(|roles| roles.iter().map(role).collect::<Vec<_>>());
        assert_eq!(group_invited_roles_on(roster.clone(), given), expected, "{name}");
        // Every statement that parses rebuilds to the very bytes the web signed.
        if let Ok(parsed) = group_invitation_parse(b(c, "statement")) {
            assert_eq!(group_invitation_statement(parsed).unwrap(), b(c, "statement"), "{name}");
        }
    }
    let applied: Vec<String> =
        cases.iter().filter(|c| !c["expected"].is_null()).map(|c| s(c, "name")).collect();
    assert_eq!(
        applied,
        ["manager-asks-to-manage", "manager-asks-for-nothing", "address-as-typed", "a-second-before-expiry"]
    );
    // Past its expiry, at the second and long after, or asking a family role other than managing it:
    // nothing.
    for name in ["expired-at-the-second", "expired-long-ago", "organizer-asked-for-too", "guardian-asked-for"]
    {
        assert!(cases.iter().any(|c| s(c, "name") == name && c["expected"].is_null()), "{name}");
    }
}
