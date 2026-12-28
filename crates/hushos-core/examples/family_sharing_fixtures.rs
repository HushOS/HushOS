//! Sharing from family folders as the Rust core makes it, for the web to
//! accept, the mirror of `packages/crypto/scripts/family-sharing-fixtures.ts`:
//! a format 3 chain whose policy change `roster_next` built, share records
//! and a folder's list the core signed, and what a key change carries of
//! them. Writes `packages/crypto/src/__fixtures__/core-family-sharing.json`,
//! read by `packages/crypto/src/groups/family-sharing-fixtures.test.ts`;
//! `bun run fixtures:groups` at the repository root runs both directions.
//! Keys come from the testkit's seeds (person n); signatures differ on every run.

#[path = "../tests/common/groups.rs"]
mod groups;

use groups::*;
use hushos_core::*;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;

const LINK: &str = "c1c1c1c1-0000-4000-8000-000000000001";
const EDIT_LINK: &str = "c1c1c1c1-0000-4000-8000-00000000000e";
const OTHER_NODE: &str = "0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f";

fn record_json(record: &SignedShareRecord) -> Value {
    json!({
        "statement": record.statement,
        "signature": record.signature,
        "granterMlDsaPublicKey": record.granter_ml_dsa_public_key,
    })
}

/* The family: the manager (1) and a member (2) and someone removed at 3 (4); the outsider (3) is shared with. */
fn main() {
    let (manager, member, outsider, leaver) = (person(1), person(2), person(3), person(4));
    let people = [&manager, &member, &leaver];
    let entries = |status: MemberStatus, since: u64| {
        vec![
            manager.entry(&[GroupRole::Billing, GroupRole::Members], 1, MemberStatus::Active),
            member.entry(&[], 1, MemberStatus::Active),
            leaver.entry(&[], since, status),
        ]
    };
    // Off at 1 (format 3, nothing listed), everyone from 2, the leaver removed at 3.
    let mut h = History { format: 3, ..History::new() };
    h.roster(&manager, entries(MemberStatus::Active, 1), None);
    h.policies = vec![RosterPolicy { name: "sharing".into(), value: "everyone".into() }];
    h.roster(&manager, entries(MemberStatus::Active, 1), None);
    h.roster(&manager, entries(MemberStatus::Left, 3), None);
    // The policy change is the very roster roster_next builds over version 1.
    let built = roster_next(
        accepted_to(&h, 1, &people),
        entries(MemberStatus::Active, 1),
        manager.user_id.clone(),
        None,
        None,
        None,
        Some(HashMap::from([("sharing".to_string(), "everyone".to_string())])),
    )
    .unwrap();
    assert_eq!(built, h.statements[1], "roster_next builds the policy change the history signed");

    let before = accepted_to(&h, 2, &people);
    let head = accepted_of(&h, &people);
    let outsider_keys = || ShareGrantee::User {
        user_id: outsider.user_id.clone(),
        encryption_public_key: base64url_decode(outsider.served.encryption_public_key.clone()).unwrap(),
        kem_public_key: outsider.kem(),
    };
    let sign = |who: &Person, node: &str, grantee: ShareGrantee| {
        sign_share_record(&before, AREA, node, &grantee, ShareRole::Viewer, &who.user_id, &who.keys).unwrap()
    };
    let by_member = sign(&member, NODE, outsider_keys());
    let by_leaver = sign(&leaver, NODE, outsider_keys());
    let link = sign(&member, NODE, ShareGrantee::Link { link_id: LINK.into() });
    let link_keys = e(&[0xe1; 32]);
    let edit_link =
        sign_edit_link_record(&before, AREA, NODE, EDIT_LINK, &link_keys, &member.user_id, &member.keys)
            .unwrap();
    let late = sign(&leaver, OTHER_NODE, outsider_keys());
    let digest_of = |record: &SignedShareRecord| share_record_digest(record.clone()).unwrap();
    // Sharing is off on roster 1: nobody signs a record then.
    let off = sign_share_record(
        &accepted_to(&h, 1, &people),
        AREA,
        NODE,
        &outsider_keys(),
        ShareRole::Viewer,
        &manager.user_id,
        &manager.keys,
    );
    assert_eq!(off.unwrap_err().to_string(), SHARING_NOT_ALLOWED);

    let write = |who: &Person, current: Option<&VerifiedFamilyShares>, records: &[&SignedShareRecord]| {
        let digests: Vec<FamilyListEntry> =
            records.iter().map(|record| family_list_entry(record).unwrap()).collect();
        let (document, verified) =
            write_family_shares(&before, AREA, current, &digests, &who.user_id, &who.keys).unwrap();
        (serde_json::from_str::<Value>(&document).unwrap(), verified)
    };
    let (document, list) = write(&leaver, None, &[&by_leaver, &by_member, &link]);
    let mark = mark_after_read(None, &before.roster(), Some(&list)).unwrap();

    // What the core carries at the head, checked here before anything is written.
    let served_all: Vec<String> = h.rosters.iter().map(|r| e(&r.statement)).collect();
    let rosters = rosters_on_chain(&head, &served_all);
    let outsider_grantee = GranteeKeys {
        encryption_public_key: base64url_decode(outsider.served.encryption_public_key.clone()).unwrap(),
        kem_public_key: outsider.kem(),
    };
    let item = |id: &str, node: &str, grantee: &str, keys: bool, record: &SignedShareRecord| CarryItem {
        id: id.into(),
        node_id: node.into(),
        grantee: grantee.into(),
        grantee_keys: keys.then(|| outsider_grantee.clone()),
        link_keys: None,
        record: Some(record.clone()),
    };
    let link_grantee = link_grantee(LINK.into()).unwrap();
    let items = vec![
        item("member", NODE, &outsider.user_id, true, &by_member),
        item("link", NODE, &link_grantee, false, &link),
        item("late", OTHER_NODE, &outsider.user_id, true, &late),
        item("leaver", NODE, &outsider.user_id, true, &by_leaver),
    ];
    let verified = verify_family_shares(&head, &rosters, AREA, &document, Some(1)).unwrap();
    assert_eq!(verified, list);
    let report = carry_shares(&head, &rosters, AREA, Some(&verified), Some(&mark), &items).unwrap();
    let mut carried = report.carried.clone();
    carried.sort();
    assert_eq!(carried, ["leaver", "link", "member"]);

    /* Everyone (1), off (2), everyone again (3): a share the narrowing ended stays ended. */
    let mut flip = History { format: 3, ..History::new() };
    for value in ["everyone", "off", "everyone"] {
        flip.policies = vec![RosterPolicy { name: "sharing".into(), value: value.into() }];
        flip.roster(
            &manager,
            vec![
                manager.entry(&[GroupRole::Billing, GroupRole::Members], 1, MemberStatus::Active),
                member.entry(&[], 1, MemberStatus::Active),
            ],
            None,
        );
    }
    let flip_first = accepted_to(&flip, 1, &people);
    let flip_record = sign_share_record(
        &flip_first,
        AREA,
        NODE,
        &outsider_keys(),
        ShareRole::Viewer,
        &member.user_id,
        &member.keys,
    )
    .unwrap();
    let (flip_list, _) = write_family_shares(
        &flip_first,
        AREA,
        None,
        &[family_list_entry(&flip_record).unwrap()],
        &member.user_id,
        &member.keys,
    )
    .unwrap();
    let flip_list: Value = serde_json::from_str(&flip_list).unwrap();

    // The lists the cases read, all written on roster 2 (before the leaver's removal at 3).
    let (_, empty_one) = write(&member, None, &[]);
    let (_, empty_two) = write(&member, Some(&empty_one), &[]);
    let saw_two = mark_after_read(None, &before.roster(), Some(&empty_two)).unwrap();
    // Removed, the leaver still holds the old key: version 3 after the one seen, every entry back-dated to 1.
    let mut back_dated: Vec<FamilyListEntry> =
        [&by_leaver, &by_member].iter().map(|r| family_list_entry(r).unwrap()).collect();
    back_dated.sort_by(|a, b| a.digest.cmp(&b.digest));
    let statement = serde_json::to_vec(&json!([
        "hushos/group/family-shares",
        1,
        GROUP,
        AREA,
        3,
        empty_two.digest,
        leaver.user_id,
        1,
        2,
        back_dated.iter().map(|at| json!([at.digest, 1, at.node_id, at.grantee])).collect::<Vec<_>>(),
    ]))
    .unwrap();
    let forged = json!({
        "format": 1,
        "statement": e(&statement),
        "signature": e(&hybrid_sign(leaver.keys.signing_seed.to_vec(), leaver.keys.ml_dsa_seed.to_vec(), statement.clone()).unwrap()),
        "mlDsaPublicKey": leaver.served.ml_dsa_public_key,
    });
    let (_, one) = write(&member, None, &[&by_member]);
    let (_, seen) = write(&member, Some(&one), &[]);
    let saw_seen = mark_after_read(None, &before.roster(), Some(&seen)).unwrap();
    let (_, rival) = write(&manager, Some(&one), &[&by_member]);
    let (forked, _) = write(&manager, Some(&rival), &[&by_member]);
    let (_, g1) = write(&member, None, &[&by_member, &late]);
    // This device first looked after the removal (roster 3): no row from before it.
    let saw_after = mark_after_read(None, &head.roster(), Some(&g1)).unwrap();
    let (_, g2) = write(&member, Some(&g1), &[&by_member, &late]);
    let (g3, _) = write(&member, Some(&g2), &[&by_leaver, &by_member, &late]);
    let (g3_by_leaver, _) = write(&leaver, Some(&g2), &[&by_member, &late]);
    /* Everyone throughout; the leaver active at 1-2, left at 3-4, back at 5, gone again at 6. */
    let mut back = History { format: 3, ..History::new() };
    back.policies = vec![RosterPolicy { name: "sharing".into(), value: "everyone".into() }];
    for (status, since) in [
        (MemberStatus::Active, 1),
        (MemberStatus::Active, 1),
        (MemberStatus::Left, 3),
        (MemberStatus::Left, 3),
        (MemberStatus::Active, 5),
        (MemberStatus::Left, 6),
    ] {
        back.roster(&manager, entries(status, since), None);
    }
    let (back_in, back_out) = (accepted_to(&back, 2, &people), accepted_to(&back, 3, &people));
    // Shares to people in the family: a member, the leaver while in, and the leaver after they left.
    let to = |at: &AcceptedRosters, who: &Person, to: &Person| {
        let keys = GranteeKeys {
            encryption_public_key: base64url_decode(to.served.encryption_public_key.clone()).unwrap(),
            kem_public_key: to.kem(),
        };
        let grantee = ShareGrantee::User {
            user_id: to.user_id.clone(),
            encryption_public_key: keys.encryption_public_key.clone(),
            kem_public_key: keys.kem_public_key.clone(),
        };
        sign_share_record(at, AREA, NODE, &grantee, ShareRole::Viewer, &who.user_id, &who.keys).unwrap()
    };
    let to_member = to(&back_in, &manager, &member);
    let to_leaver_in = to(&back_in, &member, &leaver);
    let to_leaver_out = to(&back_out, &member, &leaver);
    let digests: Vec<FamilyListEntry> =
        [&to_member, &to_leaver_in, &to_leaver_out].iter().map(|r| family_list_entry(r).unwrap()).collect();
    let (to_family, _) =
        write_family_shares(&back_out, AREA, None, &digests, &member.user_id, &member.keys).unwrap();
    let to_family: Value = serde_json::from_str(&to_family).unwrap();
    // Made after their last departure, and listed then.
    let back_last = accepted_to(&back, 6, &people);
    let to_leaver_last = to(&back_last, &member, &leaver);
    let (last_list, _) = write_family_shares(
        &back_last,
        AREA,
        None,
        &[family_list_entry(&to_leaver_last).unwrap()],
        &member.user_id,
        &member.keys,
    )
    .unwrap();
    let last_list: Value = serde_json::from_str(&last_list).unwrap();
    // By the leaver while in (2): a link that edits, a view link and a share with somebody who may edit, listed then.
    let gone_edits =
        sign_edit_link_record(&back_in, AREA, NODE, EDIT_LINK, &link_keys, &leaver.user_id, &leaver.keys)
            .unwrap();
    let gone_views = sign_share_record(
        &back_in,
        AREA,
        NODE,
        &ShareGrantee::Link { link_id: LINK.into() },
        ShareRole::Viewer,
        &leaver.user_id,
        &leaver.keys,
    )
    .unwrap();
    let gone_person = sign_share_record(
        &back_in,
        AREA,
        NODE,
        &outsider_keys(),
        ShareRole::Editor,
        &leaver.user_id,
        &leaver.keys,
    )
    .unwrap();
    let (makers_list, _) = write_family_shares(
        &back_in,
        AREA,
        None,
        &[&gone_edits, &gone_views, &gone_person].map(|record| family_list_entry(record).unwrap()),
        &member.user_id,
        &member.keys,
    )
    .unwrap();
    let makers_list: Value = serde_json::from_str(&makers_list).unwrap();
    // The leaver's link has a new address, which a manager signed for once they had gone.
    let back_gone = accepted_to(&back, 4, &people);
    let new_keys = e(&[0xe2; 32]);
    let new_address =
        sign_edit_link_record(&back_gone, AREA, NODE, EDIT_LINK, &new_keys, &manager.user_id, &manager.keys)
            .unwrap();
    let (_, before_it) = write_family_shares(
        &back_in,
        AREA,
        None,
        &[family_list_entry(&gone_edits).unwrap()],
        &member.user_id,
        &member.keys,
    )
    .unwrap();
    let (instead_list, _) = write_family_shares(
        &back_gone,
        AREA,
        Some(&before_it),
        &[family_list_entry(&new_address).unwrap()],
        &manager.user_id,
        &manager.keys,
    )
    .unwrap();
    let instead_list: Value = serde_json::from_str(&instead_list).unwrap();
    // The member's record listed under another item.
    let (mismatched, _) = write_family_shares(
        &before,
        AREA,
        None,
        &[FamilyListEntry { node_id: OTHER_NODE.into(), ..family_list_entry(&by_member).unwrap() }],
        &member.user_id,
        &member.keys,
    )
    .unwrap();
    let mismatched: Value = serde_json::from_str(&mismatched).unwrap();
    // A list that does not verify: another member's key beside it.
    let mut unverified = document.clone();
    unverified["mlDsaPublicKey"] = json!(manager.served.ml_dsa_public_key);
    let to_item = |id: &str, n: u8, record: &SignedShareRecord| {
        let who = [&manager, &member, &outsider, &leaver][n as usize - 1];
        (
            CarryItem {
                id: id.into(),
                node_id: NODE.into(),
                grantee: who.user_id.clone(),
                grantee_keys: Some(GranteeKeys {
                    encryption_public_key: base64url_decode(who.served.encryption_public_key.clone())
                        .unwrap(),
                    kem_public_key: who.kem(),
                }),
                link_keys: None,
                record: Some(record.clone()),
            },
            n,
        )
    };
    let outsider_item = |id: &str, node: &str, record: &SignedShareRecord| {
        (item(id, node, &outsider.user_id, true, record), 3u8)
    };
    let link_item = |id: &str| (item(id, NODE, &link_grantee, false, &link), 0u8);
    let makers_links = || {
        let edits = CarryItem {
            link_keys: Some(link_keys.clone()),
            ..item("edits", NODE, &format!("link:{EDIT_LINK}"), false, &gone_edits)
        };
        vec![
            (edits, 0u8),
            (item("views", NODE, &link_grantee, false, &gone_views), 0u8),
            outsider_item("person", NODE, &gone_person),
        ]
    };

    let new_address_item = (
        CarryItem {
            link_keys: Some(new_keys.clone()),
            ..item("new", NODE, &format!("link:{EDIT_LINK}"), false, &new_address)
        },
        0u8,
    );

    struct Case {
        name: &'static str,
        chain: &'static str,
        /* The roster the chain is accepted to, when not all of them. */
        head: Option<u64>,
        served: Option<Vec<usize>>,
        document: Value,
        mark: Option<FamilySharesMark>,
        items: Vec<(CarryItem, u8)>,
        expected: Value,
    }
    let case = |name, document: &Value, mark: Option<&FamilySharesMark>, items, expected| Case {
        name,
        chain: "chain",
        head: None,
        served: None,
        document: document.clone(),
        mark: mark.cloned(),
        items,
        expected,
    };
    let ended = |carried: &[&str], ended: &[(&str, &str)], from_removed: u32| {
        json!({
            "carried": carried,
            "ended": ended.iter().map(|(id, reason)| json!({ "id": id, "reason": reason })).collect::<Vec<_>>(),
            "fromRemoved": from_removed,
        })
    };
    let cases = vec![
        case(
            "listed and verified shares and links are carried; the rest end",
            &document,
            Some(&mark),
            vec![
                outsider_item("member", NODE, &by_member),
                link_item("link"),
                outsider_item("late", OTHER_NODE, &late),
                outsider_item("leaver", NODE, &by_leaver),
            ],
            ended(&["leaver", "link", "member"], &[("late", "not-listed")], 0),
        ),
        case(
            "a back-dated addedAt is not believed: only the records this device saw count",
            &forged,
            Some(&saw_two),
            vec![outsider_item("leaver", NODE, &by_leaver), outsider_item("member", NODE, &by_member)],
            ended(&["member"], &[("leaver", "added-after-removal")], 0),
        ),
        case(
            "a next version that does not follow the one this device saw is refused",
            &forked,
            Some(&saw_seen),
            vec![outsider_item("member", NODE, &by_member)],
            json!({ "refused": UNLINKED_LIST }),
        ),
        case(
            "across versions this device never saw, a removed sharer's record it did not see ends",
            &g3,
            Some(&saw_after),
            vec![
                outsider_item("leaver", NODE, &by_leaver),
                outsider_item("member", NODE, &by_member),
                outsider_item("late", OTHER_NODE, &late),
            ],
            ended(&["late", "member"], &[("leaver", "added-after-removal")], 1),
        ),
        case(
            "across versions this device never saw, a list someone now gone wrote is refused",
            &g3_by_leaver,
            Some(&saw_after),
            vec![outsider_item("member", NODE, &by_member)],
            json!({ "refused": GAP_WRITER_LEFT }),
        ),
        case(
            "one id named twice refuses the node",
            &document,
            Some(&mark),
            vec![outsider_item("member", NODE, &by_member), link_item("member")],
            json!({ "refused": DUPLICATE_GRANT }),
        ),
        Case {
            chain: "back",
            head: Some(4),
            ..case(
                "a share made to a member ends, whether they are still in or left since",
                &to_family,
                None,
                vec![to_item("member", 2, &to_member), to_item("while-in", 4, &to_leaver_in)],
                ended(&[], &[("member", "grantee-member"), ("while-in", "grantee-member")], 0),
            )
        },
        Case {
            chain: "back",
            head: Some(4),
            ..case(
                "a share made to someone after they left is an outsider's, and carried",
                &to_family,
                None,
                vec![to_item("after", 4, &to_leaver_out)],
                ended(&["after"], &[], 0),
            )
        },
        Case {
            chain: "back",
            head: Some(5),
            ..case(
                "a share made to someone after they left ends once they are back",
                &to_family,
                None,
                vec![to_item("after", 4, &to_leaver_out)],
                ended(&[], &[("after", "grantee-member")], 0),
            )
        },
        Case {
            chain: "back",
            head: Some(6),
            ..case(
                "a share made to an outsider who joined since and left again before this key change ends",
                &to_family,
                None,
                vec![to_item("after", 4, &to_leaver_out)],
                ended(&[], &[("after", "grantee-member")], 0),
            )
        },
        Case {
            chain: "back",
            head: Some(6),
            served: Some(vec![1, 2, 3, 4, 6]),
            ..case(
                "a member list in between that the server withholds ends a share to someone who left",
                &to_family,
                None,
                vec![to_item("after", 4, &to_leaver_out)],
                ended(&[], &[("after", "no-roster")], 0),
            )
        },
        Case {
            chain: "back",
            head: Some(6),
            ..case(
                "a share made after their last departure is an outsider's, and carried",
                &last_list,
                None,
                vec![to_item("last", 4, &to_leaver_last)],
                ended(&["last"], &[], 0),
            )
        },
        Case {
            chain: "back",
            head: Some(2),
            ..case(
                "a link that edits is carried while its maker is in the family, as a view link and a share are",
                &makers_list,
                None,
                makers_links(),
                ended(&["edits", "person", "views"], &[], 0),
            )
        },
        Case {
            chain: "back",
            head: Some(4),
            ..case(
                "a link that edits outlives its maker in the family, as their view link and their share with somebody who may edit do",
                &makers_list,
                None,
                makers_links(),
                ended(&["edits", "person", "views"], &[], 3),
            )
        },
        Case {
            chain: "back",
            head: Some(5),
            ..case(
                "a maker who left and came back changes nothing for what they made before",
                &makers_list,
                None,
                makers_links(),
                ended(&["edits", "person", "views"], &[], 0),
            )
        },
        Case {
            chain: "back",
            head: Some(4),
            ..case(
                "a manager's record for a new address takes the place of the maker's, who has left",
                &instead_list,
                None,
                vec![new_address_item, makers_links().remove(0)],
                ended(&["new"], &[("edits", "not-listed")], 0),
            )
        },
        case(
            "a list that does not verify ends every share and link, whatever the mark says",
            &unverified,
            Some(&mark),
            vec![outsider_item("member", NODE, &by_member), link_item("link")],
            ended(&[], &[("member", "list-unreadable"), ("link", "list-unreadable")], 0),
        ),
        case(
            "a record listed under another item than its own ends",
            &mismatched,
            None,
            vec![outsider_item("member", NODE, &by_member)],
            ended(&[], &[("member", "list-mismatch")], 0),
        ),
        case(
            "a list that did not open reads the same",
            &json!({ "unreadable": true }),
            None,
            vec![outsider_item("member", NODE, &by_member)],
            ended(&[], &[("member", "list-unreadable")], 0),
        ),
        Case {
            chain: "flip",
            ..case(
                "a share a narrower setting ended stays ended when a later one widens again",
                &flip_list,
                None,
                vec![outsider_item("member", NODE, &flip_record)],
                ended(&[], &[("member", "not-allowed")], 0),
            )
        },
        Case {
            chain: "flip",
            served: Some(vec![1, 3]),
            ..case(
                "a member list in between that the server withholds ends it",
                &flip_list,
                None,
                vec![outsider_item("member", NODE, &flip_record)],
                ended(&[], &[("member", "no-roster")], 0),
            )
        },
    ];
    let mark_json = |mark: &FamilySharesMark| json!({ "seen": mark.seen.iter().map(|row| json!([row.roster_version, row.list_version, row.digest, row.records])).collect::<Vec<_>>() });
    let mut carries = vec![];
    for case in &cases {
        let of = match case.chain {
            "flip" => &flip,
            "back" => &back,
            _ => &h,
        };
        let chain = match case.head {
            Some(version) => accepted_to(of, version, &people),
            None => accepted_of(of, &people),
        };
        let chain = &chain;
        let all: Vec<String> = of.rosters.iter().map(|r| e(&r.statement)).collect();
        let served: Vec<String> = match &case.served {
            Some(versions) => versions.iter().map(|v| all[v - 1].clone()).collect(),
            None => all,
        };
        let rosters = rosters_on_chain(chain, &served);
        let items: Vec<CarryItem> = case.items.iter().map(|(item, _)| item.clone()).collect();
        let outcome = (|| -> CoreResult<Value> {
            let list = read_family_shares(chain, &rosters, AREA, Some(&case.document.to_string()), None);
            let report = carry_read(chain, &rosters, AREA, &list, case.mark.as_ref(), &items)?;
            let mut carried = report.carried.clone();
            carried.sort();
            Ok(json!({
                "carried": carried,
                "ended": report.ended.iter().map(|end| json!({ "id": end.id, "reason": end.reason.name() })).collect::<Vec<_>>(),
                "fromRemoved": report.from_removed,
            }))
        })()
        .unwrap_or_else(|error| json!({ "refused": error.to_string() }));
        assert_eq!(outcome, case.expected, "{}", case.name);
        carries.push(json!({
            "name": case.name,
            "chain": case.chain,
            "head": case.head,
            "served": case.served,
            "document": case.document,
            "mark": case.mark.as_ref().map(mark_json),
            "items": case.items.iter().map(|(item, n)| json!({
                "id": item.id,
                "nodeId": item.node_id,
                "grantee": item.grantee,
                "granteeKeysOf": if *n == 0 { Value::Null } else { json!(n) },
                "linkKeys": item.link_keys,
                "record": item.record.as_ref().map(record_json),
            })).collect::<Vec<_>>(),
            "expected": case.expected,
        }));
    }

    // What the outsider checks of the member's record: theirs, under the member's own keys.
    let member_keys = HybridPublicKey {
        signing_public_key: base64url_decode(member.served.signing_public_key.clone()).unwrap(),
        ml_dsa_public_key: member.ml_dsa(),
    };
    assert!(share_record_check_as_grantee(
        by_member.clone(),
        member.user_id.clone(),
        member_keys.clone(),
        AREA.into(),
        NODE.into(),
        outsider.user_id.clone(),
        vec![outsider_grantee.clone()],
    ));
    assert!(!share_record_check_as_grantee(
        by_member.clone(),
        member.user_id.clone(),
        member_keys,
        AREA.into(),
        OTHER_NODE.into(),
        outsider.user_id.clone(),
        vec![outsider_grantee.clone()],
    ));
    // Lists written in place of one that did not read: version and previous from the same mark and served document.
    let junk = vec![9u8; 96];
    let saw_seen_rows = saw_seen.clone();
    let mut replacements = vec![];
    for (name, case_mark, served, expected_version) in [
        ("nothing seen, nothing served", None, None, 1u64),
        ("the very next version after the newest seen", Some(&saw_seen_rows), Some(2u64), 3),
        ("past a served version beyond the newest seen", Some(&saw_seen_rows), Some(5), 6),
        ("no mark, a document served", None, Some(4), 5),
    ] {
        let (text, verified, _) = replace_family_shares(
            &head,
            AREA,
            case_mark,
            served.map(|version| (version, junk.as_slice())),
            &manager.user_id,
            &manager.keys,
        )
        .unwrap();
        assert_eq!(verified.list.list_version, expected_version, "{name}");
        match read_family_shares(&head, &rosters, AREA, Some(&text), None) {
            FamilyListRead::Verified(read) => assert!(read.list.entries.is_empty()),
            other => panic!("{name}: {other:?}"),
        }
        replacements.push(json!({
            "name": name,
            "mark": case_mark.map(mark_json),
            "served": served.map(|version| json!({ "version": version, "envelope": e(&junk) })),
            "document": serde_json::from_str::<Value>(&text).unwrap(),
            "expected": { "listVersion": verified.list.list_version, "previousDigest": verified.list.previous_digest },
        }));
    }
    assert_eq!(replacements[1]["expected"]["previousDigest"], json!(seen.digest));
    let first = h.key(1);
    let out = json!({
        "generatedBy": "crates/hushos-core/examples/family_sharing_fixtures.rs",
        "area": AREA,
        "chain": {
            "groupId": GROUP,
            "firstKeys": { "ed25519PublicKey": first.ed25519_public_key, "mlDsaPublicKey": first.ml_dsa_public_key },
            "rosters": h.rosters.iter().map(signed_json).collect::<Vec<_>>(),
            "successions": h.successions.iter().map(signed_json).collect::<Vec<_>>(),
            "mlDsaKeys": served_ml_dsa(&people),
        },
        "head": { "format": head.roster().format, "sharing": "everyone" },
        "policyChange": { "statement": e(&roster_statement(built).unwrap()) },
        "records": [
            { "name": "a member's share", "head": 2, "signed": record_json(&by_member),
              "expect": { "workspaceId": AREA, "nodeId": NODE, "grantee": outsider.user_id, "granteeKeysOf": 3 },
              "digest": digest_of(&by_member) },
            { "name": "a link", "head": 2, "signed": record_json(&link),
              "expect": { "workspaceId": AREA, "nodeId": NODE, "grantee": link_grantee, "granteeKeysOf": null },
              "digest": digest_of(&link) },
            { "name": "a link that edits", "head": 2, "signed": record_json(&edit_link),
              "expect": { "workspaceId": AREA, "nodeId": NODE, "grantee": format!("link:{EDIT_LINK}"),
                          "granteeKeysOf": null, "linkKeys": link_keys },
              "digest": digest_of(&edit_link) },
            { "name": "a removed member's earlier share, read at the head", "head": 3, "signed": record_json(&by_leaver),
              "expect": { "workspaceId": AREA, "nodeId": NODE, "grantee": outsider.user_id, "granteeKeysOf": 3 },
              "digest": digest_of(&by_leaver) },
        ],
        "grantee": {
            "name": "the outsider's check of the member's record",
            "signed": record_json(&by_member),
            "sharer": 2,
            "nodeId": NODE,
            "grantee": outsider.user_id,
            "keysOf": [3],
            "expected": true,
        },
        "list": { "head": 2, "document": document, "listVersion": list.list.list_version, "digest": list.digest },
        "flip": {
            "groupId": GROUP,
            "rosters": flip.rosters.iter().map(signed_json).collect::<Vec<_>>(),
            "successions": flip.successions.iter().map(signed_json).collect::<Vec<_>>(),
        },
        "back": {
            "groupId": GROUP,
            "rosters": back.rosters.iter().map(signed_json).collect::<Vec<_>>(),
            "successions": back.successions.iter().map(signed_json).collect::<Vec<_>>(),
        },
        "carries": carries,
        "replacements": replacements,
    });
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../packages/crypto/src/__fixtures__/core-family-sharing.json");
    fs::write(&path, format!("{}\n", serde_json::to_string_pretty(&out).unwrap()))
        .expect("write the fixture");
    println!("wrote packages/crypto/src/__fixtures__/core-family-sharing.json");
}
