//! The app lock (docs/phone-lock-design.md 4): while it is on, the pair a phone
//! remembers an account by ([`DeviceMemory`]: the sealed account key and the key
//! that opens it) is kept sealed as a whole under a lock key, which the phone
//! gives up only once a face, a finger or its passcode was checked.
//!
//! The stored item says by its own shape whether the lock is on. Sealed, it is
//! `{"lock":<id>,"salt":<random>,"sealed":<envelope>}`. The id names the lock key, so a start can
//! tell the key in use from one left over. It is in the associated data with the
//! account: an item renamed to another key, or brought to another account, doesn't
//! open.
//!
//! Envelope: `[1][24-byte nonce][XChaCha20-Poly1305]`, base64url, associated data
//! `["hushos/app-lock",1,userId,lockId,salt]`.
//!
//! On the iPhone the lock key is random and the keychain gives it back, so there is
//! no salt (`""` in the associated data, left out of the item). On Android it is
//! derived from what a Keystore key answers to [`lock_question`], which holds a
//! random value made anew each time the lock is turned on: [`lock_key_from_answer`].
//! Only the phones write it; the web has no
//! twin of it.

use crate::account::account::{device_restore, DeviceMemory, RememberedDevice};
use crate::primitives::bytes::{decode, encode, expect_len, same_bytes, KEY_BYTES};
use crate::primitives::canonical::{encode_statement, uuid};
use crate::primitives::envelope::{open, seal};
use crate::primitives::error::{input, CoreError, CoreResult};
use hkdf::Hkdf;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::Sha256;
use zeroize::Zeroizing;

const VERSION: u8 = 1;
const UNREADABLE: &str = "This phone’s sign-in could not be opened.";

/// The `device` item while the lock is on.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct LockedDevice {
    /// Which lock key it is under.
    pub lock: String,
    /// The random value its key was asked with, where it is derived.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub salt: Option<String>,
    pub sealed: String,
}

#[derive(Serialize, Deserialize)]
struct Pair {
    bundle: RememberedDevice,
    key: Zeroizing<String>,
}

fn aad(user_id: &str, lock_id: &str, salt: Option<&str>) -> CoreResult<Vec<u8>> {
    let user = user_id.to_lowercase();
    uuid(&user, "user id")?;
    encode_statement(&[
        json!("hushos/app-lock"),
        json!(VERSION),
        json!(user),
        json!(uuid(lock_id, "lock id")?),
        json!(salt.unwrap_or("")),
    ])
}

fn lock_statement(purpose: &str, lock_id: &str, salt: &str) -> CoreResult<Vec<u8>> {
    decode("salt", salt, Some(KEY_BYTES))?;
    encode_statement(&[json!(purpose), json!(VERSION), json!(uuid(lock_id, "lock id")?), json!(salt)])
}

/// What an Android phone's Keystore key is asked for a lock key: its answer
/// (HMAC-SHA256) is given only right after the phone's own check. `salt`: 32 random
/// bytes, made anew each time the lock is turned on.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn lock_question(lock_id: String, salt: String) -> CoreResult<Vec<u8>> {
    lock_statement("hushos/app-lock/question", &lock_id, &salt)
}

/// The lock key out of the Keystore's answer, which is never used as it comes:
/// HKDF-SHA256 with the same salt, for this one use.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn lock_key_from_answer(answer: Vec<u8>, lock_id: String, salt: String) -> CoreResult<Vec<u8>> {
    let answer = Zeroizing::new(answer);
    expect_len("answer", &answer, KEY_BYTES)?;
    let info = lock_statement("hushos/app-lock/key", &lock_id, &salt)?;
    let mut key = vec![0; KEY_BYTES];
    Hkdf::<Sha256>::new(Some(&decode("salt", &salt, Some(KEY_BYTES))?), &answer)
        .expand(&info, &mut key)
        .map_err(|_| input("not a lock key"))?;
    Ok(key)
}

/// The pair sealed under a lock key. Refused unless the pair opens, so a lock
/// never closes over a sign-in that is already lost.
///
/// ```
/// use hushos_core::{device_lock, device_remember, device_restore, device_unlock, random_bytes};
/// let user = "11111111-2222-4333-8444-555555555555".to_string();
/// let lock = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee".to_string();
/// let (account_key, lock_key) = (random_bytes(32)?, random_bytes(32)?);
/// let memory = device_remember(user.clone(), account_key.clone(), 1, 1, "device-a".into())?;
/// let locked = device_lock(memory.device_key.to_vec(), memory.bundle, lock, None, lock_key.clone())?;
/// let pair = device_unlock(user, locked, lock_key)?;
/// assert_eq!(device_restore(pair.bundle, pair.device_key.to_vec())?, account_key);
/// # Ok::<(), hushos_core::CoreError>(())
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn device_lock(
    device_key: Vec<u8>,
    bundle: RememberedDevice,
    lock_id: String,
    salt: Option<String>,
    lock_key: Vec<u8>,
) -> CoreResult<LockedDevice> {
    let (device_key, lock_key) = (Zeroizing::new(device_key), Zeroizing::new(lock_key));
    expect_len("lockKey", &lock_key, KEY_BYTES)?;
    drop(Zeroizing::new(device_restore(bundle.clone(), device_key.to_vec())?));
    let aad = aad(&bundle.user_id, &lock_id, salt.as_deref())?;
    let pair = Pair { bundle, key: Zeroizing::new(encode(&device_key)) };
    let plain = Zeroizing::new(serde_json::to_vec(&pair).map_err(|_| input("not a remembered device"))?);
    let mut envelope = vec![VERSION];
    envelope.extend_from_slice(&seal(&lock_key, &plain, &aad)?);
    Ok(LockedDevice { lock: lock_id, salt, sealed: encode(&envelope) })
}

/// The inverse of [`device_lock`]: the pair of `user_id`'s account, once the phone
/// gave up the lock key.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn device_unlock(user_id: String, locked: LockedDevice, lock_key: Vec<u8>) -> CoreResult<DeviceMemory> {
    let refused = || CoreError::Sealed(UNREADABLE.into());
    let lock_key = Zeroizing::new(lock_key);
    expect_len("lockKey", &lock_key, KEY_BYTES)?;
    let envelope = decode("sealed", &locked.sealed, None)?;
    if envelope.first() != Some(&VERSION) {
        return Err(refused());
    }
    let aad = aad(&user_id, &locked.lock, locked.salt.as_deref())?;
    let plain = Zeroizing::new(open(&lock_key, &envelope[1..], &aad).map_err(|_| refused())?);
    let pair: Pair = serde_json::from_slice(&plain).map_err(|_| refused())?;
    if !pair.bundle.user_id.eq_ignore_ascii_case(&user_id) {
        return Err(refused());
    }
    let device_key = decode("deviceKey", &pair.key, Some(KEY_BYTES))?;
    Ok(DeviceMemory { device_key: device_key.into(), bundle: pair.bundle })
}

/// Whether a sign-in keeps the pair the phone has: only one of the same account
/// and credential that opens to the very account key the sign-in brought. One
/// that decodes and doesn't open would outlive every sign-in otherwise.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn device_still_opens(
    device_key: Vec<u8>,
    bundle: RememberedDevice,
    user_id: String,
    key_version: u64,
    credential_version: u64,
    account_key: Vec<u8>,
) -> bool {
    let account_key = Zeroizing::new(account_key);
    bundle.user_id.eq_ignore_ascii_case(&user_id)
        && bundle.key_version == key_version
        && bundle.credential_version == credential_version
        && device_restore(bundle, device_key).is_ok_and(|key| same_bytes(&Zeroizing::new(key), &account_key))
}

/// The locked item as JSON, for the store.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn locked_device_to_json(locked: LockedDevice) -> String {
    serde_json::to_string(&locked).expect("a locked device is plain data")
}

/// The locked item, or `None` when the stored item isn't one (the open shape).
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn locked_device_from_json(json: String) -> Option<LockedDevice> {
    serde_json::from_str(&json).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::account::account::device_remember;
    use crate::primitives::bytes::random;

    const USER: &str = "11111111-2222-4333-8444-555555555555";
    const OTHER: &str = "99999999-2222-4333-8444-555555555555";
    const LOCK: &str = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const SALT: &str = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
    const LOCK_2: &str = "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee";

    fn locked() -> (Vec<u8>, Vec<u8>, LockedDevice) {
        let (account_key, lock_key) = (random(32), random(32));
        let memory = device_remember(USER.into(), account_key.clone(), 3, 2, "d".into()).unwrap();
        let item = device_lock(
            memory.device_key.to_vec(),
            memory.bundle,
            LOCK.into(),
            Some(SALT.into()),
            lock_key.clone(),
        )
        .unwrap();
        (account_key, lock_key, item)
    }

    #[test]
    fn a_locked_pair_opens_only_under_its_key_its_id_and_its_account() {
        let (account_key, lock_key, item) = locked();
        let pair = device_unlock(USER.to_uppercase(), item.clone(), lock_key.clone()).unwrap();
        assert_eq!(device_restore(pair.bundle, pair.device_key.to_vec()).unwrap(), account_key);
        assert!(device_unlock(USER.into(), item.clone(), random(32)).is_err());
        assert!(device_unlock(OTHER.into(), item.clone(), lock_key.clone()).is_err());
        let renamed = LockedDevice { lock: LOCK_2.into(), ..item.clone() };
        assert!(device_unlock(USER.into(), renamed, lock_key.clone()).is_err());
        let salted = LockedDevice { salt: None, ..item.clone() };
        assert!(device_unlock(USER.into(), salted, lock_key.clone()).is_err());
        let mut bytes = decode("sealed", &item.sealed, None).unwrap();
        for at in [0, 1, 40, bytes.len() - 1] {
            bytes[at] ^= 1;
            let changed = LockedDevice { sealed: encode(&bytes), ..item.clone() };
            assert!(device_unlock(USER.into(), changed, lock_key.clone()).is_err(), "byte {at}");
            bytes[at] ^= 1;
        }
    }

    #[test]
    fn what_is_stored_names_no_key_and_tells_its_shape() {
        let (account_key, lock_key, item) = locked();
        let json = locked_device_to_json(item.clone());
        assert_eq!(locked_device_from_json(json.clone()), Some(item));
        for secret in [&account_key, &lock_key] {
            assert!(!json.contains(&encode(secret)));
        }
        assert!(!json.contains(USER) && !json.contains("deviceKey"));
        // The open shape, as both phones write it with the lock off.
        assert_eq!(locked_device_from_json(r#"{"bundle":"{}","deviceKey":"AA"}"#.into()), None);
    }

    /// Made apart from this code, with Python's `hmac`. A derivation that changes
    /// locks out everyone whose lock is on.
    #[test]
    fn the_key_of_an_answer_stays_the_same_and_is_that_answers_alone() {
        let key = |answer: &[u8], lock: &str, salt: &str| {
            lock_key_from_answer(answer.to_vec(), lock.into(), salt.into())
        };
        let known = key(&[7; 32], LOCK, SALT).unwrap();
        assert_eq!(encode(&known), "-YcjfeCM9OiOSWZDgh5dcD65mO3696l1s6hffFzBByg");
        assert_eq!(lock_question(LOCK.into(), SALT.into()).unwrap(), br#"["hushos/app-lock/question",1,"aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee","AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8"]"#);
        assert_ne!(known, [7; 32]);
        assert_ne!(key(&[8; 32], LOCK, SALT).unwrap(), known);
        assert_ne!(key(&[7; 32], LOCK_2, SALT).unwrap(), known);
        assert_ne!(key(&[7; 32], LOCK, &encode(&random(32))).unwrap(), known);
        assert!(key(&[7; 32], LOCK, "AA").is_err(), "a short random value");
        assert!(key(&[7; 20], LOCK, SALT).is_err());
    }

    #[test]
    fn a_pair_that_does_not_open_is_not_locked() {
        let memory = device_remember(USER.into(), random(32), 1, 1, "d".into()).unwrap();
        assert!(device_lock(random(32), memory.bundle, LOCK.into(), None, random(32)).is_err());
    }

    #[test]
    fn a_sign_in_keeps_only_a_pair_that_opens_to_its_account_key() {
        let key = random(32);
        let memory = device_remember(USER.into(), key.clone(), 3, 2, "d".into()).unwrap();
        let keeps = |device: Vec<u8>, user: &str, version, credential, account: &[u8]| {
            device_still_opens(
                device,
                memory.bundle.clone(),
                user.into(),
                version,
                credential,
                account.to_vec(),
            )
        };
        let device = memory.device_key.to_vec();
        assert!(keeps(device.clone(), &USER.to_uppercase(), 3, 2, &key));
        assert!(!keeps(random(32), USER, 3, 2, &key), "it decodes and doesn't open");
        assert!(!keeps(device.clone(), USER, 3, 2, &random(32)), "it opens to an account key from before");
        assert!(!keeps(device.clone(), OTHER, 3, 2, &key));
        assert!(!keeps(device.clone(), USER, 4, 2, &key));
        assert!(!keeps(device, USER, 3, 3, &key));
    }
}
