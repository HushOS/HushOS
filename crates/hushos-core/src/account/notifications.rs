//! Push notifications on the phones (docs/devices-design.md 5 and 13).
//!
//! A push from the relay carries only an event id and a tag. The phone checks the tag is its own
//! handle's, fetches the event over its own session (`GET /api/notifications/:id`) and writes the
//! notice itself, in the web's words (`apps/web/src/lib/account/web-push.ts`, `noticeFor`). What the apps
//! share is here: the tag, reading the event, the words, and which relay a phone may hand its push
//! token to. The fetching and the system's notification calls stay in each app.

use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::primitives::bytes::{decode, encode};
use crate::primitives::canonical::uuid;
use crate::primitives::error::{input, CoreError, CoreResult};
use crate::tools::photo_said::utc_moment;

/// What every push says until the phone has written something better, and what it falls back to
/// on every failure: the relay's own text (crates/hushos-push), so a ping is always seen.
pub const PUSH_FALLBACK_TEXT: &str = "New activity in HushOS";

/// The relay the apps are built for. Only it holds HushOS's Apple and Google credentials, so a
/// server naming any other relay is one whose pushes could never reach these apps.
pub const PUSH_RELAY: &str = "https://push.hushos.com";

/// The longest sender name a notice shows, in characters.
const NAME_CHARS: usize = 64;

/// [`PUSH_FALLBACK_TEXT`], for the apps.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn push_fallback_text() -> String {
    PUSH_FALLBACK_TEXT.to_owned()
}

fn handle_bytes(handle: &str) -> CoreResult<Vec<u8>> {
    decode("push handle", handle, Some(32))
}

/// The tag the relay puts beside the event id for `handle`:
/// `base64url(SHA-256("hushos-push tag" ‖ 0x00 ‖ handle)[0..16])`, the relay's `handle::tag`.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn push_tag(handle: String) -> CoreResult<String> {
    let bytes = handle_bytes(&handle)?;
    let mut hasher = Sha256::new();
    hasher.update(b"hushos-push tag");
    hasher.update([0u8]);
    hasher.update(&bytes);
    Ok(encode(&hasher.finalize()[..16]))
}

/// Whether a push's tag is `handle`'s: only then is it from this phone's own server and account.
/// A push for another handle (an account signed out of since, a registration replaced) is shown
/// with the fallback text and never fetched for.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn push_tag_matches(handle: String, tag: String) -> bool {
    push_tag(handle).is_ok_and(|own| own == tag)
}

/// Which relays besides [`PUSH_RELAY`] a build may register with.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum PushLocalRelay {
    /// A release build: none.
    None,
    /// A development build: one on this computer (`localhost`, `127.0.0.1`), plain http.
    ThisComputer,
    /// A development build on the Android emulator: also its address for the computer it runs on (`10.0.2.2`).
    ThisComputerFromEmulator,
}

/// Which relay a phone registers with, from what its server says (`relay` in
/// `GET /api/notifications/settings`): [`PUSH_RELAY`] only, or in a development build a relay on
/// this computer over plain http (`local`). `None` turns phone pushes off: the server has none, or
/// names one these apps cannot use, and the push token (which identifies the phone to Apple or
/// Google) is never handed to a host a server chose.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn push_relay_usable(relay: Option<String>, local: PushLocalRelay) -> Option<String> {
    let relay = relay?;
    let trimmed = relay.trim().trim_end_matches('/');
    if trimmed.eq_ignore_ascii_case(PUSH_RELAY) {
        return Some(PUSH_RELAY.to_owned());
    }
    if local == PushLocalRelay::None {
        return None;
    }
    let rest = trimmed.strip_prefix("http://")?;
    let (host, port) = rest.rsplit_once(':')?;
    let local = matches!(host, "localhost" | "127.0.0.1")
        || (host == "10.0.2.2" && local == PushLocalRelay::ThisComputerFromEmulator);
    let port_ok = !port.is_empty() && port.len() <= 5 && port.bytes().all(|b| b.is_ascii_digit());
    (local && port_ok).then(|| format!("http://{host}:{port}"))
}

/// The kinds of event a server sends (`packages/db/src/schema` `NotificationKind`). A kind this
/// build does not know is `Other` and gets the fallback text, so a newer server never breaks a
/// notice.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum PushEventKind {
    NewDevice,
    DeviceRemoved,
    DevicesRemoved,
    PasswordAttempts,
    /// Two-step sign-in's notices (docs/two-step-design.md 7), one for each email it sends.
    TwoStepOn,
    TwoStepOff,
    TwoStepAppAdded,
    TwoStepAppRemoved,
    BackupCodesMade,
    BackupCodeUsed,
    PhraseUsed,
    PhraseReplaced,
    PasswordReset,
    AccountKeyRotated,
    StepFailed,
    ChangeStepFailed,
    TotpFrozen,
    TwoStepKeyAdded,
    TwoStepKeyRemoved,
    KeyCounter,
    /// Approving on another device (docs/two-step-design.md 12): the method's two notices, and
    /// the prompt this phone is pinged for when another device asks.
    TwoStepDeviceAdded,
    TwoStepDeviceRemoved,
    ApprovalRequest,
    Shared,
    FamilyInvitation,
    FamilyWaiting,
    /// This account's links that let people add files, or its family's: files came, and how much of the storage they took.
    LinkFiles,
    LinkQuarter,
    LinkHalf,
    LinkFull,
    /// A family's stand-in (docs/groups-design.md 3.7, "Who is told"): named, and what comes of
    /// their taking the family over. Their words need the family too ([`push_takeover_notice`]).
    StandInNamed,
    TakeoverAsked,
    TakeoverAskedFamily,
    TakeoverSoon,
    TakeoverStopped,
    TakeoverReady,
    TakeoverDone,
    TakeoverDoneFamily,
    Other,
}

/// One event as the phone read it: what its notice needs and nothing more.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct PushEvent {
    pub id: String,
    pub kind: PushEventKind,
    /// `devices-removed`: how many went. `backup-code-used`: how many codes are left, which can
    /// be none. 0 for every other kind.
    pub count: u32,
    /// `shared`: whose share it is, to name them from this phone's own pins.
    pub granter_user_id: Option<String>,
    /// `family-invitation`, `family-waiting` and the eight about a stand-in: the family.
    pub group_id: Option<String>,
    /// `family-waiting`: who waits, so a tap opens Let them in for them (absent on events from
    /// before it was recorded: the family page then opens the oldest waiting).
    pub waiting_user_id: Option<String>,
    /// The four about a link: the folder it is on.
    #[cfg_attr(feature = "uniffi", uniffi(default = None))]
    pub node_id: Option<String>,
    /// The eight about a stand-in, but the two that go only to the stand-in: who it is.
    #[cfg_attr(feature = "uniffi", uniffi(default = None))]
    pub stand_in_user_id: Option<String>,
    /// `takeover-asked`, `takeover-asked-family` and `takeover-soon`: from when they could take over as this
    /// was recorded, in milliseconds since 1970. The family's own time is the one to show.
    #[cfg_attr(feature = "uniffi", uniffi(default = None))]
    pub ready_at: Option<i64>,
    /// `takeover-ready`: when it was recorded, in milliseconds since 1970.
    #[cfg_attr(feature = "uniffi", uniffi(default = None))]
    pub created_at: Option<i64>,
}

fn field_uuid(data: &Value, key: &str, what: &str) -> CoreResult<String> {
    let value = data.get(key).and_then(Value::as_str).ok_or_else(|| input(format!("Invalid {what}.")))?;
    Ok(uuid(value, what)?.to_owned())
}

/* A time as the server writes one, "2027-01-27T14:05:00.000Z". */
fn field_time(of: &Value, key: &str) -> CoreResult<i64> {
    of.get(key).and_then(Value::as_str).and_then(utc_moment).ok_or_else(|| input("Invalid time."))
}

/// Reads `GET /api/notifications/:id`'s answer, `{ notification: { id, kind, createdAt, data } }`.
/// Refused unless it is the event `expected_id` names: a server answering for another event would
/// put that event's words under this push.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn push_event_read(json: String, expected_id: String) -> CoreResult<PushEvent> {
    let body: Value =
        serde_json::from_str(&json).map_err(|_| input("The notification could not be read."))?;
    let event = body.get("notification").ok_or_else(|| input("The notification could not be read."))?;
    let read = event_of(event)?;
    if read.id != expected_id {
        return Err(input("The server answered for another notification."));
    }
    Ok(read)
}

/// The events `GET /api/notifications` handed over, oldest first, and whether more wait.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct PushEventPage {
    pub events: Vec<PushEvent>,
    pub more: bool,
}

/// Reads `GET /api/notifications`' answer, `{ notifications: [...], more }`, for the catch-up an app
/// does when it opens. An event that doesn't read is left out rather than failing the others.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn push_events_read(json: String) -> CoreResult<PushEventPage> {
    let body: Value =
        serde_json::from_str(&json).map_err(|_| input("The notifications could not be read."))?;
    let list = body
        .get("notifications")
        .and_then(Value::as_array)
        .ok_or_else(|| input("The notifications could not be read."))?;
    Ok(PushEventPage {
        events: list.iter().filter_map(|event| event_of(event).ok()).collect(),
        more: body.get("more").and_then(Value::as_bool).unwrap_or(false),
    })
}

fn event_of(event: &Value) -> CoreResult<PushEvent> {
    let id = event.get("id").and_then(Value::as_str).ok_or_else(|| input("Invalid notification id."))?;
    uuid(id, "notification id")?;
    let empty = Value::Object(Default::default());
    let data = event.get("data").unwrap_or(&empty);
    let mut read = PushEvent {
        id: id.to_owned(),
        kind: PushEventKind::Other,
        count: 0,
        granter_user_id: None,
        group_id: None,
        waiting_user_id: None,
        node_id: None,
        stand_in_user_id: None,
        ready_at: None,
        created_at: None,
    };
    match event.get("kind").and_then(Value::as_str) {
        Some("new-device") => read.kind = PushEventKind::NewDevice,
        Some("device-removed") => read.kind = PushEventKind::DeviceRemoved,
        Some("devices-removed") => {
            read.kind = PushEventKind::DevicesRemoved;
            read.count = data
                .get("count")
                .and_then(Value::as_u64)
                .filter(|count| *count >= 1)
                .and_then(|count| u32::try_from(count).ok())
                .ok_or_else(|| input("Invalid number of devices."))?;
        }
        Some("password-attempts") => read.kind = PushEventKind::PasswordAttempts,
        Some("two-step-on") => read.kind = PushEventKind::TwoStepOn,
        Some("two-step-off") => read.kind = PushEventKind::TwoStepOff,
        Some("two-step-app-added") => read.kind = PushEventKind::TwoStepAppAdded,
        Some("two-step-app-removed") => read.kind = PushEventKind::TwoStepAppRemoved,
        Some("backup-codes-made") => read.kind = PushEventKind::BackupCodesMade,
        Some("backup-code-used") => {
            read.kind = PushEventKind::BackupCodeUsed;
            // A set is ten codes and this one was just used: nine at most are left.
            read.count = data
                .get("left")
                .and_then(Value::as_u64)
                .filter(|left| *left <= 9)
                .and_then(|left| u32::try_from(left).ok())
                .ok_or_else(|| input("Invalid number of backup codes."))?;
        }
        Some("phrase-used") => read.kind = PushEventKind::PhraseUsed,
        Some("phrase-replaced") => read.kind = PushEventKind::PhraseReplaced,
        Some("password-reset") => read.kind = PushEventKind::PasswordReset,
        Some("account-key-rotated") => read.kind = PushEventKind::AccountKeyRotated,
        Some("step-failed") => read.kind = PushEventKind::StepFailed,
        Some("change-step-failed") => read.kind = PushEventKind::ChangeStepFailed,
        Some("totp-frozen") => read.kind = PushEventKind::TotpFrozen,
        Some("two-step-key-added") => read.kind = PushEventKind::TwoStepKeyAdded,
        Some("two-step-key-removed") => read.kind = PushEventKind::TwoStepKeyRemoved,
        Some("key-counter") => read.kind = PushEventKind::KeyCounter,
        Some("two-step-device-added") => read.kind = PushEventKind::TwoStepDeviceAdded,
        Some("two-step-device-removed") => read.kind = PushEventKind::TwoStepDeviceRemoved,
        Some("approval-request") => read.kind = PushEventKind::ApprovalRequest,
        Some("shared") => {
            read.kind = PushEventKind::Shared;
            read.granter_user_id = Some(field_uuid(data, "granterUserId", "sharer")?);
        }
        Some("family-invitation") => {
            read.kind = PushEventKind::FamilyInvitation;
            read.group_id = Some(field_uuid(data, "groupId", "family")?);
        }
        Some("family-waiting") => {
            read.kind = PushEventKind::FamilyWaiting;
            read.group_id = Some(field_uuid(data, "groupId", "family")?);
            if data.get("waitingUserId").is_some() {
                read.waiting_user_id = Some(field_uuid(data, "waitingUserId", "person")?);
            }
        }
        Some(kind @ ("link-files" | "link-quarter" | "link-half" | "link-full")) => {
            read.kind = match kind {
                "link-files" => PushEventKind::LinkFiles,
                "link-quarter" => PushEventKind::LinkQuarter,
                "link-half" => PushEventKind::LinkHalf,
                _ => PushEventKind::LinkFull,
            };
            read.node_id = Some(field_uuid(data, "nodeId", "folder")?);
        }
        Some(kind @ ("stand-in-named" | "takeover-ready")) => {
            read.group_id = Some(field_uuid(data, "groupId", "family")?);
            read.kind = PushEventKind::StandInNamed;
            if kind == "takeover-ready" {
                read.kind = PushEventKind::TakeoverReady;
                read.created_at = Some(field_time(event, "createdAt")?);
            }
        }
        Some(kind @ ("takeover-asked" | "takeover-asked-family" | "takeover-soon")) => {
            read.kind = match kind {
                "takeover-asked" => PushEventKind::TakeoverAsked,
                "takeover-soon" => PushEventKind::TakeoverSoon,
                _ => PushEventKind::TakeoverAskedFamily,
            };
            read.group_id = Some(field_uuid(data, "groupId", "family")?);
            read.stand_in_user_id = Some(field_uuid(data, "standInUserId", "person")?);
            read.ready_at = Some(field_time(data, "readyAt")?);
        }
        Some(kind @ ("takeover-stopped" | "takeover-done" | "takeover-done-family")) => {
            read.kind = match kind {
                "takeover-stopped" => PushEventKind::TakeoverStopped,
                "takeover-done" => PushEventKind::TakeoverDone,
                _ => PushEventKind::TakeoverDoneFamily,
            };
            read.group_id = Some(field_uuid(data, "groupId", "family")?);
            read.stand_in_user_id = Some(field_uuid(data, "standInUserId", "person")?);
        }
        Some(_) => {}
        None => return Err(input("The notification could not be read.")),
    }
    Ok(read)
}

/// The notification channel (Android) or thread (iOS) a notice goes in.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum PushChannel {
    Security,
    Shared,
    Families,
    /// The fallback, and kinds this build does not know.
    Other,
}

/// What a tap on the notice opens.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
pub enum PushOpen {
    /// Account, Devices.
    Devices,
    /// Account, where two-step sign-in and the rest of sign-in are.
    Account,
    /// Shared, With me.
    Shared,
    /// Account, Families.
    Families,
    /// The page of the family the event names.
    Family,
    /// The folder the event names.
    Folder,
    /// The app as it was.
    App,
}

/// A notice's words and where it belongs.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct PushNotice {
    /// Empty for the fallback, which is a body alone (the relay's alert has no title).
    pub title: String,
    pub body: String,
    pub channel: PushChannel,
    pub open: PushOpen,
    /// What it is about, where it takes the place of the notice before about the same thing. None stands alone.
    #[cfg_attr(feature = "uniffi", uniffi(default = None))]
    pub about: Option<String>,
}

/// The notice for a push the phone could not read: not its handle's, a fetch that failed, an
/// event gone or of a kind this build does not know.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn push_notice_fallback() -> PushNotice {
    PushNotice {
        title: String::new(),
        body: PUSH_FALLBACK_TEXT.to_owned(),
        channel: PushChannel::Other,
        open: PushOpen::App,
        about: None,
    }
}

/// Unicode's format characters (general category Cf): invisible, and some reorder what follows
/// (U+202E turns "Maya\u{202E}fdp.exe" into "Mayaexe.pdf" on screen). The list is Unicode 16's.
fn is_format(c: char) -> bool {
    matches!(c as u32,
        0x00AD | 0x0600..=0x0605 | 0x061C | 0x06DD | 0x070F | 0x0890..=0x0891 | 0x08E2 | 0x180E
        | 0x200B..=0x200F | 0x202A..=0x202E | 0x2060..=0x2064 | 0x2066..=0x206F | 0xFEFF
        | 0xFFF9..=0xFFFB | 0x110BD | 0x110CD | 0x13430..=0x1343F | 0x1BCA0..=0x1BCA3
        | 0x1D173..=0x1D17A | 0xE0001 | 0xE0020..=0xE007F)
}

/// What someone typed, as one line of what can be seen: format characters dropped, control characters and
/// runs of spaces made one space. None where nothing is left.
fn one_line(text: &str) -> Option<String> {
    let visible: String = text.chars().filter(|c| !is_format(*c)).collect();
    let words = visible.split(|c: char| c.is_whitespace() || c.is_control()).filter(|word| !word.is_empty());
    Some(words.collect::<Vec<_>>().join(" ")).filter(|line| !line.is_empty())
}

/// A person's name as a notice, or a line about who wrote a file, shows it: one line of what can be seen, at
/// most 64 characters. Nothing left reads as no name.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn shown_name(name: &str) -> Option<String> {
    let mut out = one_line(name)?;
    if out.chars().count() > NAME_CHARS {
        out = out.chars().take(NAME_CHARS - 1).collect::<String>().trim_end().to_owned();
        out.push('…');
    }
    Some(out)
}

/// A person's address beside their name: one line of what can be seen, and whole, since it is what tells two
/// people apart. A line with little room cuts it itself, in its middle.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn shown_address(address: &str) -> Option<String> {
    one_line(address)
}

/// The words for an event, the web's `noticeFor`. `checked_sender` is the sharer's name only when
/// this phone holds a pin of them that this person verified by words themselves (not one trusted
/// through a family, not a first-seen pin, whose name is whatever the sharer called themselves);
/// otherwise `None`, and the notice says "Someone", so a stranger's words never reach the lock
/// screen.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn push_notice(event: PushEvent, checked_sender: Option<String>) -> PushNotice {
    let notice = |title: &str, body: String, channel, open| PushNotice {
        title: title.to_owned(),
        body,
        channel,
        open,
        about: None,
    };
    let two_step =
        |title: &str, body: &str| notice(title, body.to_owned(), PushChannel::Security, PushOpen::Account);
    let link_storage = |body: &str| notice("Storage", body.to_owned(), PushChannel::Shared, PushOpen::Folder);
    match event.kind {
        PushEventKind::NewDevice => notice(
            "New sign-in",
            "A new device signed in to your account.".to_owned(),
            PushChannel::Security,
            PushOpen::Devices,
        ),
        PushEventKind::DeviceRemoved => notice(
            "Device removed",
            "A device was removed from your account.".to_owned(),
            PushChannel::Security,
            PushOpen::Devices,
        ),
        PushEventKind::DevicesRemoved => notice(
            "Devices removed",
            if event.count == 1 {
                "1 device was removed from your account.".to_owned()
            } else {
                format!("{} devices were removed from your account.", event.count)
            },
            PushChannel::Security,
            PushOpen::Devices,
        ),
        PushEventKind::PasswordAttempts => notice(
            "Password attempts",
            "Someone kept trying to confirm your password.".to_owned(),
            PushChannel::Security,
            PushOpen::Devices,
        ),
        // Two-step sign-in's notices: each says what its email's subject says, and never names a
        // device or a method anyone named (docs/two-step-design.md 7).
        PushEventKind::TwoStepOn => two_step("Two-step sign-in", "Two-step sign-in is on."),
        PushEventKind::TwoStepOff => two_step("Two-step sign-in", "Two-step sign-in is off."),
        PushEventKind::TwoStepAppAdded => two_step("Two-step sign-in", "An authenticator app was added."),
        PushEventKind::TwoStepAppRemoved => two_step("Two-step sign-in", "An authenticator app was removed."),
        PushEventKind::BackupCodesMade => two_step("Backup codes", "New backup codes were made."),
        PushEventKind::BackupCodeUsed => notice(
            "Backup codes",
            match event.count {
                0 => "A backup code was used. None are left.".to_owned(),
                1 => "A backup code was used. 1 is left.".to_owned(),
                left => format!("A backup code was used. {left} are left."),
            },
            PushChannel::Security,
            PushOpen::Account,
        ),
        PushEventKind::PhraseUsed => {
            two_step("Recovery phrase", "Your recovery phrase was used as your second step.")
        }
        PushEventKind::PhraseReplaced => two_step("Recovery phrase", "Your recovery phrase was replaced."),
        PushEventKind::PasswordReset => {
            two_step("Password reset", "Your password was reset with your recovery phrase.")
        }
        PushEventKind::AccountKeyRotated => two_step("Account key", "Your account key was rotated."),
        PushEventKind::StepFailed => {
            two_step("Sign-in attempt", "Someone used your password but didn’t pass the second step.")
        }
        PushEventKind::ChangeStepFailed => two_step(
            "Change attempt",
            "Someone tried to change your account but didn’t pass the second step.",
        ),
        PushEventKind::TotpFrozen => two_step(
            "Authenticator app paused",
            "Your authenticator app is paused on devices HushOS doesn’t recognise.",
        ),
        PushEventKind::TwoStepKeyAdded => {
            two_step("Two-step sign-in", "A passkey or security key was added.")
        }
        PushEventKind::TwoStepKeyRemoved => {
            two_step("Two-step sign-in", "A passkey or security key was removed.")
        }
        PushEventKind::KeyCounter => {
            two_step("Security key", "One of your security keys may have been copied.")
        }
        PushEventKind::TwoStepDeviceAdded => two_step("Two-step sign-in", "Approve on another device is on."),
        PushEventKind::TwoStepDeviceRemoved => {
            two_step("Two-step sign-in", "Approve on another device is off.")
        }
        // The prompt names no device and no place: the app shows those, from its own session,
        // where the person answers (Account, Your devices).
        PushEventKind::ApprovalRequest => notice(
            "Confirm it’s you",
            "Is it you? Open HushOS to answer.".to_owned(),
            PushChannel::Security,
            PushOpen::Devices,
        ),
        PushEventKind::Shared => notice(
            "Shared with you",
            match checked_sender.as_deref().and_then(shown_name) {
                Some(name) => format!("{name} shared something with you."),
                None => "Someone shared something with you.".to_owned(),
            },
            PushChannel::Shared,
            PushOpen::Shared,
        ),
        PushEventKind::FamilyInvitation => notice(
            "Family invitation",
            "You’re invited to join a family.".to_owned(),
            PushChannel::Families,
            PushOpen::Families,
        ),
        PushEventKind::FamilyWaiting => notice(
            "Family",
            "Someone is waiting to join your family.".to_owned(),
            PushChannel::Families,
            PushOpen::Families,
        ),
        // Nothing of whose link or what came: the sender, the names and the folder's are for the unlocked app.
        PushEventKind::LinkFiles => notice(
            "New files",
            "New files came through a link.".to_owned(),
            PushChannel::Shared,
            PushOpen::Folder,
        ),
        PushEventKind::LinkQuarter => link_storage("A link has used a quarter of the storage."),
        PushEventKind::LinkHalf => link_storage("A link has used half of the storage."),
        PushEventKind::LinkFull => link_storage("A link had no room for a file."),
        // Without the family there is nothing true to say of these: push_takeover_notice.
        PushEventKind::StandInNamed
        | PushEventKind::TakeoverAsked
        | PushEventKind::TakeoverAskedFamily
        | PushEventKind::TakeoverSoon
        | PushEventKind::TakeoverStopped
        | PushEventKind::TakeoverReady
        | PushEventKind::TakeoverDone
        | PushEventKind::TakeoverDoneFamily
        | PushEventKind::Other => push_notice_fallback(),
    }
}

/// What the server says now of the family a notice about its stand-in names (route 3).
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct PushFamily {
    pub id: String,
    pub name: String,
    pub members: Vec<PushFamilyMember>,
    /// Who is taking it over, while somebody is.
    pub takeover: Option<PushTakeover>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct PushFamilyMember {
    pub user_id: String,
    pub name: String,
    /// In the family now, and managing it.
    pub manages: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct PushTakeover {
    pub user_id: String,
    /// From when they can, in milliseconds since 1970.
    pub ready_at: i64,
}

/// Whether an event's words need its family, read over the session the event was read over.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn push_needs_family(kind: PushEventKind) -> bool {
    use PushEventKind::*;
    matches!(
        kind,
        StandInNamed
            | TakeoverAsked
            | TakeoverAskedFamily
            | TakeoverSoon
            | TakeoverStopped
            | TakeoverReady
            | TakeoverDone
            | TakeoverDoneFamily
    )
}

/// Reads `GET /api/groups/:id`'s answer for such a notice. Refused unless it is the family `expected_id` names.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn push_family_read(json: String, expected_id: String) -> CoreResult<PushFamily> {
    let unread = || input("The family could not be read.");
    let body: Value = serde_json::from_str(&json).map_err(|_| unread())?;
    let text = |of: &Value, key: &str| of.get(key).and_then(Value::as_str).map(str::to_owned);
    let group = body.get("group").ok_or_else(unread)?;
    let id = field_uuid(group, "id", "family")?;
    if id != expected_id {
        return Err(input("The server answered for another family."));
    }
    let members = body.get("members").and_then(Value::as_array).ok_or_else(unread)?;
    let members = members.iter().map(|member| {
        let roles = member.get("roles").and_then(Value::as_array).ok_or_else(unread)?;
        Ok(PushFamilyMember {
            user_id: field_uuid(member, "userId", "person")?,
            name: text(member, "name").ok_or_else(unread)?,
            manages: text(member, "state").as_deref() == Some("active")
                && roles.iter().any(|role| role.as_str() == Some("members")),
        })
    });
    let takeover = body.get("takeover").filter(|running| !running.is_null()).map(|running| {
        Ok::<_, CoreError>(PushTakeover {
            user_id: field_uuid(running, "userId", "person")?,
            ready_at: field_time(running, "readyAt")?,
        })
    });
    Ok(PushFamily {
        id,
        name: text(group, "name").ok_or_else(unread)?,
        members: members.collect::<CoreResult<_>>()?,
        takeover: takeover.transpose()?,
    })
}

const DAY_MS: i64 = 24 * 3_600_000;

/// The words for an event about a family's stand-in, the web's `takeoverNotice`: `family` is what the server says of
/// it now, `me` this account, and `from` the family's `ready_at` as this phone writes a day and an hour in its own
/// time zone. It goes by the event's kind, never by what this person is in the family by now.
///
/// A push can arrive a day late, so what it asks of somebody is said only while the family still has that take-over,
/// and "now manages" only of somebody who does. Otherwise it is the fallback, as with no answer about the family.
///
/// With `named` false (App lock is on) no person and no family is named. Then only what somebody who manages the
/// family has to act on is said at all.
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn push_takeover_notice(
    event: PushEvent,
    me: String,
    family: Option<PushFamily>,
    from: Option<String>,
    named: bool,
) -> PushNotice {
    takeover_words(&event, &me, family.as_ref(), from.as_deref(), named).unwrap_or_else(push_notice_fallback)
}

fn takeover_words(
    event: &PushEvent,
    me: &str,
    family: Option<&PushFamily>,
    from: Option<&str>,
    named: bool,
) -> Option<PushNotice> {
    use PushEventKind::*;
    let at = family?;
    let group_id = event.group_id.as_deref().filter(|id| *id == at.id)?;
    let says = |body: String| {
        Some(PushNotice {
            title: "Family".to_owned(),
            body,
            // The server's classes (packages/db/src/notifications.ts): these three can't be turned off.
            channel: match event.kind {
                TakeoverAsked | TakeoverSoon | TakeoverDone => PushChannel::Security,
                _ => PushChannel::Families,
            },
            open: PushOpen::Family,
            about: Some(format!("takeover:{group_id}")),
        })
    };
    let own = event.stand_in_user_id.as_deref() == Some(me);
    // The take-over the event tells of, if it still runs: its day can move on, and never comes sooner.
    let runs = at.takeover.as_ref().is_some_and(|running| {
        event.stand_in_user_id.as_ref() == Some(&running.user_id)
            && event.ready_at.is_some_and(|told| running.ready_at >= told)
    });
    if !named {
        let act = matches!(event.kind, TakeoverAsked | TakeoverSoon) && !own && runs;
        return act
            .then(|| says("Someone asked to take over your family. Open HushOS to stop this.".to_owned()))?;
    }
    let family = shown_name(&at.name)?;
    match event.kind {
        StandInNamed => return says(format!("You’re the stand-in for {family}.")),
        TakeoverReady => {
            // One asked for again since is due 30 days later. The two times come from two of the server's clocks,
            // so a day either way says nothing.
            let running = at.takeover.as_ref().filter(|running| running.user_id == me)?;
            let due = running.ready_at.saturating_sub(event.created_at?) < DAY_MS;
            return due.then(|| says(format!("You can take over {family} now.")))?;
        }
        _ => {}
    }
    let stand_in =
        at.members.iter().find(|member| Some(&member.user_id) == event.stand_in_user_id.as_ref())?;
    let sam = shown_name(shown_name(&stand_in.name)?.split(' ').next()?)?;
    match event.kind {
        TakeoverAsked | TakeoverSoon if runs => {
            let from = from?;
            says(if own {
                format!("You asked to take over {family}. You can from {from}.")
            } else {
                format!(
                    "{sam} asked to take over {family}. Open HushOS to stop this. Otherwise {sam} can from {from}."
                )
            })
        }
        TakeoverAskedFamily if runs => says(format!("{sam} asked to take over {family}.")),
        TakeoverStopped => says(format!("{sam}’s takeover was stopped.")),
        TakeoverDone | TakeoverDoneFamily if stand_in.manages => says(if own {
            format!("You now manage {family}.")
        } else {
            format!("{sam} now manages {family}.")
        }),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ZERO_HANDLE: &str = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    const COUNTING_HANDLE: &str = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
    const ID: &str = "0f8e2a4c-1b3d-4e5f-8a9b-0c1d2e3f4a5b";
    const MAYA: &str = "6c1f0a3e-2b4d-4c5e-9f60-718293a4b5c6";

    fn event(kind: &str, data: &str) -> String {
        format!(
            r#"{{"notification":{{"id":"{ID}","kind":"{kind}","createdAt":"2026-11-09T10:00:00.000Z","data":{data}}}}}"#
        )
    }

    // Vectors worked out apart from this code (Python's hashlib), so a changed domain, a missing
    // 0x00 or a tag of the wrong length fails here before any push is shown generic.
    #[test]
    fn the_tag_is_the_relays() {
        assert_eq!(push_tag(ZERO_HANDLE.into()).unwrap(), "nyrW0f083uUoLEZY9MnvdA");
        assert_eq!(push_tag(COUNTING_HANDLE.into()).unwrap(), "RJpyedHO9-nnaWbVsgULiA");
    }

    #[test]
    fn a_tag_matches_only_its_own_handle() {
        let tag = push_tag(COUNTING_HANDLE.into()).unwrap();
        assert!(push_tag_matches(COUNTING_HANDLE.into(), tag.clone()));
        assert!(!push_tag_matches(ZERO_HANDLE.into(), tag.clone()));
        // A handle the relay would never have given (31 bytes, padded) matches nothing.
        assert!(!push_tag_matches("AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHg".into(), tag.clone()));
        assert!(!push_tag_matches(format!("{COUNTING_HANDLE}="), tag));
        assert!(!push_tag_matches(COUNTING_HANDLE.into(), String::new()));
    }

    #[test]
    fn only_hushos_relay_is_used_by_a_release_build() {
        assert_eq!(
            push_relay_usable(Some("https://push.hushos.com".into()), PushLocalRelay::None).as_deref(),
            Some(PUSH_RELAY)
        );
        assert_eq!(
            push_relay_usable(Some("https://PUSH.hushos.com/".into()), PushLocalRelay::None).as_deref(),
            Some(PUSH_RELAY)
        );
        assert_eq!(push_relay_usable(None, PushLocalRelay::None), None);
        for other in [
            "http://push.hushos.com",
            "https://push.hushos.com.example.org",
            "https://push.hushos.com@example.org",
            "https://example.org",
            "https://push.hushos.com/v1",
            "http://localhost:8080",
            "",
        ] {
            assert_eq!(push_relay_usable(Some(other.into()), PushLocalRelay::None), None, "{other}");
        }
    }

    #[test]
    fn a_development_build_also_takes_a_relay_on_this_computer() {
        use PushLocalRelay::{ThisComputer, ThisComputerFromEmulator};
        // A development build still takes HushOS's own relay.
        assert_eq!(push_relay_usable(Some(PUSH_RELAY.into()), ThisComputer).as_deref(), Some(PUSH_RELAY));
        assert_eq!(
            push_relay_usable(Some("http://localhost:8080/".into()), ThisComputer).as_deref(),
            Some("http://localhost:8080")
        );
        assert_eq!(
            push_relay_usable(Some("http://127.0.0.1:8080".into()), ThisComputer).as_deref(),
            Some("http://127.0.0.1:8080")
        );
        // 10.0.2.2 is the emulator's name for its computer; anywhere else it is some other machine.
        assert_eq!(push_relay_usable(Some("http://10.0.2.2:8080".into()), ThisComputer), None);
        assert_eq!(
            push_relay_usable(Some("http://10.0.2.2:8080".into()), ThisComputerFromEmulator).as_deref(),
            Some("http://10.0.2.2:8080")
        );
        for other in [
            "http://localhost",
            "http://localhost:",
            "http://localhost:80a",
            "http://localhost.example.org:8080",
            "http://example.org:8080",
            "http://localhost:8080/path",
            "https://localhost:8080",
        ] {
            assert_eq!(push_relay_usable(Some(other.into()), ThisComputerFromEmulator), None, "{other}");
        }
    }

    #[test]
    fn an_answer_for_another_event_is_refused() {
        let other = "1f8e2a4c-1b3d-4e5f-8a9b-0c1d2e3f4a5b";
        assert!(push_event_read(event("new-device", "{}"), other.into()).is_err());
        assert!(push_event_read(event("new-device", "{}"), ID.to_uppercase()).is_err());
        assert_eq!(
            push_event_read(event("new-device", "{}"), ID.into()).unwrap().kind,
            PushEventKind::NewDevice
        );
    }

    #[test]
    fn events_are_read_with_what_their_notice_needs() {
        let shared = push_event_read(
            event("shared", &format!(r#"{{"granterUserId":"{MAYA}","shareId":"{ID}","role":"viewer"}}"#)),
            ID.into(),
        )
        .unwrap();
        assert_eq!((shared.kind, shared.granter_user_id.as_deref()), (PushEventKind::Shared, Some(MAYA)));
        let removed = push_event_read(event("devices-removed", r#"{"count":3}"#), ID.into()).unwrap();
        assert_eq!((removed.kind, removed.count), (PushEventKind::DevicesRemoved, 3));
        let waiting =
            push_event_read(event("family-waiting", &format!(r#"{{"groupId":"{MAYA}"}}"#)), ID.into())
                .unwrap();
        assert_eq!((waiting.kind, waiting.group_id.as_deref()), (PushEventKind::FamilyWaiting, Some(MAYA)));
        // From before who waits was recorded: none named, and the page opens the oldest waiting.
        assert_eq!(waiting.waiting_user_id, None);
        let named = push_event_read(
            event("family-waiting", &format!(r#"{{"groupId":"{MAYA}","waitingUserId":"{ID}"}}"#)),
            ID.into(),
        )
        .unwrap();
        assert_eq!(named.waiting_user_id.as_deref(), Some(ID));
        // A waiting person who is not an id names nobody: the event is not read.
        let garbled = event("family-waiting", &format!(r#"{{"groupId":"{MAYA}","waitingUserId":"Sam"}}"#));
        assert!(push_event_read(garbled, ID.into()).is_err());
        // A shared event naming no one, or something that is not an id, is not read as anyone's.
        assert!(push_event_read(event("shared", "{}"), ID.into()).is_err());
        assert!(push_event_read(event("shared", r#"{"granterUserId":"Maya"}"#), ID.into()).is_err());
        assert!(push_event_read(event("devices-removed", r#"{"count":0}"#), ID.into()).is_err());
        // A backup code used: how many are left, none included, and never more than a set holds.
        for left in [0, 1, 9] {
            let used =
                push_event_read(event("backup-code-used", &format!(r#"{{"left":{left}}}"#)), ID.into())
                    .unwrap();
            assert_eq!((used.kind, used.count), (PushEventKind::BackupCodeUsed, left));
        }
        for data in ["{}", r#"{"left":10}"#, r#"{"left":-1}"#, r#"{"left":"3"}"#, r#"{"count":3}"#] {
            assert!(push_event_read(event("backup-code-used", data), ID.into()).is_err(), "{data}");
        }
        assert!(push_event_read("not json".into(), ID.into()).is_err());
        assert!(push_event_read(r#"{"notifications":[]}"#.into(), ID.into()).is_err());
        // An event that names no kind is not taken for one of a kind this build doesn't know.
        let kindless = format!(
            r#"{{"notification":{{"id":"{ID}","createdAt":"2026-11-09T10:00:00.000Z","data":{{}}}}}}"#
        );
        assert!(push_event_read(kindless, ID.into()).is_err());
    }

    #[test]
    fn a_catch_up_list_keeps_the_events_that_read() {
        let page = push_events_read(format!(
            r#"{{"notifications":[
                {{"id":"{ID}","kind":"new-device","createdAt":"x","data":{{}}}},
                {{"id":"not-an-id","kind":"new-device","data":{{}}}},
                {{"id":"{MAYA}","kind":"shared","data":{{"granterUserId":"Maya"}}}},
                {{"id":"{MAYA}","kind":"devices-removed","data":{{"count":2}}}}
            ],"more":true}}"#
        ))
        .unwrap();
        assert!(page.more);
        assert_eq!(
            page.events.iter().map(|e| (e.id.as_str(), e.kind)).collect::<Vec<_>>(),
            vec![(ID, PushEventKind::NewDevice), (MAYA, PushEventKind::DevicesRemoved)]
        );
        assert!(!push_events_read(r#"{"notifications":[]}"#.into()).unwrap().more);
        assert!(push_events_read(r#"{"notification":{}}"#.into()).is_err());
    }

    #[test]
    fn a_kind_this_build_does_not_know_gets_the_fallback() {
        let read = push_event_read(event("a-kind-from-later", r#"{"anything":1}"#), ID.into()).unwrap();
        assert_eq!(read.kind, PushEventKind::Other);
        assert_eq!(push_notice(read, Some("Maya".into())), push_notice_fallback());
    }

    #[test]
    fn the_sharer_is_named_only_when_checked() {
        let shared =
            push_event_read(event("shared", &format!(r#"{{"granterUserId":"{MAYA}"}}"#)), ID.into()).unwrap();
        assert_eq!(
            push_notice(shared.clone(), Some("Maya Lind".into())).body,
            "Maya Lind shared something with you."
        );
        assert_eq!(push_notice(shared.clone(), None).body, "Someone shared something with you.");
        // A name that is only blanks names nobody; one with line breaks stays on one line.
        assert_eq!(
            push_notice(shared.clone(), Some(" \n\t ".into())).body,
            "Someone shared something with you."
        );
        assert_eq!(
            push_notice(shared.clone(), Some("Maya\nYour account is locked".into())).body,
            "Maya Your account is locked shared something with you."
        );
        // Format characters are invisible or reorder what follows: dropped, never shown.
        assert_eq!(
            push_notice(shared.clone(), Some("Maya\u{202E}fdp.exe".into())).body,
            "Mayafdp.exe shared something with you."
        );
        assert_eq!(
            push_notice(shared.clone(), Some("\u{200B}\u{2066}\u{FEFF}".into())).body,
            "Someone shared something with you."
        );
        assert_eq!(
            push_notice(shared.clone(), Some("Ma\u{00AD}ya\u{E0041}".into())).body,
            "Maya shared something with you."
        );
        let long = push_notice(shared.clone(), Some("M".repeat(500))).body;
        assert_eq!(long, format!("{}… shared something with you.", "M".repeat(63)));
        let notice = push_notice(shared, None);
        assert_eq!(
            (notice.title.as_str(), notice.channel, notice.open),
            ("Shared with you", PushChannel::Shared, PushOpen::Shared)
        );
    }

    #[test]
    fn security_notices_go_in_their_own_channel_and_open_devices() {
        for (kind, data, title, body) in [
            ("new-device", "{}", "New sign-in", "A new device signed in to your account."),
            ("device-removed", "{}", "Device removed", "A device was removed from your account."),
            (
                "devices-removed",
                r#"{"count":1}"#,
                "Devices removed",
                "1 device was removed from your account.",
            ),
            (
                "devices-removed",
                r#"{"count":4}"#,
                "Devices removed",
                "4 devices were removed from your account.",
            ),
            ("password-attempts", "{}", "Password attempts", "Someone kept trying to confirm your password."),
        ] {
            let notice =
                push_notice(push_event_read(event(kind, data), ID.into()).unwrap(), Some("Maya".into()));
            assert_eq!(
                (notice.title.as_str(), notice.body.as_str(), notice.channel, notice.open),
                (title, body, PushChannel::Security, PushOpen::Devices),
                "{kind}"
            );
        }
    }

    // The words are the web's (apps/web/src/lib/account/web-push.ts) and say what each email's subject
    // says. A stranger's words (a "checked sender" that has no place here) never reach them.
    #[test]
    fn two_step_notices_say_what_their_email_says_and_open_the_account() {
        for (kind, data, title, body) in [
            ("two-step-on", "{}", "Two-step sign-in", "Two-step sign-in is on."),
            ("two-step-off", "{}", "Two-step sign-in", "Two-step sign-in is off."),
            ("two-step-app-added", "{}", "Two-step sign-in", "An authenticator app was added."),
            ("two-step-app-removed", "{}", "Two-step sign-in", "An authenticator app was removed."),
            ("backup-codes-made", "{}", "Backup codes", "New backup codes were made."),
            ("backup-code-used", r#"{"left":7}"#, "Backup codes", "A backup code was used. 7 are left."),
            ("backup-code-used", r#"{"left":1}"#, "Backup codes", "A backup code was used. 1 is left."),
            ("backup-code-used", r#"{"left":0}"#, "Backup codes", "A backup code was used. None are left."),
            ("phrase-used", "{}", "Recovery phrase", "Your recovery phrase was used as your second step."),
            ("phrase-replaced", "{}", "Recovery phrase", "Your recovery phrase was replaced."),
            ("password-reset", "{}", "Password reset", "Your password was reset with your recovery phrase."),
            ("account-key-rotated", "{}", "Account key", "Your account key was rotated."),
            (
                "step-failed",
                "{}",
                "Sign-in attempt",
                "Someone used your password but didn’t pass the second step.",
            ),
            (
                "change-step-failed",
                "{}",
                "Change attempt",
                "Someone tried to change your account but didn’t pass the second step.",
            ),
            (
                "totp-frozen",
                "{}",
                "Authenticator app paused",
                "Your authenticator app is paused on devices HushOS doesn’t recognise.",
            ),
            ("two-step-key-added", "{}", "Two-step sign-in", "A passkey or security key was added."),
            ("two-step-key-removed", "{}", "Two-step sign-in", "A passkey or security key was removed."),
            ("key-counter", "{}", "Security key", "One of your security keys may have been copied."),
            ("two-step-device-added", "{}", "Two-step sign-in", "Approve on another device is on."),
            ("two-step-device-removed", "{}", "Two-step sign-in", "Approve on another device is off."),
        ] {
            let read = push_event_read(event(kind, data), ID.into()).unwrap();
            assert_ne!(read.kind, PushEventKind::Other, "{kind}");
            let notice = push_notice(read, Some("Maya".into()));
            assert_eq!(
                (notice.title.as_str(), notice.body.as_str(), notice.channel, notice.open),
                (title, body, PushChannel::Security, PushOpen::Account),
                "{kind}"
            );
            assert!(!notice.body.contains("Maya"), "{kind}");
        }
        // A method's or a device's name is whatever its owner typed. Sent along with an event, it
        // is not read: the words stay the ones above.
        let named = push_notice(
            push_event_read(
                event(
                    "two-step-app-removed",
                    r#"{"name":"HushOS Support, call 5550100","device":"evil.example"}"#,
                ),
                ID.into(),
            )
            .unwrap(),
            None,
        );
        assert_eq!(named.body, "An authenticator app was removed.");
    }

    // The prompt is the one notice here a stranger with the password can raise: it says the
    // same thing whatever the event carries, and opens the list of devices, where it is answered.
    #[test]
    fn an_approval_prompt_names_nothing_and_opens_the_devices() {
        for data in ["{}", r#"{"name":"HushOS Support, call 5550100","location":"Lyon"}"#] {
            let read = push_event_read(event("approval-request", data), ID.into()).unwrap();
            assert_eq!(read.kind, PushEventKind::ApprovalRequest);
            let notice = push_notice(read, Some("Maya".into()));
            assert_eq!(
                (notice.title.as_str(), notice.body.as_str(), notice.channel, notice.open),
                (
                    "Confirm it’s you",
                    "Is it you? Open HushOS to answer.",
                    PushChannel::Security,
                    PushOpen::Devices,
                )
            );
        }
    }

    // The words are the web's, and a tap opens the folder the event names: an event without one isn't a notice.
    #[test]
    fn a_links_notices_say_no_name_and_open_its_folder() {
        for (kind, title, body) in [
            ("link-files", "New files", "New files came through a link."),
            ("link-quarter", "Storage", "A link has used a quarter of the storage."),
            ("link-half", "Storage", "A link has used half of the storage."),
            ("link-full", "Storage", "A link had no room for a file."),
        ] {
            let data = format!(r#"{{"workspaceId":"{ID}","nodeId":"{MAYA}","title":"Maya’s photos"}}"#);
            let read = push_event_read(event(kind, &data), ID.into()).unwrap();
            assert_eq!(read.node_id.as_deref(), Some(MAYA), "{kind}");
            let notice = push_notice(read, Some("Maya".into()));
            assert_eq!(
                (notice.title.as_str(), notice.body.as_str(), notice.channel, notice.open),
                (title, body, PushChannel::Shared, PushOpen::Folder),
                "{kind}"
            );
            for data in ["{}", r#"{"nodeId":"../etc"}"#] {
                assert!(push_event_read(event(kind, data), ID.into()).is_err(), "{kind} {data}");
            }
        }
    }

    #[test]
    fn family_notices_never_carry_the_inviters_words() {
        let group = format!(r#"{{"groupId":"{MAYA}","invitationId":"{ID}"}}"#);
        let invited = push_notice(
            push_event_read(event("family-invitation", &group), ID.into()).unwrap(),
            Some("Maya".into()),
        );
        assert_eq!(
            (invited.title.as_str(), invited.body.as_str()),
            ("Family invitation", "You’re invited to join a family.")
        );
        assert_eq!((invited.channel, invited.open), (PushChannel::Families, PushOpen::Families));
        let waiting = push_notice(push_event_read(event("family-waiting", &group), ID.into()).unwrap(), None);
        assert_eq!(
            (waiting.title.as_str(), waiting.body.as_str()),
            ("Family", "Someone is waiting to join your family.")
        );
    }

    const FAMILY: &str = "7d2e1b4f-3c5e-4d6f-8071-8293a4b5c6d7";
    const SAM: &str = "8e3f2c50-4d6f-4e70-9182-93a4b5c6d7e8";
    const DUE: &str = "2027-01-27T14:05:00.000Z";

    fn stand_in(kind: &str, data: &str) -> PushEvent {
        push_event_read(event(kind, &data.replace('S', SAM).replace('F', FAMILY)), ID.into()).unwrap()
    }

    /* Maya manages the family and Sam doesn't; `takeover` is what runs. */
    fn walkers(sams_roles: &str, takeover: &str) -> Option<PushFamily> {
        let json = format!(
            r#"{{"group":{{"id":"{FAMILY}","name":"Walker"}},"members":[
                {{"userId":"{MAYA}","name":"Maya Walker","email":null,"state":"active","roles":["members","billing"]}},
                {{"userId":"{SAM}","name":"Sam Lee","email":null,"state":"active","roles":[{sams_roles}]}}
            ],"seats":{{"used":2,"limit":4}}{takeover}}}"#
        );
        Some(push_family_read(json, FAMILY.into()).unwrap())
    }

    fn running(user: &str, ready_at: &str) -> Option<PushFamily> {
        walkers("", &format!(r#","takeover":{{"userId":"{user}","readyAt":"{ready_at}"}}"#))
    }

    const ASKED: &str = r#"{"groupId":"F","standInUserId":"S","readyAt":"2027-01-27T14:05:00.000Z"}"#;
    const WHO: &str = r#"{"groupId":"F","standInUserId":"S"}"#;

    // The words are the web's (takeoverNotice, web-push.ts): each to whoever gets it.
    #[test]
    fn a_stand_ins_notices_say_what_the_family_says_now() {
        let runs = || running(SAM, DUE);
        let done = || walkers(r#""members""#, "");
        for (kind, data, me, family, body, channel) in [
            ("stand-in-named", r#"{"groupId":"F"}"#, SAM, walkers("", ""), "You’re the stand-in for Walker.", PushChannel::Families),
            ("takeover-asked", ASKED, MAYA, runs(), "Sam asked to take over Walker. Open HushOS to stop this. Otherwise Sam can from 27 January, 14:05.", PushChannel::Security),
            ("takeover-soon", ASKED, MAYA, runs(), "Sam asked to take over Walker. Open HushOS to stop this. Otherwise Sam can from 27 January, 14:05.", PushChannel::Security),
            ("takeover-asked", ASKED, SAM, runs(), "You asked to take over Walker. You can from 27 January, 14:05.", PushChannel::Security),
            ("takeover-asked-family", ASKED, MAYA, runs(), "Sam asked to take over Walker.", PushChannel::Families),
            ("takeover-stopped", WHO, MAYA, walkers("", ""), "Sam’s takeover was stopped.", PushChannel::Families),
            ("takeover-done", WHO, MAYA, done(), "Sam now manages Walker.", PushChannel::Security),
            ("takeover-done", WHO, SAM, done(), "You now manage Walker.", PushChannel::Security),
            ("takeover-done-family", WHO, MAYA, done(), "Sam now manages Walker.", PushChannel::Families),
        ] {
            let read = stand_in(kind, data);
            assert!(push_needs_family(read.kind), "{kind}");
            // Without the family nothing is said of it.
            assert_eq!(push_notice(read.clone(), Some("Maya".into())), push_notice_fallback(), "{kind}");
            let from = Some("27 January, 14:05".to_owned());
            let notice = push_takeover_notice(read, me.into(), family, from, true);
            assert_eq!((notice.title.as_str(), notice.body.as_str()), ("Family", body), "{kind}");
            assert_eq!((notice.channel, notice.open), (channel, PushOpen::Family), "{kind}");
            assert_eq!(notice.about, Some(format!("takeover:{FAMILY}")), "{kind}");
        }
    }

    #[test]
    fn a_late_stand_in_notice_asks_nobody_for_what_is_over() {
        let general = |read: PushEvent, me: &str, family| {
            let kind = read.kind;
            let said = push_takeover_notice(read, me.into(), family, Some("now".into()), true);
            assert_eq!(said, push_notice_fallback(), "{kind:?}");
        };
        for kind in ["takeover-asked", "takeover-soon", "takeover-asked-family"] {
            // It ended, somebody else's runs, an earlier one than this tells of, and no answer about the family.
            general(stand_in(kind, ASKED), MAYA, walkers("", ""));
            general(stand_in(kind, ASKED), MAYA, running(MAYA, DUE));
            general(stand_in(kind, ASKED), MAYA, running(SAM, "2027-01-27T14:04:59.999Z"));
            general(stand_in(kind, ASKED), MAYA, None);
        }
        // Its day moved on: the family's own time is the one said.
        let moved = running(SAM, "2027-01-28T14:05:00.000Z");
        let said = push_takeover_notice(
            stand_in("takeover-soon", ASKED),
            MAYA.into(),
            moved,
            Some("28 January, 14:05".into()),
            true,
        );
        assert!(said.body.ends_with("Sam can from 28 January, 14:05."), "{}", said.body);
        // Sam manages nothing (any more).
        general(stand_in("takeover-done", WHO), MAYA, walkers("", ""));
        general(stand_in("takeover-done-family", WHO), MAYA, walkers("", ""));
        // The event is from 9 November 2026, 10:00: one due by then, not one asked for again since.
        let ready = |at: &str, me: &str| {
            push_takeover_notice(
                stand_in("takeover-ready", r#"{"groupId":"F"}"#),
                me.into(),
                running(SAM, at),
                None,
                true,
            )
        };
        assert_eq!(ready("2026-11-10T09:59:59.999Z", SAM).body, "You can take over Walker now.");
        assert_eq!(ready("2026-11-10T10:00:00.000Z", SAM), push_notice_fallback());
        assert_eq!(ready("2026-11-09T10:00:00.000Z", MAYA), push_notice_fallback());
        // Another family's answer is nobody's news.
        assert!(push_family_read(
            r#"{"group":{"id":"F","name":"W"},"members":[]}"#.replace('F', MAYA),
            FAMILY.into()
        )
        .is_err());
    }

    // Read over the lock screen with App lock on: no person, no family, and only what somebody has to act on.
    #[test]
    fn a_locked_phone_names_nobody_in_a_stand_ins_notice() {
        let said = |kind: &str, data: &str, me: &str, family| {
            push_takeover_notice(
                stand_in(kind, data),
                me.into(),
                family,
                Some("27 January, 14:05".into()),
                false,
            )
        };
        for kind in ["takeover-asked", "takeover-soon"] {
            let notice = said(kind, ASKED, MAYA, running(SAM, DUE));
            assert_eq!(
                notice.body, "Someone asked to take over your family. Open HushOS to stop this.",
                "{kind}"
            );
            // Whoever asked has nothing to stop, and what ended is over behind a lock too.
            assert_eq!(said(kind, ASKED, SAM, running(SAM, DUE)), push_notice_fallback(), "{kind}");
            assert_eq!(said(kind, ASKED, MAYA, walkers("", "")), push_notice_fallback(), "{kind}");
        }
        let managed = walkers(r#""members""#, "");
        for (kind, data, me, family) in [
            ("stand-in-named", r#"{"groupId":"F"}"#, SAM, walkers("", "")),
            ("takeover-asked-family", ASKED, MAYA, running(SAM, DUE)),
            ("takeover-stopped", WHO, MAYA, walkers("", "")),
            ("takeover-ready", r#"{"groupId":"F"}"#, SAM, running(SAM, "2026-11-09T10:00:00.000Z")),
            ("takeover-done", WHO, MAYA, managed.clone()),
            ("takeover-done-family", WHO, MAYA, managed),
        ] {
            assert_eq!(said(kind, data, me, family), push_notice_fallback(), "{kind}");
        }
    }
}
