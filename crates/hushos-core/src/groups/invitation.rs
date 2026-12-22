//! The invitation statement (docs/groups-design.md 3.2, "The invitation
//! statement"; docs/optional-verification.md 3.6), the twin of
//! `packages/crypto/src/groups/invitation.ts`: what the inviter's device signs
//! when Invite someone is sent, so the roles it asked for are applied when any
//! manager lets the person in, with no second question.
//!
//! `["hushos/group/invite",1,groupId,invitationId,emailDigest,roles,inviterUserId,inviterKeyVersion,expiresAt]`
//!
//! - `invitationId` is chosen by the inviter's device and sent as the
//!   invitation's id (route 11);
//! - `emailDigest` is SHA-256 of the address trimmed and lowercased, base64url;
//! - `roles` strictly ascending, each a role some group can have;
//! - signed with the inviter's hybrid identity signature (Ed25519 and
//!   ML-DSA-65, context `hushos/identity/v1`, or ML-DSA-87 under
//!   `hushos/identity/v3` once they are on identity version 3);
//! - `expiresAt` is when the invitation expires, whole seconds since the
//!   epoch: the server makes the invitation expire then and refuses another,
//!   and an admitting device applies nothing from a statement past it, so an
//!   earlier invitation's statement cannot be served again later.
//!
//! An admission applies the roles only when the admitting device verifies the
//! statement on the member list it committed ([`group_invited_roles_on`]):
//! the server's word on an invitation's roles stays only its word.

use crate::account::identity::{IdentityKeys, SuccessionSigner};
use crate::account::identity_v3::{upgrade_verify, UpgradeLink};
use crate::groups::groups::{GroupKind, GroupRole, Roster, RosterMember};
use crate::primitives::bytes::{decode, encode};
use crate::primitives::canonical::{
    ascending, digest_of, encode_statement, integer, number, parse_statement, require_canonical, text, uuid,
};
use crate::primitives::error::{input, CoreResult};
use crate::primitives::identity_signatures::{decode_ml_dsa_public_key, sign_identity, verify_identity};
use crate::primitives::signatures::{digest, HybridPublicKey};
use serde_json::json;

const INVITE_DOMAIN: &str = "hushos/group/invite";

/// One invitation as its statement names it.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct GroupInvitation {
    pub group_id: String,
    pub invitation_id: String,
    /// SHA-256 of the address trimmed and lowercased, base64url ([`group_invitation_email_digest`]).
    pub email_digest: String,
    /// Sorted, without repeats.
    pub roles: Vec<GroupRole>,
    pub inviter_user_id: String,
    pub inviter_key_version: u64,
    /// When the invitation expires, whole seconds since the epoch.
    pub expires_at: u64,
}

/// A signed invitation as route 11 takes it and route 16 serves it: base64url.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct SignedInvitation {
    pub statement: String,
    pub signature: String,
}

/// The invitation a waiting person accepted, as route 16 serves it with them,
/// for Let them in ([`crate::AreaLedger::admit_body`],
/// [`crate::AreaLedger::invited_roles`]): its id, the inviter's signed
/// statement, the inviter's served ML-DSA key (route 6), and the address the
/// page shows for the person.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct AdmitInvitation {
    pub invitation_id: String,
    pub statement: String,
    pub signature: String,
    pub inviter_ml_dsa_public_key: String,
    pub email: String,
    /// The admitting device's clock, whole seconds since the epoch: a statement past its expiry gives nothing.
    pub now: u64,
}

/// SHA-256 of the address as the server keys invitations (trimmed, lowercase), base64url.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn group_invitation_email_digest(email: String) -> String {
    digest(email.trim().to_lowercase().as_bytes())
}

fn role_word(role: GroupRole) -> &'static str {
    role.as_str()
}

fn invitation_bytes(invitation: &GroupInvitation) -> CoreResult<Vec<u8>> {
    let roles: Vec<&str> = invitation.roles.iter().map(|role| role_word(*role)).collect();
    ascending(&roles, "invitation roles")?;
    encode_statement(&[
        json!(INVITE_DOMAIN),
        json!(1),
        json!(uuid(&invitation.group_id, "group id")?),
        json!(uuid(&invitation.invitation_id, "invitation id")?),
        json!(digest_of(&invitation.email_digest, "email digest")?),
        json!(roles),
        json!(uuid(&invitation.inviter_user_id, "user id")?),
        json!(integer(invitation.inviter_key_version, "key version")?),
        json!(integer(invitation.expires_at, "invitation expiry")?),
    ])
}

/// `["hushos/group/invite",1,groupId,invitationId,emailDigest,roles,inviterUserId,inviterKeyVersion,expiresAt]`.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn group_invitation_statement(invitation: GroupInvitation) -> CoreResult<Vec<u8>> {
    invitation_bytes(&invitation)
}

/// The invitation a statement's bytes hold, refused unless the bytes are its canonical encoding.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn group_invitation_parse(statement: Vec<u8>) -> CoreResult<GroupInvitation> {
    parse_invitation(&statement)
}

pub(crate) fn parse_invitation(statement: &[u8]) -> CoreResult<GroupInvitation> {
    let parts = parse_statement(statement, "invitation")?;
    if parts.len() != 9 || parts[0] != json!(INVITE_DOMAIN) || parts[1] != json!(1) {
        return Err(input("Invalid invitation."));
    }
    let roles = parts[5]
        .as_array()
        .ok_or_else(|| input("Invalid invitation roles."))?
        .iter()
        .map(|role| GroupRole::parse(text(role, "invitation role")?, GroupKind::Org))
        .collect::<CoreResult<Vec<GroupRole>>>()
        .map_err(|_| input("Invalid invitation role."))?;
    let invitation = GroupInvitation {
        group_id: text(&parts[2], "group id")?.into(),
        invitation_id: text(&parts[3], "invitation id")?.into(),
        email_digest: text(&parts[4], "email digest")?.into(),
        roles,
        inviter_user_id: text(&parts[6], "user id")?.into(),
        inviter_key_version: number(&parts[7], "key version")?,
        expires_at: number(&parts[8], "invitation expiry")?,
    };
    require_canonical(statement, &invitation_bytes(&invitation)?, "invitation")?;
    Ok(invitation)
}

/// The statement for `invitation` with `signer`'s hybrid identity signature over it.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn group_invitation_sign(
    invitation: GroupInvitation,
    signer: IdentityKeys,
) -> CoreResult<SignedInvitation> {
    sign_invitation(&invitation, &signer)
}

pub(crate) fn sign_invitation(
    invitation: &GroupInvitation,
    signer: &IdentityKeys,
) -> CoreResult<SignedInvitation> {
    let statement = invitation_bytes(invitation)?;
    let signature = sign_identity(signer, &statement)?;
    Ok(SignedInvitation { statement: encode(&statement), signature: encode(&signature) })
}

/// The roles a signed invitation gives on `roster` (the member list the
/// admitting device committed), or `None` when it gives none: the statement
/// must parse, be for this group, `invitation_id` and `email`, name only
/// `members` in a family (a company's roles in a company), not be past its expiry at `now`, and carry the hybrid signature of an inviter the
/// roster lists active with `members` at the key version it names, under their
/// entry's Ed25519 key and the served ML-DSA key only if the entry names it.
/// Never an error: anything that does not hold is `None`, a plain member.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn group_invited_roles_on(roster: Roster, invitation: AdmitInvitation) -> Option<Vec<GroupRole>> {
    invited_roles_on(&roster, &invitation, None)
}

/*
 * [`group_invited_roles_on`], with one exception to the key version: `upgrade`,
 * the link with which the inviter upgraded their identity to the keys their
 * entry names, lets the keys it replaced count as well
 * (docs/identity-v3-design.md 3), since nobody chose to give those up. Keys
 * they replaced themselves never count.
 */
pub(crate) fn invited_roles_on(
    roster: &Roster,
    given: &AdmitInvitation,
    upgrade: Option<&UpgradeLink>,
) -> Option<Vec<GroupRole>> {
    let statement = decode("statement", &given.statement, None).ok()?;
    let signature = decode("signature", &given.signature, None).ok()?;
    let ml_dsa = decode_ml_dsa_public_key(&given.inviter_ml_dsa_public_key).ok()?;
    let invitation = parse_invitation(&statement).ok()?;
    if invitation.group_id != roster.group_id
        || invitation.invitation_id != given.invitation_id.to_lowercase()
        || invitation.email_digest != group_invitation_email_digest(given.email.clone())
        || given.now >= invitation.expires_at
    {
        return None;
    }
    // A family invitation gives managing the family or nothing: the only role Let them in says it
    // gives (route 11 takes no other). A company's roles are its kind's.
    let allowed = |role: &GroupRole| match roster.kind {
        GroupKind::Family => *role == GroupRole::Members,
        _ => role.allowed_in(roster.kind).is_ok(),
    };
    if !invitation.roles.iter().all(allowed) {
        return None;
    }
    let inviter = roster.entry(&invitation.inviter_user_id)?;
    if !inviter.active_with(Some(GroupRole::Members)) {
        return None;
    }
    let keys = if inviter.key_version != invitation.inviter_key_version {
        before_upgrade(inviter, &invitation, upgrade?)?
    } else if digest(&ml_dsa) == inviter.ml_dsa_public_key_digest {
        HybridPublicKey {
            signing_public_key: decode("signingPublicKey", &inviter.signing_public_key, Some(32)).ok()?,
            ml_dsa_public_key: ml_dsa,
        }
    } else {
        return None;
    };
    verify_identity(&keys, &statement, &signature).then_some(invitation.roles)
}

/*
 * The keys `upgrade` replaced, if the invitation was signed at their version
 * and the link leads to exactly the keys the inviter's entry names. The link
 * is signed by those too, so it is their word that the old ones were theirs.
 */
fn before_upgrade(
    entry: &RosterMember,
    invitation: &GroupInvitation,
    upgrade: &UpgradeLink,
) -> Option<HybridPublicKey> {
    let names = |key: &str, at: &str| decode("key", key, None).is_ok_and(|key| digest(&key) == at);
    let leads_to_entry = upgrade.old_key_version == invitation.inviter_key_version
        && upgrade.new_key_version == entry.key_version
        && upgrade.signing_public_key == entry.signing_public_key
        && upgrade.new_encryption_public_key == entry.encryption_public_key
        && names(&upgrade.new_ml_dsa_public_key, &entry.ml_dsa_public_key_digest)
        && names(&upgrade.new_kem_public_key, &entry.kem_public_key_digest);
    let old = SuccessionSigner {
        signing_public_key: upgrade.signing_public_key.clone(),
        ml_dsa_public_key: upgrade.old_ml_dsa_public_key.clone(),
    };
    if !leads_to_entry || !upgrade_verify(entry.user_id.clone(), upgrade.clone(), old) {
        return None;
    }
    Some(HybridPublicKey {
        signing_public_key: decode("signingPublicKey", &upgrade.signing_public_key, Some(32)).ok()?,
        ml_dsa_public_key: decode_ml_dsa_public_key(&upgrade.old_ml_dsa_public_key).ok()?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const GROUP: &str = "0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a";
    const INVITATION: &str = "1b1b1b1b-1b1b-4b1b-8b1b-1b1b1b1b1b1b";
    const INVITER: &str = "00000001-abcd-4abc-8abc-abcdefabcdef";

    fn invitation(roles: Vec<GroupRole>) -> GroupInvitation {
        GroupInvitation {
            group_id: GROUP.into(),
            invitation_id: INVITATION.into(),
            email_digest: group_invitation_email_digest(" Sam@Example.com ".into()),
            roles,
            inviter_user_id: INVITER.into(),
            inviter_key_version: 1,
            expires_at: 1_800_000_000,
        }
    }

    #[test]
    fn the_statement_is_canonical_and_parses_back_to_itself() {
        let made = invitation(vec![GroupRole::Members]);
        let bytes = group_invitation_statement(made.clone()).unwrap();
        assert_eq!(group_invitation_parse(bytes.clone()).unwrap(), made);
        // The address is keyed as the server keys it: trimmed and lowercase.
        assert_eq!(made.email_digest, group_invitation_email_digest("sam@example.com".into()));
        let spaced = String::from_utf8(bytes).unwrap().replacen(",1,", ", 1,", 1);
        assert!(
            group_invitation_parse(spaced.into_bytes()).is_err(),
            "another spelling of the same statement"
        );
    }

    #[test]
    fn roles_out_of_order_repeated_or_unknown_are_refused() {
        assert!(group_invitation_statement(invitation(vec![GroupRole::Members, GroupRole::Billing])).is_err());
        assert!(group_invitation_statement(invitation(vec![GroupRole::Members, GroupRole::Members])).is_err());
        let unknown = format!(
            r#"["hushos/group/invite",1,"{GROUP}","{INVITATION}","{}",["owner"],"{INVITER}",1,1800000000]"#,
            invitation(vec![]).email_digest
        );
        assert!(group_invitation_parse(unknown.into_bytes()).is_err());
    }
}
