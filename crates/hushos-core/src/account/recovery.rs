//! The recovery key, as `packages/crypto/src/account/recovery.ts` writes it: a 32-byte
//! secret shown to the person as 24 BIP-39 words. Three HKDF keys come off it
//! with the envelope's salt: one wraps the account key, one is an Ed25519 seed
//! whose public key the server keeps to check a reset, and a third, off the
//! account key instead, backs the secret up so the phrase can be shown again.

use crate::primitives::bytes::{
    decode, encode, expect_len, random, Redacted, KEY_BYTES, NONCE_BYTES, TAG_BYTES,
};
use crate::primitives::envelope::{context, open_with_nonce, seal_with_nonce};
use crate::primitives::error::{input, CoreError, CoreResult};
use ed25519_dalek::SigningKey;
use hkdf::Hkdf;
use serde_json::json;
use sha2::{Digest as _, Sha256};
use std::fmt;
use unicode_normalization::{char::is_combining_mark, UnicodeNormalization as _};
use zeroize::Zeroizing;

const WORDLIST: &str = include_str!("../bip39-english.txt");

/// The recovery key envelope as the server hands it out.
#[derive(Debug, Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct RecoveryEnvelope {
    pub version: u32,
    pub key_version: u64,
    pub recovery_version: u64,
    pub wrapping_salt: String,
    pub wrapping_nonce: String,
    pub encrypted_key: String,
    pub backup_nonce: String,
    pub encrypted_recovery_key: String,
    pub public_key: String,
}

/// A fresh recovery key: the envelope for the server and the phrase for the person.
#[derive(Clone)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct NewRecovery {
    pub envelope: RecoveryEnvelope,
    /// 24 words, space separated. Show once; never store.
    pub phrase: String,
}

impl fmt::Debug for NewRecovery {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("NewRecovery").field("envelope", &self.envelope).field("phrase", &Redacted).finish()
    }
}

fn words() -> Vec<&'static str> {
    WORDLIST.lines().map(str::trim).filter(|w| !w.is_empty()).collect()
}

/* The BIP-39 English list, as the fingerprint words and the join code read it. */
pub(crate) fn wordlist() -> Vec<&'static str> {
    words()
}

/* BIP-39: 256 bits of entropy plus its 8-bit SHA-256 checksum, read in 11-bit words. */
pub(crate) fn phrase_from_entropy(entropy: &[u8]) -> String {
    let words = words();
    debug_assert_eq!(words.len(), 2048);
    let checksum = Sha256::digest(entropy)[0];
    let mut bits = Zeroizing::new(Vec::with_capacity(entropy.len() * 8 + 8));
    for byte in entropy.iter().chain(std::iter::once(&checksum)) {
        for i in (0..8).rev() {
            bits.push((byte >> i) & 1);
        }
    }
    bits.chunks(11)
        .take(24)
        .map(|chunk| chunk.iter().fold(0usize, |acc, bit| (acc << 1) | *bit as usize))
        .map(|index| words[index])
        .collect::<Vec<_>>()
        .join(" ")
}

/// How many words a recovery phrase has.
const PHRASE_WORDS: usize = 24;

/// One word of a phrase as someone typed it: where it is, and whether the list has it. The
/// word itself is not here, so nothing that prints or keeps a reading holds the phrase.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct PhraseWord {
    /// Where the word starts and ends in what was typed, in UTF-16 units (what Swift's
    /// `NSRange` and Kotlin's strings count in).
    pub start: u32,
    pub end: u32,
    /// Whether it is one of the 2048 recovery words.
    pub known: bool,
    /// Whether a longer recovery word starts with it: typed so far, it may yet become one.
    pub begins: bool,
}

/// What `recovery_phrase_read` made of a typed phrase.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct PhraseReading {
    /// Every word, in the order typed.
    pub words: Vec<PhraseWord>,
    /// Whether these are 24 recovery words whose checksum holds: a phrase HushOS could have
    /// given. False with every word known means one was swapped for another or is out of place.
    pub valid: bool,
}

/* A word as the list writes it: lower case, no accents, and nothing invisible a paste brought along. */
fn plain(word: &str) -> Zeroizing<String> {
    Zeroizing::new(
        word.nfkd()
            .filter(|c| {
                !is_combining_mark(*c)
                    && !matches!(c, '\u{ad}' | '\u{200b}'..='\u{200f}' | '\u{2060}' | '\u{feff}')
            })
            .flat_map(char::to_lowercase)
            .collect(),
    )
}

/*
 * The words in what someone typed or pasted, with their byte ranges. Any spacing, commas and
 * full stops between them, and the numbers a kit prints before its words ("12. leisure"), are
 * not part of them. The list has only the letters a to z, so nothing dropped here could have
 * told two phrases apart.
 */
fn typed_words(typed: &str) -> Vec<(usize, usize, Zeroizing<String>)> {
    let mut found = Vec::new();
    let between = |c: char| c.is_whitespace() || matches!(c, ',' | ';' | '|');
    let mut at = 0;
    for piece in typed.split_inclusive(between) {
        let start = at;
        at += piece.len();
        // "12.leisure": the number goes only with the mark after it, so "0kay" stays a word to put right.
        let unnumbered = piece.trim_start_matches(|c: char| c.is_ascii_digit());
        let word = if unnumbered.starts_with(['.', ')', ':']) { unnumbered } else { piece };
        let word = word.trim_start_matches(|c: char| !c.is_alphanumeric());
        let from = start + piece.len() - word.len();
        let word = word.trim_end_matches(|c: char| !c.is_alphanumeric() && !is_combining_mark(c));
        if word.is_empty() || word.chars().all(|c| c.is_ascii_digit()) {
            continue;
        }
        found.push((from, from + word.len(), plain(word)));
    }
    found
}

/* The secret 24 listed words stand for; none when one is unknown, the count is off or the checksum fails. */
fn entropy_of(given: &[(usize, usize, Zeroizing<String>)]) -> Option<Zeroizing<Vec<u8>>> {
    if given.len() != PHRASE_WORDS {
        return None;
    }
    let words = words();
    let mut bits = Zeroizing::new(Vec::with_capacity(264));
    for (_, _, word) in given {
        let index = words.binary_search(&word.as_str()).ok()?;
        for i in (0..11).rev() {
            bits.push(((index >> i) & 1) as u8);
        }
    }
    let entropy: Zeroizing<Vec<u8>> =
        Zeroizing::new(bits[..256].chunks(8).map(|c| c.iter().fold(0u8, |acc, b| (acc << 1) | b)).collect());
    let checksum = bits[256..].iter().fold(0u8, |acc, b| (acc << 1) | b);
    (checksum == Sha256::digest(&entropy)[0]).then_some(entropy)
}

/* The inverse: refuses unknown words, wrong counts and a bad checksum. Reads what was typed as
 * `recovery_phrase_read` does, so a phrase that one calls valid is never refused here. */
pub(crate) fn entropy_from_phrase(phrase: &str) -> CoreResult<Zeroizing<Vec<u8>>> {
    let given = typed_words(phrase);
    if given.len() != PHRASE_WORDS {
        return Err(input("Enter your 24-word recovery phrase."));
    }
    entropy_of(&given)
        .ok_or_else(|| input("That is not a valid recovery phrase. Check each word and try again."))
}

/// A recovery phrase as someone types it: which words are recovery words, and whether all of
/// it is a phrase. Made on the device from the word list alone; nothing here knows an account,
/// so a valid phrase may still be another account's, or an older one.
///
/// Capitals, accents, spacing, commas and the kit's own numbers are forgiven, here and when
/// the phrase is used (`recovery_open`, `recovery_reset_sign`, `two_step_phrase_sign`).
///
/// ```
/// use hushos_core::recovery_phrase_read;
/// let read = recovery_phrase_read("Crop, insd pro".into());
/// let seen: Vec<_> = read.words.iter().map(|w| (w.start, w.end, w.known, w.begins)).collect();
/// assert_eq!(seen, [(0, 4, true, false), (6, 10, false, false), (11, 14, false, true)]);
/// assert!(!read.valid);
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn recovery_phrase_read(typed: String) -> PhraseReading {
    let typed = Zeroizing::new(typed);
    let list = words();
    let given = typed_words(&typed);
    let mut byte = 0;
    let mut unit = 0;
    let mut units = |to: usize| {
        unit += typed[byte..to].encode_utf16().count() as u32;
        byte = to;
        unit
    };
    let read = given
        .iter()
        .map(|(start, end, word)| {
            let after = list.partition_point(|listed| *listed <= word.as_str());
            PhraseWord {
                start: units(*start),
                end: units(*end),
                known: after > 0 && list[after - 1] == word.as_str(),
                begins: list.get(after).is_some_and(|next| next.starts_with(word.as_str())),
            }
        })
        .collect();
    PhraseReading { words: read, valid: entropy_of(&given).is_some() }
}

fn derive(secret: &[u8], salt: &[u8], purpose: &str) -> CoreResult<Zeroizing<[u8; KEY_BYTES]>> {
    let mut out = Zeroizing::new([0u8; KEY_BYTES]);
    Hkdf::<Sha256>::new(Some(salt), secret)
        .expand(format!("hushos/recovery/{purpose}/v1").as_bytes(), out.as_mut())
        .map_err(|_| input("HKDF failed"))?;
    Ok(out)
}

fn recovery_context(purpose: &str, user_id: &str, version: u64, key_version: u64) -> Vec<u8> {
    context(&[
        json!("hushos/recovery"),
        json!(1),
        json!(purpose),
        json!(user_id.to_lowercase()),
        json!(key_version),
        json!(version),
    ])
}

/// Mints a recovery key for the account key: what a master-key rotation sends
/// as `recovery`, with the phrase to show once.
///
/// ```
/// use hushos_core::{random_bytes, recovery_create, recovery_open, recovery_phrase};
/// let account_key = random_bytes(32)?;
/// let made = recovery_create("User-1".into(), account_key.clone(), 2, 3)?;
/// assert_eq!(made.phrase.split(' ').count(), 24);
/// assert_eq!(made.envelope.recovery_version, 2);
/// assert_eq!(recovery_open("user-1".into(), made.phrase.clone(), made.envelope.clone())?, account_key);
/// assert_eq!(recovery_phrase("user-1".into(), account_key, made.envelope)?, made.phrase);
/// # Ok::<(), hushos_core::CoreError>(())
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn recovery_create(
    user_id: String,
    account_key: Vec<u8>,
    recovery_version: u64,
    key_version: u64,
) -> CoreResult<NewRecovery> {
    let account_key = Zeroizing::new(account_key);
    expect_len("accountKey", &account_key, KEY_BYTES)?;
    if recovery_version < 1 || key_version < 1 {
        return Err(input("recoveryVersion and keyVersion start at 1"));
    }
    let secret = Zeroizing::new(random(32));
    let salt = random(32);
    let nonce = random(NONCE_BYTES);
    let backup_nonce = random(NONCE_BYTES);
    let wrapping = derive(&secret, &salt, "account-wrap")?;
    let backup = derive(&account_key, &salt, "secret-backup")?;
    let signing_seed = derive(&secret, &salt, "authentication")?;
    let signing = SigningKey::from_bytes(&signing_seed);
    let envelope = RecoveryEnvelope {
        version: 1,
        key_version,
        recovery_version,
        wrapping_salt: encode(&salt),
        wrapping_nonce: encode(&nonce),
        encrypted_key: encode(&seal_with_nonce(
            wrapping.as_slice(),
            &nonce,
            &account_key,
            &recovery_context("account-wrap", &user_id, recovery_version, key_version),
        )?),
        backup_nonce: encode(&backup_nonce),
        encrypted_recovery_key: encode(&seal_with_nonce(
            backup.as_slice(),
            &backup_nonce,
            &secret,
            &recovery_context("secret-backup", &user_id, recovery_version, key_version),
        )?),
        public_key: encode(signing.verifying_key().as_bytes()),
    };
    Ok(NewRecovery { envelope, phrase: phrase_from_entropy(&secret) })
}

fn check(envelope: &RecoveryEnvelope) -> CoreResult<()> {
    if envelope.version != 1 || envelope.key_version < 1 || envelope.recovery_version < 1 {
        return Err(input("Unsupported recovery key version."));
    }
    Ok(())
}

/// The phrase again, for an account that holds its key: what the Account page shows on request.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn recovery_phrase(
    user_id: String,
    account_key: Vec<u8>,
    envelope: RecoveryEnvelope,
) -> CoreResult<String> {
    check(&envelope)?;
    let account_key = Zeroizing::new(account_key);
    expect_len("accountKey", &account_key, KEY_BYTES)?;
    let salt = decode("wrappingSalt", &envelope.wrapping_salt, Some(32))?;
    let backup = derive(&account_key, &salt, "secret-backup")?;
    let secret = Zeroizing::new(open_with_nonce(
        backup.as_slice(),
        &decode("backupNonce", &envelope.backup_nonce, Some(NONCE_BYTES))?,
        &decode("encryptedRecoveryKey", &envelope.encrypted_recovery_key, Some(KEY_BYTES + TAG_BYTES))?,
        &recovery_context("secret-backup", &user_id, envelope.recovery_version, envelope.key_version),
    )?);
    Ok(phrase_from_entropy(&secret))
}

/// The account key from the phrase: what a recovery on this device would use.
/// Checks the phrase's signing key against the envelope's before opening.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn recovery_open(user_id: String, phrase: String, envelope: RecoveryEnvelope) -> CoreResult<Vec<u8>> {
    check(&envelope)?;
    let phrase = Zeroizing::new(phrase);
    let secret = entropy_from_phrase(&phrase)?;
    let salt = decode("wrappingSalt", &envelope.wrapping_salt, Some(32))?;
    let signing = SigningKey::from_bytes(&*derive(&secret, &salt, "authentication")?);
    if encode(signing.verifying_key().as_bytes()) != envelope.public_key {
        return Err(CoreError::Sealed("The recovery phrase does not match this account.".into()));
    }
    let key = open_with_nonce(
        derive(&secret, &salt, "account-wrap")?.as_slice(),
        &decode("wrappingNonce", &envelope.wrapping_nonce, Some(NONCE_BYTES))?,
        &decode("encryptedKey", &envelope.encrypted_key, Some(KEY_BYTES + TAG_BYTES))?,
        &recovery_context("account-wrap", &user_id, envelope.recovery_version, envelope.key_version),
    )?;
    expect_len("account key", &key, KEY_BYTES)
        .map_err(|_| CoreError::Sealed("Invalid account key.".into()))?;
    Ok(key)
}

/*
 * The recovery signing key's seed, from the phrase and the envelope's salt alone: what a
 * second step signs with (two_step.rs). Nothing is compared with an envelope here; the
 * server's check of the signature says whether the phrase is the account's.
 */
pub(crate) fn recovery_signing_seed(
    phrase: &str,
    wrapping_salt: &str,
) -> CoreResult<Zeroizing<[u8; KEY_BYTES]>> {
    let secret = entropy_from_phrase(phrase)?;
    let salt = decode("wrappingSalt", wrapping_salt, Some(32))?;
    derive(&secret, &salt, "authentication")
}

/// The message a recovery reset signs, byte for byte what `packages/crypto/src/account/recovery.ts`
/// `recoveryResetMessage` makes (`JSON.stringify` of the fixed array), so the server's
/// check accepts a reset made on a phone.
pub(crate) fn recovery_reset_message(
    user_id: &str,
    attempt_token: &str,
    credential_version: u64,
    registration_record: &str,
    envelope: &crate::AccountKeyEnvelope,
    recovery: &RecoveryEnvelope,
) -> Vec<u8> {
    serde_json::to_vec(&json!([
        "hushos/recovery/reset",
        1,
        user_id.to_lowercase(),
        attempt_token,
        credential_version,
        registration_record,
        [
            envelope.envelope_version,
            envelope.key_version,
            envelope.credential_version,
            envelope.wrapping_salt,
            envelope.wrapping_nonce,
            envelope.encrypted_key,
        ],
        [
            recovery.version,
            recovery.key_version,
            recovery.recovery_version,
            recovery.wrapping_salt,
            recovery.wrapping_nonce,
            recovery.encrypted_key,
            recovery.backup_nonce,
            recovery.encrypted_recovery_key,
            recovery.public_key,
        ],
    ]))
    .expect("a JSON array of strings and numbers always serialises")
}

/// Signs a password reset made with the recovery phrase, as the web's `recoverFinish`
/// does: the phrase's Ed25519 key (checked against `current`, the envelope the server
/// sent) over every replacement field. `credential_version` is the account's current one.
#[cfg_attr(feature = "uniffi", uniffi::export)]
#[allow(clippy::too_many_arguments)]
pub fn recovery_reset_sign(
    user_id: String,
    phrase: String,
    current: RecoveryEnvelope,
    attempt_token: String,
    credential_version: u64,
    registration_record: String,
    envelope: crate::AccountKeyEnvelope,
    recovery: RecoveryEnvelope,
) -> CoreResult<String> {
    use ed25519_dalek::Signer as _;
    check(&current)?;
    let phrase = Zeroizing::new(phrase);
    let secret = entropy_from_phrase(&phrase)?;
    let salt = decode("wrappingSalt", &current.wrapping_salt, Some(32))?;
    let signing = SigningKey::from_bytes(&*derive(&secret, &salt, "authentication")?);
    if encode(signing.verifying_key().as_bytes()) != current.public_key {
        return Err(CoreError::Sealed("The recovery phrase does not match this account.".into()));
    }
    let message = recovery_reset_message(
        &user_id,
        &attempt_token,
        credential_version,
        &registration_record,
        &envelope,
        &recovery,
    );
    Ok(encode(&signing.sign(&message).to_bytes()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_reset_message_is_byte_for_byte_the_webs() {
        // The hex packages/crypto's recoveryResetMessage writes for these inputs (escapes included).
        let envelope = crate::AccountKeyEnvelope {
            envelope_version: 1,
            key_version: 1,
            credential_version: 4,
            wrapping_salt: "s".into(),
            wrapping_nonce: "n".into(),
            encrypted_key: "k".into(),
        };
        let recovery = RecoveryEnvelope {
            version: 1,
            key_version: 1,
            recovery_version: 2,
            wrapping_salt: "a".into(),
            wrapping_nonce: "b".into(),
            encrypted_key: "c".into(),
            backup_nonce: "d".into(),
            encrypted_recovery_key: "e".into(),
            public_key: "f".into(),
        };
        let message = recovery_reset_message("User-1", "t\u{f6}k\"en", 3, "rec\u{1}", &envelope, &recovery);
        let hex: String = message.iter().map(|b| format!("{b:02x}")).collect();
        assert_eq!(hex, "5b22687573686f732f7265636f766572792f7265736574222c312c22757365722d31222c2274c3b66b5c22656e222c332c227265635c7530303031222c5b312c312c342c2273222c226e222c226b225d2c5b312c312c322c2261222c2262222c2263222c2264222c2265222c2266225d5d");
    }

    #[test]
    fn a_reset_is_signed_over_the_webs_message_with_the_phrases_key() {
        use ed25519_dalek::{Signature, VerifyingKey};
        let account_key = random(32);
        let current = recovery_create("User-1".into(), account_key.clone(), 1, 1).unwrap();
        let next = recovery_create("user-1".into(), account_key, 2, 1).unwrap();
        let envelope = crate::AccountKeyEnvelope {
            envelope_version: 1,
            key_version: 1,
            credential_version: 4,
            wrapping_salt: "s".into(),
            wrapping_nonce: "n".into(),
            encrypted_key: "k".into(),
        };
        let message = recovery_reset_message("User-1", "token", 3, "record", &envelope, &next.envelope);
        // The exact bytes JSON.stringify writes for the same array: no spaces, the user id lowercased.
        let text = String::from_utf8(message.clone()).unwrap();
        assert!(
            text.starts_with(
                r#"["hushos/recovery/reset",1,"user-1","token",3,"record",[1,1,4,"s","n","k"],[1,1,2,"#
            ),
            "{text}"
        );
        let signature = recovery_reset_sign(
            "User-1".into(),
            current.phrase.clone(),
            current.envelope.clone(),
            "token".into(),
            3,
            "record".into(),
            envelope.clone(),
            next.envelope.clone(),
        )
        .unwrap();
        let public = VerifyingKey::from_bytes(
            &decode("publicKey", &current.envelope.public_key, Some(32)).unwrap().try_into().unwrap(),
        )
        .unwrap();
        let bytes: [u8; 64] = decode("signature", &signature, Some(64)).unwrap().try_into().unwrap();
        assert!(public.verify_strict(&message, &Signature::from_bytes(&bytes)).is_ok());
        // Another account's phrase is refused rather than signing with the wrong key.
        let other = recovery_create("user-2".into(), random(32), 1, 1).unwrap();
        assert!(recovery_reset_sign(
            "User-1".into(),
            other.phrase,
            current.envelope,
            "token".into(),
            3,
            "record".into(),
            envelope,
            next.envelope,
        )
        .is_err());
    }

    #[test]
    fn the_wordlist_is_bip39_english() {
        let words = words();
        assert_eq!(words.len(), 2048);
        assert_eq!((words[0], words[2047]), ("abandon", "zoo"));
        assert!(words.windows(2).all(|w| w[0] < w[1]), "sorted, so the index is the BIP-39 index");
    }

    #[test]
    fn a_debug_print_of_a_new_recovery_key_hides_the_phrase() {
        let made = recovery_create("user-1".into(), random(32), 1, 1).unwrap();
        let printed = format!("{made:?}");
        assert!(!printed.contains(&made.phrase), "{printed}");
        let entropy = entropy_from_phrase(&made.phrase).unwrap();
        assert!(!crate::primitives::bytes::shows(&printed, &entropy), "{printed}");
        assert!(made.phrase.split(' ').all(|word| !printed.contains(&format!(" {word} "))));
    }

    #[test]
    fn the_phrase_is_the_bip39_test_vector_and_round_trips() {
        // The reference vector for 32 bytes of 0x7f (Trezor's python-mnemonic).
        let entropy = [0x7fu8; 32];
        let phrase = phrase_from_entropy(&entropy);
        assert_eq!(
            phrase,
            "legal winner thank year wave sausage worth useful legal winner thank year wave sausage worth useful legal winner thank year wave sausage worth title"
        );
        assert_eq!(*entropy_from_phrase(&phrase).unwrap(), entropy);
        assert_eq!(
            *entropy_from_phrase(&phrase.to_uppercase()).unwrap(),
            entropy,
            "case and spacing are forgiven"
        );
        let mut wrong = phrase.clone();
        wrong.replace_range(wrong.len() - 5.., "topic");
        assert!(
            matches!(entropy_from_phrase(&wrong), Err(CoreError::Input(_))),
            "the checksum catches a swapped last word"
        );
        assert!(matches!(entropy_from_phrase("legal winner"), Err(CoreError::Input(_))));
        assert!(matches!(entropy_from_phrase(&phrase.replace("legal", "legalx")), Err(CoreError::Input(_))));
    }

    /* A real phrase (the reference vector above), typed the ways people type and paste one. */
    const REAL: &str = "legal winner thank year wave sausage worth useful legal winner thank year wave sausage worth useful legal winner thank year wave sausage worth title";

    #[test]
    fn a_wrong_word_is_the_one_named_and_the_phrase_is_not_valid() {
        let typed = REAL.replacen("sausage", "sausge", 1);
        let read = recovery_phrase_read(typed.clone());
        assert!(!read.valid);
        assert_eq!(read.words.len(), 24);
        let wrong: Vec<_> = read.words.iter().enumerate().filter(|(_, word)| !word.known).collect();
        assert_eq!(wrong.len(), 1);
        let (index, word) = wrong[0];
        assert_eq!((index, &typed[word.start as usize..word.end as usize]), (5, "sausge"));
        assert!(!word.begins, "no word of the list starts with it, so it is wrong already");
        // One real word for another: nothing to name, and still not the phrase.
        let swapped = recovery_phrase_read(REAL.replacen("sausage", "satisfy", 1));
        assert!(swapped.words.iter().all(|word| word.known) && !swapped.valid);
    }

    #[test]
    fn the_right_words_in_the_wrong_order_are_not_valid() {
        let read = recovery_phrase_read(REAL.replacen("winner thank", "thank winner", 1));
        assert_eq!(read.words.len(), 24);
        assert!(read.words.iter().all(|word| word.known));
        assert!(!read.valid);
        assert!(recovery_phrase_read(REAL.into()).valid);
    }

    #[test]
    fn a_word_short_or_over_is_not_valid() {
        assert!(!recovery_phrase_read(REAL.rsplit_once(' ').unwrap().0.into()).valid);
        // Whichever word is over: a few of them end in the bits the checksum would be read from.
        for over in words() {
            assert!(!recovery_phrase_read(format!("{REAL} {over}")).valid, "{over}");
        }
        assert_eq!(recovery_phrase_read(String::new()), PhraseReading { words: vec![], valid: false });
    }

    #[test]
    fn spacing_capitals_accents_and_a_kits_numbers_are_forgiven_and_open_the_same_key() {
        let account_key = random(32);
        let made = recovery_create("u".into(), account_key.clone(), 1, 1).unwrap();
        let words: Vec<&str> = made.phrase.split(' ').collect();
        let numbered = |between: &str| {
            words.iter().enumerate().map(|(i, w)| format!("{}{between}{w}", i + 1)).collect::<Vec<_>>()
        };
        let ways = [
            ("extra spaces", format!("  \n{}\t ", words.join(" \u{a0}\r\n  "))),
            ("capitals", made.phrase.to_uppercase()),
            // An accent on every vowel, as one character and as two.
            ("accents", made.phrase.replace('a', "\u{e1}").replace('e', "e\u{301}").replace('o', "\u{d6}")),
            ("commas", format!("{}.", words.join(","))),
            ("the kit's grid", numbered(". ").join("     ")),
            ("numbers against the words", numbered(".").join(" ")),
            ("an invisible character", made.phrase.replace(' ', "\u{200b} ") + "\u{feff}"),
            // As a Japanese keyboard writes them.
            (
                "full-width letters",
                made.phrase
                    .chars()
                    .map(|c| if c == ' ' { '\u{3000}' } else { char::from_u32(c as u32 + 0xfee0).unwrap() })
                    .collect(),
            ),
            // Inside a word, as copied out of a page that may break it there.
            ("a soft hyphen", format!("{}\u{ad}{}", &made.phrase[..2], &made.phrase[2..])),
        ];
        for (way, typed) in ways {
            let read = recovery_phrase_read(typed.clone());
            assert!(read.valid, "{way}");
            assert_eq!(read.words.len(), 24, "{way}");
            // What is called valid is what opens the account.
            assert_eq!(
                recovery_open("u".into(), typed, made.envelope.clone()).unwrap(),
                account_key,
                "{way}"
            );
        }
        // "fi", "fl" and "ffi" as one character, as text copied out of a PDF may have them.
        let joined = recovery_phrase_read("con\u{fb01}rm in\u{fb02}ict tra\u{fb03}c".into());
        assert_eq!(joined.words.iter().map(|word| word.known).collect::<Vec<_>>(), [true; 3]);
        // A digit in a word is a mistake to name, not a number to drop.
        let digit = recovery_phrase_read("0act 7 act".into());
        assert_eq!(digit.words.iter().map(|word| word.known).collect::<Vec<_>>(), [false, true]);
    }

    #[test]
    fn a_words_place_is_counted_as_the_phones_count_it() {
        // An emoji is two UTF-16 units and four bytes; an accented letter is one unit and two bytes.
        let read = recovery_phrase_read("\u{1f511} \u{e1}ct od".into());
        let places: Vec<_> = read.words.iter().map(|word| (word.start, word.end, word.known)).collect();
        assert_eq!(places, [(3, 6, true), (7, 9, false)]);
    }

    #[test]
    fn a_word_still_being_typed_is_told_from_a_wrong_one() {
        let of = |typed: &str| {
            let word = recovery_phrase_read(typed.into()).words[0];
            (word.known, word.begins)
        };
        assert_eq!(of("insi"), (false, true));
        assert_eq!(of("insd"), (false, false));
        assert_eq!(of("act"), (true, true), "a word, and the start of action");
        assert_eq!(of("inside"), (true, false));
        assert_eq!(of("zoo"), (true, false), "the list's last word");
        assert_eq!(of("zz"), (false, false));
    }

    #[test]
    fn a_phrase_from_another_account_or_version_does_not_open_the_key() {
        let account_key = random(32);
        let made = recovery_create("u".into(), account_key.clone(), 1, 1).unwrap();
        let other = recovery_create("u".into(), random(32), 1, 1).unwrap();
        assert!(matches!(
            recovery_open("u".into(), other.phrase, made.envelope.clone()),
            Err(CoreError::Sealed(_))
        ));
        assert!(matches!(
            recovery_open("someone-else".into(), made.phrase.clone(), made.envelope.clone()),
            Err(CoreError::Sealed(_))
        ));
        let mut bumped = made.envelope.clone();
        bumped.recovery_version = 2;
        assert!(matches!(recovery_open("u".into(), made.phrase, bumped), Err(CoreError::Sealed(_))));
        assert!(matches!(recovery_phrase("u".into(), random(32), made.envelope), Err(CoreError::Sealed(_))));
    }
}
