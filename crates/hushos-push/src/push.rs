//! What a push is, and the trait Apple's and Google's senders sit behind.

use std::future::Future;
use std::pin::Pin;

use serde::Deserialize;

/// The only text the relay ever asks a phone to show. The apps replace it with what they write
/// from the fetched event, and put it back on any failure.
pub const FALLBACK_TEXT: &str = "New activity in HushOS";

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Which budget a ping spends: `security` for approval requests and security notices, `files`
/// for a drive that changed, `other` for the rest.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Class {
    Security,
    Other,
    Files,
}

/// Where a token came from. `-sandbox` tokens come from development builds (Xcode), which Apple
/// serves from its sandbox host. `apns-files` tokens are PushKit's, for the HushOS folder in a
/// Mac's Finder: a push to one has macOS ask HushOS what changed, and shows nothing.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Platform {
    Apns,
    ApnsSandbox,
    ApnsFiles,
    ApnsFilesSandbox,
    Fcm,
}

impl Platform {
    /// Whether a ping of this class may go to this kind of token. A server can't spend the larger
    /// budget of `files` on notifications, nor reach a folder with another class's.
    pub fn takes(self, class: Class) -> bool {
        matches!(self, Platform::ApnsFiles | Platform::ApnsFilesSandbox) == (class == Class::Files)
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Platform::Apns => "apns",
            Platform::ApnsSandbox => "apns-sandbox",
            Platform::ApnsFiles => "apns-files",
            Platform::ApnsFilesSandbox => "apns-files-sandbox",
            Platform::Fcm => "fcm",
        }
    }

    pub fn parse(text: &str) -> Option<Platform> {
        match text {
            "apns" => Some(Platform::Apns),
            "apns-sandbox" => Some(Platform::ApnsSandbox),
            "apns-files" => Some(Platform::ApnsFiles),
            "apns-files-sandbox" => Some(Platform::ApnsFilesSandbox),
            "fcm" => Some(Platform::Fcm),
            _ => None,
        }
    }

    /// The token as stored, or nothing when it cannot be one of this platform's. APNs tokens are
    /// hex (lowercased here); FCM tokens are URL-safe text.
    pub fn normalize_token(self, token: &str) -> Option<String> {
        match self {
            Platform::Apns | Platform::ApnsSandbox | Platform::ApnsFiles | Platform::ApnsFilesSandbox => {
                // Apple says not to count on a length. What the column holds, and whole bytes.
                let ok = (32..=512).contains(&token.len())
                    && token.len().is_multiple_of(2)
                    && token.bytes().all(|b| b.is_ascii_hexdigit());
                ok.then(|| token.to_ascii_lowercase())
            }
            Platform::Fcm => {
                // FCM tokens are about 160 characters; 512 leaves room without letting a fake
                // registration store kilobytes (or pass Postgres's index entry limit).
                let ok = (32..=512).contains(&token.len())
                    && token.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_:.".contains(&b));
                ok.then(|| token.to_owned())
            }
        }
    }
}

/// Everything a push carries: the event id and the handle's tag. One for a folder carries neither.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Push {
    pub id: String,
    pub tag: String,
}

/// What Apple or Google said.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Outcome {
    Delivered,
    /// The token will never work again: the app was removed, or the token was replaced.
    Dead,
    /// Anything else, ours or theirs. The registration stays.
    Failed,
}

/// An outcome, and what a refusal was for, as the hourly line counts it: `403 InvalidProviderToken`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Answer {
    pub outcome: Outcome,
    /// Empty when delivered.
    pub why: String,
}

impl Answer {
    /// `reason` is Apple's or Google's own name for it. Theirs are letters and underscores; anything
    /// with a digit in it, as every token and handle has, is left out.
    pub fn new(outcome: Outcome, status: u16, reason: &str) -> Answer {
        let word = !reason.is_empty()
            && reason.len() <= 40
            && reason.bytes().all(|b| b.is_ascii_alphabetic() || b == b'_');
        let why = match outcome {
            Outcome::Delivered => String::new(),
            _ if word => format!("{status} {reason}"),
            _ => status.to_string(),
        };
        Answer { outcome, why }
    }

    /// Nobody answered, or nothing could be asked.
    pub fn none(why: &'static str) -> Answer {
        Answer { outcome: Outcome::Failed, why: why.to_owned() }
    }
}

pub trait Pusher: Send + Sync {
    fn send<'a>(&'a self, token: &'a str, push: &'a Push) -> BoxFuture<'a, Answer>;
}

#[cfg(test)]
pub mod fake {
    use std::collections::HashMap;
    use std::sync::Mutex;

    use super::*;

    /// Records every push, and answers with the outcome set for its token (delivered otherwise).
    #[derive(Default)]
    pub struct FakePusher {
        pub sent: Mutex<Vec<(String, Push)>>,
        pub outcomes: Mutex<HashMap<String, Outcome>>,
    }

    impl FakePusher {
        pub fn answer(&self, token: &str, outcome: Outcome) {
            self.outcomes.lock().unwrap().insert(token.to_owned(), outcome);
        }

        pub fn sent(&self) -> Vec<(String, Push)> {
            self.sent.lock().unwrap().clone()
        }
    }

    impl Pusher for FakePusher {
        fn send<'a>(&'a self, token: &'a str, push: &'a Push) -> BoxFuture<'a, Answer> {
            self.sent.lock().unwrap().push((token.to_owned(), push.clone()));
            let outcome = self.outcomes.lock().unwrap().get(token).copied().unwrap_or(Outcome::Delivered);
            Box::pin(async move { Answer::new(outcome, 400, "SomeReason") })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_word_of_a_refusal_is_kept() {
        let why = |reason| Answer::new(Outcome::Failed, 400, reason).why;
        assert_eq!(why("TopicDisallowed"), "400 TopicDisallowed");
        assert_eq!(why(""), "400");
        assert_eq!(why("bad token 0011223344"), "400");
        assert_eq!(why("0123456789abcdef0123456789abcdef"), "400");
        assert_eq!(why(&"ab".repeat(32)), "400");
        assert_eq!(Answer::new(Outcome::Delivered, 200, "").why, "");
    }
}
