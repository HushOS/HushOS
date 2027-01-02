//! Every target as one function from the input bytes to a verdict, the same
//! verdict `packages/crypto/fuzz/verdicts.ts` gives for the same bytes:
//! `{"ok":true,"out":..}` when the core accepts (with what it produced),
//! `{"ok":false}` when it refuses, `{"skip":true}` when the input is not the
//! target's shape. The invariants are asserted inside, so a fuzz target is
//! just a call: any panic is a finding.
//!
//! The invariants, wherever they apply:
//! - no panic or abort, whatever the bytes;
//! - what a parser accepts re-encodes to exactly its bytes;
//! - a verify (or an open) that returns true implies its statement parses or builds.

use crate::fixtures;
use crate::groups::{case_from, judge};
use crate::rekeyed;
use crate::shape::{self, encoded, number, text};
use hushos_core::fuzzing::{self, encode_statement, parse_statement};
use hushos_core::*;
use serde_json::{json, Value};
use std::sync::Arc;

/// Every target, by the name both twins and the scripts use.
pub const TARGETS: &[&str] = &[
    "canonical",
    "roster",
    "group_succession",
    "group_takeover",
    "roster_build",
    "statements",
    "identity",
    "succession",
    "share_open",
    "key_seal_open",
    "area_grant_open",
    "key_seal_context",
    "pins",
    "accept",
    "record_integrity",
    "origin_open",
    "area_ledger",
    "kept",
    "recovery_phrase",
    "photo",
    "photo_index",
    "add_links_document",
    "drop_details",
    "sent_box",
    "chunk",
    "look",
    "replaced",
    "ring",
    "past",
    "link_writer",
    "signed_v2",
    "stored_v4",
    "stored_pieces",
];

/// The verdict of `target` on `data`; `None` for a target this crate does not have.
pub fn verdict(target: &str, data: &[u8]) -> Option<Value> {
    Some(match target {
        "canonical" => canonical(data),
        "roster" => roster(data),
        "group_succession" => group_succession(data),
        "group_takeover" => group_takeover(data),
        "roster_build" => with_json(data, roster_build),
        "statements" => with_json(data, statements),
        "identity" => with_json(data, identity),
        "succession" => with_json(data, succession),
        "share_open" => share(data),
        "key_seal_open" => key_seal(data),
        "area_grant_open" => area_grant(data),
        "key_seal_context" => with_json(data, key_seal_context),
        "pins" => with_json(data, pins),
        "accept" => with_json(data, accept),
        "record_integrity" => with_json(data, record_integrity),
        "origin_open" => origin_open(data),
        "area_ledger" => with_json(data, area_ledger),
        "kept" => with_digits(data, kept),
        "recovery_phrase" => recovery_phrase(data),
        "photo" => photo(data),
        "photo_index" => photo_index(data),
        "add_links_document" => add_links_document(data),
        "drop_details" => drop_details(data),
        "sent_box" => sent_box(data),
        "chunk" => chunk(data),
        "look" => with_digits(data, look),
        "replaced" => with_digits(data, replaced),
        "ring" => with_digits(data, ring),
        "past" => with_digits(data, past),
        "link_writer" => with_json(data, link_writer),
        "signed_v2" => with_json(data, signed_v2),
        "stored_v4" => stored_v4(data),
        "stored_pieces" => with_digits(data, stored_pieces),
        // Not in TARGETS: its twin is the web's archive reader, compared by
        // apps/web/src/lib/archives/differential.ts rather than packages/crypto.
        "archive" => archive(data),
        // Not in TARGETS either: its twin is the web's tar reader (differential.ts --target tar).
        "tar" => tar(data),
        // Not in TARGETS either: its twin is the web's HEIF reader (heif.ts), compared by
        // apps/web/src/lib/images/differential.ts.
        "heif_exif" => heif_exif(data),
        // Not in TARGETS either: its twin is the web's location.ts (differential.ts --target location).
        "image_location" => image_location(data),
        // Nor here: its twin is the web's details.ts (differential.ts --target details).
        "image_details" => image_details(data),
        // Nor here: its twin is the web's images-pdf/jpeg.ts (differential.ts --target jpeg).
        "jpeg_cut" => jpeg_cut(data),
        // Nor here, and it has no twin: the web reads videos with mediabunny.
        "video_info" => video_info(data),
        _ => return None,
    })
}

pub fn ok(out: Value) -> Value {
    json!({ "ok": true, "out": out })
}

pub fn refused() -> Value {
    json!({ "ok": false })
}

pub fn skip() -> Value {
    json!({ "skip": true })
}

fn either<T>(result: CoreResult<T>, out: impl FnOnce(T) -> Value) -> Value {
    match result {
        Ok(value) => ok(out(value)),
        Err(_) => refused(),
    }
}

/* A JSON target: bytes that are not JSON, or not its shape, are skipped. */
fn with_json(data: &[u8], target: impl Fn(&Value) -> Option<Value>) -> Value {
    serde_json::from_slice::<Value>(data).ok().and_then(|value| target(&value)).unwrap_or_else(skip)
}

/* The same, its numbers in digits ([`shape::in_digits`]). */
fn with_digits(data: &[u8], target: fn(&Value) -> Option<Value>) -> Value {
    with_json(data, |value| target(&shape::in_digits(value)))
}

/* The statement grammar: what it accepts re-encodes to its own bytes, and the public check agrees. */
pub fn canonical(data: &[u8]) -> Value {
    let parsed = parse_statement(data);
    assert_eq!(
        group_statement_is_canonical(data.to_vec()),
        parsed.is_some(),
        "group_statement_is_canonical and the parser disagree"
    );
    match parsed {
        Some(parts) => {
            let again = encode_statement(&parts).expect("the encoder takes what the parser took");
            assert_eq!(again, data, "an accepted statement re-encodes to its own bytes");
            ok(Value::Null)
        }
        None => refused(),
    }
}

pub fn roster(data: &[u8]) -> Value {
    match roster_parse(data.to_vec()) {
        Ok(parsed) => {
            assert!(parse_statement(data).is_some(), "a roster keeps the statement grammar");
            let again = roster_statement(parsed.clone()).expect("a parsed roster encodes");
            assert_eq!(again, data, "a roster re-encodes to its own bytes");
            assert_eq!(roster_parse(again).expect("parses again"), parsed);
            ok(shape::roster_json(&parsed))
        }
        Err(_) => refused(),
    }
}

pub fn group_succession(data: &[u8]) -> Value {
    match group_succession_parse(data.to_vec()) {
        Ok(parsed) => {
            assert!(parse_statement(data).is_some(), "a succession keeps the statement grammar");
            let again = group_succession_statement(parsed.clone()).expect("a parsed succession encodes");
            assert_eq!(again, data, "a succession re-encodes to its own bytes");
            assert_eq!(parsed.new_version, parsed.old_version + 1, "a succession steps one key version");
            ok(shape::succession_json(&parsed))
        }
        Err(_) => refused(),
    }
}

/* A succession's fields under a name of its own: what reads as one never reads as the other. */
pub fn group_takeover(data: &[u8]) -> Value {
    match fuzzing::parse_takeover(data) {
        Some(parsed) => {
            assert!(parse_statement(data).is_some(), "a take-over keeps the statement grammar");
            let again = fuzzing::takeover_statement(&parsed).expect("a parsed take-over encodes");
            assert_eq!(again, data, "a take-over re-encodes to its own bytes");
            assert_eq!(parsed.new_version, parsed.old_version + 1, "a take-over steps one key version");
            assert!(
                group_succession_parse(data.to_vec()).is_err(),
                "a take-over never reads as a succession"
            );
            ok(shape::succession_json(&parsed))
        }
        None => refused(),
    }
}

/* A roster as a client builds it: what encodes parses back to the same roster. */
pub fn roster_build(value: &Value) -> Option<Value> {
    let built = shape::roster(value)?;
    Some(either(roster_statement(built.clone()), |statement| {
        let parsed = roster_parse(statement.clone()).expect("an encoded roster parses");
        assert_eq!(parsed, built, "a roster parses back to what was encoded");
        ok_bytes(&statement)
    }))
}

fn ok_bytes(bytes: &[u8]) -> Value {
    json!(encoded(bytes))
}

/* The statements every signature in the protocol covers, built from their fields. */
pub fn statements(value: &Value) -> Option<Value> {
    let kind = text(value, "kind")?;
    Some(match kind.as_str() {
        "share" => {
            let ctx = shape::share_context(value.get("ctx")?)?;
            either(share_statement(ctx, shape::bytes(value, "sealed")?), |s| ok_bytes(&s))
        }
        "keys" => either(
            keys_statement(
                text(value, "userId")?,
                number(value, "keyVersion")?,
                text(value, "encryptionPublicKey")?,
                text(value, "signingPublicKey")?,
                text(value, "mlDsaPublicKey")?,
                text(value, "kemPublicKey")?,
            ),
            |s| ok_bytes(&s),
        ),
        "succession" => {
            let link = shape::link(value.get("link")?)?;
            either(succession_statement(text(value, "userId")?, link), |s| ok_bytes(&s))
        }
        "consent" => {
            let link = shape::link(value.get("link")?)?;
            // Every field read before the role is judged, so a misshapen one is skipped as the web skips it.
            let user = text(value, "userId")?;
            let role = match text(value, "role")?.as_str() {
                "old" => ConsentRole::Old,
                "new" => ConsentRole::New,
                // The web refuses any other role by name; Rust cannot hold one.
                _ => return Some(refused()),
            };
            either(succession_consent_statement(user, link, role), |s| ok_bytes(&s))
        }
        "device" => {
            let (user, device, attempt) =
                (text(value, "userId")?, text(value, "deviceId")?, text(value, "attemptToken")?);
            let statement = device_session_statement(user.clone(), device.clone(), attempt.clone());
            if let (Some(key), Some(signature)) =
                (shape::bytes(value, "publicKey"), shape::bytes(value, "signature"))
            {
                if device_session_verify(key, user, device, attempt, signature) {
                    assert!(
                        statement.is_ok(),
                        "a device proof verified over a statement that does not build"
                    );
                }
            }
            either(statement, |s| ok_bytes(&s))
        }
        "keySeal" => {
            let ctx = shape::key_seal_context(value.get("ctx")?)?;
            either(group_key_seal_statement(ctx, shape::bytes(value, "sealed")?), |s| ok_bytes(&s))
        }
        "areaGrant" => {
            let ctx = shape::area_grant_context(value.get("ctx")?)?;
            either(area_grant_statement(ctx, shape::bytes(value, "sealed")?), |s| ok_bytes(&s))
        }
        "metadata" | "version" => return record_statement(&kind, value),
        _ => return None,
    })
}

/*
 * A drive record statement in any of its four forms: the writer's three
 * (ordinary, saved, re-sealed) and the rekeyed one, which also reads
 * `keyEpoch` and `origin`. Every field is read before the form is judged, so a
 * misshapen one is skipped as the web skips it; an unknown form is refused,
 * as the web refuses it by name. Given `publicKey` and `signature`, a
 * signature that verifies implies its statement builds.
 */
fn record_statement(kind: &str, value: &Value) -> Option<Value> {
    let metadata =
        if kind == "metadata" { Some(shape::metadata_statement(value.get("statement")?)?) } else { None };
    let version =
        if kind == "version" { Some(shape::version_statement(value.get("statement")?)?) } else { None };
    let envelope = shape::bytes(value, "envelope")?;
    let form = text(value, "form")?;
    let check = match (shape::bytes(value, "publicKey"), shape::bytes(value, "signature")) {
        (Some(key), Some(signature)) => Some((key, signature)),
        _ => None,
    };
    if form == "rekeyed" {
        let key_epoch = number(value, "keyEpoch")?;
        let origin = shape::record_origin(value.get("origin")?)?;
        let (statement, verified) = match (metadata, version) {
            (Some(m), _) => (
                metadata_rekeyed_statement(m.clone(), key_epoch, envelope.clone(), origin.clone()),
                check.map(|(k, s)| metadata_rekeyed_verify(k, m, key_epoch, envelope, origin, s)),
            ),
            (_, Some(v)) => (
                version_rekeyed_statement(v.clone(), key_epoch, envelope.clone(), origin.clone()),
                check.map(|(k, s)| version_rekeyed_verify(k, v, key_epoch, envelope, origin, s)),
            ),
            _ => unreachable!("one of the two"),
        };
        if verified == Some(true) {
            assert!(statement.is_ok(), "a rekey signature verified over a statement that does not build");
        }
        return Some(either(statement, |s| ok_bytes(&s)));
    }
    if !["ordinary", "saved", "resealed"].contains(&form.as_str()) {
        return Some(refused());
    }
    let (statement, verified) = match (metadata, version) {
        (Some(m), _) => {
            let verify = |k: Vec<u8>, s: Vec<u8>| match form.as_str() {
                "ordinary" => metadata_verify(k, m.clone(), envelope.clone(), s),
                "saved" => metadata_saved_verify(k, m.clone(), envelope.clone(), s),
                _ => metadata_resealed_verify(k, m.clone(), envelope.clone(), s),
            };
            (fuzzing::metadata_statement_as(&form, &m, &envelope), check.map(|(k, s)| verify(k, s)))
        }
        (_, Some(v)) => {
            let verify = |k: Vec<u8>, s: Vec<u8>| match form.as_str() {
                "ordinary" => version_verify(k, v.clone(), envelope.clone(), s),
                "saved" => version_saved_verify(k, v.clone(), envelope.clone(), s),
                _ => version_resealed_verify(k, v.clone(), envelope.clone(), s),
            };
            (fuzzing::version_statement_as(&form, &v, &envelope), check.map(|(k, s)| verify(k, s)))
        }
        _ => unreachable!("one of the two"),
    };
    if verified == Some(true) {
        assert!(statement.is_some(), "a record signature verified over a statement that does not build");
    }
    Some(match statement {
        Some(s) => ok(json!(encoded(&s))),
        None => refused(),
    })
}

/*
 * An identity envelope: its public keys, whether its keys statement holds,
 * and whether it opens under the account key (the fixture's when none is
 * given). Or, given `public`, whether a served identity's keys statement holds.
 */
pub fn identity(value: &Value) -> Option<Value> {
    let user = text(value, "userId")?;
    if let Some(public) = value.get("public") {
        let public = shape::public_identity(public)?;
        let holds = identity_verify_keys(user.clone(), public.clone());
        if holds {
            assert!(keys_of(&user, &public).is_ok(), "a keys statement held that does not build");
        }
        return Some(ok(json!({ "keysHold": holds })));
    }
    let envelope = shape::envelope(value.get("envelope")?)?;
    let account_key = match value.get("accountKey") {
        None | Some(Value::Null) => {
            base64url_decode(fixtures::core()["identity"]["accountKey"].as_str()?.into()).ok()?
        }
        Some(_) => shape::bytes(value, "accountKey")?,
    };
    let public = public_identity(envelope.clone()).ok();
    let holds = public.as_ref().is_some_and(|p| identity_verify_keys(user.clone(), p.clone()));
    if holds {
        assert!(
            keys_of(&user, public.as_ref().unwrap()).is_ok(),
            "a keys statement held that does not build"
        );
    }
    let opened = identity_open(user, account_key, envelope.clone());
    if let Ok(keys) = &opened {
        assert_eq!(keys.encryption_public_key, envelope.encryption_public_key);
        assert_eq!(keys.signing_public_key, envelope.signing_public_key);
        if envelope.version == 2 {
            assert!(holds, "a version 2 identity opened whose keys statement does not hold");
        }
    }
    Some(ok(json!({
        "public": public.as_ref().map(shape::public_identity_json),
        "keysHold": holds,
        "opened": opened.is_ok(),
    })))
}

fn keys_of(user: &str, public: &PublicIdentity) -> CoreResult<Vec<u8>> {
    keys_statement(
        user.into(),
        public.key_version,
        public.encryption_public_key.clone(),
        public.signing_public_key.clone(),
        public.ml_dsa_public_key.clone(),
        public.kem_public_key.clone(),
    )
}

/* An optional field of a JSON shape: absent or null is none; present and unreadable does not fit. */
fn optional<T>(value: &Value, key: &str, read: impl Fn(&Value) -> Option<T>) -> Option<Option<T>> {
    match value.get(key) {
        None | Some(Value::Null) => Some(None),
        Some(inner) => read(inner).map(Some),
    }
}

/*
 * A succession link: its statement, whether it verifies under `signer`,
 * whether it carries its successor's consent, and, given `pinned`, `served`
 * and `links`, whether that chain holds.
 */
pub fn succession(value: &Value) -> Option<Value> {
    match value.get("kind").map(Value::as_str) {
        Some(Some("consent_due")) => return consent_due(value),
        Some(Some("consent_sign")) => return consent_sign(value),
        Some(Some(_)) => return None,
        _ => {}
    }
    let user = text(value, "userId")?;
    let link = shape::link(value.get("link")?)?;
    let signer = optional(value, "signer", shape::signer)?;
    let pinned = optional(value, "pinned", shape::pinned)?;
    let served = optional(value, "served", shape::served)?;
    let links = optional(value, "links", |links| {
        links.as_array()?.iter().map(shape::link).collect::<Option<Vec<_>>>()
    })?;
    let statement = succession_statement(user.clone(), link.clone()).ok();
    let verified = signer.map(|signer| succession_verify(user.clone(), link.clone(), signer));
    if verified == Some(true) {
        assert!(statement.is_some(), "a link verified whose statement does not build");
    }
    let consent = succession_consent_verify(user.clone(), link.clone());
    if consent {
        for role in [ConsentRole::Old, ConsentRole::New] {
            assert!(
                succession_consent_statement(user.clone(), link.clone(), role).is_ok(),
                "a consent verified whose statement does not build"
            );
        }
    }
    let chain = match (pinned, served, links) {
        (Some(pinned), Some(served), Some(links)) => {
            let holds = succession_chain_verify(user.clone(), pinned, served, links.clone());
            if holds {
                assert!(!links.is_empty(), "an empty chain held");
                assert!(
                    links.iter().any(|l| succession_statement(user.clone(), l.clone()).is_ok()),
                    "a chain held with no link whose statement builds"
                );
            }
            Some(holds)
        }
        _ => None,
    };
    Some(ok(json!({
        "statement": statement.as_deref().map(encoded),
        "verified": verified,
        "consent": consent,
        "chain": chain,
    })))
}

/* Key versions both twins read exactly: JavaScript's numbers are exact only to 2^53 - 1. */
const MAX_SAFE: u64 = (1 << 53) - 1;

fn links_of(value: &Value) -> Option<Vec<SuccessionLink>> {
    let links = value.get("links")?.as_array()?.iter().map(shape::link).collect::<Option<Vec<_>>>()?;
    links.iter().all(|l| l.old_key_version <= MAX_SAFE && l.new_key_version <= MAX_SAFE).then_some(links)
}

fn envelopes_of(value: &Value) -> Option<Vec<IdentityEnvelope>> {
    let envelopes =
        value.get("identities")?.as_array()?.iter().map(shape::envelope).collect::<Option<Vec<_>>>()?;
    envelopes.iter().all(|e| e.key_version <= MAX_SAFE).then_some(envelopes)
}

/*
 * The links among `links` that need consent, with `identities` as the
 * account's (served shapes): each offered link's old key version and the
 * places of its two identities, which the web's linksNeedingConsent must
 * give. Invariant: an offered link has no consent and joins two version 2
 * identities at its own key versions.
 */
fn consent_due(value: &Value) -> Option<Value> {
    let links = links_of(value)?;
    let identities = envelopes_of(value)?;
    let place = |envelope: &IdentityEnvelope| identities.iter().position(|e| e == envelope).unwrap();
    let due = links_needing_consent(links, identities.clone());
    for d in &due {
        assert!(d.link.consent.as_deref().is_none_or(str::is_empty), "a link with consent offered");
        assert!(d.old_identity.version == 2 && d.next_identity.version == 2, "a version 1 identity offered");
        assert_eq!(d.old_identity.key_version, d.link.old_key_version, "the old identity at its key version");
        assert_eq!(
            d.next_identity.key_version, d.link.new_key_version,
            "the next identity at its key version"
        );
    }
    Some(ok(Value::Array(
        due.iter()
            .map(|d| json!({ "oldKeyVersion": d.link.old_key_version, "old": place(&d.old_identity), "next": place(&d.next_identity) }))
            .collect(),
    )))
}

/*
 * Consent for `link` from `old` to `next` (served envelopes) by the join
 * fixtures' consent account, unlocked with the first of `me` open and the
 * rest its history: signed or refused, as the worker's identityConsent
 * decides. Invariant: what is signed holds for the link between the two
 * envelopes, and the link is one the old identity signed.
 */
fn consent_sign(value: &Value) -> Option<Value> {
    use crate::join::{consent_root, link_between, CONSENT_USER};
    let old = shape::envelope(value.get("old")?)?;
    let next = shape::envelope(value.get("next")?)?;
    let link = shape::link(value.get("link")?)?;
    let me = value.get("me")?.as_array()?.iter().map(shape::served).collect::<Option<Vec<_>>>()?;
    // An app always holds at least its current identity, the one the account opened.
    if me.is_empty()
        || old.key_version > MAX_SAFE
        || next.key_version > MAX_SAFE
        || link.old_key_version > MAX_SAFE
        || link.new_key_version > MAX_SAFE
        || me.iter().any(|k| k.key_version > MAX_SAFE)
    {
        return None;
    }
    let signing = base64url_decode(me[0].signing_public_key.clone()).ok().filter(|key| key.len() == 32)?;
    let ledger = AreaLedger::new();
    ledger.open_account(CONSENT_USER.into(), signing, consent_root()).ok()?;
    let me = OwnIdentities { user_id: CONSENT_USER.into(), identities: me };
    Some(match ledger.succession_consent_sign(me, link.clone(), old.clone(), next.clone()) {
        Ok(consent) => {
            assert!(
                succession_consent_verify(CONSENT_USER.into(), link_between(&old, &next, "", Some(&consent))),
                "a consent signed that does not hold"
            );
            let signer = SuccessionSigner {
                signing_public_key: old.signing_public_key.clone(),
                ml_dsa_public_key: old.ml_dsa.as_ref().map(|k| k.public_key.clone()).unwrap_or_default(),
            };
            assert!(
                succession_verify(CONSENT_USER.into(), link, signer),
                "a consent for a link the account never made"
            );
            ok(json!("signed"))
        }
        Err(_) => refused(),
    })
}

const HYBRID_SIGNATURE_BYTES: usize = fuzzing::IDENTITY_2_SIGNATURE;

/* The share in core.json, opened by the web's identity: these bytes in place of its envelope. */
pub fn share(data: &[u8]) -> Value {
    let fixture = &fixtures::core()["share"];
    let ctx = shape::share_context(&fixture["ctx"]).expect("the fixture's share context");
    let granter = HybridPublicKey {
        signing_public_key: shape::bytes(fixture, "granterSigningPublicKey").unwrap(),
        ml_dsa_public_key: shape::bytes(fixture, "granterMlDsaPublicKey").unwrap(),
    };
    either(share_open(data.to_vec(), granter, fixtures::share_grantee().clone(), ctx.clone()), |key| {
        assert_eq!(key.len(), 32);
        let sealed = data[..data.len() - HYBRID_SIGNATURE_BYTES].to_vec();
        assert!(share_statement(ctx, sealed).is_ok(), "a share opened whose statement does not build");
        ok_bytes(&key)
    })
}

/* The key seal in core-groups.json, opened by the organizer on the fixture chain. */
pub fn key_seal(data: &[u8]) -> Value {
    let fixture = &fixtures::groups()["seals"]["keySeal"];
    let ctx = shape::key_seal_context(&fixture["ctx"]).expect("the fixture's key seal context");
    let organizer = &fixtures::people()[0];
    let opened = group_key_open(
        data.to_vec(),
        ctx.clone(),
        fixtures::chain(),
        organizer.ml_dsa(),
        None,
        organizer.user_id.clone(),
        organizer.keys.key_version,
        organizer.keys.clone(),
    );
    either(opened, |seed| {
        let sealed = data[..data.len() - HYBRID_SIGNATURE_BYTES].to_vec();
        assert!(
            group_key_seal_statement(ctx, sealed).is_ok(),
            "a key seal opened whose statement does not build"
        );
        let key = group_public_key(seed.to_vec()).expect("an opened seed is a group key");
        assert!(
            fixtures::chain().group_keys().contains(&key),
            "a key seal opened to a key the chain does not have"
        );
        ok_bytes(&seed)
    })
}

/*
 * The key seal in core-groups.json under another context, opened by one of the
 * four fixture people (`reader`, 0 to 3): it opens only under its own context
 * and only for its holder, the organizer, whatever else the context names.
 */
pub fn key_seal_context(value: &Value) -> Option<Value> {
    let ctx = shape::key_seal_context(value.get("ctx")?)?;
    let reader = shape::small(value, "reader").filter(|n| *n < 4)? as usize;
    let fixture = &fixtures::groups()["seals"]["keySeal"];
    let people = fixtures::people();
    let who = &people[reader];
    let opened = group_key_open(
        shape::bytes(fixture, "envelope").unwrap(),
        ctx.clone(),
        fixtures::chain(),
        people[0].ml_dsa(),
        None,
        who.user_id.clone(),
        who.keys.key_version,
        who.keys.clone(),
    );
    Some(either(opened, |seed| {
        let sealed_for = shape::key_seal_context(&fixture["ctx"]).unwrap();
        assert_eq!(ctx, sealed_for, "a key seal opened under a context it was not sealed for");
        assert_eq!(reader, 0, "a key seal opened for someone other than its holder");
        ok_bytes(&seed)
    }))
}

/* The area grant in core-groups.json, opened by the adult on the fixture chain. */
pub fn area_grant(data: &[u8]) -> Value {
    let fixture = &fixtures::groups()["seals"]["areaGrant"];
    let ctx = shape::area_grant_context(&fixture["ctx"]).expect("the fixture's grant context");
    let (organizer, adult) = (&fixtures::people()[0], &fixtures::people()[1]);
    let opened = area_grant_open(
        data.to_vec(),
        ctx.clone(),
        fixtures::chain(),
        text(fixture, "areaIdSeed").unwrap(),
        organizer.ml_dsa(),
        None,
        adult.user_id.clone(),
        1,
        adult.keys.clone(),
    );
    // Without its giver's signature asked, the same bytes open to the listed key or to nothing.
    let earlier = area_grant_open_earlier(
        data.to_vec(),
        ctx.clone(),
        fixtures::chain(),
        text(fixture, "areaIdSeed").unwrap(),
        adult.user_id.clone(),
        1,
        &adult.keys,
    );
    match (&opened, &earlier) {
        (Ok(key), Ok(same)) => assert_eq!(key, &same.to_vec()),
        (Ok(_), Err(refused)) => panic!("a grant that opens was refused as an earlier one: {refused}"),
        (Err(_), Ok(key)) => assert_eq!(
            key.to_vec(),
            shape::bytes(fixture, "workspaceKey").unwrap(),
            "a key the member list doesn't name"
        ),
        (Err(_), Err(_)) => {}
    }
    either(opened, |key| {
        let sealed = data[..data.len() - HYBRID_SIGNATURE_BYTES].to_vec();
        assert!(area_grant_statement(ctx, sealed).is_ok(), "a grant opened whose statement does not build");
        ok_bytes(&key)
    })
}

/* Contact pins, group pins, fingerprints and the hex/base64url digest conversions. */
pub fn pins(value: &Value) -> Option<Value> {
    let kind = text(value, "kind")?;
    Some(match kind.as_str() {
        "pin" => {
            let verified = pin_verified(
                text(value, "encryptionPublicKey")?,
                text(value, "signingPublicKey")?,
                shape::optional_text(value, "mlDsaPublicKeyHash")?,
                shape::optional_text(value, "kemPublicKeyHash")?,
                text(value, "fingerprint")?,
            );
            if verified {
                for key in ["mlDsaPublicKeyHash", "kemPublicKeyHash"] {
                    assert!(
                        digest_base64url(text(value, key).unwrap()).is_ok(),
                        "a pin verified with a digest that is not one"
                    );
                }
            }
            ok(json!(verified))
        }
        "groupPin" => {
            let pin = shape::group_pin(value.get("pin")?)?;
            either(group_pin_check(text(value, "groupId")?, pin), |pin| shape::group_pin_json(&pin))
        }
        "digestHex" => {
            let base64url = text(value, "value")?;
            either(digest_hex(base64url.clone()), |hex| {
                assert_eq!(
                    digest_base64url(hex.clone()).as_deref(),
                    Ok(base64url.as_str()),
                    "hex round trip"
                );
                json!(hex)
            })
        }
        "digestBase64url" => {
            let hex = text(value, "value")?;
            either(digest_base64url(hex.clone()), |base64url| {
                assert_eq!(
                    digest_hex(base64url.clone()).as_deref(),
                    Ok(hex.as_str()),
                    "base64url round trip"
                );
                json!(base64url)
            })
        }
        "sameKeyDigest" => {
            let hex = shape::optional_text(value, "hex")?;
            let base64url = text(value, "base64url")?;
            let same = same_key_digest(hex.clone(), base64url.clone());
            if same {
                assert_eq!(digest_hex(base64url).ok(), hex, "the same digest, read two ways");
            }
            ok(json!(same))
        }
        "fingerprint" | "fingerprintOfKeys" => {
            let keys = value.get("keys")?.as_array()?;
            let [a, b, c, d] = keys.as_slice() else { return None };
            let decoded = |v: &Value| -> Option<Vec<u8>> {
                let text = v.as_str()?;
                if text.is_empty() {
                    Some(vec![])
                } else {
                    base64url_decode(text.into()).ok()
                }
            };
            let (a, b, c, d) = (decoded(a)?, decoded(b)?, decoded(c)?, decoded(d)?);
            let print = if kind == "fingerprint" {
                identity_fingerprint(a, b, c, d)
            } else {
                identity_fingerprint_of_keys(a, b, c, d)
            };
            either(print, |print| {
                assert_eq!(print.len(), 49, "ten groups of four hex digits");
                json!(print)
            })
        }
        "groupFingerprint" => {
            let key = shape::group_key(value.get("key")?)?;
            either(group_fingerprint(text(value, "groupId")?, key), |print| json!(print))
        }
        "device_record" => return device_record(value),
        "join_check" => return join_check_kind(value),
        "join_preview" => return join_preview_kind(value),
        "join_draws" => return join_draws_kind(value),
        "join_session" => return join_session_kind(value),
        "outbox_entry" => return outbox_entry_kind(value),
        "member_join_code" => return member_join_code_kind(value),
        "roster_call" => return roster_call_kind(value),
        "roster_call_session" => return roster_call_session_kind(value),
        "removal_call" => return removal_call_kind(value),
        "previous_root" => return previous_root_kind(value),
        "settings" => return settings_kind(value),
        "area_open" => return area_open_kind(value),
        "pair_code" => return pair_code_kind(value),
        "joins_record" => return joins_record_kind(value),
        "entry_upgrade" => return entry_upgrade_kind(value),
        _ => return None,
    })
}

/*
 * A member's entry and a contact's pin around the member's own upgrade (`entry`, `pin`, the `links` as route 6
 * serves them, whatever they hold): what is read of the replaced keys, and whether the entry is the one from
 * before the upgrade the pin holds, or from after it. Refused where the links are.
 */
fn entry_upgrade_kind(value: &Value) -> Option<Value> {
    let (entry, pin) = (value.get("entry")?, value.get("pin")?);
    let entry = RosterMember {
        user_id: text(entry, "userId")?,
        key_version: number(entry, "keyVersion")?,
        encryption_public_key: text(entry, "encryptionPublicKey")?,
        signing_public_key: text(entry, "signingPublicKey")?,
        ml_dsa_public_key_digest: text(entry, "mlDsaPublicKeyDigest")?,
        kem_public_key_digest: text(entry, "kemPublicKeyDigest")?,
        status: MemberStatus::Active,
        roles: vec![],
        since_version: 1,
    };
    let pin = PinKeys {
        key_version: None,
        encryption_public_key: text(pin, "encryptionPublicKey")?,
        signing_public_key: text(pin, "signingPublicKey")?,
        ml_dsa_public_key_hash: shape::optional_text(pin, "mlDsaPublicKeyHash")?,
        kem_public_key_hash: shape::optional_text(pin, "kemPublicKeyHash")?,
        fingerprint: String::new(),
        only_version2: vec![],
    };
    Some(either(
        fuzzing::entry_upgrade(&entry, &pin, &whole_versions(value.get("links")?)?),
        |(from, before, after)| {
            assert!(!(before && after), "an entry from before the upgrade and from after it");
            json!({
                "from": from.map(|from| json!([from.kem_public_key, from.keys_signature])),
                "before": before,
                "after": after,
            })
        },
    ))
}

/* Links as they are served, with 2.0 as 2: JSON.parse can't tell them apart. */
fn whole_versions(links: &Value) -> Option<String> {
    let mut links = links.as_array()?.clone();
    for link in &mut links {
        for key in ["oldKeyVersion", "newKeyVersion"] {
            if let Some(whole) = number(link, key) {
                link[key] = json!(whole);
            }
        }
    }
    Some(Value::Array(links).to_string())
}

/* A list of strings; anything else does not fit. */
fn strings_of(value: &Value, key: &str) -> Option<Vec<String>> {
    value.get(key)?.as_array()?.iter().map(|v| v.as_str().map(str::to_string)).collect()
}

/*
 * The typed words of a join code (`code`, `hidden`, `typed`, any values the
 * types hold): the bare rule's answer, which the web's joinCheck must give.
 * Invariant: a match depends on the order of the two words, unless the code
 * has the same word at both positions.
 */
fn join_check_kind(value: &Value) -> Option<Value> {
    let code = strings_of(value, "code")?;
    let typed = strings_of(value, "typed")?;
    let hidden = value
        .get("hidden")?
        .as_array()?
        .iter()
        .map(|v| shape::unsigned(v).and_then(|n| u32::try_from(n).ok()))
        .collect::<Option<Vec<u32>>>()?;
    Some(match join_words(code.clone(), hidden.clone(), typed.clone()) {
        Ok(JoinWords::Match) => {
            if code[hidden[0] as usize] != code[hidden[1] as usize] {
                let swapped = vec![typed[1].clone(), typed[0].clone()];
                assert_eq!(
                    join_words(code, hidden, swapped),
                    Ok(JoinWords::NoMatch),
                    "the order of the two words"
                );
            }
            ok(json!("match"))
        }
        Ok(JoinWords::NoMatch) => ok(json!("no-match")),
        Ok(JoinWords::Incomplete) => ok(json!("incomplete")),
        Err(_) => refused(),
    })
}

/* A showing is twelve words at a roster no later than the head served, with two ascending positions in 0..=11. */
fn shown_well(outcome: &Value, through: u64) {
    if outcome["status"] != "code" && outcome["status"] != "changed" {
        return;
    }
    let code: Vec<String> = serde_json::from_value(outcome["code"].clone()).unwrap();
    let hidden: Vec<u32> = serde_json::from_value(outcome["hidden"].clone()).unwrap();
    let ends = vec![code[0].clone(), code[11].clone()];
    assert_eq!(join_words(code, vec![0, 11], ends), Ok(JoinWords::Match), "a code is twelve words");
    assert!(hidden.len() == 2 && hidden[0] < hidden[1] && hidden[1] <= 11, "hidden positions");
    assert!(outcome["rosterVersion"].as_u64().unwrap() <= through, "a code past the head served");
}

/*
 * A join preview by person 2 of the join fixtures over one of the core's
 * histories (`history`, rosters `after` to `through`), with the settings
 * `settings` (`none`, `pin-main-2`, `not-open`), a chain or a fork this
 * session holds (`held`), a served roster cut (`cut`: `beside` or
 * `bad-signature`) and `record` (any JSON, sealed as person 2's chain
 * record), positions from the fixtures' draws; with `words` ("right",
 * "misheard", "blank") "They match" on the same served chain and record, and
 * with `join` the join: the full outcome, which the worker must match.
 * Invariants: every showing is twelve words and two positions at a roster no
 * later than the head served; a join commits only a code the check matched.
 */
fn join_preview_kind(value: &Value) -> Option<Value> {
    use crate::join;
    let base = &fixtures::core_join()["joinPreviews"];
    let history = text(value, "history")?;
    if !["main", "other", "succ", "madeUp"].contains(&history.as_str()) {
        return None;
    }
    let length = base["histories"][&history]["rosters"].as_array()?.len() as u64;
    let through = number(value, "through")?;
    let after = shape::optional_number(value, "after")?.unwrap_or(0);
    let settings = text(value, "settings")?;
    let held = shape::optional_text(value, "held")?;
    let cut = shape::optional_text(value, "cut")?;
    let words = shape::optional_text(value, "words")?;
    let join_too = match value.get("join") {
        None | Some(Value::Null) => false,
        Some(flag) => flag.as_bool()?,
    };
    let fits = (1..=length).contains(&through)
        && after <= through
        && ["none", "pin-main-2", "not-open"].contains(&settings.as_str())
        && held.as_deref().is_none_or(|held| ["chain", "fork"].contains(&held))
        && match cut.as_deref() {
            None => true,
            Some("beside") => after <= 2 && through >= 2,
            Some("bad-signature") => through > after,
            Some(_) => false,
        }
        && words
            .as_deref()
            .is_none_or(|words| ["right", "misheard", "blank"].contains(&words) && held.is_none())
        && (!join_too || words.is_some());
    if !fits {
        return None;
    }
    let mut doc = base.clone();
    let record = value.get("record").map(|record| {
        let f = join::family();
        chain_record_seal_value(&crate::device_records::root(), &f.p2.user_id, crate::groups::GROUP, record)
            .unwrap()
    });
    doc["records"]["fuzz"] = json!(record);
    let case = json!({
        "name": "fuzz",
        "settings": settings,
        "record": record.as_ref().map(|_| "fuzz"),
        "held": held,
        "served": { "history": history, "after": after, "through": through, "cut": cut },
        "words": words,
        "join": join_too,
    });
    if words.is_none() {
        let outcome = join::run_preview(&doc, &case);
        shown_well(&outcome, through);
        return Some(ok(outcome));
    }
    let flow = join::run_preview_flow(&doc, &case);
    shown_well(&flow["preview"], through);
    if flow["check"]["status"] == "changed" {
        shown_well(&flow["check"], through);
    }
    // A join commits only a code the check matched, and never below the roster that let them in.
    if flow["join"]["status"] == "accepted" {
        assert_eq!(flow["check"]["status"], "matched", "a join without a match");
        assert!(flow["join"]["rosterVersion"].as_u64() >= flow["preview"]["rosterVersion"].as_u64());
    }
    Some(ok(flow))
}

/*
 * Hidden positions from `draws` (up to 64 values a u32 holds), as a ledger
 * drawing them would take them: the two positions, or none when the draws
 * ran out first. Invariant: two ascending positions in 0..=11, and only draws
 * below the last whole run of twelve count.
 */
fn join_draws_kind(value: &Value) -> Option<Value> {
    let draws = value
        .get("draws")?
        .as_array()?
        .iter()
        .map(|v| shape::unsigned(v).and_then(|n| u32::try_from(n).ok()))
        .collect::<Option<Vec<u32>>>()?;
    if draws.len() > 64 {
        return None;
    }
    let positions = join_draw_positions(draws.clone());
    if let Some(p) = &positions {
        assert!(p.len() == 2 && p[0] < p[1] && p[1] <= 11, "hidden positions");
        // Only draws below the last whole run of twelve count: dropping the others changes nothing.
        let fair: Vec<u32> = draws.iter().copied().filter(|d| *d < u32::MAX - 3).collect();
        assert_eq!(join_draw_positions(fair).as_ref(), Some(p), "a draw past the last whole run counted");
    }
    Some(ok(json!(positions)))
}

const SESSION_HISTORIES: [&str; 8] =
    ["main", "other", "succ", "madeUp", "removal", "removalFork", "removalBare", "succOther"];
const SESSION_SETTINGS: [&str; 5] = ["none", "pin-main-2", "not-open", "checked-before", "checked-malformed"];
const GUARDS: [&str; 4] = ["none", "pin-main-2", "unreadable", "held"];
const FORGED: [&str; 4] = ["outbox", "other-family", "earlier-version", "newer-version"];

/* One step of a `join_session` input, with only the fields its op reads; None when it does not fit. */
fn session_step(step: &Value, at: usize, lengths: &[u64; 8]) -> Option<Value> {
    let served = |step: &Value| -> Option<Value> {
        let served = step.get("served")?;
        let history = text(served, "history")?;
        let length = lengths[SESSION_HISTORIES.iter().position(|h| *h == history)?];
        let through = number(served, "through")?;
        let cut = shape::optional_text(served, "cut")?;
        let fits = (1..=length).contains(&through)
            && match cut.as_deref() {
                None => true,
                Some("bad-signature") => true,
                Some("beside") => through >= 2,
                Some(_) => false,
            };
        fits.then(|| json!({ "history": history, "through": through, "cut": cut }))
    };
    let earlier = |key: &str| number(step, key).filter(|i| (*i as usize) < at);
    // The family guard a step hands the core (none when absent); one of GUARDS, else no fit.
    // `stored: false`: the guard write after this step failed (none kept); a boolean, else no fit.
    let stored = |mut out: Value| -> Option<Value> {
        match step.get("stored") {
            None | Some(Value::Bool(true)) => {}
            Some(Value::Bool(false)) => out["stored"] = json!(false),
            Some(_) => return None,
        }
        Some(out)
    };
    let guarded = |out: Value| -> Option<Value> {
        let mut out = stored(out)?;
        match step.get("guard") {
            None => {}
            Some(Value::String(guard)) if GUARDS.contains(&guard.as_str()) => {
                out["guard"] = json!(guard);
            }
            Some(_) => return None,
        }
        Some(out)
    };
    let op = text(step, "op")?;
    Some(match op.as_str() {
        "show" => json!({ "op": op, "served": served(step)? }),
        "sync" | "first-use" => guarded(json!({ "op": op, "served": served(step)? }))?,
        "check" => {
            let words =
                text(step, "words").filter(|w| ["right", "misheard", "blank"].contains(&w.as_str()))?;
            json!({ "op": op, "session": earlier("session")?, "words": words, "served": served(step)? })
        }
        "accept" => match (step.get("matched"), text(step, "record")) {
            (Some(_), None) => {
                guarded(json!({ "op": op, "matched": earlier("matched")?, "served": served(step)? }))?
            }
            (None, Some(record)) => {
                let fits = match record.strip_prefix("own:") {
                    Some(i) => i.parse::<usize>().is_ok_and(|i| i < at && i.to_string() == record[4..]),
                    None => FORGED.contains(&record.as_str()),
                };
                if !fits {
                    return None;
                }
                guarded(json!({ "op": op, "record": record, "served": served(step)? }))?
            }
            _ => return None,
        },
        // No `restore` restores nothing, as the shared scenarios write it.
        "relaunch" | "lock" => {
            json!({ "op": op, "restore": step.get("restore").map_or(Some(false), Value::as_bool)? })
        }
        "restore" => json!({ "op": op, "from": earlier("from")? }),
        "forget" => guarded(json!({ "op": op }))?,
        "holds" | "guard" => json!({ "op": op }),
        _ => return None,
    })
}

/*
 * A session of joining as an app drives it: `settings` (SESSION_SETTINGS)
 * and up to sixteen `steps` (the shared session scenarios' ops: show, check,
 * first-use, accept, sync, holds, guard, lock, relaunch, restore, forget; a
 * `guard` on each sync, first use and accept) over the core's join
 * histories, positions from the fixtures' draws: every step's outcome, which
 * the worker must match. Invariants (session_rules): held positions never
 * move until a match, after a restore too, which only ever holds more; the
 * first wrong pair is calm and every later one the alarm until a match; a
 * check of a showing from before a lock is refused; the escalation is kept
 * exactly while something is held; nothing joins without a match or a first
 * use, and each joins once per unlock; a first use only with no mark at all;
 * an unreadable guard never accepts; a first use commits only through its
 * record's rosters; the guard handed back never falls below the one held.
 */
fn join_session_kind(value: &Value) -> Option<Value> {
    use crate::join;
    let base = &fixtures::core_join()["joinPreviews"];
    let settings = text(value, "settings").filter(|s| SESSION_SETTINGS.contains(&s.as_str()))?;
    let lengths =
        SESSION_HISTORIES.map(|h| base["histories"][h]["rosters"].as_array().map_or(0, Vec::len) as u64);
    let steps = value.get("steps")?.as_array()?;
    if steps.is_empty() || steps.len() > 16 {
        return None;
    }
    let steps = steps
        .iter()
        .enumerate()
        .map(|(at, step)| session_step(step, at, &lengths))
        .collect::<Option<Vec<_>>>()?;
    let scenario = json!({ "name": "fuzz", "settings": settings, "steps": steps });
    let run = join::run_session(base, &scenario);
    session_rules(base, &settings, &steps, &run.outcomes);
    Some(ok(json!(run.outcomes)))
}

/*
 * The group key version a pin at roster `version` of `history` is under: one above every
 * succession tied at or below that roster (a roster that drops a holder ties its succession to
 * itself, and a pin there records the new key). Worked out from the history, never from what an
 * acceptance said. The web's sessionKeyVersion.
 */
pub fn session_key_version(history: &Value, version: u64) -> u64 {
    1 + successions_of(history).filter(|s| s.last_roster_version <= version).count() as u64
}

/* A history's successions, parsed, with their statements. */
fn successions_of(history: &Value) -> impl Iterator<Item = GroupKeySuccession> + '_ {
    history["successions"].as_array().unwrap().iter().map(|s| {
        group_succession_parse(base64url_decode(s["statement"].as_str().unwrap().into()).unwrap()).unwrap()
    })
}

/*
 * Whether a chain served (`history`, `through`, `cut`) of the join histories `base` holds a mark
 * (`from` the chain it came from, `version` the roster it reaches): through it, over the same
 * first keys, the same roster statements through its version and the same succession statements
 * into every key up to the one the mark's roster is under (session_key_version of the mark's own
 * history); later successions are the served chain's to add (a cut chain is not compared).
 * Statements, not signatures: ML-DSA signs at random, so one roster re-signed is the same roster
 * to acceptance. The oracle session_rules holds every acceptance to; the web's sessionHoldsMark.
 */
pub fn session_holds_mark(base: &Value, served: &Value, from: &Value, version: u64) -> bool {
    if !served["cut"].is_null() || !from["cut"].is_null() {
        return true;
    }
    let key = session_key_version(&base["histories"][from["history"].as_str().unwrap()], version);
    let of = |history: &str| {
        let history = &base["histories"][history];
        let statements = |key: &str| {
            history[key].as_array().unwrap().iter().map(|s| s["statement"].as_str().unwrap().to_string())
        };
        let rosters: Vec<String> = statements("rosters").take(version as usize).collect();
        let mut successions: Vec<String> = statements("successions")
            .zip(successions_of(history))
            .filter(|(_, succession)| succession.new_version <= key)
            .map(|(statement, _)| statement)
            .collect();
        successions.sort();
        (history["firstKeys"].clone(), rosters, successions)
    };
    served["through"].as_u64().unwrap() >= version
        && of(served["history"].as_str().unwrap()) == of(from["history"].as_str().unwrap())
}

/* Whether guard `next` holds at least what `held` holds: roster, group key, every folder's floor. */
fn guard_covers(next: &Value, held: &Value) -> bool {
    let at = |guard: &Value, key: &str| guard[key].as_u64().unwrap_or(0);
    at(next, "rosterVersion") >= at(held, "rosterVersion")
        && at(next, "keyVersion") >= at(held, "keyVersion")
        && held["areas"].as_object().is_none_or(|areas| {
            areas.iter().all(|(area, floor)| next["areas"][area].as_u64() >= floor.as_u64())
        })
}

/*
 * The rules every join session keeps, checked over its steps and their
 * outcomes (join_session_kind). `book` is what the ledger holds now, `kept`
 * what the app last stored (each check's escalation), which a lock or a
 * relaunch restores, and `after` what was stored after each step.
 */
fn session_rules(base: &Value, settings: &str, steps: &[Value], outcomes: &[Value]) {
    use std::collections::{HashMap, HashSet};
    #[derive(Clone, Default)]
    struct Book {
        held: HashMap<String, Value>,
        tried: bool,
    }
    let key = |o: &Value| format!("{}:{}", o["rosterVersion"], o["code"]);
    let showing = |status: &Value| status == "code" || status == "changed";
    let mut book = Book::default();
    let mut kept = Book::default();
    let mut after: Vec<Book> = vec![];
    let mut pending: Option<Book> = None;
    let mut life = 0usize;
    let mut shown_in: HashMap<usize, usize> = HashMap::new();
    let mut used: HashSet<usize> = HashSet::new();
    // The marks with keys this device holds, each a history and the roster it reaches: the
    // settings pin, a guard handed (pin-main-2, or the held one from the step that handed it
    // back), the chain committed in this unlock, a first use's joins record.
    type Mark = (Value, u64);
    let main_2: Mark = (json!({ "history": "main", "cut": null }), 2);
    let mut guard: Option<Value> = None;
    let mut guard_from: Option<Mark> = None;
    let mut committed: Option<Mark> = None;
    let holds_mark =
        |served: &Value, (from, version): &Mark| session_holds_mark(base, served, from, *version);
    for (at, (step, outcome)) in steps.iter().zip(outcomes).enumerate() {
        let status = &outcome["status"];
        let op = step["op"].as_str().unwrap();
        let handed = match step["guard"].as_str() {
            Some("held") => guard.is_some(),
            None | Some("none") => false,
            Some(_) => true,
        };
        let from = match (op, step["matched"].as_u64(), step["record"].as_str()) {
            ("accept", Some(i), _) => Some(i as usize),
            ("accept", None, Some(record)) => record.strip_prefix("own:").and_then(|i| i.parse().ok()),
            _ => None,
        };
        let mut marks: Vec<Mark> = vec![];
        if settings == "pin-main-2" {
            marks.push(main_2.clone());
        }
        if step["guard"] == "pin-main-2" {
            marks.push(main_2.clone());
        }
        if let (Some("held"), Some(mark)) = (step["guard"].as_str(), &guard_from) {
            marks.push(mark.clone());
        }
        // The session's floor, as this step found it: a chain committed earlier in this unlock.
        let floor = committed.is_some();
        if let Some(mark) = &committed {
            marks.push(mark.clone());
        }
        if let Some(i) = from.filter(|i| outcomes[*i]["status"] == "first-use") {
            marks.push((steps[i]["served"].clone(), outcomes[i]["rosterVersion"].as_u64().unwrap()));
        }
        if step["guard"] == "unreadable" {
            assert!(status != "accepted" && status != "first-use", "step {at}: an unreadable guard accepted");
        }
        if status == "accepted" || status == "first-use" {
            for mark in &marks {
                assert!(holds_mark(&step["served"], mark), "step {at}: accepted past a mark");
            }
        }
        if op == "first-use" && status == "first-use" {
            assert!(
                settings != "not-open" && settings != "checked-malformed",
                "step {at}: a first use without settings that hold"
            );
            // A family check fixes no keys: with nothing else, it leaves no first use either.
            if settings == "checked-before" {
                assert!(!marks.is_empty(), "step {at}: a first use over a family check");
            }
        }
        // A wipe drops nothing while the guard held does not hold what this session accepted:
        // it hands back the guard to store, which does; only once it is held does it forget.
        // (A cut chain is not compared: whether it holds the other is not the oracle's to say.)
        let uncut = |mark: &Option<Mark>| mark.as_ref().is_none_or(|(served, _)| served["cut"].is_null());
        if op == "forget" && status != "refused" && uncut(&committed) && uncut(&guard_from) {
            let blind = step["guard"] == "unreadable";
            match &committed {
                None => assert_eq!(status, "forgotten", "step {at}: a wipe held up by nothing to store"),
                Some((from, version)) => {
                    let covered = !blind
                        && guard.is_some()
                        && guard_from.as_ref().is_some_and(|(served, through)| {
                            let mut chain = served.clone();
                            chain["through"] = json!(through);
                            session_holds_mark(base, &chain, from, *version)
                        });
                    if covered {
                        assert_eq!(status, "forgotten", "step {at}: a wipe held up by nothing to store");
                    } else {
                        assert!(
                            status == "store-first"
                                && outcome["unreadable"] == blind
                                && outcome["guard"]["rosterVersion"]
                                    .as_u64()
                                    .is_some_and(|at| at >= *version),
                            "step {at}: a wipe that would lose an acceptance whose guard was not stored"
                        );
                    }
                }
            }
        }
        if outcome.get("guard").is_some_and(|next| !next.is_null()) {
            let from =
                if op == "forget" { committed.as_ref().unwrap().0.clone() } else { step["served"].clone() };
            // The pin it records is under the key its roster is under, as the history says.
            if from["cut"].is_null() {
                let history = &base["histories"][from["history"].as_str().unwrap()];
                let key = session_key_version(history, outcome["guard"]["rosterVersion"].as_u64().unwrap());
                assert_eq!(
                    outcome["guard"]["keyVersion"], key,
                    "step {at}: a guard under another key than its roster's"
                );
            }
            if step["guard"] == "held" || (op == "forget" && step["guard"] != "unreadable") {
                if let Some(held) = &guard {
                    assert!(guard_covers(&outcome["guard"], held), "step {at}: the guard went back");
                }
            }
            if step["stored"] != false {
                guard = Some(outcome["guard"].clone());
                guard_from = Some((from, outcome["guard"]["rosterVersion"].as_u64().unwrap()));
            }
        }
        if (op == "accept" || op == "sync") && status == "accepted" {
            committed = Some((step["served"].clone(), outcome["rosterVersion"].as_u64().unwrap()));
        }
        // A restore folds in only what is not held here: only ever more held.
        if op == "show" || (op == "check" && status != "skipped") {
            if let Some(restored) = pending.take() {
                for (k, positions) in restored.held {
                    book.held.entry(k).or_insert(positions);
                }
                book.tried |= restored.tried;
            }
        }
        if showing(status) {
            if let Some(held) = book.held.get(&key(outcome)) {
                assert_eq!(&outcome["hidden"], held, "step {at}: held positions moved");
            }
            shown_in.insert(at, life);
        }
        match op {
            "check" if status != "skipped" => {
                let i = step["session"].as_u64().unwrap() as usize;
                let shown = &outcomes[i];
                if shown_in.get(&i) != Some(&life) {
                    assert_eq!(status, "refused", "step {at}: a showing from before a lock was checked");
                }
                match status.as_str().unwrap() {
                    "wrong-words" | "mismatch" => {
                        let alarm = book.tried || book.held.contains_key(&key(shown));
                        assert_eq!(status == "mismatch", alarm, "step {at}: the calm try and the alarm");
                        book.held.insert(key(shown), shown["hidden"].clone());
                        book.tried = true;
                    }
                    "matched" => {
                        book.held.remove(&key(shown));
                        book.tried = false;
                    }
                    _ => {}
                }
                if outcome.get("kept").is_some() {
                    assert_eq!(outcome["kept"] == true, !book.held.is_empty(), "step {at}: kept while held");
                    kept = book.clone();
                }
            }
            "accept" if status == "accepted" => {
                let from = from.unwrap_or_else(|| panic!("step {at}: a forged joins record joined"));
                let joined_from = &outcomes[from];
                assert!(
                    joined_from["status"] == "matched" || joined_from["status"] == "first-use",
                    "step {at}: a join without a match"
                );
                assert!(used.insert(from), "step {at}: a match joined twice in one unlock");
            }
            // Without a settings pin or a guard handed, only the session's floor is a mark: a chain
            // committed earlier in this unlock, by a join or by a sync this rule (or a pin or a
            // guard) let through, so every acceptance still goes back to a join, a pin or a guard.
            // A guard outlives a relaunch, a lock and a wipe (2.8), so a sync it let through after
            // one is a floor as good as a join's.
            "sync" if status == "accepted" && settings != "pin-main-2" && !handed => {
                assert!(floor, "step {at}: a family accepted with no mark")
            }
            "relaunch" | "lock" => {
                life += 1;
                pending = (step["restore"] == true).then(|| kept.clone());
                book = Book::default();
                committed = None;
                used.clear();
            }
            "restore" if status != "skipped" => {
                pending = Some(after[step["from"].as_u64().unwrap() as usize].clone());
            }
            "forget" if status == "forgotten" => {
                committed = None;
                used.clear();
            }
            _ => {}
        }
        after.push(kept.clone());
    }
}

/*
 * A chain record holding `record` (any JSON; none when absent), sealed for
 * person 1 of the device record fixtures and accepted in the core's order
 * (accept_served, following FetchFromVersionOne) against the fixture family's
 * served chain, from `start` (0 to 3), with the settings pin at roster 1 when
 * `settings`: the full outcome, which the web's order must match. Invariant:
 * an accepted chain's pin is at its roster version and is a pin.
 */
fn device_record(value: &Value) -> Option<Value> {
    use crate::device_records;
    let start = number(value, "start")?;
    let settings = value.get("settings")?.as_bool()?;
    // How far the server serves (1 to 3, all of it when absent) and the chain committed first (0 for none).
    let through = shape::optional_number(value, "through")?.unwrap_or(3);
    let held = shape::optional_number(value, "held")?.unwrap_or(0);
    if start > through || !(1..=3).contains(&through) || held > 3 {
        return None;
    }
    let cases = fixtures::core_ledger()["deviceRecords"]["cases"].as_array()?;
    let named = |name: &str| cases.iter().find(|c| c["name"] == name);
    let whole = named("continuation-refused-then-from-version-1")?["served"]
        .as_array()?
        .iter()
        .find(|s| s["after"] == 0)?
        .clone();
    let up_to = |n: u64| -> Option<Value> {
        let rosters: Vec<Value> = whole["rosters"].as_array()?.iter().take(n as usize).cloned().collect();
        Some(json!({ "after": 0, "rosters": rosters, "successions": [] }))
    };
    let full = up_to(through)?;
    let settings_at_1 = named("record-after-a-master-key-rotation")?["settingsPin"].clone();
    let f = device_records::family();
    let record = value.get("record").map(|record| {
        chain_record_seal_value(&device_records::root(), &f.p1.user_id, crate::groups::GROUP, record).unwrap()
    });
    let mut served = vec![full.clone()];
    if start > 0 {
        let rosters: Vec<Value> = full["rosters"].as_array()?.iter().skip(start as usize).cloned().collect();
        served.insert(0, json!({ "after": start, "rosters": rosters, "successions": [] }));
    }
    let case = json!({
        "name": "fuzz",
        "record": record,
        "settingsPin": if settings { settings_at_1.clone() } else { Value::Null },
        "held": if held > 0 { up_to(held)? } else { Value::Null },
        "heldSettingsPin": settings_at_1,
        "start": start,
        "served": served,
        "firstKeys": cases[0]["firstKeys"],
        "signerKeys": cases[0]["signerKeys"],
    });
    let (outcome, _) = device_records::run(&case);
    if outcome["status"] == "accepted" {
        assert_eq!(
            outcome["pin"]["rosterVersion"], outcome["rosterVersion"],
            "the pin is at the chain's roster"
        );
        let pin = crate::groups::pin_from(&outcome["pin"]);
        assert!(group_pin_check(crate::groups::GROUP.into(), pin).is_ok(), "an accepted pin is a pin");
        // The record's own pin, whenever it is a pin, is a mark the accepted chain reaches and passes through.
        let marked = value
            .get("record")
            .and_then(|record| record.get("pin"))
            .and_then(shape::group_pin)
            .and_then(|pin| group_pin_check(crate::groups::GROUP.into(), pin).ok());
        let version = outcome["rosterVersion"].as_u64().unwrap();
        // The chain committed first is a floor: never accepted below it.
        assert!(version >= held, "accepted below the chain this session committed");
        if let Some(pin) = marked {
            assert!(version >= pin.roster_version, "accepted below the record's pin");
            let statement =
                whole["rosters"][(pin.roster_version - 1) as usize]["statement"].as_str().unwrap();
            let digest = roster_digest(base64url_decode(statement.into()).unwrap());
            assert_eq!(digest, pin.roster_digest, "accepted through another roster than the record's pin");
        }
    }
    Some(ok(outcome))
}

/*
 * A served history, as a shared case's `input` carries it: the full verdict
 * of acceptance (and of the record and next statement when the case asks).
 * An accepted chain's cached statement is a roster that parses.
 */
pub fn accept(value: &Value) -> Option<Value> {
    if !value.is_object() {
        return None;
    }
    let (_, input, _) = case_from(&json!({ "name": "fuzz", "input": value, "expected": null }));
    let verdict = judge(&input);
    if verdict["status"] == "accepted" {
        let statement = base64url_decode(verdict["cache"]["statement"].as_str()?.into()).ok()?;
        let roster = roster_parse(statement).expect("an accepted chain caches a roster that parses");
        assert_eq!(json!(roster.roster_version), verdict["rosterVersion"]);
    }
    Some(ok(verdict))
}

/* The current key the input names for the re-keyer: personal trust, or the group's (its personal one outside the roster). */
fn rekeyer_current(input: &rekeyed::Input) -> Option<Vec<u8>> {
    match &input.trust {
        rekeyed::Trust::Personal(trust) => trust.as_ref()?.rekeyer.as_ref().map(|k| k.current.clone()),
        rekeyed::Trust::Group(group) => match &group.rekeyer {
            GroupWriterTrust::Roster { signer, .. } | GroupWriterTrust::FormerMember { signer, .. } => {
                Some(signer.current.clone())
            }
            GroupWriterTrust::Outside => group.rekeyer_personal.as_ref().map(|k| k.current.clone()),
            GroupWriterTrust::Unchecked | GroupWriterTrust::KeyConflict | GroupWriterTrust::Untold => None,
        },
    }
}

/* Whether the re-key signature verifies under that key over the record as served. */
fn rekey_attested(input: &rekeyed::Input) -> bool {
    let Some(key) = rekeyer_current(input) else {
        return false;
    };
    let origin_of = |o: &ServedOrigin| -> Option<RecordOrigin> {
        Some(RecordOrigin {
            envelope: o.envelope.clone(),
            signer_id: o.signer_id.clone()?,
            signature: o.signature.clone()?,
            key_envelope: o.key_envelope.clone(),
        })
    };
    match &input.record {
        rekeyed::Record::Metadata(r) => match (origin_of(&r.origin), &r.rekey_signature) {
            (Some(origin), Some(signature)) => metadata_rekeyed_verify(
                key,
                r.statement.clone(),
                r.key_epoch,
                r.envelope.clone(),
                origin,
                signature.clone(),
            ),
            _ => false,
        },
        rekeyed::Record::Version(r) => match (origin_of(&r.origin), &r.rekey_signature) {
            (Some(origin), Some(signature)) => version_rekeyed_verify(
                key,
                r.statement.clone(),
                r.key_epoch,
                r.envelope.clone(),
                origin,
                signature.clone(),
            ),
            _ => false,
        },
    }
}

/* An origin the shared fixtures sealed, and the record it was sealed for. */
fn known_origin(envelope: &[u8]) -> Option<&'static Value> {
    let encoded = shape::encoded(envelope);
    [fixtures::core(), fixtures::web()]
        .into_iter()
        .flat_map(|f| f["rekeyed"]["origins"].as_array().into_iter().flatten())
        .find(|o| o["envelope"].as_str() == Some(encoded.as_str()))
}

/* The record a rekeyed input names, as the origin oracle writes it. */
fn named_record(record: &rekeyed::Record) -> Value {
    match record {
        rekeyed::Record::Metadata(r) => json!({
            "record": "metadata", "workspaceId": r.statement.workspace_id, "nodeId": r.statement.node_id,
            "metadataVersion": r.statement.metadata_version,
        }),
        rekeyed::Record::Version(r) => json!({
            "record": "version", "workspaceId": r.statement.workspace_id, "nodeId": r.statement.node_id,
            "versionId": r.statement.version_id,
        }),
    }
}

/* The origin's bytes under its wrapped key and the current envelope's under the node key, when both open. */
fn plaintexts(node_key: &[u8], record: &rekeyed::Record) -> Option<(Vec<u8>, Vec<u8>)> {
    let (ws, node, key_epoch, origin, current, position, aad) = match record {
        rekeyed::Record::Metadata(r) => {
            let s = &r.statement;
            let ctx = MetadataContext {
                workspace_id: s.workspace_id.clone(),
                node_id: s.node_id.clone(),
                metadata_version: s.metadata_version,
            };
            (
                &s.workspace_id,
                &s.node_id,
                r.key_epoch,
                &r.origin,
                &r.envelope,
                OriginRecord::Metadata { metadata_version: s.metadata_version },
                fuzzing::metadata_aad(&ctx)?,
            )
        }
        rekeyed::Record::Version(r) => {
            let s = &r.statement;
            let ctx = VersionContext {
                workspace_id: s.workspace_id.clone(),
                node_id: s.node_id.clone(),
                version_id: s.version_id.clone(),
                object_id: s.object_id.clone(),
            };
            (
                &s.workspace_id,
                &s.node_id,
                r.key_epoch,
                &r.origin,
                &r.envelope,
                OriginRecord::Version { version_id: s.version_id.clone() },
                fuzzing::version_aad(&ctx, s.content_suite)?,
            )
        }
    };
    let key = origin_key_open(
        OriginKeyContext {
            workspace_id: ws.clone(),
            node_id: node.clone(),
            key_epoch,
            record: position,
            origin_envelope: origin.envelope.clone(),
        },
        node_key.to_vec(),
        origin.key_envelope.clone(),
    )
    .ok()?;
    Some((
        fuzzing::origin_plaintext(&key, &origin.envelope, &aad)?,
        fuzzing::plaintext(node_key, current, &aad)?,
    ))
}

/*
 * A re-keyed record's verdict, personal or in a group's area, as the shared
 * cases' input carries it, and whether the next rotation carries its origin
 * (`*_origin_carry` with the input's node key as the old key). Invariants:
 * - bound true means the origin holds the current envelope's bytes, and an
 *   origin the fixtures sealed for another node or version never gets there;
 * - bound false means the reader opened both envelopes to different bytes,
 *   or the re-key signature verifies under the re-keyer's current key;
 * - the next rotation carries the origin exactly when both open to equal
 *   bytes, whatever the signatures say: a mismatch, or a wrapped old node
 *   key, is never carried on;
 * - an origin verdict that verified implies the origin's statement builds.
 */
pub fn record_integrity(value: &Value) -> Option<Value> {
    let input = rekeyed::read(value)?;
    let mut verdict = rekeyed::judge(&input);
    let carried = rekeyed::carried(&input);
    let equal = input
        .node_key
        .as_ref()
        .and_then(|key| plaintexts(key, &input.record))
        .is_some_and(|(written, current)| written == current);
    if verdict["bound"] == true {
        assert!(equal, "a bound record holds other bytes than its origin");
        let envelope = match &input.record {
            rekeyed::Record::Metadata(r) => &r.origin.envelope,
            rekeyed::Record::Version(r) => &r.origin.envelope,
        };
        if let Some(known) = known_origin(envelope) {
            let mut sealed_for = known.clone();
            sealed_for.as_object_mut().unwrap().remove("envelope");
            assert_eq!(sealed_for, named_record(&input.record), "an origin sealed for another record passed");
        }
    }
    if verdict["bound"] == false {
        // Not bound is the re-keyer's word or the reader's own sight: both envelopes opened to
        // different bytes, or the re-key signature verifies under the re-keyer's current key.
        let differ = input
            .node_key
            .as_ref()
            .and_then(|key| plaintexts(key, &input.record))
            .is_some_and(|(written, current)| written != current);
        assert!(
            differ || rekey_attested(&input),
            "a record read as not bound with neither different bytes nor the re-keyer's word"
        );
    }
    match &input.node_key {
        Some(_) => assert_eq!(
            carried,
            Some(equal),
            "the next rotation carried an origin it should not, or dropped a bound one"
        ),
        None => assert_eq!(carried, None, "a rotation without the node key carried something"),
    }
    // A missing or bad re-key signature no longer touches the origin's verdict (it is a mark of its
    // own), so only the origin's statement must build for it to verify.
    let verified = verdict["origin"] == "verified" || verdict["origin"]["integrity"] == "verified";
    if verified {
        let built = match &input.record {
            rekeyed::Record::Metadata(r) => {
                fuzzing::metadata_statement_as("ordinary", &r.statement, &r.origin.envelope).is_some()
            }
            rekeyed::Record::Version(r) => {
                fuzzing::version_statement_as("ordinary", &r.statement, &r.origin.envelope).is_some()
            }
        };
        assert!(built, "a verified re-keyed record whose origin statement does not build");
    }
    verdict["carried"] = json!(carried);
    Some(ok(verdict))
}

/// The keys of a link that lets people edit (link_writer.rs):
/// - `word`: the statement its maker signs over these keys, or refused;
/// - `vouch`: the word of a fixture, of the web's or the core's, served with these fields in place of its own.
///   Invariant: it vouches only for the generation, item, key epoch and maker it was signed for;
/// - `ticket`: whether a ticket answers this challenge for this generation, by a fixture's keys. Invariant: only the
///   challenge and the generation it was signed for;
/// - `family`: the family's record of a fixture's link, opened in this place under its folder's key, with this entry on
///   the folder's list. Invariant: only as it was sealed, in its own place, with its own entry;
/// - `trust`: whether a signature counts (link_trust). Numbers JavaScript can't hold are skipped.
pub fn link_writer(value: &Value) -> Option<Value> {
    const SAFE: u64 = (1 << 53) - 1;
    let safe = |n: Option<u64>| n.is_none_or(|n| n <= SAFE);
    let word = || {
        let word = value.get("word")?;
        Some(LinkWord {
            at: LinkGeneration {
                workspace_id: text(word, "workspaceId")?,
                link_id: text(word, "linkId")?,
                generation: number(word, "generation")?,
            },
            node_id: text(word, "nodeId")?,
            key_epoch: number(word, "keyEpoch")?,
            granter_user_id: text(word, "granterUserId")?,
            granter_key_version: number(word, "granterKeyVersion")?,
        })
    };
    let public = |of: &Value| {
        Some(LinkPublicKeys {
            signing_public_key: shape::bytes(of, "signingPublicKey")?,
            ml_dsa_public_key: shape::bytes(of, "mlDsaPublicKey")?,
        })
    };
    match text(value, "op")?.as_str() {
        "word" => Some(either(link_word_statement(word()?, public(value)?), |s| ok_bytes(&s))),
        "vouch" => {
            let fixture = fixtures::link_writer(&text(value, "by")?)?;
            let (word, at, said) = (word()?, &fixture["at"], &fixture["word"]);
            let user_id = text(at, "userId").unwrap().to_lowercase();
            let key_version = number(said, "granterKeyVersion").unwrap();
            let current = WriterKeys {
                writer: RecordWriter::Account { user_id: user_id.clone(), key_version },
                signing_public_key: shape::bytes(said, "signingPublicKey").unwrap(),
                ml_dsa_public_key: shape::bytes(said, "mlDsaPublicKey").unwrap(),
            };
            let vouched = link_vouched_by_maker(
                word.clone(),
                public(fixture).unwrap(),
                shape::bytes(said, "signature").unwrap(),
                Some(TrustedWriter { current, retired: vec![], seen: false, only_version2: vec![] }),
            );
            if vouched.is_some() {
                let is = |served: &str, key: &str| {
                    assert_eq!(served.to_lowercase(), text(at, key).unwrap().to_lowercase(), "{key}");
                };
                is(&word.at.workspace_id, "workspaceId");
                is(&word.at.link_id, "linkId");
                is(&word.node_id, "nodeId");
                is(&word.granter_user_id, "userId");
                assert_eq!(Some(word.at.generation), number(at, "generation"));
                assert_eq!(Some(word.key_epoch), number(said, "keyEpoch"));
                assert_eq!(word.granter_key_version, key_version);
            }
            Some(ok(json!(vouched.is_some())))
        }
        "ticket" => {
            let fixture = fixtures::link_writer(&text(value, "by")?)?;
            let at = LinkGeneration {
                workspace_id: text(value, "workspaceId")?,
                link_id: text(value, "linkId")?,
                generation: number(value, "generation")?,
            };
            let (challenge, ticket) = (shape::bytes(value, "challenge")?, shape::bytes(value, "ticket")?);
            let held = link_ticket_verify(public(fixture).unwrap(), at.clone(), challenge.clone(), ticket);
            if matches!(held, Ok(true)) {
                let signed = &fixture["at"];
                assert_eq!(Some(challenge), shape::bytes(fixture, "challenge"));
                assert_eq!(Some(at.generation), number(signed, "generation"));
                for (served, key) in [(&at.workspace_id, "workspaceId"), (&at.link_id, "linkId")] {
                    assert_eq!(served.to_lowercase(), text(signed, key).unwrap().to_lowercase(), "{key}");
                }
            }
            Some(either(held, |held| json!(held)))
        }
        "family" => {
            let fixture = fixtures::link_writer(&text(value, "by")?)?;
            let (family, own, entry) = (&fixture["family"], &fixture["at"], value.get("entry")?);
            let signed = &family["signed"];
            let said = |key: &str| text(signed, key).unwrap();
            let record = ShareRecord {
                group_id: said("groupId"),
                workspace_id: said("workspaceId"),
                node_id: said("nodeId"),
                grantee: said("grantee"),
                grantee_key_digest: said("granteeKeyDigest"),
                role: ShareRole::Editor,
                granter_user_id: said("granterUserId"),
                granter_key_version: number(signed, "granterKeyVersion").unwrap(),
                roster_version: number(signed, "rosterVersion").unwrap(),
            };
            let entry = FamilyShareEntry {
                digest: text(entry, "digest")?,
                added_at: 1,
                node_id: text(entry, "nodeId")?,
                grantee: text(entry, "grantee")?,
            };
            let ctx = FamilyLinkRecordContext {
                at: LinkGeneration {
                    workspace_id: text(value, "workspaceId")?,
                    link_id: text(value, "linkId")?,
                    generation: number(value, "generation")?,
                },
                group_id: text(value, "groupId")?,
                area_key_version: number(value, "areaKeyVersion")?,
                node_id: text(value, "nodeId")?,
            };
            let envelope = shape::bytes(value, "record")?;
            let list = VerifiedFamilyShares {
                list: FamilySharesList {
                    group_id: record.group_id.clone(),
                    workspace_id: record.workspace_id.clone(),
                    list_version: 1,
                    previous_digest: String::new(),
                    writer_user_id: record.granter_user_id.clone(),
                    writer_key_version: 1,
                    roster_version: record.roster_version,
                    entries: vec![entry.clone()],
                },
                digest: String::new(),
                document_version: None,
            };
            let area_key = shape::bytes(family, "areaKey").unwrap();
            let opened =
                family_link_record_open(ctx.clone(), area_key, envelope.clone(), Some(record), Some(&list));
            if opened.is_ok() {
                assert_eq!(Some(envelope), shape::bytes(family, "record"), "as it was sealed");
                assert_eq!(Some(ctx.at.generation), number(own, "generation"));
                assert_eq!(Some(ctx.area_key_version), number(family, "areaKeyVersion"));
                for (served, of, key) in [
                    (&ctx.at.workspace_id, own, "workspaceId"),
                    (&ctx.at.link_id, own, "linkId"),
                    (&ctx.node_id, own, "nodeId"),
                    (&ctx.group_id, family, "groupId"),
                ] {
                    assert_eq!(served.to_lowercase(), text(of, key).unwrap().to_lowercase(), "{key}");
                }
                assert_eq!(Some(entry.digest), text(family, "signedDigest"));
                assert_eq!((entry.node_id, entry.grantee), (said("nodeId"), said("grantee")));
            }
            Some(either(opened, |record| json!(shape::encoded(&record.secret))))
        }
        "trust" => {
            let (standing, place) = (value.get("standing")?, value.get("place")?);
            let vouched = VouchedLink {
                keys: WriterKeys {
                    writer: RecordWriter::Link { link_id: String::new(), generation: 1 },
                    signing_public_key: vec![],
                    ml_dsa_public_key: vec![],
                },
                standing: match standing.get("listed").and_then(Value::as_bool) {
                    Some(true) => LinkStanding::Listed,
                    Some(false) => LinkStanding::Unlisted {
                        last_key_epoch: shape::optional_number(standing, "lastKeyEpoch")?,
                    },
                    None => LinkStanding::Word { key_epoch: number(standing, "keyEpoch")? },
                },
            };
            let linked = place.get("linked").filter(|linked| linked.is_object());
            let epochs = [
                number(standing, "keyEpoch"),
                shape::optional_number(standing, "lastKeyEpoch").flatten(),
                linked.and_then(|item| number(item, "keyEpoch")),
                linked.and_then(|item| number(item, "heldByEpoch")),
            ];
            if !epochs.into_iter().all(safe) {
                return None;
            }
            let place = match place.get("onClosedList").and_then(Value::as_bool) {
                Some(on_closed_list) => LinkRecordPlace::Past { on_closed_list },
                None if place.get("linked")?.is_null() => LinkRecordPlace::Present { linked: None },
                None => LinkRecordPlace::Present {
                    linked: Some(LinkedItem {
                        key_epoch: number(linked?, "keyEpoch")?,
                        held_by_epoch: number(linked?, "heldByEpoch")?,
                    }),
                },
            };
            Some(ok(json!(link_trust(Some(vouched), place).is_some())))
        }
        _ => None,
    }
}

/// What is signed in version 2 around a key change (history.rs, signed_records.rs). A document is a shared case as its
/// file has it, `op` added:
/// - `list`: a list of version 2 by the pair and the lattice half that come with it. Invariants: it holds only as a
///   fixture signed it, and what holds with its lattice half holds by its Ed25519 half alone, never the other way;
/// - `stored`: which version of a list a stored signature is over. Invariant: its Ed25519 half is the end of it;
/// - `line`: a version's place on a list of either version;
/// - `mixed`: a version 2 record locked again in version 1, its keys and lattice signature by their names in the file.
///   Invariants: nothing is said of who wrote it unless it is bound, and nothing at all without a key or trust.
pub fn signed_v2(value: &Value) -> Option<Value> {
    match text(value, "op")?.as_str() {
        "list" => signed_list(value),
        "stored" => {
            let stored = shape::bytes(value, "stored")?;
            let read = history_list_signature(stored.clone(), number(value, "keyVersion")?);
            Some(either(read, |read| match read {
                Some((version, signature)) => {
                    let whole = if version == 1 { stored.len() } else { stored.len() - 12 };
                    assert_eq!((signature.len(), whole), (64, 64), "a list's signature of another length");
                    assert!(stored.ends_with(&signature), "a list's signature that isn't the stored one");
                    json!([version, encoded(&signature)])
                }
                None => Value::Null,
            }))
        }
        "line" => {
            let version = value.get("version")?;
            let nullable = |key: &str| match version.get(key) {
                None | Some(Value::Null) => Some(None),
                Some(_) => shape::bytes(version, key).map(Some),
            };
            let line = ListedVersion {
                version_id: text(version, "versionId")?,
                object_id: text(version, "objectId")?,
                content_suite: shape::small(version, "contentSuite")?,
                content_key_envelope: shape::bytes(version, "contentKeyEnvelope")?,
                bytes: stored_bytes(version)?,
                signer_id: shape::optional_text(version, "signer")?,
                signature: nullable("signature")?,
                rekey_signature: nullable("rekeySignature")?,
            };
            Some(either(history_listed_version(shape::small(value, "listVersion")?, line), |line| {
                assert!(line.as_ref().is_none_or(|line| line.len() == 32), "a line of another length");
                json!(line.map(|line| encoded(&line)))
            }))
        }
        "mixed" => mixed_record(value),
        "row" => signed_row(value),
        _ => None,
    }
}

/* `root` as the judging of the version it is on gives it: whatever the verdict, here that nobody signed it. */
fn judged_root(content: &Content, root: String) -> Arc<JudgedRoot> {
    let statement = VersionStatement {
        workspace_id: content.workspace_id.clone(),
        node_id: "22222222-2222-4222-8222-222222222222".into(),
        version_id: "33333333-3333-4333-8333-333333333333".into(),
        object_id: content.object_id.clone(),
        content_suite: content.suite,
    };
    let record = ServedRecord {
        statement: RecordStatement::Version { statement, content_root: Some(root) },
        key_epoch: None,
        envelope: vec![1],
        signer: None,
        signature: None,
        rekey: None,
    };
    let keys = TrustedKeys { current: vec![1; 32], retired: vec![], seen: false, only_version2: vec![] };
    let reader = RecordReader { user_id: "no account".into(), keys, identities: vec![] };
    let judged = drive_record_verdicts(reader, vec![], vec![record], None).remove(0);
    judged.root.expect("its row has one")
}

fn stored_bytes(value: &Value) -> Option<StoredBytes> {
    match value.get("bytes")? {
        Value::String(said) if said == "unread" => Some(StoredBytes::Unread),
        said => Some(StoredBytes::Root { root: text(said, "root")? }),
    }
}

/*
 * A row signed in version 2 outside a family folder, by a contact's pin, the links served with their keys and the
 * server's answer about its half. Its ML-DSA signature is one of the fixture's, by its place there.
 */
fn signed_row(value: &Value) -> Option<Value> {
    let (signed, answer, person) = (value.get("signed")?, value.get("answer")?, value.get("person")?);
    let statement = signed.get("statement")?;
    let record = ServedRecord {
        statement: match text(signed, "record")?.as_str() {
            "metadata" => RecordStatement::Metadata { statement: shape::metadata_statement(statement)? },
            "version" => RecordStatement::Version {
                statement: shape::version_statement(statement)?,
                content_root: shape::optional_text(value, "contentRoot")?,
            },
            _ => return None,
        },
        key_epoch: None,
        envelope: shape::bytes(signed, "envelope")?,
        signer: shape::optional_text(value, "signer")?,
        signature: Some(shape::bytes(value, "signature")?).filter(|signature| signature.len() > 64),
        rekey: None,
    };
    // Version 1 is `record_integrity`'s.
    record.signature.as_ref()?;
    let halves = SignatureHalves::new();
    if answer.is_null() {
        // Asked for and left out, as both languages have it here: that nobody asked is a word of its own.
        let read =
            halves.add(signature_half_ids(vec![record.clone()]), r#"{"batches":[],"records":[]}"#.into());
        assert_eq!(read, Ok(()), "an empty answer isn't read");
    } else {
        let at = number(answer, "signature")? as usize;
        let batch = json!({
            "count": shape::small(answer, "count")?,
            "signature": fixtures::version_two()["latticeSignatures"].get(at)?,
        });
        let (index, path) = (shape::small(answer, "index")?, text(answer, "path")?);
        let ids = signature_half_ids(vec![record.clone()]);
        let records: Vec<_> =
            ids.iter().map(|id| json!({ "id": id, "batch": 0, "index": index, "path": path })).collect();
        let read = halves.add(ids, json!({ "batches": [batch], "records": records }).to_string());
        assert_eq!(read, Ok(()), "an answer of its shape isn't read");
    }
    let people = if person.is_null() { vec![] } else { vec![person_known(person, value)?] };
    let nobody = people.is_empty();
    // An account that signs none of them.
    let keys = TrustedKeys { current: vec![1; 32], retired: vec![], seen: false, only_version2: vec![] };
    let reader = RecordReader { user_id: "no account".into(), keys, identities: vec![] };
    if record.signer.as_ref().is_some_and(|signer| signer.to_lowercase() == reader.user_id) {
        return None;
    }
    let found = drive_record_verdicts(reader, people, vec![record], Some(halves));
    let RecordVerdict::Signed { verdict } = &found[0].verdict else { panic!("read by a key change") };
    let said = match verdict.verdict {
        GroupVerdict::Verified => "verified",
        GroupVerdict::Seen => "seen",
        GroupVerdict::SavedFromLink => "saved-from-link",
        GroupVerdict::Resealed => "resealed",
        GroupVerdict::RetiredKey => "retired-key",
        GroupVerdict::UnknownSigner => "unknown-signer",
        GroupVerdict::BadSignature => "bad-signature",
        GroupVerdict::Unchecked => "unchecked",
        GroupVerdict::NewerApp => "newer-app",
        other => panic!("{other:?} outside a family folder"),
    };
    let says_nothing = ["unchecked", "newer-app", "unknown-signer", "bad-signature"].contains(&said);
    assert!(says_nothing || !(nobody || answer.is_null()), "a writer named without their keys or the half");
    Some(ok(json!(said)))
}

/* Somebody this account has a pin of, with what is served of their keys. */
fn person_known(person: &Value, value: &Value) -> Option<DrivePerson> {
    let pin = person.get("pin")?;
    let mut replaced_keys = vec![];
    for one in pin.get("replacedKeys")?.as_array()? {
        replaced_keys.push(ReplacedKeys {
            key_version: number(one, "keyVersion")?,
            signing_public_key: text(one, "signingPublicKey")?,
            ml_dsa_public_key_hash: text(one, "mlDsaPublicKeyHash")?,
        });
    }
    let keys = PinKeys {
        key_version: shape::optional_number(pin, "keyVersion")?,
        encryption_public_key: text(pin, "encryptionPublicKey")?,
        signing_public_key: text(pin, "signingPublicKey")?,
        ml_dsa_public_key_hash: shape::optional_text(pin, "mlDsaPublicKeyHash")?,
        kem_public_key_hash: shape::optional_text(pin, "kemPublicKeyHash")?,
        fingerprint: text(pin, "fingerprint")?,
        only_version2: vec![],
    };
    // Links nobody can read are as none, on both.
    let links = identity_links_read(whole_versions(person.get("links")?)?).unwrap_or_default();
    Some(DrivePerson {
        user_id: text(person, "userId")?,
        // Of version 1, which isn't read here.
        keys: TrustedKeys {
            current: vec![1; 32],
            retired: vec![],
            seen: value.get("seen")?.as_bool()?,
            only_version2: vec![],
        },
        pin: SignerPin { keys, replaced_keys },
        ml_dsa_public_key: shape::optional_text(person, "mlDsaPublicKey")?,
        links,
    })
}

/* A lattice half: none, not asked for, or one whose signature `read` finds. */
type Half = Option<Option<BatchProof>>;
fn half(value: &Value, read: impl Fn(&Value) -> Option<Vec<u8>>) -> Option<Half> {
    match value.get("proof")? {
        Value::Null => Some(Some(None)),
        Value::String(said) if said == "not asked" => Some(None),
        proof => {
            let place = BatchPlace {
                count: shape::small(proof, "count")?,
                index: shape::small(proof, "index")?,
                path: shape::bytes(proof, "path")?,
            };
            Some(Some(Some(BatchProof { signature: read(proof)?, place })))
        }
    }
}
fn asked(half: &Half) -> Asked<'_> {
    half.as_ref().map_or(Asked::Not, |proof| Asked::Proof(proof.as_ref()))
}

fn signed_list(value: &Value) -> Option<Value> {
    let (list, keys) = (value.get("list")?, value.get("keys")?);
    let closes = list.get("closes")?;
    let signer = list.get("signer")?;
    let list = HistoryList {
        version: shape::small(list, "version")?,
        workspace_id: text(list, "workspaceId")?,
        node_id: text(list, "nodeId")?,
        closes: match closes.get(0)?.as_str()? {
            "key" => HistoryCloses::Key { key_id: shape::bytes(&json!({ "id": closes.get(1)? }), "id")? },
            "upgrade" => HistoryCloses::Upgrade,
            _ => return None,
        },
        signer_id: text(signer, "userId")?,
        signer_key_version: number(signer, "keyVersion")?,
    };
    let pair = WriterKeys {
        writer: RecordWriter::Account {
            user_id: text(keys, "userId")?,
            key_version: number(keys, "keyVersion")?,
        },
        signing_public_key: shape::bytes(keys, "signingPublicKey")?,
        ml_dsa_public_key: shape::bytes(keys, "mlDsaPublicKey")?,
    };
    let (listed, signature) = (shape::bytes(value, "listed")?, shape::bytes(value, "signature")?);
    let half = half(value, |proof| shape::bytes(proof, "signature"))?;
    let held = |asked| history_checked_list_v2(&list, &listed, &signature, asked, &pair);
    let (whole, by_one) = (held(asked(&half)), held(Asked::Not));
    match &whole {
        ListHeld::By(digest) => {
            let signed = fixtures::history()["listsV2"].as_array().unwrap();
            assert!(
                signed.iter().any(|case| case["expected"] == encoded(digest)),
                "a list held that nobody signed"
            );
            assert_eq!(whole, by_one, "a list held by its lattice half alone");
        }
        ListHeld::Unchecked => {
            assert!(matches!(half, Some(None)), "a list unchecked with all there was to ask");
            assert_ne!(by_one, ListHeld::No, "a list unchecked that nobody signed");
        }
        ListHeld::No => assert!(!matches!(half, Some(None)) || by_one == ListHeld::No),
    }
    Some(ok(match whole {
        ListHeld::By(digest) => json!(encoded(&digest)),
        ListHeld::Unchecked => json!("unchecked"),
        ListHeld::No => Value::Null,
    }))
}

fn mixed_record(value: &Value) -> Option<Value> {
    let cases = fixtures::files_v4();
    let (row, signed) = (value.get("row")?, value.get("row")?.get("signed")?);
    let (origin, statement) = (row.get("origin")?, signed.get("statement")?);
    let envelope = shape::bytes(signed, "envelope")?;
    let nullable = |of: &Value, key: &str| match of.get(key)? {
        Value::Null => Some(None),
        _ => shape::bytes(of, key).map(Some),
    };
    let served = MixedRow {
        record: match text(signed, "record")?.as_str() {
            "metadata" => {
                SignedRecord::Metadata { statement: shape::metadata_statement(statement)?, envelope }
            }
            "version" => SignedRecord::Version {
                statement: shape::version_statement(statement)?,
                envelope,
                bytes: stored_bytes(signed)?,
            },
            _ => return None,
        },
        key_epoch: number(row, "keyEpoch")?,
        signature: nullable(row, "signature")?,
        origin_envelope: shape::bytes(origin, "envelope")?,
        origin_signer_id: shape::optional_text(origin, "signerId")?,
        origin_signature: shape::bytes(origin, "signature")?,
        origin_key_envelope: shape::bytes(origin, "keyEnvelope")?,
    };
    let half = half(row, |proof| {
        let at = number(proof, "signature")? as usize;
        Some(base64url_decode(cases["latticeSignatures"].get(at)?.as_str()?.into()).unwrap())
    })?;
    let keys = |name: &Value| {
        let of = cases["keys"].get(name.as_str()?)?;
        let by = &of["writer"];
        Some(WriterKeys {
            writer: match text(by, "linkId") {
                Some(link_id) => RecordWriter::Link { link_id, generation: number(by, "generation")? },
                None => RecordWriter::Account {
                    user_id: text(by, "userId")?,
                    key_version: number(by, "keyVersion")?,
                },
            },
            signing_public_key: shape::bytes(of, "signingPublicKey")?,
            ml_dsa_public_key: shape::bytes(of, "mlDsaPublicKey")?,
        })
    };
    let trusted = |of: &Value| {
        if of.is_null() {
            return Some(None);
        }
        Some(Some(TrustedWriter {
            current: keys(of.get("current")?)?,
            retired: of.get("retired")?.as_array()?.iter().map(keys).collect::<Option<_>>()?,
            seen: of.get("seen")?.as_bool()?,
            only_version2: vec![],
        }))
    };
    let trust = match value.get("trust")? {
        Value::Null => None,
        trust => Some(MixedTrust {
            rekeyer: trusted(trust.get("rekeyer")?)?.map(|by| TrustedKeys {
                current: by.current.signing_public_key,
                retired: by.retired.into_iter().map(|keys| keys.signing_public_key).collect(),
                seen: by.seen,
                only_version2: vec![],
            }),
            origin: trusted(trust.get("origin")?)?,
        }),
    };
    let node_key = nullable(value, "nodeKey")?;
    let blind = node_key.is_none() || trust.is_none();
    let found = mixed_integrity(served, asked(&half), node_key, trust);
    let (origin, rekeyer) = (signed_word(found.origin), signed_word(found.rekeyer));
    if found.bound != Some(true) {
        let says_nothing = ["unchecked", "newer-app", "bad-signature"].contains(&origin);
        assert!(says_nothing, "a writer named for a record that isn't bound to theirs");
    }
    if blind {
        assert!(["unchecked", "newer-app"].contains(&rekeyer) && origin == rekeyer, "a verdict on nothing");
    }
    assert!(!["by-link", "rekeyed"].contains(&origin), "a link's record vouched for by nobody");
    Some(ok(json!({ "origin": origin, "rekeyer": rekeyer, "bound": found.bound })))
}

fn signed_word(verdict: SignedVerdict) -> &'static str {
    match verdict {
        SignedVerdict::ByLink => "by-link",
        SignedVerdict::Rekeyed => "rekeyed",
        SignedVerdict::NewerApp => "newer-app",
        SignedVerdict::Of(of) => match of {
            Integrity::Verified => "verified",
            Integrity::Seen => "seen",
            Integrity::SavedFromLink => "saved-from-link",
            Integrity::Resealed => "resealed",
            Integrity::RetiredKey => "retired-key",
            Integrity::UnknownSigner => "unknown-signer",
            Integrity::BadSignature => "bad-signature",
            Integrity::Unsigned => "unsigned",
            Integrity::Unchecked => "unchecked",
        },
    }
}

/// The sealed `photo` value (photo.rs). Starting with a printable byte, or empty: the value's own text, a
/// character a byte. Anything else is a body, cut or filled with zeros to its 131 bytes, sealed as a writer
/// would and opened. Nothing is skipped. Invariants: whatever the body says, it
/// opens; what was read seals and reads the same again; filling in nothing leaves every byte; the owner's key
/// among the ones before knows exactly the owner's own, and two keys what either does; and a content key too
/// short is refused whatever the value says.
pub fn photo(data: &[u8]) -> Value {
    let cases = fixtures::photo();
    let key = shape::bytes(cases, "contentKey").unwrap();
    let ctx = PhotoContext {
        workspace_id: text(cases, "workspaceId").unwrap(),
        object_id: text(cases, "objectId").unwrap(),
    };
    let owner = Some(PhotoOwner {
        user_id: text(cases, "userId").unwrap(),
        account_key: SecretBytes::new(shape::bytes(cases, "accountKey").unwrap()),
    });
    let owners = photo_tag_key(owner.clone().unwrap()).expect("the owner's key");
    let others = SecretBytes::new(vec![7; 32]);
    let open = |value: String| {
        let short = || key[1..].to_vec();
        assert!(photo_open(value.clone(), short(), ctx.clone(), owner.clone()).is_err(), "a short key");
        assert!(
            photo_tagged_before(value.clone(), short(), ctx.clone(), vec![owners.clone()]).is_err(),
            "a short key"
        );
        let tagged = |keys: &[&SecretBytes]| {
            let keys = keys.iter().map(|key| (*key).clone()).collect();
            photo_tagged_before(value.clone(), key.clone(), ctx.clone(), keys).expect("good arguments")
        };
        let (by_owner, by_other) = (tagged(&[&owners]), tagged(&[&others]));
        assert_eq!(tagged(&[&others, &owners]), by_owner || by_other, "two keys know what either does");
        let opened =
            photo_open(value.clone(), key.clone(), ctx.clone(), owner.clone()).expect("good arguments");
        assert_eq!(by_owner, matches!(opened, OpenedPhoto::Open { own: true, .. }), "known by its key");
        opened
    };
    if data.first().is_none_or(|first| *first >= b' ') {
        return ok(match open(data.iter().map(|byte| char::from(*byte)).collect()) {
            OpenedPhoto::Open { details, own } => json!({ "details": photo_json(&details), "own": own }),
            OpenedPhoto::Later => json!("later"),
            OpenedPhoto::Unopened => json!("unopened"),
        });
    }
    let mut body = data[..data.len().min(131)].to_vec();
    body.resize(131, 0);
    let value = fuzzing::photo_seal_body(&body, &key, &ctx).expect("a body seals");
    let (details, own) = match open(value.clone()) {
        OpenedPhoto::Open { details, own } => (details, own),
        OpenedPhoto::Later => return ok(json!("later")),
        OpenedPhoto::Unopened => panic!("a sealed body did not open"),
    };
    let again = photo_seal(details.clone(), key.clone(), ctx.clone(), None).expect("what was read seals");
    assert_eq!(
        open(again),
        OpenedPhoto::Open { details: details.clone(), own: false },
        "read the same again"
    );
    let nothing = PhotoDetails {
        kind: PhotoKind::Unknown,
        edited: false,
        taken: PhotoTaken::Unknown,
        place: PhotoSpot::Unknown,
        length_ms: None,
        pair: PhotoPair::Unknown,
        fingerprint: None,
    };
    let refilled = photo_refill(value, nothing, key.clone(), ctx.clone(), None).expect("good arguments");
    let kept = fuzzing::photo_open_body(&refilled.expect("it opened"), &key, &ctx);
    assert_eq!(kept, Some(body), "a refill with nothing known changed the body");
    ok(json!({ "details": photo_json(&details), "own": own }))
}

/// A photo index's bytes, before they are sealed (photo_index.rs). An even first byte: what follows is filled
/// with zeros up to the next whole step, as an index is; an odd one: it is all there is. Nothing is skipped.
/// Invariant: what was read packs, and reads the same again.
pub fn photo_index(data: &[u8]) -> Value {
    const STEP: usize = 64 * 1024;
    let Some((first, body)) = data.split_first() else { return refused() };
    let mut body = body.to_vec();
    if first % 2 == 0 {
        body.resize(body.len().next_multiple_of(STEP), 0);
    }
    fuzzing::photo_index(&body).map_or_else(refused, ok)
}

/// What a family folder keeps of its links (add_links_document.rs), as any member could have written it.
/// Nothing is skipped. Invariant: what was read, written again, reads the same.
pub fn add_links_document(data: &[u8]) -> Value {
    std::str::from_utf8(data).ok().and_then(fuzzing::add_links_document).map_or_else(refused, ok)
}

/// What a stranger's device says of a file it sends (add_files.rs), whatever it says.
/// Nothing is skipped.
pub fn drop_details(data: &[u8]) -> Value {
    fuzzing::drop_details(data).map_or_else(refused, |DropDetails { name, mime, modified, from }| {
        ok(json!({ "name": name, "mime": mime, "modified": modified, "from": from }))
    })
}

/// A sent file's box as whoever made the link opens it (add_files.rs): the suite the server says, whether what
/// follows is as long as it is (odd) or filled with spaces to a whole step, and what the box holds, sealed to the
/// link. `later` for what only a later version knows. Nothing is skipped. Invariants: what opens is of the suite
/// the server said, in a whole number of steps, and a thumbnail has its hash.
pub fn sent_box(data: &[u8]) -> Value {
    let hex = |bytes: &[u8]| bytes.iter().map(|byte| format!("{byte:02x}")).collect::<String>();
    let Some((&[served, exact], plain)) = data.split_first_chunk::<2>() else { return refused() };
    let mut plain = plain.to_vec();
    if exact % 2 == 0 {
        plain.resize(plain.len().next_multiple_of(256), b' ');
    }
    let opened = match fuzzing::sent_box(&plain, u32::from(served)) {
        Err(CoreError::UnknownSuite(_)) => return ok("later".into()),
        Err(CoreError::Sealed(_)) => return refused(),
        opened => opened.expect("the ids and keys are ours"),
    };
    let (suite, content, root) = match opened.file {
        DropFile::Padded(content) => (3, content, None),
        DropFile::Signed { content, root } => (4, content, Some(root)),
    };
    assert!(
        suite == served && !plain.is_empty() && plain.len().is_multiple_of(256),
        "a box no page of ours makes"
    );
    assert_eq!(
        content.thumbnail_hash.is_some(),
        suite == 4 && content.thumbnail_bytes > 0,
        "a thumbnail without its hash"
    );
    let DropDetails { name, mime, modified, from } = opened.details;
    ok(json!({
        "suite": suite, "key": hex(&content.key), "size": content.plaintext_size,
        "thumbnail": content.thumbnail_bytes, "hash": content.thumbnail_hash.as_deref().map(hex),
        "root": root.as_deref().map(hex),
        "details": { "name": name, "mime": mime, "modified": modified, "from": from },
    }))
}

/// A stored chunk sealed and opened in pieces (chunk_sealing.rs, chunk_opening.rs), held to `chunk_encrypt` and
/// `chunk_decrypt`, and both to the web's `encryptChunk` and `decryptChunk`: the sealed bytes are in the verdict.
/// The suite's bit, the file's size, how long the pieces are, then changes of three bytes each: one bit, a cut, a
/// byte behind it. Invariants: in pieces and in one go give one answer, and bytes changed after the proof never make
/// the whole chunk.
pub fn chunk(data: &[u8]) -> Value {
    let Some((head, changes)) = data.split_first_chunk::<4>() else { return refused() };
    let size = u16::from_le_bytes([head[1], head[2]]) as usize % 4097;
    let step = if head[3] == 0 { usize::MAX } else { head[3] as usize };
    let content = Content {
        workspace_id: "11111111-1111-4111-8111-111111111111".into(),
        object_id: "66666666-6666-4666-8666-666666666666".into(),
        suite: 2 + u32::from(head[0] % 2),
        key: vec![7; 32].into(),
        nonce: vec![9; 16],
        plaintext_size: size as u64,
        thumbnail_bytes: 0,
        thumbnail_hash: None,
        hashes: None,
    };
    let plain: Vec<u8> = (0..size).map(|at| (at * 31) as u8).collect();
    let sealer = ChunkSealer::new(content.clone(), 0).expect("the layout is a file's");
    let mut sealed = vec![];
    for piece in plain.chunks(step) {
        sealed.extend(sealer.seal(piece.to_vec()).expect("a piece of its bytes seals"));
    }
    while let Some(more) = Some(sealer.rest().expect("all its bytes came")).filter(|more| !more.is_empty()) {
        sealed.extend(more);
    }
    let whole = chunk_encrypt(content.clone(), 0, plain).expect("a chunk of its length seals");
    assert_eq!(sealed, whole, "sealed in pieces, other bytes than in one go");
    for change in changes.as_chunks::<3>().0.iter().take(16) {
        let at = u16::from_le_bytes([change[1], change[2]]) as usize % sealed.len().max(1);
        match change[0] % 3 {
            0 if !sealed.is_empty() => sealed[at] ^= 1 << (change[0] / 3 % 8),
            1 => sealed.truncate(at),
            _ => sealed.push(change[1]),
        }
    }
    let opened = chunk_decrypt(content.clone(), 0, sealed.clone());
    let opener = ChunkOpener::new(content.clone(), 0).expect("the layout is the one it was sealed under");
    for piece in sealed.chunks(step) {
        opener.take(piece.to_vec()).expect("taken until it is proven");
    }
    assert_eq!(opener.prove().is_ok(), opened.is_ok(), "in pieces, another answer than in one go");
    let Ok(opened) = opened else { return refused() };
    let stored = whole.iter().map(|byte| format!("{byte:02x}")).collect::<String>();
    let end = opener.sealed_length() as usize;
    let mut again = vec![];
    for piece in sealed[..end].chunks(step) {
        again.extend(opener.open(piece.to_vec()).expect("the same bytes open"));
    }
    assert_eq!(again, opened, "in pieces, other bytes than in one go");
    let (opener, mut changed) = (ChunkOpener::new(content, 0).expect("as before"), sealed.clone());
    opener.take(sealed).expect("taken");
    opener.prove().expect("proven before");
    changed[head[1] as usize % end] ^= 1;
    let mut late = 0;
    let ended = changed[..end]
        .chunks(step)
        .try_for_each(|piece| opener.open(piece.to_vec()).map(|more| late += more.len()));
    assert!(ended.is_err() && (size == 0 || late < size), "a chunk changed after its proof came out whole");
    ok(
        json!({ "bytes": opened.iter().map(|byte| format!("{byte:02x}")).collect::<String>(), "stored": stored }),
    )
}

/* `whole` as an upload seals it, from `plain` in pieces of `step`; `other` is what its file holds when it is read back. */
fn uploaded(content: &Content, plain: Vec<u8>, whole: &[u8], other: &[u8], step: usize) {
    let upload = || {
        let thumbnail = (content.thumbnail_bytes > 0).then(|| vec![5; content.thumbnail_bytes as usize]);
        let file = UploadFile {
            workspace_id: content.workspace_id.clone(),
            object_id: content.object_id.clone(),
            plaintext_size: content.plaintext_size,
            thumbnail,
            part_hashes: None,
        };
        fuzzing::upload_sealer(content.key.to_vec(), content.nonce.clone(), file).expect("a small file")
    };
    let once = upload();
    assert_eq!(once.part(0, plain.clone()).expect("sealed"), whole, "an upload seals other bytes");
    assert!(once.part(0, plain.clone()).is_err(), "sealed twice");

    let pieces = upload();
    let writer = pieces.clone().part_writer(0).expect("not begun yet");
    let mut written = vec![];
    for piece in plain.chunks(step) {
        written.extend(writer.seal(piece.to_vec()).expect("no more than the file has"));
    }
    while let Some(more) = Some(writer.rest().expect("all its bytes came")).filter(|more| !more.is_empty()) {
        written.extend(more);
    }
    assert_eq!(written, whole, "in pieces, an upload seals other bytes");
    let read = |stored: &[u8]| {
        let check = writer.check().expect("all of it was written");
        stored.chunks(step).try_for_each(|piece| check.take(piece.to_vec())).and_then(|()| check.finish())
    };
    assert_eq!(read(other).is_ok(), other == whole, "a file that isn't what was written counts for it");
    read(whole).expect("what was written holds");
    assert_eq!(pieces.asks(vec![0]).unwrap(), once.asks(vec![0]).unwrap(), "in pieces, another hash");
}

/// A file of content suite 4, by its first bit. Clear: the bytes behind it, cut or filled to 80, as what its version
/// record holds, opened (`version_open`). Set: a small file with a thumbnail, sealed and then changed as `chunk` has it,
/// a byte for the thumbnail's length behind the head; its chunk and its thumbnail as the readers give them.
/// Invariants: a list made of the changed bytes (`HashReader`) holds only if nothing changed, whatever the pieces; the
/// chunk opens in pieces as in one go; every refusal of changed bytes is `Changed`, and one without the list
/// `UnknownSuite`; what was proven and comes back another never makes the whole chunk; and an upload of the same file
/// (`UploadSealer`), whole and in pieces, is these bytes and takes nothing else for them.
pub fn stored_v4(data: &[u8]) -> Value {
    let hex = |bytes: &[u8]| bytes.iter().map(|byte| format!("{byte:02x}")).collect::<String>();
    let Some((first, rest)) = data.split_first() else { return refused() };
    if first % 2 == 0 {
        let mut body = rest.to_vec();
        body.resize(80, 0);
        return fuzzing::version_record_v4(&body).map_or_else(refused, |record| {
            assert_eq!(
                record.thumbnail_hash.is_some(),
                record.thumbnail_bytes > 0,
                "a thumbnail without its hash"
            );
            ok(json!({
                "key": hex(&record.key), "size": record.plaintext_size, "thumbnail": record.thumbnail_bytes,
                "hash": record.thumbnail_hash.as_deref().map(hex),
            }))
        });
    }
    let Some((head, changes)) = rest.split_first_chunk::<4>() else { return refused() };
    let size = u16::from_le_bytes([head[0], head[1]]) as usize % 4097;
    let step = if head[2] == 0 { usize::MAX } else { head[2] as usize };
    let mut content = Content {
        workspace_id: "11111111-1111-4111-8111-111111111111".into(),
        object_id: "66666666-6666-4666-8666-666666666666".into(),
        suite: 4,
        key: vec![7; 32].into(),
        nonce: vec![9; 16],
        plaintext_size: size as u64,
        thumbnail_bytes: u32::from(head[3]),
        thumbnail_hash: None,
        hashes: None,
    };
    let plain: Vec<u8> = (0..size).map(|at| (at * 31) as u8).collect();
    let mut sealed =
        signed_chunk_encrypt(content.clone(), 0, plain.clone()).expect("a chunk of its length seals");
    if head[3] > 0 {
        let thumbnail = vec![5; head[3] as usize];
        let made =
            signed_thumbnail_encrypt(content.clone(), thumbnail).expect("a thumbnail of its length seals");
        sealed.extend(made.sealed);
        content.thumbnail_hash = Some(made.hash);
    }
    let whole = sealed.clone();
    let object = StoredObject {
        object_id: content.object_id.clone(),
        content_nonce: content.nonce.clone(),
        object_bytes: whole.len() as u64,
    };
    let list = chunk_hash(whole.clone());
    let root = judged_root(&content, content_root(object, list.clone()).expect("the object is one"));
    for change in changes.as_chunks::<3>().0.iter().take(16) {
        let at = u16::from_le_bytes([change[1], change[2]]) as usize % sealed.len().max(1);
        match change[0] % 3 {
            0 if !sealed.is_empty() => sealed[at] ^= 1 << (change[0] / 3 % 8),
            1 => sealed.truncate(at),
            _ => sealed.push(change[1]),
        }
    }
    let same = sealed == whole;
    uploaded(&content, plain, &whole, &sealed, step);
    let is_changed = |error: CoreError| matches!(error, CoreError::Changed(_));

    let reader = HashReader::new(content.clone()).expect("the layout is a file's");
    let read = sealed.chunks(step).try_for_each(|piece| reader.take(piece.to_vec()));
    match read.and_then(|()| reader.finish(root.clone())) {
        Ok(_) => assert!(same, "a list made of other bytes held"),
        Err(error) => assert!(!same && is_changed(error), "the file's own bytes made no list"),
    }
    let unlisted = chunk_decrypt(content.clone(), 0, sealed.clone());
    assert!(matches!(unlisted, Err(CoreError::UnknownSuite(_))), "opened without its list");
    let checked = content_checked(content.clone(), list, root).expect("the writer's list holds");
    let opened = chunk_decrypt(checked.clone(), 0, sealed.clone());
    assert_eq!(opened.is_ok(), same, "a chunk that isn't the listed one opened");
    let opener = ChunkOpener::new(checked, 0).expect("as before");
    let proven =
        sealed.chunks(step).try_for_each(|piece| opener.take(piece.to_vec())).and_then(|()| opener.prove());
    assert_eq!(proven.is_ok(), same, "in pieces, another answer than in one go");
    if let Ok(opened) = &opened {
        let end = opener.sealed_length() as usize;
        let mut late = sealed[..end].to_vec();
        late[head[0] as usize % end] ^= 1;
        let mut out = 0;
        let ended =
            late.chunks(step).try_for_each(|piece| opener.open(piece.to_vec()).map(|more| out += more.len()));
        assert!(
            ended.is_err() && (size == 0 || out < opened.len()),
            "changed after its proof, it came out whole"
        );
    }
    let thumbnail = thumbnail_decrypt(content, sealed);
    ok(json!({
        "bytes": opened.map_err(|error| assert!(is_changed(error), "changed, and called something else")).ok().map(|bytes| hex(&bytes)),
        "thumbnail": thumbnail.ok().map(|bytes| hex(&bytes)),
        "stored": hex(&whole),
    }))
}

/// How a server says it cut a stored file (stored_pieces.rs), and where bytes of it are: a case of
/// `fixtures/stored-pieces-cases.json` without its answers. Invariants: every range is within its piece, and the parts of
/// a range of the plain file are all of it, each once.
pub fn stored_pieces(value: &Value) -> Option<Value> {
    let whole = |value: &Value| value.as_u64().filter(|number| *number <= 9_007_199_254_740_991);
    let suite = whole(&value["suite"])?.try_into().ok()?;
    let size = whole(&value["plaintextSize"])?;
    let thumbnail = whole(&value["thumbnailBytes"])?.try_into().ok()?;
    let given = value["pieces"].as_array()?.iter().map(|piece| {
        Some(StoredPiece { from: piece["from"].as_str()?.into(), bytes: piece["bytes"].as_str()?.into() })
    });
    let given = given.collect::<Option<Vec<_>>>()?;
    let lengths: Vec<Option<u64>> = given.iter().map(|piece| piece.bytes.parse().ok()).collect();
    let within = |at: &PieceRange| {
        let length = lengths[at.piece as usize].expect("a number, once taken");
        assert!(at.range.start <= at.range.end && at.range.end < length, "past the end of its piece");
    };
    let asks = value["asks"].as_array()?;
    let Ok(pieces) = StoredPieces::new(suite, size, thumbnail, given) else { return Some(refused()) };
    let mut out = vec![];
    for ask in asks {
        let part = |at: PieceRange| {
            within(&at);
            json!({ "piece": at.piece, "start": at.range.start, "end": at.range.end })
        };
        out.push(if ask["thumbnail"] == json!(true) {
            pieces.thumbnail().map(part).ok()
        } else if !ask["chunk"].is_null() {
            pieces.chunk(whole(&ask["chunk"])?).map(part).ok()
        } else {
            let (offset, length) = (whole(&ask["offset"])?, whole(&ask["length"])?);
            pieces.plain(offset, length).ok().map(|first| {
                let mut said = part(first.stored);
                let more = json!({ "index": first.index, "skip": first.skip, "take": first.take });
                said.as_object_mut().expect("an object").extend(more.as_object().expect("an object").clone());
                let (mut at, end) = (offset + first.take, offset + length);
                // A few of them: a range may be terabytes long.
                for _ in 0..64 {
                    if at == end {
                        break;
                    }
                    let next = pieces.plain(at, end - at).expect("the rest of a range that is in the file");
                    within(&next.stored);
                    assert!(
                        next.take > 0 && next.skip == 0 && next.take <= end - at,
                        "a byte twice, or none"
                    );
                    at += next.take;
                }
                said
            })
        });
    }
    Some(ok(json!(out)))
}

fn photo_json(details: &PhotoDetails) -> Value {
    let paired = |state: &str, id: &str| json!({ "state": state, "id": id });
    json!({
        "kind": match details.kind {
            PhotoKind::Unknown => "unknown",
            PhotoKind::Other => "other",
            PhotoKind::Picture => "picture",
            PhotoKind::Video => "video",
        },
        "edited": details.edited,
        "taken": match details.taken {
            PhotoTaken::Unknown => json!({ "state": "unknown" }),
            PhotoTaken::None => json!({ "state": "none" }),
            PhotoTaken::Local { at, offset_minutes } =>
                json!({ "state": "local", "at": at, "offsetMinutes": offset_minutes }),
            PhotoTaken::LocalNoOffset { at } => json!({ "state": "local-no-offset", "at": at }),
            PhotoTaken::Utc { at } => json!({ "state": "utc", "at": at }),
        },
        "place": match details.place {
            PhotoSpot::Unknown => json!({ "state": "unknown" }),
            PhotoSpot::None => json!({ "state": "none" }),
            PhotoSpot::At { latitude_e6, longitude_e6 } =>
                json!({ "state": "at", "latitudeE6": latitude_e6, "longitudeE6": longitude_e6 }),
        },
        "lengthMs": details.length_ms,
        "pair": match &details.pair {
            PhotoPair::Unknown => json!({ "state": "unknown" }),
            PhotoPair::None => json!({ "state": "none" }),
            PhotoPair::LiveStill { id } => paired("live-still", id),
            PhotoPair::LiveVideo { id } => paired("live-video", id),
            PhotoPair::Raw { id } => paired("raw", id),
            PhotoPair::RawJpeg { id } => paired("raw-jpeg", id),
        },
        "fingerprint": details.fingerprint,
    })
}

const KEY_ENVELOPE_BYTES: usize = 72;

/*
 * The rekeyed metadata in core.json, its wrapped origin key and its origin
 * replaced by these bytes (the first 72, then the rest), opened by the
 * fixture's node key: the origin's plaintext, which can only be the bytes the
 * current envelope holds, under the very key the core derived.
 */
pub fn origin_open(data: &[u8]) -> Value {
    let fixture = &fixtures::core()["rekeyed"];
    let record = &fixture["metadata"];
    let statement = shape::metadata_statement(&record["statement"]).expect("the fixture's statement");
    let node_key = shape::bytes(fixture, "nodeKey").unwrap();
    let (key_envelope, origin) = (data.get(..KEY_ENVELOPE_BYTES), data.get(KEY_ENVELOPE_BYTES..));
    let (Some(key_envelope), Some(origin)) = (key_envelope, origin) else {
        return refused();
    };
    let ctx = MetadataContext {
        workspace_id: statement.workspace_id.clone(),
        node_id: statement.node_id.clone(),
        metadata_version: statement.metadata_version,
    };
    let opened = origin_key_open(
        OriginKeyContext {
            workspace_id: statement.workspace_id.clone(),
            node_id: statement.node_id.clone(),
            key_epoch: number(record, "keyEpoch").unwrap(),
            record: OriginRecord::Metadata { metadata_version: statement.metadata_version },
            origin_envelope: origin.to_vec(),
        },
        node_key.clone(),
        key_envelope.to_vec(),
    );
    let Ok(key) = opened else {
        return refused();
    };
    assert_eq!(
        shape::encoded(&key),
        fixture["metadataOriginKey"].as_str().unwrap(),
        "an origin key opened that was not sealed"
    );
    let aad = fuzzing::metadata_aad(&ctx).expect("the fixture's context");
    if origin.len() > 24 + 4096 + 16 {
        return refused();
    }
    match fuzzing::origin_plaintext(&key, origin, &aad) {
        Some(plaintext) => {
            let current =
                fuzzing::plaintext(&node_key, &shape::bytes(record, "envelope").unwrap(), &aad).unwrap();
            assert_eq!(plaintext, current, "an origin opened to other bytes than the record holds");
            ok(ok_bytes(&plaintext))
        }
        None => refused(),
    }
}

/*
 * Any text as a recovery phrase for core.json's recovery account: refused, that account's key, or a
 * phrase that is another account's. The phones forgive what the web refuses (accents, commas, the
 * kit's numbers), so only plain words are compared; the rest is held to the invariants: each place is
 * a whole piece of the text, in order; what the reader calls valid is what opening takes, and nothing
 * else is; and the words alone, which is what the phones send on, are the same phrase.
 */
pub fn recovery_phrase(data: &[u8]) -> Value {
    let Ok(typed) = std::str::from_utf8(data) else {
        return skip();
    };
    let fixture = &fixtures::core()["recovery"];
    let envelope = shape::recovery_envelope(&fixture["envelope"]).expect("the fixture's envelope");
    let open = |phrase: &str| {
        recovery_open(text(fixture, "userId").unwrap(), phrase.into(), envelope.clone())
            .map_err(|error| matches!(error, CoreError::Input(_)))
    };
    let read = recovery_phrase_read(typed.into());
    let units: Vec<u16> = typed.encode_utf16().collect();
    let mut at = 0;
    let mut words = Vec::new();
    for word in &read.words {
        let (start, end) = (word.start as usize, word.end as usize);
        assert!(at <= start && start < end && end <= units.len(), "a word out of place");
        at = end;
        let alone = String::from_utf16(&units[start..end]).expect("a word cut through a character");
        if word.known {
            let again = recovery_phrase_read(alone.clone()).words;
            assert!(again.len() == 1 && again[0].known, "a recovery word that isn't one on its own");
        }
        words.push(alone);
    }
    let opened = open(typed);
    assert_eq!(read.valid, opened != Err(true), "called valid and refused, or the other way round");
    if read.valid {
        assert_eq!(open(&words.join(" ")), opened, "the words alone are another phrase");
    }
    if !data.iter().all(|byte| byte.is_ascii_alphabetic() || b" \t\n\r".contains(byte)) {
        return skip();
    }
    match opened {
        Ok(key) => ok(json!({ "accountKey": encoded(&key) })),
        Err(false) => ok(json!({ "accountKey": null })),
        Err(true) => refused(),
    }
}

/// The family write rules on any sequence of steps (`tests/common/area_ledger.rs`):
/// every step's outcome, which the web's ledger must match. Invariant: every
/// key envelope the ledger made opens, under the key its parent holds, to the
/// key the ledger handed back.
pub fn area_ledger(value: &Value) -> Option<Value> {
    let steps = crate::area_ledger::read_steps(value.get("steps")?)?;
    let run = crate::area_ledger::run_steps(&steps);
    assert!(run.violations.is_empty(), "a family write rule oracle failed: {:?}", run.violations);
    for made in &run.made {
        if made["parentKey"].as_str().is_some_and(|key| !key.is_empty()) {
            assert!(
                crate::area_ledger::opens_as_made(made),
                "a key envelope the ledger made opens to its key"
            );
        }
    }
    Some(ok(json!({ "outcomes": run.outcomes })))
}

/// A page of kept keys and names (`fixtures/kept-cases.md`), judged: the
/// verdicts with every key each item had, and what a repair would write with.
/// Invariants: a confirmed item has one key, its page is whole and no key was
/// put back; what a repair puts back is one of the item's keys.
pub fn kept(value: &Value) -> Option<Value> {
    let judged = match crate::kept::judged(value)? {
        Ok(judged) => judged,
        Err(_) => return Some(refused()),
    };
    let page = &value["page"];
    let mut written = crate::kept::written(&judged);
    for (verdict, item) in written.as_array_mut()?.iter_mut().zip(page["items"].as_array()?) {
        let id = verdict["id"].as_str()?.to_owned();
        let keys = verdict["keys"].as_array()?.clone();
        if verdict["do"] == "confirm" {
            assert!(
                keys.len() == 1 && page["cut"] == false && item["needsNewKeys"] == false,
                "confirmed while another key may be needed"
            );
        }
        let right = judged.right_key(&id).map_or(Value::Null, |key| json!(encoded(&key)));
        assert!(right.is_null() || keys.contains(&right), "put back a key it never had");
        verdict["right"] = right;
        verdict["named"] = judged.name_of(id).map_or(Value::Null, |name| json!(name.name));
    }
    Some(ok(written))
}

/// What a key change does with items that failed in it (`fixtures/look-cases.md`),
/// and what the next look may leave out. Invariant: nothing is certain of a
/// page that was cut short.
pub fn look(value: &Value) -> Option<Value> {
    let (look, folders) = match crate::look::judged(value)? {
        Ok(judged) => judged,
        Err(_) => return Some(refused()),
    };
    let looks = crate::look::written(&look);
    for verdict in looks.as_array()? {
        assert!(
            verdict["sure"] != true || value["page"]["cut"] == false,
            "certain of what a page that was cut short left out"
        );
    }
    let folders: Vec<Value> = folders
        .into_iter()
        .map(|(id, epoch, whole, keys)| json!({ "nodeId": id, "keyEpoch": epoch, "whole": whole, "keys": keys }))
        .collect();
    Some(ok(json!({ "looks": looks, "folders": folders })))
}

/// What a manager's device makes of what a key change's batch replaced
/// (`fixtures/replaced-cases.md`): the verdicts, what is asked with the keys of
/// what is held, and what follows from every answer. Invariants: nothing is
/// decided of a file that couldn't be asked, only an asked record goes back,
/// and never a name in place of one its writer signed.
pub fn replaced(value: &Value) -> Option<Value> {
    use hushos_core::{settle_replaced, ReplacedAnswer, ReplacedAnswers, ReplacedFile, ReplacedNameAnswer};
    let judged = match crate::replaced::judged(value, &value["page"].to_string())? {
        Ok(judged) => judged,
        Err(_) => return Some(refused()),
    };
    let asks: Vec<Value> = judged
        .asks
        .iter()
        .map(|ask| {
            let mut settled = vec![];
            for file in [
                ReplacedFile::Present,
                ReplacedFile::Kept,
                ReplacedFile::Neither,
                ReplacedFile::Unreachable,
                ReplacedFile::Signed,
            ] {
                for (attested, holds, unsure) in [
                    (false, false, false),
                    (false, true, false),
                    (true, false, false),
                    (true, true, false),
                    (false, true, true),
                ] {
                    let answers = ReplacedAnswers {
                        name: Some(ReplacedNameAnswer { attested, holds, unsure }),
                        versions: ask.versions.iter().map(|version| (version.id.clone(), file)).collect(),
                    };
                    let verdict = settle_replaced(ask, &answers);
                    let waits = matches!(verdict.answer, ReplacedAnswer::Wait { .. });
                    assert!(
                        waits || ask.versions.is_empty() || file != ReplacedFile::Unreachable,
                        "decided of a file that wasn't asked"
                    );
                    if let ReplacedAnswer::PutBack { name, versions, .. } = &verdict.answer {
                        assert!(
                            versions.iter().all(|id| ask.versions.iter().any(|version| version.id == *id)),
                            "put back a record nothing was asked of"
                        );
                        assert!(name.is_none() || !attested, "put back a name over its writer's own");
                        assert!(name.is_none() || !unsure, "put back a name nobody can tell of");
                    }
                    settled.push(crate::replaced::verdict_written(&verdict));
                }
            }
            let keys = crate::replaced::keys_written(&judged, &ask.id);
            json!({ "ask": crate::replaced::ask_written(ask), "keys": keys, "settled": settled })
        })
        .collect();
    let verdicts: Vec<Value> = judged.verdicts.iter().map(crate::replaced::verdict_written).collect();
    Some(ok(json!({ "verdicts": verdicts, "asks": asks })))
}

/// A file's past keys in its key change (`fixtures/past-cases.md`, `rings`).
/// Invariants: every past key it had is still there, none twice, and the
/// entries of a change whose key opens them say the key they are for.
pub fn ring(value: &Value) -> Option<Value> {
    let made = match ring_case(value)? {
        Ok(made) => made,
        Err(_) => return Some(refused()),
    };
    let ids: Vec<&Value> = made["entries"].as_array()?.iter().map(|entry| &entry["keyId"]).collect();
    for (at, id) in ids.iter().enumerate() {
        assert!(!ids[..at].contains(id), "a past key twice");
    }
    for entry in value["history"]["entries"].as_array().into_iter().flatten() {
        assert!(ids.contains(&&entry["keyId"]), "a past key left out");
    }
    Some(ok(made))
}

/// What a manager's device puts right of a file's past keys
/// (`fixtures/past-cases.md`, `judged`), and with a `version`, what a reader
/// finds that one under (`versions`). Invariants: nothing is written while a
/// key or a signer is waited for, only keys the file has are put right, and
/// nothing is told of a version without its key.
pub fn past(value: &Value) -> Option<Value> {
    if !value["version"].is_null() {
        let Ok(found) = version_case(value)? else { return Some(refused()) };
        assert!(
            found.is_null() || found["listed"] == "unchecked" || !found["key"].is_null(),
            "told without a key"
        );
        return Some(ok(found));
    }
    let found = match judged_case(value)? {
        Ok(found) => found,
        Err(_) => return Some(refused()),
    };
    let (repair, wait) = (&found["repair"], &found["wait"]);
    assert!(repair.is_null() || wait.is_null() || wait == "unnamed", "written from half a view");
    for part in ["entries", "sign"] {
        for id in repair[part].as_object().into_iter().flat_map(|part| part.keys()) {
            let has = value["past"]["entries"].as_array()?.iter().any(|entry| entry["keyId"] == id.as_str());
            assert!(has, "put right a key it doesn't have");
        }
    }
    Some(ok(found))
}

/*
 * An outbox entry's JSON (`entry`, any value) read for the roster-call
 * family, kept under `id` (none: any), with the admin's pin of an admission's
 * person (`pin`: null or `{userId, fingerprint}`) and the committed head
 * (`head`: null, or 1 to 8 rosters of the family's history and calls):
 * sent, held and why, landed, superseded, or lost. Invariant: a sent body is
 * the entry's exact text when it keeps text (what F7's resend sends), and
 * reading the same entry again gives the very same bytes.
 */
fn outbox_entry_kind(value: &Value) -> Option<Value> {
    use crate::roster_calls::{hold_name, route_json};
    let entry = value.get("entry")?;
    let pin = match value.get("pin") {
        None | Some(Value::Null) => None,
        // The pin by its key commitment (`keys`); seeds from before name it `fingerprint`.
        Some(pin) => Some((text(pin, "userId")?, text(pin, "keys").or_else(|| text(pin, "fingerprint"))?)),
    };
    let id = shape::optional_text(value, "id")?;
    let head: Option<Vec<String>> = match value.get("head") {
        None | Some(Value::Null) => None,
        Some(list) => {
            Some(list.as_array()?.iter().map(|d| d.as_str().map(str::to_string)).collect::<Option<_>>()?)
        }
    };
    let group_id = text(&fixtures::core_roster_calls()["family"], "groupId")?;
    let read = |entry: &Value| {
        hushos_core::outbox_entry_read(
            entry,
            &group_id,
            id.as_deref(),
            pin.as_ref().map(|(u, f)| (u.as_str(), f.as_str())),
            head.as_deref(),
        )
    };
    Some(ok(match read(entry) {
        None => json!({ "status": "lost" }),
        Some(OutboxCall::Hold { route, reason, .. }) => {
            json!({ "status": "hold", "route": route_json(&route), "reason": hold_name(reason) })
        }
        Some(OutboxCall::Landed { route, .. }) => json!({ "status": "landed", "route": route_json(&route) }),
        Some(OutboxCall::Superseded { route, .. }) => {
            json!({ "status": "superseded", "route": route_json(&route) })
        }
        Some(OutboxCall::Send { route, body, .. }) => {
            assert!(
                serde_json::from_str::<Value>(&body).is_ok_and(|b| b.is_object()),
                "a body that is no object"
            );
            if let Some(kept) = entry["body"].as_str() {
                assert_eq!(body, kept, "a resend of other bytes than the ones kept");
            }
            match read(entry) {
                Some(OutboxCall::Send { body: again, .. }) => {
                    assert_eq!(body, again, "a resend of other bytes")
                }
                other => panic!("read again as {other:?}"),
            }
            json!({ "status": "send", "route": route_json(&route) })
        }
    }))
}

/*
 * The admin's join code over the core's roster-call family: person `who`
 * (1 to 5, or 6 for someone never in it), with a contact pin of them filed
 * holding person `keys`'s keys (1 to 5, or null for none), over the served
 * `rosters` (indices 0 to 6 into the family's history, 7 for a junk roster, at
 * most 16). Invariant: a code is the one of a roster on the chain, and only
 * for the keys pinned.
 */
fn member_join_code_kind(value: &Value) -> Option<Value> {
    use crate::roster_calls::{committed_ledger, join_code_with, junk_roster};
    let doc = fixtures::core_roster_calls();
    let who = number(value, "who").filter(|n| (1..=6).contains(n))? as usize;
    let keys = match value.get("keys") {
        None | Some(Value::Null) => None,
        Some(keys) => Some(shape::unsigned(keys).filter(|n| (1..=5).contains(n))? as usize),
    };
    let picks = value.get("rosters")?.as_array()?;
    if picks.len() > 16 {
        return None;
    }
    let history: Vec<SignedGroupStatement> =
        doc["family"]["rosters"].as_array()?.iter().map(crate::groups::signed_of).collect();
    let rosters = picks
        .iter()
        .map(|pick| match shape::unsigned(pick)? {
            7 => Some(junk_roster()),
            i if i < 7 => Some(history[i as usize].clone()),
            _ => None,
        })
        .collect::<Option<Vec<_>>>()?;
    let filed = match (who, keys) {
        (who @ 1..=5, Some(keys)) => vec![(who, keys)],
        _ => vec![],
    };
    let ledger = committed_ledger(doc, filed, None);
    let outcome = join_code_with(&ledger, doc, who, rosters);
    if outcome["status"] == "code" {
        let version = outcome["rosterVersion"].as_u64().unwrap();
        assert!((1..=7).contains(&version), "a code past the head");
        assert_eq!(keys, Some(who), "a code for keys someone else pinned");
    }
    Some(match outcome["status"].as_str() {
        Some("refused") => refused(),
        _ => ok(outcome),
    })
}

/*
 * One roster call by person 1 of the core's roster-call family: `op` as the
 * shared fixtures write it (`kind` admit, grant, take, handover or stepDown;
 * `who` 1 to 5; `roles` among members, billing and guardian; an admission's
 * `served` identity with any of its fields replaced). The verdict is the body
 * as every member reads it, or a refusal. Invariant: a body that was built is
 * the next roster on the chain and every seal and grant in it opens to its
 * holder (the verdict asserts it).
 */
fn roster_call_kind(value: &Value) -> Option<Value> {
    use crate::roster_calls::{family_json, run, verdict};
    let op = value.get("op")?.as_object()?;
    let kind = op.get("kind")?.as_str()?;
    if !["admit", "grant", "take", "handover", "stepDown"].contains(&kind) {
        return None;
    }
    let person = |key: &str| op.get(key).and_then(shape::unsigned).filter(|n| (1..=5).contains(n));
    let mut clean = serde_json::Map::new();
    clean.insert("kind".into(), json!(kind));
    if kind != "stepDown" {
        clean.insert("who".into(), json!(person("who")?));
    }
    if kind == "admit" {
        let roles = op.get("roles")?.as_array()?;
        if roles.len() > 3
            || !roles
                .iter()
                .all(|r| r.as_str().is_some_and(|r| ["members", "billing", "guardian"].contains(&r)))
        {
            return None;
        }
        clean.insert("roles".into(), json!(roles));
        if let Some(served) = op.get("served").filter(|s| !s.is_null()) {
            let served = served.as_object()?;
            for (key, field) in served {
                let fits = match key.as_str() {
                    "keyVersion" => shape::unsigned(field).is_some(),
                    "encryptionPublicKey"
                    | "signingPublicKey"
                    | "mlDsaPublicKey"
                    | "kemPublicKey"
                    | "keysSignature" => field.is_string(),
                    _ => false,
                };
                if !fits {
                    return None;
                }
            }
            clean.insert("served".into(), json!(served));
        }
    }
    let op = Value::Object(clean);
    Some(match run(&op) {
        Err(_) => refused(),
        Ok(call) => {
            let body: Value = serde_json::from_str(&call.body).unwrap();
            let doc = json!({ "family": family_json() });
            let route = crate::roster_calls::route_json(&call.route);
            ok(verdict(&doc, &route, &body))
        }
    })
}

/*
 * One removal, key replacement or folder deletion by person 1 of the core's
 * roster-call family (Core 5b): `op` as the shared fixtures write it (`kind`
 * remove with `who` 1 to 5, or markLeft with `who` one to three of them, each
 * with an optional `rotate` of up to four folder indexes 0 to 2; rotate or
 * retire with `area` 0 to 2; `noArea` to leave the folders unopened). The
 * verdict is the body as every member reads it, what its folders open to and
 * the documents carried on empty, or a refusal. Invariants (the verdict
 * asserts them): each rotated folder's new key granted alike to all who stay
 * and committed to by the roster, the root's new and old keys, the self-grant
 * and every document opening under it.
 */
fn removal_call_kind(value: &Value) -> Option<Value> {
    use crate::removal_calls::{removal_run, removal_verdict, replaced_json};
    let op = value.get("op")?.as_object()?;
    let kind = op.get("kind")?.as_str()?;
    let person = |v: &Value| shape::unsigned(v).filter(|n| (1..=5).contains(n));
    let area = |v: &Value| shape::unsigned(v).filter(|n| *n <= 2);
    let mut clean = serde_json::Map::new();
    clean.insert("kind".into(), json!(kind));
    match kind {
        "remove" => {
            clean.insert("who".into(), json!(person(op.get("who")?)?));
        }
        "markLeft" => {
            let who = op.get("who")?.as_array()?;
            if who.is_empty() || who.len() > 3 {
                return None;
            }
            let who: Option<Vec<u64>> = who.iter().map(person).collect();
            clean.insert("who".into(), json!(who?));
        }
        "rotate" | "retire" => {
            clean.insert("area".into(), json!(area(op.get("area")?)?));
        }
        // A new folder (route 21) under a plain name: letters, digits and inner spaces, 1 to 40.
        // Its folders are always open (no `noArea`): what the fixtures prove of it.
        "create" => {
            let folder = op.get("folder")?.as_str()?;
            let plain = folder.chars().all(|c| c.is_ascii_alphanumeric() || c == ' ');
            if !plain || folder.is_empty() || folder.len() > 40 || folder.trim() != folder {
                return None;
            }
            if op.get("noArea").is_some_and(|no| !no.is_null()) {
                return None;
            }
            clean.insert("folder".into(), json!(folder));
        }
        _ => return None,
    }
    if let Some(rotate) = op.get("rotate").filter(|r| !r.is_null()) {
        let rotate = rotate.as_array()?;
        if !matches!(kind, "remove" | "markLeft") || rotate.len() > 4 {
            return None;
        }
        let rotate: Option<Vec<u64>> = rotate.iter().map(area).collect();
        clean.insert("rotate".into(), json!(rotate?));
    }
    match op.get("noArea") {
        None | Some(Value::Null) => {}
        Some(Value::Bool(no)) => {
            clean.insert("noArea".into(), json!(no));
        }
        Some(_) => return None,
    }
    let op = Value::Object(clean);
    Some(match removal_run(&op) {
        Err(_) => refused(),
        Ok(call) => {
            let body: Value = serde_json::from_str(&call.body).unwrap();
            let doc = json!({ "family": crate::roster_calls::family_json() });
            let route = crate::roster_calls::route_json(&call.route);
            ok(
                json!({ "verdict": removal_verdict(&doc, &route, &body), "replaced": replaced_json(&call.replaced) }),
            )
        }
    })
}

/*
 * Route 25's previous envelope of a family folder's root, checked on person 1
 * of the core's roster-call family (Core 5b, `previous_root_repair`): `area` 0
 * to 2, the `envelope` each twin seals (none, the root's previous key, that
 * key under the plain node label, or junk), and the version it claims to be
 * under. The verdict is none, opens, cannot (or repair), or a refusal.
 */
fn previous_root_kind(value: &Value) -> Option<Value> {
    use crate::removal_calls::{previous_envelope, previous_root_run};
    let area = shape::unsigned(value.get("area")?).filter(|n| *n <= 2)?;
    let envelope = value.get("envelope")?.as_str()?;
    if !["none", "previous", "node", "junk"].contains(&envelope) {
        return None;
    }
    let mut spec = json!({ "area": area, "envelope": envelope });
    if let Some(at) = value.get("prevParentKeyEpoch").filter(|at| !at.is_null()) {
        spec["prevParentKeyEpoch"] = json!(shape::unsigned(at).filter(|n| *n <= 1000)?);
    }
    let outcome = previous_root_run(&spec, previous_envelope(&spec));
    Some(if outcome["status"] == json!("refused") { refused() } else { ok(outcome) })
}

/*
 * A manager's device over time: up to 12 steps (sync, open the key or the
 * folders, build a call, lock, unlock, relaunch, another manager's roster,
 * send a kept entry with the server's answer), each as the shared session
 * scenarios write it. The verdict is every step's outcome. Invariants (the
 * interpreter asserts them): a sent body is the kept one, byte for byte; a
 * built call's expectedRevision is the head it was built on; nothing is built
 * while locked; a Hold carries no body (its type has none).
 */
fn roster_call_session_kind(value: &Value) -> Option<Value> {
    use crate::roster_calls::{session_run, session_step};
    let steps = value.get("steps")?.as_array()?;
    if steps.len() > 12 {
        return None;
    }
    let steps = steps.iter().map(|step| session_step(&shape::in_digits(step))).collect::<Option<Vec<_>>>()?;
    Some(ok(Value::Array(session_run(&steps))))
}

/*
 * A settings document's plaintext (`text`, JSON text as a JSON string so both
 * twins read the same bytes), read as the ledger reads it, with each of
 * `users` (at most 8) and `groups` (at most 8) probed: the contact pin found
 * and the group pin's verdict (refusal words dropped). Skipped: text either
 * twin's JSON parser reads its own way (numbers past an f64, more than 64
 * brackets; escaped lone surrogates are repaired alike before parsing). Invariants: a pin found under a probe names
 * it in any case; one an admission takes holds every key part.
 */
pub fn settings_fits(text: &str) -> bool {
    // A number token both parsers read to the same f64: at most 200 digits, an exponent of at most two.
    let number_ok = |token: &str| {
        let (mantissa, exponent) = token.split_once(['e', 'E']).unwrap_or((token, ""));
        mantissa.bytes().filter(u8::is_ascii_digit).count() <= 200
            && exponent.bytes().filter(u8::is_ascii_digit).count() <= 2
    };
    let (mut in_string, mut escape, mut brackets, mut token) = (false, false, 0usize, String::new());
    for c in text.chars() {
        if in_string {
            if escape {
                escape = false;
            } else if c == '\\' {
                escape = true;
            } else if c == '"' {
                in_string = false;
            }
            continue;
        }
        if c.is_ascii_digit() || "+-.eE".contains(c) {
            token.push(c);
            continue;
        }
        if !number_ok(&token) {
            return false;
        }
        token.clear();
        match c {
            '"' => in_string = true,
            '{' | '[' => brackets += 1,
            _ => {}
        }
    }
    number_ok(&token) && brackets <= 64
}

fn settings_kind(value: &Value) -> Option<Value> {
    let text = text(value, "text")?;
    let users = strings_of(value, "users")?;
    let groups = strings_of(value, "groups")?;
    if users.len() > 8 || groups.len() > 8 || text.len() > 65_536 || !settings_fits(&text) {
        return None;
    }
    // Probes are account and family ids as the apps hold them: canonical lowercase UUIDs.
    let probe_id = |id: &String| {
        id.len() == 36
            && id.bytes().enumerate().all(|(at, b)| match at {
                8 | 13 | 18 | 23 => b == b'-',
                _ => b.is_ascii_digit() || (b'a'..=b'f').contains(&b),
            })
    };
    if !users.iter().chain(&groups).all(probe_id) {
        return None;
    }
    let mut verdict = settings_document_verdict(text.as_bytes(), &users, &groups);
    if verdict["status"] == "refused" {
        return Some(refused());
    }
    for user in &users {
        let found = &verdict["contacts"][user];
        if found.is_null() {
            continue;
        }
        assert_eq!(
            found["userId"].as_str().unwrap().to_lowercase(),
            user.to_lowercase(),
            "a pin found under another person"
        );
        if found["checked"] == json!(true) {
            assert!(
                found["keys"].as_array().unwrap().iter().all(Value::is_string),
                "a checked pin short of a key"
            );
            assert!(found["fingerprint"].is_string(), "a checked pin with no fingerprint");
        }
    }
    for group in &groups {
        let at = &mut verdict["groups"][group];
        if at.get("refused").is_some() {
            *at = json!({ "refused": true });
        } else if let Some(pin) = at.get("pin") {
            let pin = crate::groups::pin_from(pin);
            assert!(group_pin_check(group.clone(), pin).is_ok(), "a pin read that does not check");
        }
    }
    Some(ok(verdict))
}

/*
 * A family folder of the roster-call family opened by person 2 (the core's
 * `areaOpens` cases' vocabulary: `area` A1, A2, A3 or foreign, `served` 1 to
 * 4, `grant` null or person 1's of `key` [0 or 2, 1 or 2] with `granterKey`,
 * and `selfGrant` null or any envelope of the personal grant's shape). The
 * verdict is what opened it (or a refusal). Invariants: a self-grant opens
 * only at or above the chain's latest version and the served one; a
 * self-grant to store comes only from a grant at the version both name.
 */
fn area_open_kind(value: &Value) -> Option<Value> {
    use crate::settings_areas::run_area;
    let area = text(value, "area")?;
    if !["A1", "A2", "A3", "foreign"].contains(&area.as_str()) {
        return None;
    }
    let served = number(value, "served").filter(|n| (1..=4).contains(n))?;
    let grant = match value.get("grant") {
        None | Some(Value::Null) => Value::Null,
        Some(grant) => {
            let key = grant.get("key")?.as_array()?;
            let index = shape::unsigned(key.first()?).filter(|n| *n == 0 || *n == 2)?;
            let version = shape::unsigned(key.get(1)?).filter(|n| (1..=2).contains(n))?;
            if key.len() != 2 || (index == 0 && version != 1) {
                return None;
            }
            let granter = match grant.get("granterKey") {
                None | Some(Value::Null) => true,
                Some(Value::Bool(b)) => *b,
                _ => return None,
            };
            json!({ "key": [index, version], "granterKey": granter })
        }
    };
    let self_grant = match value.get("selfGrant") {
        None | Some(Value::Null) => Value::Null,
        Some(own) => {
            let version = shape::number(own, "version").filter(|n| *n <= u32::MAX as u64)?;
            json!({
                "version": version,
                "workspaceId": text(own, "workspaceId")?,
                "keyVersion": shape::number(own, "keyVersion")?,
                "workspaceKeyVersion": shape::number(own, "workspaceKeyVersion")?,
                "wrappingSalt": text(own, "wrappingSalt")?,
                "wrappingNonce": text(own, "wrappingNonce")?,
                "encryptedKey": text(own, "encryptedKey")?,
            })
        }
    };
    let spec = json!({ "area": area, "served": served, "grant": grant, "selfGrant": {} });
    let (outcome, stored) = run_area(&spec, &self_grant);
    if outcome.get("refused").is_some() {
        return Some(refused());
    }
    let latest = if area == "A3" { 2 } else { 1 };
    if outcome["from"] == "self-grant" {
        let v = self_grant["workspaceKeyVersion"].as_u64().unwrap();
        assert!(v >= latest && v >= served && v <= latest, "a self-grant taken off the latest version");
    }
    if let Some(stored) = stored {
        assert_eq!(outcome["from"], "grant", "a self-grant made from a self-grant");
        assert!(
            stored.workspace_key_version == latest && served == latest,
            "a self-grant of a key not current"
        );
    }
    Some(ok(outcome))
}

/*
 * A pair code (docs/optional-verification.md 3.4): with `rosterDigest`, as
 * pair_code_of works it out over any `rosterDigest`, `groupKey`,
 * `groupKeyVersion`, `userId` and `otherUserId`; else as person `me` (1 to 5)
 * of the roster-call family works it out with person `other` over the
 * family's chain, holding the keys of person `as` (`me` when absent).
 * Invariants: two equal ids are refused; the code is the same with the ids
 * swapped (over the chain: the same code and roster when the other person
 * works it out); a device holding keys other than its own entry's gets no
 * code.
 */
fn pair_code_kind(value: &Value) -> Option<Value> {
    use crate::roster_calls::pair_run_over;
    if value.get("rosterDigest").is_some() {
        let roster_digest = text(value, "rosterDigest")?;
        let group_key = shape::group_key(value.get("groupKey")?)?;
        let version = number(value, "groupKeyVersion")?;
        let (user_id, other_user_id) = (text(value, "userId")?, text(value, "otherUserId")?);
        let code = pair_code_of(&roster_digest, &group_key, version, &user_id, &other_user_id);
        return Some(either(code, |code| {
            assert_ne!(user_id, other_user_id, "a pair code of one member with themselves");
            let swapped = pair_code_of(&roster_digest, &group_key, version, &other_user_id, &user_id);
            assert_eq!(swapped.ok().as_ref(), Some(&code), "a pair code that hangs on the order");
            json!(code)
        }));
    }
    let person = |key: &str| {
        let raw = if key == "as" && value.get("as").is_none() { value.get("me") } else { value.get(key) };
        shape::unsigned(raw?).filter(|n| (1..=5).contains(n))
    };
    let (me, other, holding) = (person("me")?, person("other")?, person("as")?);
    let doc = fixtures::core_roster_calls();
    let outcome = pair_run_over(doc, &json!({ "me": me, "other": other, "as": holding }));
    if outcome["status"] == "refused" {
        return Some(refused());
    }
    assert_ne!(me, other, "a pair code of one member with themselves");
    if holding != me {
        assert_ne!(outcome["status"], "code", "a pair code over keys this device does not hold");
    }
    if outcome["status"] == "code" && holding == me {
        let theirs = pair_run_over(doc, &json!({ "me": other, "other": me, "as": other }));
        assert!(
            theirs["status"] == "code"
                && theirs["rosterVersion"] == outcome["rosterVersion"]
                && theirs["code"] == outcome["code"],
            "two members shown different pair codes"
        );
    }
    Some(ok(outcome))
}

/*
 * Any JSON `record`, sealed as person 2's joins record of the join family
 * through the fixtures-only sealer and read back by an acceptance joining
 * over `served` (`history`, `through`), settings none, no guard: the
 * outcome, which the web must match. Invariants: only a record of this
 * family at version 3 or 4 joins, with a join mark or (at 4) a first-use pin;
 * a first use joins only over the roster and first keys its pin names, at or
 * above its roster, and is never reported checked; a join mark always is.
 */
fn joins_record_kind(value: &Value) -> Option<Value> {
    use crate::join;
    let base = &fixtures::core_join()["joinPreviews"];
    let record = value.get("record")?;
    let served = value.get("served").filter(|served| served.is_object())?;
    let history = text(served, "history").filter(|h| SESSION_HISTORIES.contains(&h.as_str()))?;
    let rosters = base["histories"][&history]["rosters"].as_array()?;
    let through = number(served, "through").filter(|n| (1..=rosters.len() as u64).contains(n))?;
    let step = json!({
        "op": "accept",
        "record": "value",
        "value": record,
        "served": { "history": history, "through": through, "cut": null },
    });
    let run = join::run_session(base, &json!({ "name": "fuzz", "settings": "none", "steps": [step] }));
    let outcome = &run.outcomes[0];
    if outcome["status"] == "refused" {
        return Some(refused());
    }
    if outcome["status"] == "accepted" {
        let version = record["v"].as_f64();
        assert!(
            record.is_object()
                && (version == Some(3.0) || version == Some(4.0))
                && record["groupId"] == crate::groups::GROUP,
            "a joins record of no version or family joined"
        );
        let first = record.get("firstUse").filter(|first| version == Some(4.0) && first.is_object());
        if let Some(first) = first {
            assert!(record.get("joinMark").is_none(), "a record with a join mark and a first use joined");
            assert!(outcome["checked"].is_null(), "a first use reported checked");
            let at = number(first, "rosterVersion").unwrap();
            assert!(outcome["rosterVersion"].as_u64().unwrap() >= at, "a first use joined short of its pin");
            assert_eq!(
                number(first, "keyVersion"),
                Some(session_key_version(&base["histories"][&history], at)),
                "a first use joined under another key than its pin's roster is under"
            );
            let statement =
                base64url_decode(rosters[at as usize - 1]["statement"].as_str().unwrap().into()).unwrap();
            assert!(
                json!(roster_digest(statement)) == first["rosterDigest"]
                    && base["histories"][&history]["firstKeys"]["ed25519PublicKey"]
                        == first["firstEd25519PublicKey"],
                "a first use joined over another history than its pin's"
            );
        } else {
            assert!(!outcome["checked"].is_null(), "a join mark joined unchecked");
        }
    }
    Some(ok(outcome.clone()))
}

/// The shared fixtures' password, tried on every archive.
pub const ARCHIVE_PASSWORD: &str = "correct horse battery";
/// A password past ASCII (a 4-byte character in it), tried after: its UTF-8 bytes key both ciphers.
pub const ARCHIVE_OTHER_PASSWORD: &str = "café 🔑";
/// The most entries an archive verdict previews and downloads, the most a preview may hold, and
/// the largest entry it downloads.
const ARCHIVE_PREVIEWS: usize = 32;
const ARCHIVE_PREVIEW_LIMIT: u64 = 1 << 20;
const ARCHIVE_DOWNLOAD_MAX: u64 = 4 << 20;

/* Bytes as a kept copy, read by range as a phone reads one. */
struct ArchiveBytes(Vec<u8>);

impl LocalSource for ArchiveBytes {
    fn size(&self) -> u64 {
        self.0.len() as u64
    }
    fn read_at(&self, offset: u64, length: u64) -> std::result::Result<Vec<u8>, FetchError> {
        let start = (offset as usize).min(self.0.len());
        let end = start.saturating_add(length as usize).min(self.0.len());
        Ok(self.0[start..end].to_vec())
    }
}

/* A download's sink that keeps nothing: what came, hashed and counted. */
#[derive(Default)]
struct ArchiveSink(std::sync::Mutex<(sha2::Sha256, u64)>);

impl EntrySink for ArchiveSink {
    fn write(&self, chunk: Vec<u8>) -> std::result::Result<(), FetchError> {
        use sha2::Digest;
        let mut held = self.0.lock().unwrap();
        held.0.update(&chunk);
        held.1 += chunk.len() as u64;
        Ok(())
    }
}

fn archive_code<T>(result: std::result::Result<T, ArchiveError>) -> (Option<T>, String) {
    match result {
        Ok(value) => (Some(value), "ok".into()),
        Err(ArchiveError::Refused { code }) => (None, code),
        Err(ArchiveError::Failed { .. }) => (None, "failed".into()),
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::Digest;
    sha2::Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

/// Any bytes as a zip, the way a phone opens one: listed (every field the apps read, and each
/// entry's method and CRC as recorded), each entry previewed (at most 32, each within 1 MiB) and
/// downloaded into a sink that keeps nothing (up to 4 MiB), the content of each named by its
/// SHA-256; then the shared password tried, and the locked entries previewed and downloaded
/// again under it.
/// The web's verdict is the same JSON (apps/web/src/lib/archives/differential.ts), so wrong bytes
/// show as well as wrong refusals. Invariants: no panic; every folder after its parent with a name
/// a path could hold; every entry in a folder that exists; a preview or a download never other
/// than the size the entry declares.
/// HEIF's Exif for the primary image (`cdsc` to the `pitm` item, its extents from `iloc`, bounded),
/// as the TIFF structure the apps carry, before its orientation is set upright, in hex; null when
/// there is none HushOS would carry. The web's verdict is the same JSON. Invariants: no panic; a
/// TIFF within one APP1 segment that starts as TIFF does.
pub fn heif_exif(data: &[u8]) -> Value {
    let tiff = fuzzing::heif_exif(data);
    if let Some(tiff) = &tiff {
        assert!((8..=65_527).contains(&tiff.len()), "an Exif past one APP1 segment, or no TIFF header");
        assert!(tiff.starts_with(b"II*\0") || tiff.starts_with(b"MM\0*"), "not a TIFF structure");
    }
    ok(json!({ "exif": tiff.map(|tiff| tiff.iter().map(|byte| format!("{byte:02x}")).collect::<String>()) }))
}

/// Any bytes as an image whose metadata may name a place (`image_has_location`: EXIF GPS, an XMP
/// place, IPTC location datasets, PNG metadata it can't read, or anything not known to name none). The
/// web's verdict (`hasLocation`, apps/web/src/lib/images/photo-info.ts) is the same JSON. Invariant: no panic.
pub fn image_location(data: &[u8]) -> Value {
    ok(json!({ "location": fuzzing::image_location(data) }))
}

/// Any bytes as a JPEG going into a PDF (`cut_jpeg`): what is kept of it, its colour profile, or why it is
/// refused. The web's verdict (`cutJpeg`, apps/web/src/lib/images-pdf/jpeg.ts) is the same JSON. Invariants:
/// no more than went in and an end marker, and nothing to cut in it the second time.
pub fn jpeg_cut(data: &[u8]) -> Value {
    let hex = |bytes: &[u8]| bytes.iter().map(|byte| format!("{byte:02x}")).collect::<String>();
    let cut = match hushos_core::cut_jpeg(data) {
        Ok(cut) => cut,
        Err(refusal) => return ok(json!({ "refused": refusal.code() })),
    };
    assert!(cut.bytes.len() <= data.len() + 2, "more than went in");
    let again = hushos_core::cut_jpeg(&cut.bytes).expect("what was kept is a JPEG");
    assert_eq!(again.bytes, cut.bytes, "something was left to cut");
    assert_eq!((again.icc, again.orientation), (None, 1), "a profile or EXIF was left in it");
    if let Some(profile) = &cut.icc {
        assert_eq!(profile[..4], (profile.len() as u32).to_be_bytes(), "not as long as it declares");
    }
    ok(json!({
        "jpeg": hex(&cut.bytes), "width": cut.width, "height": cut.height, "components": cut.components,
        "orientation": cut.orientation, "adobe": cut.adobe, "icc": cut.icc.as_deref().map(hex),
    }))
}

/// Any bytes as a photo whose details an edit keeps (`image_edit_exif`), for a result of 40 by 30:
/// the block rebuilt from the listed tags, or none. The web's verdict (`editExif`,
/// apps/web/src/lib/images/details.ts) is the same JSON. Invariants: a block that fits a JPEG's
/// segment, and that holds only what it would keep again (its own rebuilding is itself), so nothing
/// but listed tags ever comes out, whatever went in.
pub fn image_details(data: &[u8]) -> Value {
    let kept = fuzzing::image_details(data, 40, 30);
    if let Some(tiff) = &kept {
        assert!(tiff.len() <= 65_527, "a block past one APP1 segment");
        let mut jpeg = vec![0xFF, 0xD8, 0xFF, 0xE1];
        jpeg.extend_from_slice(&((tiff.len() + 8) as u16).to_be_bytes());
        jpeg.extend_from_slice(b"Exif\0\0");
        jpeg.extend_from_slice(tiff);
        assert_eq!(fuzzing::image_details(&jpeg, 40, 30).as_ref(), Some(tiff), "more than it would keep");
    }
    ok(json!({
        "exif": kept.map(|tiff| tiff.iter().map(|byte| format!("{byte:02x}")).collect::<String>()),
        "info": photo_info(data),
    }))
}

/// Any bytes as a video from a phone, as its record says of it (`photo_read`). Invariants: a value can hold
/// all it says, no length is 0, it is never said to have no place, and only so much of the file is read.
pub fn video_info(data: &[u8]) -> Value {
    use hushos_core::{FetchError, LocalSource, PhotoContext, PhotoSpot, PhotoTaken, RunControl};
    use std::sync::atomic::{AtomicU64, Ordering};
    struct Bytes(Vec<u8>, AtomicU64);
    impl LocalSource for Bytes {
        fn size(&self) -> u64 {
            self.0.len() as u64
        }
        fn read_at(&self, offset: u64, length: u64) -> Result<Vec<u8>, FetchError> {
            self.1.fetch_add(length, Ordering::Relaxed);
            Ok(self.0[offset as usize..(offset + length) as usize].to_vec())
        }
    }
    let source = std::sync::Arc::new(Bytes(data.to_vec(), AtomicU64::new(0)));
    let said = hushos_core::photo_read("a.mov".into(), None, source.clone(), RunControl::new(30_000, None))
        .expect("memory never fails");
    assert!(source.1.load(Ordering::Relaxed) <= 8 * 1024 * 1024, "too much was read");
    assert_ne!(said.length_ms, Some(0));
    assert_ne!(said.place, PhotoSpot::None, "a video may name a place where it isn't looked for");
    assert_ne!(said.taken, PhotoTaken::None);
    let ctx = PhotoContext {
        workspace_id: "00000000-0000-4000-8000-000000000001".into(),
        object_id: "00000000-0000-4000-8000-000000000002".into(),
    };
    let value = hushos_core::photo_seal(said.clone(), vec![7; 32], ctx.clone(), None)
        .expect("a value holds what a video says");
    match hushos_core::photo_open(value, vec![7; 32], ctx, None).expect("it opens") {
        hushos_core::OpenedPhoto::Open { details, .. } => assert_eq!(details, said),
        other => panic!("{other:?}"),
    }
    ok(json!({ "length": said.length_ms, "said": format!("{:?} {:?}", said.taken, said.place) }))
}

/* What Info says of the same bytes: texts of one line that can't turn what follows them, and a place only on the earth. */
fn photo_info(data: &[u8]) -> Value {
    let info = fuzzing::photo_info(data);
    let texts = [
        &info.camera,
        &info.lens,
        &info.exposure,
        &info.software,
        &info.author,
        &info.copyright,
        &info.caption,
        &info.taken,
        &info.taken_offset,
    ];
    for text in texts.into_iter().flatten() {
        assert!(!text.is_empty() && text.trim() == text.as_str(), "an empty or padded text: {text:?}");
        assert!(
            !text.chars().any(|c| c.is_control()
                || matches!(c, '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}' | '\u{200E}' | '\u{200F}')),
            "a text that can turn what follows it: {text:?}"
        );
    }
    let point = |latitude_e6, longitude_e6| {
        assert!(hushos_core::photo_map_address(latitude_e6, longitude_e6).is_some(), "a place off the earth");
        json!({ "latitudeE6": latitude_e6, "longitudeE6": longitude_e6 })
    };
    let place = match info.place {
        hushos_core::PhotoPlace::None => Value::Null,
        hushos_core::PhotoPlace::Unread => json!("unread"),
        hushos_core::PhotoPlace::At { latitude_e6, longitude_e6 } => point(latitude_e6, longitude_e6),
    };
    let destination = info.destination.map(|to| point(to.latitude_e6, to.longitude_e6));
    json!({
        "taken": info.taken, "takenOffset": info.taken_offset, "camera": info.camera, "lens": info.lens,
        "exposure": info.exposure, "width": info.width, "height": info.height, "software": info.software,
        "author": info.author, "copyright": info.copyright, "caption": info.caption, "place": place,
        "destination": destination, "offMap": info.off_map,
    })
}

pub fn archive(data: &[u8]) -> Value {
    listed_archive(data, false)
}

/// Any bytes as a tar or tar.gz, the way a phone opens one (docs/file-tools-design.md, (g)):
/// the archive verdict without what a tar does not have (a recorded method and CRC, a password).
/// The web's verdict is TarArchive's, by the same runner (differential.ts --target tar).
pub fn tar(data: &[u8]) -> Value {
    listed_archive(data, true)
}

fn listed_archive(data: &[u8], tar: bool) -> Value {
    let control = || RunControl::new(60_000, None);
    let source = std::sync::Arc::new(ArchiveBytes(data.to_vec()));
    let opened = if tar {
        ZipArchiveSession::open_local_tar(source, control())
    } else {
        ZipArchiveSession::open_local(source, control())
    };
    let session = match opened {
        Ok(session) => session,
        Err(error) => return ok(json!({ "listing": archive_code::<()>(Err(error)).1 })),
    };
    let records: std::collections::HashMap<u32, (u16, u32)> = if tar {
        Default::default()
    } else {
        fuzzing::zip_records(data)
            .expect("a zip the session lists, listed again")
            .into_iter()
            .map(|(index, method, crc)| (index, (method, crc)))
            .collect()
    };
    let entries = session.entries();
    let folders = session.take_folders();
    assert_eq!(folders.parents.len() % 4, 0, "parents are u32s");
    let parents: Vec<u32> =
        folders.parents.chunks(4).map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]])).collect();
    assert_eq!(parents.first(), Some(&0), "the top is folder 0");
    let names: Vec<&str> = folders.names.split_terminator('/').collect();
    assert_eq!(names.len() + 1, parents.len(), "a name for every folder");
    assert!(folders.names.is_empty() || folders.names.ends_with('/'));
    for (k, name) in names.iter().enumerate() {
        assert!((parents[k + 1] as usize) < k + 1, "folder {} before its parent", k + 1);
        assert!(!name.is_empty() && *name != "." && !name.contains('\\'), "folder name {name:?}");
    }
    // Where each entry is listed, as names from the top.
    let at = |folder: u32| {
        let mut parts = Vec::new();
        let mut node = folder as usize;
        while node != 0 {
            parts.push(names[node - 1]);
            node = parents[node] as usize;
        }
        parts.reverse();
        parts.join("/")
    };
    let preview = |index: u32, size: u64| {
        let (bytes, code) = archive_code(session.preview(index, ARCHIVE_PREVIEW_LIMIT, control()));
        match bytes {
            Some(bytes) => {
                assert_eq!(bytes.len() as u64, size, "a preview is its declared size");
                json!({ "code": code, "sha256": sha256_hex(&bytes) })
            }
            None => json!({ "code": code }),
        }
    };
    let download = |index: u32, size: u64| {
        use sha2::Digest;
        let sink = std::sync::Arc::new(ArchiveSink::default());
        let (_, code) = archive_code(session.download(index, sink.clone(), control()));
        let (hash, count) = std::mem::take(&mut *sink.0.lock().unwrap());
        if code == "ok" {
            assert_eq!(count, size, "a download is its declared size");
            let digest: String = hash.finalize().iter().map(|b| format!("{b:02x}")).collect();
            json!({ "code": code, "sha256": digest })
        } else {
            assert!(count <= size, "a download never past its declared size");
            json!({ "code": code })
        }
    };
    let listed: Vec<Value> = entries
        .iter()
        .enumerate()
        .map(|(n, entry)| {
            assert!((entry.folder as usize) < parents.len(), "entry in a folder that exists");
            let mut out = json!({
                "index": entry.index, "path": entry.path, "at": at(entry.folder), "name": entry.name,
                "directory": entry.directory, "hidden": entry.hidden, "lock": entry.lock, "support": entry.support,
                "size": entry.size, "packed": entry.packed, "stored": entry.stored,
                "link": entry.link, "nested": entry.nested, "dos": entry.dos, "mtime": entry.mtime_millis,
                "saveName": entry.save_name,
            });
            if !tar {
                let (method, crc) = records[&entry.index];
                out["method"] = json!(method);
                out["crc"] = json!(crc);
            }
            if n < ARCHIVE_PREVIEWS && !entry.directory {
                out["preview"] = preview(entry.index, entry.size);
                if entry.size <= ARCHIVE_DOWNLOAD_MAX {
                    out["download"] = download(entry.index, entry.size);
                }
            }
            out
        })
        .collect();
    if tar {
        return ok(json!({ "listing": "ok", "hidden": session.hidden(), "entries": listed }));
    }
    let (unlocked, code) = archive_code(session.unlock(ARCHIVE_PASSWORD.into(), None, control()));
    let mut after = Vec::new();
    // Each locked entry previewed, then downloaded (to 4 MiB), under the password: where a
    // password only its verifier passed is let go of, and asked for again.
    if unlocked == Some(true) {
        for entry in entries.iter().take(ARCHIVE_PREVIEWS) {
            if entry.lock != "none" && !entry.directory {
                let mut out = json!({ "preview": preview(entry.index, entry.size) });
                if entry.size <= ARCHIVE_DOWNLOAD_MAX {
                    out["download"] = download(entry.index, entry.size);
                }
                after.push(out);
            }
        }
    }
    // Then the password past ASCII, and each locked entry previewed under it.
    let (other, other_code) = archive_code(session.unlock(ARCHIVE_OTHER_PASSWORD.into(), None, control()));
    let mut under_other = Vec::new();
    if other == Some(true) {
        for entry in entries.iter().take(ARCHIVE_PREVIEWS) {
            if entry.lock != "none" && !entry.directory {
                under_other.push(preview(entry.index, entry.size));
            }
        }
    }
    ok(json!({
        "listing": "ok",
        "hidden": session.hidden(),
        "entries": listed,
        "unlock": if code == "ok" { json!(unlocked) } else { json!(code) },
        "unlocked": after,
        "unlockOther": if other_code == "ok" { json!(other) } else { json!(other_code) },
        "unlockedOther": under_other,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    /* Every shared kept-key case through the target and its invariants, its verdicts as stated by hand. */
    #[test]
    fn the_kept_verdict_holds_to_every_case() {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../fixtures/kept-cases.json");
        let fixture: Value = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
        for case in fixture["cases"].as_array().unwrap() {
            let verdict = kept(case).expect("a case is the target's shape");
            if case["expected"].is_null() {
                assert_eq!(verdict, refused(), "{}", case["name"]);
                continue;
            }
            for wanted in case["expected"].as_array().unwrap() {
                let got = verdict["out"].as_array().unwrap().iter().find(|got| got["id"] == wanted["id"]);
                assert_eq!(got.unwrap()["do"], wanted["do"], "{}", case["name"]);
            }
        }
    }

    /* Every shared case of a sent file's box through its target, its answer as stated by hand. */
    #[test]
    fn the_verdict_on_boxes_holds_to_every_case() {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../fixtures/sent-box-cases.json");
        let fixture: Value = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
        let bytes = |value: &Value| base64url_decode(value.as_str().unwrap().into()).unwrap();
        let hex = |value: &Value| {
            value.as_str().map(|_| bytes(value).iter().map(|byte| format!("{byte:02x}")).collect::<String>())
        };
        let asked = |suite: &Value, plain: &Value| {
            sent_box(&[&[suite.as_u64().unwrap() as u8, 1], &bytes(plain)[..]].concat())
        };
        for case in fixture["boxes"].as_array().unwrap() {
            let expected = json!({
                "suite": case["suite"], "key": hex(&case["contentKey"]), "size": case["plaintextSize"],
                "thumbnail": case["thumbnailBytes"], "hash": hex(&case["thumbnailHash"]), "root": hex(&case["root"]),
                "details": case["details"],
            });
            assert_eq!(asked(&case["suite"], &case["plain"]), ok(expected), "{}", case["name"]);
        }
        for case in fixture["read"].as_array().unwrap() {
            let expected = if case["outcome"] == "later" { ok("later".into()) } else { refused() };
            assert_eq!(asked(&case["served"], &case["plain"]), expected, "{}", case["name"]);
        }
    }

    /* Every shared case of a cut into pieces through its target, its answers as stated by hand. */
    #[test]
    fn the_verdict_on_pieces_holds_to_every_case() {
        let path =
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../fixtures/stored-pieces-cases.json");
        let fixture: Value = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
        for case in fixture["cases"].as_array().unwrap() {
            let mut asked = case.clone();
            let expected = match case["asks"].as_array() {
                Some(asks) => ok(asks.iter().map(|ask| ask["is"].clone()).collect()),
                None => {
                    asked["asks"] = json!([]);
                    refused()
                }
            };
            assert_eq!(stored_pieces(&asked), Some(expected), "{}", case["name"]);
        }
    }

    /* Every shared case of what is signed in version 2 around a key change through its target, its answer as stated by hand. */
    #[test]
    fn the_verdicts_on_version_2_hold_to_every_case() {
        let judge = |op: &str, case: &Value, more: Value| {
            let mut document = case.clone();
            document["op"] = json!(op);
            document.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
            signed_v2(&document).unwrap_or_else(|| panic!("{} is not the target's shape", case["name"]))
        };
        let (history, files) = (fixtures::history(), fixtures::files_v4());
        let each = |of: &'static Value, list: &str| of[list].as_array().unwrap().iter();
        for case in each(history, "listsV2") {
            assert_eq!(judge("list", case, json!({})), ok(case["expected"].clone()), "{}", case["name"]);
        }
        for case in each(history, "listSignatures") {
            let is = if case["is"].is_null() { Value::Null } else { json!([case["is"], case["signature"]]) };
            assert_eq!(judge("stored", case, json!({ "keyVersion": 4 })), ok(is), "{}", case["name"]);
        }
        for case in each(history, "versions") {
            let is = if case["refused"] == true { refused() } else { ok(case["listed"].clone()) };
            assert_eq!(judge("line", case, json!({})), is, "{}", case["name"]);
        }
        for case in each(files, "mixed") {
            assert_eq!(judge("mixed", case, json!({})), ok(case["expected"].clone()), "{}", case["name"]);
        }
        let rows = fixtures::version_two();
        let mut judged = 0;
        for case in each(rows, "rows").filter(|case| !case["id"].is_null()) {
            let person = &rows["people"][case["by"].as_str().unwrap_or("nobody")];
            let served = person["served"].as_str().map(|name| &rows["identities"][name]["mlDsaPublicKey"]);
            let links = person["links"].as_array().map(|links| {
                links.iter().map(|link| &rows["links"][link.as_str().unwrap()]).collect::<Vec<_>>()
            });
            let known = links.map(|links| {
                json!({
                    "userId": person["userId"], "pin": person["pin"], "mlDsaPublicKey": served, "links": links,
                })
            });
            let document = json!({
                "op": "row", "signed": case["record"], "signer": case["signer"], "signature": case["signature"],
                "answer": case["half"], "person": known, "seen": case["seen"] == true,
                "contentRoot": case["contentRoot"],
            });
            assert_eq!(signed_v2(&document), Some(ok(case["expected"].clone())), "{}", case["name"]);
            judged += 1;
        }
        assert!(judged > 20, "the rows of version 2 are read");
    }

    /* Every shared case of an entry and a pin around an upgrade through its kind, its verdict as stated by hand. */
    #[test]
    fn the_entry_upgrade_verdict_holds_to_every_case() {
        let read = |name: &str| -> Value {
            let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../fixtures").join(name);
            serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap()
        };
        let mut world = read("web-identity-v3.json");
        for (name, keys) in world["identities"].clone().as_object().unwrap() {
            let bytes = |key: &str| base64url_decode(keys[key].as_str().unwrap().into()).unwrap();
            let hash = |key: &str| key_digest(bytes(key));
            world["entries"][name] = json!({
                "userId": world["userId"].as_str().unwrap().to_lowercase(),
                "keyVersion": keys["keyVersion"],
                "encryptionPublicKey": keys["encryptionPublicKey"],
                "signingPublicKey": keys["signingPublicKey"],
                "mlDsaPublicKeyDigest": digest_base64url(hash("mlDsaPublicKey")).unwrap(),
                "kemPublicKeyDigest": digest_base64url(hash("kemPublicKey")).unwrap(),
            });
            world["pins"][name] = json!({
                "encryptionPublicKey": keys["encryptionPublicKey"],
                "signingPublicKey": keys["signingPublicKey"],
                "mlDsaPublicKeyHash": hash("mlDsaPublicKey"),
                "kemPublicKeyHash": hash("kemPublicKey"),
            });
        }
        let replaced = json!({
            "kemPublicKey": world["identities"]["second"]["kemPublicKey"],
            "keysSignature": world["identities"]["second"]["keysSignature"],
        });
        for case in read("entry-upgrade-cases.json")["cases"].as_array().unwrap() {
            let of = |part: &str, name: &Value| world[part][name.as_str().unwrap()].clone();
            let links: Vec<_> =
                case["links"].as_array().unwrap().iter().map(|name| of("links", name)).collect();
            let mut input = json!({
                "kind": "entry_upgrade",
                "entry": of("entries", &case["entry"]),
                "pin": of("pins", &case["pin"]),
                "links": links,
            });
            for link in input["links"].as_array_mut().unwrap() {
                if link["kind"] == "upgrade" {
                    link["replaced"] = replaced.clone();
                }
            }
            for (path, to) in case["set"].as_object().into_iter().flatten() {
                let (parent, key) = path.rsplit_once('/').unwrap();
                let parent = input.pointer_mut(parent).unwrap().as_object_mut().unwrap();
                match to.as_str().and_then(|to| to.strip_prefix('=')) {
                    Some(from) => parent.insert(key.into(), world.pointer(from).unwrap().clone()),
                    None if to.is_null() => parent.remove(key),
                    None => parent.insert(key.into(), to.clone()),
                };
            }
            let verdict = pins(&input).expect("a case is the kind's shape");
            let wanted = &case["expected"];
            let got = &verdict["out"];
            let as_stated =
                json!({ "from": !got["from"].is_null(), "before": got["before"], "after": got["after"] });
            let holds = if wanted.is_null() { verdict == refused() } else { as_stated == *wanted };
            assert!(holds, "{}: {verdict}", case["name"]);
        }
    }

    /* Every shared case of a file's past keys through its target and the invariants, its answer as stated by hand. */
    #[test]
    fn the_past_key_verdicts_hold_to_every_case() {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../fixtures/past-cases.json");
        let fixture: Value = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
        for section in ["rings", "judged", "versions"] {
            for case in fixture[section].as_array().unwrap() {
                let target = if section == "rings" { ring } else { past };
                let stated = &case["expected"];
                let wanted = if stated["refused"] == true { refused() } else { ok(stated.clone()) };
                assert_eq!(target(case), Some(wanted), "{}", case["name"]);
            }
        }
    }

    /* Every shared case of a look through the target and its invariants, its verdicts as stated by hand. */
    #[test]
    fn the_look_verdict_holds_to_every_case() {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../fixtures/look-cases.json");
        let fixture: Value = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
        for case in fixture["cases"].as_array().unwrap() {
            let verdict = look(case).expect("a case is the target's shape");
            assert_eq!(verdict["out"]["looks"], case["expected"], "{}", case["name"]);
        }
    }

    /* Every row of the editor's location table through the location verdict. */
    #[test]
    fn the_location_verdict_holds_to_the_table() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../e2e/fixtures/images/edit");
        let table: Value = serde_json::from_slice(&std::fs::read(root.join("edit.json")).unwrap()).unwrap();
        for row in table["locations"].as_array().unwrap() {
            let name = row["file"].as_str().unwrap();
            let verdict = image_location(&std::fs::read(root.join(name)).unwrap());
            assert_eq!(verdict["out"]["location"], row["location"], "{name}");
        }
    }

    /* The photos an edit keeps the details of, through the details verdict and its invariants. */
    #[test]
    fn the_details_verdict_holds_to_every_photo() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../e2e/fixtures/images/edit");
        let table: Value =
            serde_json::from_slice(&std::fs::read(root.join("details/details.json")).unwrap()).unwrap();
        for row in table["files"].as_array().unwrap() {
            let name = row["file"].as_str().unwrap();
            let verdict = image_details(&std::fs::read(root.join(name)).unwrap());
            assert_eq!(verdict["out"]["exif"].is_null(), row["exif"].is_null(), "{name}");
        }
    }

    /* The fixture's own phrase, one with two words swapped, another account's, and what only the phones forgive. */
    #[test]
    fn the_phrase_verdict_opens_the_fixtures_account_and_no_other() {
        let fixture = &fixtures::core()["recovery"];
        let phrase = fixture["phrase"].as_str().unwrap();
        let opens = json!({ "ok": true, "out": { "accountKey": fixture["accountKey"] } });
        assert_eq!(recovery_phrase(phrase.as_bytes()), opens);
        assert_eq!(recovery_phrase(phrase.to_uppercase().replace(' ', "\n ").as_bytes()), opens);
        let words: Vec<_> = phrase.split(' ').collect();
        assert_eq!(recovery_phrase(words[1..].join(" ").as_bytes()), refused());
        let other = fixtures::core()["signup"]["phrase"].as_str().unwrap();
        assert_eq!(recovery_phrase(other.as_bytes()), ok(json!({ "accountKey": null })));
        // The web refuses commas: nothing to compare, and the invariants above still ran.
        assert_eq!(recovery_phrase(words.join(",").as_bytes()), skip());
    }

    /* Every JPEG of One PDF's table through the cutter's verdict and its invariants. */
    #[test]
    fn the_cut_verdict_holds_to_the_table() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../e2e/fixtures/images");
        let table: Value =
            serde_json::from_slice(&std::fs::read(root.join("expected.json")).unwrap()).unwrap();
        for row in table["cut"].as_array().unwrap() {
            let name = row["file"].as_str().unwrap();
            let verdict = jpeg_cut(&std::fs::read(root.join(name)).unwrap());
            let refused = verdict["out"]["refused"].as_str().unwrap_or("ok");
            assert_eq!(refused, row["outcome"], "{name}");
            assert_eq!(verdict["out"]["icc"].is_null(), row["icc"].is_null(), "{name}");
        }
    }

    /* A video as an iPhone writes it: what the target asserts is asserted of one that says everything. */
    #[test]
    fn the_video_verdict_reads_the_fixtures_header() {
        let path =
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../e2e/fixtures/media/clip.mov");
        let verdict = video_info(&std::fs::read(path).unwrap());
        assert_eq!(verdict["out"]["length"], 2000);
        assert!(verdict["out"]["said"].as_str().unwrap().contains("51507400"), "{verdict}");
    }

    /* The phone photo's HEIC through the HEIF verdict: its Exif, the TIFF the core reads from it. */
    #[test]
    fn the_heif_verdict_reads_the_fixtures_exif() {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../../e2e/fixtures/images/convert/quadrants.heic");
        let verdict = heif_exif(&std::fs::read(path).unwrap());
        let exif = verdict["out"]["exif"].as_str().expect("the fixture's Exif");
        assert!(exif.starts_with("4d4d002a") || exif.starts_with("49492a00"), "{exif}");
        // Not a HEIF: nothing.
        assert_eq!(heif_exif(b"not a heif")["out"]["exif"], Value::Null);
    }

    /* Every archive fixture through the archive verdict: none panics, and what it says matches the table. */
    #[test]
    fn the_archive_verdict_holds_to_every_fixture() {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../e2e/fixtures/archives");
        let table: Value =
            serde_json::from_str(&std::fs::read_to_string(dir.join("expected.json")).unwrap()).unwrap();
        let mut seen = 0;
        for (name, expected) in table["fixtures"].as_object().unwrap() {
            if expected["generated"].as_bool().unwrap_or(false) {
                continue;
            }
            let verdict = archive(&std::fs::read(dir.join(name)).unwrap());
            let out = &verdict["out"];
            // Every preview that opened names its content.
            for entry in out["entries"].as_array().into_iter().flatten() {
                if entry["preview"]["code"] == "ok" {
                    assert_eq!(entry["preview"]["sha256"].as_str().map(str::len), Some(64), "{name}");
                }
            }
            assert_eq!(out["listing"], expected["listing"], "{name}: listing");
            if let Some(unlock) = expected.get("unlock") {
                assert_eq!(out["unlock"], unlock["right"], "{name}: unlock");
            }
            seen += 1;
        }
        assert!(seen > 30, "only {seen} fixtures");
    }

    /* Every tar fixture through the tar verdict: none panics, each refusal is the table's, and
    every file listed downloads to the bytes make-tar.ts wrote. */
    #[test]
    fn the_tar_verdict_holds_to_every_fixture() {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../e2e/fixtures/archives/tar");
        let table: Value =
            serde_json::from_str(&std::fs::read_to_string(dir.join("tar.json")).unwrap()).unwrap();
        let mut files = 0;
        for (name, expected) in table["fixtures"].as_object().unwrap() {
            let verdict = tar(&std::fs::read(dir.join(name)).unwrap());
            let out = &verdict["out"];
            let Some(list) = expected["list"].as_array() else {
                assert_eq!(out["listing"], expected["list"]["refused"], "{name}: listing");
                continue;
            };
            assert_eq!(out["listing"], "ok", "{name}: listing");
            assert!(out.get("unlock").is_none(), "{name}: a tar has no password");
            let entries = out["entries"].as_array().unwrap();
            for wanted in list.iter().filter(|wanted| wanted["sha256"].is_string()) {
                let entry =
                    entries.iter().find(|entry| entry["path"] == wanted["path"]).unwrap_or_else(|| {
                        panic!("{name}: {} not listed", wanted["path"]);
                    });
                assert_eq!(entry["size"], wanted["size"], "{name}: {} size", wanted["path"]);
                assert_eq!(entry["download"]["sha256"], wanted["sha256"], "{name}: {} bytes", wanted["path"]);
                files += 1;
            }
        }
        assert!(files > 20, "only {files} files");
    }

    /* The session oracle over the join histories: statements decide, never their signatures. */
    #[test]
    fn a_mark_is_held_by_its_statements_and_the_successions_below_it() {
        let base = &fixtures::core_join()["joinPreviews"];
        let chain =
            |history: &str, through: u64| json!({ "history": history, "through": through, "cut": null });
        // removalFork re-signs removal's first three rosters (ML-DSA signs at random): the same chain through 3.
        assert!(session_holds_mark(base, &chain("removalFork", 4), &chain("removal", 3), 3));
        // succOther has succ's rosters through 3 but another succession below 3: not that chain.
        assert!(!session_holds_mark(base, &chain("succOther", 3), &chain("succ", 3), 3));
        // Made-up first keys, and a chain short of the mark, never hold it.
        assert!(!session_holds_mark(base, &chain("madeUp", 3), &chain("main", 2), 2));
        assert!(!session_holds_mark(base, &chain("main", 1), &chain("main", 2), 2));
        assert!(session_holds_mark(base, &chain("main", 5), &chain("main", 2), 2));
    }

    /* A mark holds every group key its roster is under; a later one is allowed. */
    #[test]
    fn a_mark_is_held_only_with_every_group_key_its_roster_is_under() {
        // A copy of a history with its successions taken out: the same rosters under fewer keys.
        let mut base = fixtures::core_join()["joinPreviews"].clone();
        for (bare, of) in [("removalBare", "removal"), ("succBare", "succ")] {
            let mut copy = base["histories"][of].clone();
            copy["successions"] = json!([]);
            base["histories"][bare] = copy;
        }
        let chain =
            |history: &str, through: u64| json!({ "history": history, "through": through, "cut": null });
        let holds = |served: Value, from: Value, version| session_holds_mark(&base, &served, &from, version);
        // removal's succession is tied at roster 5 (the roster that drops p3), so its pin at 5 is
        // under key 2: a chain without that succession does not hold it.
        assert!(!holds(chain("removalBare", 5), chain("removal", 5), 5));
        // The reverse: a mark under key 1 at 5, and a chain that adds the succession after it.
        assert!(holds(chain("removal", 5), chain("removalBare", 5), 5));
        // succ's succession is tied at roster 2: the same at a mark there.
        assert!(!holds(chain("succBare", 3), chain("succ", 2), 2));
        assert!(holds(chain("succ", 3), chain("succBare", 2), 2));
        // Below the roster a succession is tied at, it is not the mark's to hold.
        assert!(holds(chain("removalBare", 5), chain("removal", 4), 4));
    }

    /*
     * A sync with no settings pin and no guard handed is accepted only on the session's floor: after a
     * wipe or a relaunch drops it, an acceptance with nothing committed since is refused by the
     * oracle, and one after a guarded sync committed again is not. Hand-built outcomes, as a core
     * that accepted with no mark would return them.
     */
    #[test]
    fn a_sync_with_no_mark_fails_the_session_oracle() {
        use std::panic::{catch_unwind, AssertUnwindSafe};
        let base = &fixtures::core_join()["joinPreviews"];
        let chain = |through: u64| json!({ "history": "removal", "through": through, "cut": null });
        let guard =
            |roster: u64, key: u64| json!({ "rosterVersion": roster, "keyVersion": key, "areas": {} });
        let run = |reset: &str, guarded: bool| {
            let mut steps = vec![
                json!({ "op": "first-use", "served": chain(3) }),
                json!({ "op": "accept", "matched": 0, "served": chain(3) }),
                json!({ "op": reset }),
            ];
            let mut outcomes = vec![
                json!({ "status": "first-use", "rosterVersion": 3 }),
                json!({ "status": "accepted", "rosterVersion": 3, "guard": guard(3, 1) }),
                match reset {
                    "forget" => json!({ "status": "forgotten", "guard": null, "unreadable": false }),
                    _ => json!({ "status": "relaunched" }),
                },
            ];
            if guarded {
                steps.push(json!({ "op": "sync", "served": chain(3), "guard": "held" }));
                outcomes.push(json!({ "status": "accepted", "rosterVersion": 3, "guard": null }));
            }
            steps.push(json!({ "op": "sync", "served": chain(5) }));
            outcomes.push(json!({ "status": "accepted", "rosterVersion": 5, "guard": guard(5, 2) }));
            catch_unwind(AssertUnwindSafe(|| session_rules(base, "none", &steps, &outcomes)))
                .map_err(|panic| panic.downcast_ref::<String>().cloned().unwrap_or_default())
        };
        for reset in ["forget", "relaunch"] {
            assert_eq!(
                run(reset, false),
                Err("step 3: a family accepted with no mark".to_string()),
                "an unguarded sync after a {reset} with nothing committed since"
            );
            assert_eq!(
                run(reset, true),
                Ok(()),
                "an unguarded sync on the floor a guarded {reset} sync committed"
            );
        }
    }
}
