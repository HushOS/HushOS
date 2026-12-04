//! Firebase Cloud Messaging (HTTP v1), with an OAuth token made from HushOS's service account.
//!
//! The push is a high-priority data message with no `notification` block: Android shows nothing
//! by itself, and the app's messaging service fetches the event and posts the notification.

use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use jsonwebtoken::{Algorithm, EncodingKey, Header};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::Mutex;

use crate::push::{Answer, BoxFuture, Outcome, Push, Pusher};

const SCOPE: &str = "https://www.googleapis.com/auth/firebase.messaging";

/// How long Google keeps trying a device that is off: a day.
const TTL: &str = "86400s";

#[derive(Deserialize)]
struct ServiceAccount {
    project_id: String,
    client_email: String,
    private_key: String,
    token_uri: String,
}

#[derive(Deserialize)]
struct Grant {
    access_token: String,
    expires_in: u64,
}

pub struct FcmPusher {
    client: reqwest::Client,
    client_email: String,
    token_uri: String,
    send_url: String,
    key: EncodingKey,
    cached: Mutex<Option<(String, Instant)>>,
}

impl FcmPusher {
    /// `service_account` is the JSON key Google Cloud gives for the service account.
    pub fn new(service_account: &[u8]) -> Result<FcmPusher, String> {
        let account: ServiceAccount = serde_json::from_slice(service_account)
            .map_err(|_| "FCM_SERVICE_ACCOUNT is not a service account key".to_owned())?;
        let key = EncodingKey::from_rsa_pem(account.private_key.as_bytes())
            .map_err(|_| "FCM_SERVICE_ACCOUNT's private_key is not an RSA key".to_owned())?;
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(10))
            .build()
            .map_err(|error| error.to_string())?;
        Ok(FcmPusher {
            client,
            send_url: format!("https://fcm.googleapis.com/v1/projects/{}/messages:send", account.project_id),
            client_email: account.client_email,
            token_uri: account.token_uri,
            key,
            cached: Mutex::new(None),
        })
    }

    async fn access_token(&self) -> Result<String, Answer> {
        let mut cached = self.cached.lock().await;
        if let Some((token, until)) = cached.as_ref() {
            if Instant::now() < *until {
                return Ok(token.clone());
            }
        }
        let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs();
        let claims = json!({
            "iss": self.client_email,
            "scope": SCOPE,
            "aud": self.token_uri,
            "iat": now,
            "exp": now + 3600,
        });
        let assertion = jsonwebtoken::encode(&Header::new(Algorithm::RS256), &claims, &self.key)
            .map_err(|_| Answer::none("unsigned sign-in"))?;
        let body =
            format!("grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion={assertion}");
        let response = self
            .client
            .post(&self.token_uri)
            .header("content-type", "application/x-www-form-urlencoded")
            .body(body)
            .send()
            .await
            .map_err(|_| Answer::none("no answer to sign-in"))?;
        let status = response.status();
        let body = response.bytes().await.unwrap_or_default();
        if !status.is_success() {
            return Err(sign_in_refusal(status.as_u16(), &body));
        }
        let grant: Grant = serde_json::from_slice(&body).map_err(|_| Answer::none("unreadable sign-in"))?;
        // Five minutes' margin before Google's expiry.
        let until = Instant::now() + Duration::from_secs(grant.expires_in.saturating_sub(300));
        *cached = Some((grant.access_token.clone(), until));
        Ok(grant.access_token)
    }
}

/// Google refusing the relay itself, before any push: a revoked key answers `invalid_grant`.
fn sign_in_refusal(status: u16, body: &[u8]) -> Answer {
    let body: Value = serde_json::from_slice(body).unwrap_or(Value::Null);
    let answer = Answer::new(Outcome::Failed, status, body["error"].as_str().unwrap_or_default());
    Answer { why: format!("sign-in {}", answer.why), ..answer }
}

/// The whole message: the token, the event id and the tag as data, high priority.
pub fn message(token: &str, push: &Push) -> Value {
    json!({
        "message": {
            "token": token,
            "data": { "id": push.id, "tag": push.tag },
            "android": { "priority": "HIGH", "ttl": TTL },
        }
    })
}

/// What Google's answer means for the token. Only `UNREGISTERED` (sent with 404) says the token
/// is gone; `INVALID_ARGUMENT` and `SENDER_ID_MISMATCH` can be the relay's own mistake, and
/// must not delete every registration.
pub fn classify(status: u16, body: &[u8]) -> Answer {
    if (200..300).contains(&status) {
        return Answer::new(Outcome::Delivered, status, "");
    }
    let body: Value = serde_json::from_slice(body).unwrap_or(Value::Null);
    let details = body["error"]["details"].as_array().map(Vec::as_slice).unwrap_or_default();
    let codes = || details.iter().filter_map(|detail| detail["errorCode"].as_str());
    let code = codes().find(|code| *code == "UNREGISTERED").or_else(|| codes().next());
    // A bare 404 NOT_FOUND is not enough: a wrong project or URL answers it for every token.
    let outcome = if code == Some("UNREGISTERED") { Outcome::Dead } else { Outcome::Failed };
    Answer::new(outcome, status, code.or(body["error"]["status"].as_str()).unwrap_or_default())
}

impl Pusher for FcmPusher {
    fn send<'a>(&'a self, token: &'a str, push: &'a Push) -> BoxFuture<'a, Answer> {
        Box::pin(async move {
            let access = match self.access_token().await {
                Ok(access) => access,
                Err(refusal) => return refusal,
            };
            let response =
                self.client.post(&self.send_url).bearer_auth(access).json(&message(token, push)).send().await;
            let Ok(response) = response else { return Answer::none("no answer") };
            let status = response.status().as_u16();
            if status == 401 {
                *self.cached.lock().await = None;
            }
            let body = response.bytes().await.unwrap_or_default();
            classify(status, &body)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn error(code: u16, status: &str, error_code: Option<&str>) -> Vec<u8> {
        let details: Vec<Value> = error_code
            .map(|code| json!({ "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError", "errorCode": code }))
            .into_iter()
            .collect();
        json!({ "error": { "code": code, "status": status, "details": details } }).to_string().into_bytes()
    }

    #[test]
    fn only_unregistered_makes_a_token_dead() {
        assert_eq!(classify(200, b"{\"name\":\"projects/p/messages/1\"}").outcome, Outcome::Delivered);
        assert_eq!(classify(404, &error(404, "NOT_FOUND", Some("UNREGISTERED"))).outcome, Outcome::Dead);
        // A wrong project or URL: 404 for every token, and no UNREGISTERED. The registrations stay.
        assert_eq!(classify(404, &error(404, "NOT_FOUND", None)).outcome, Outcome::Failed);
        for (status, name, code) in [
            (400, "INVALID_ARGUMENT", Some("INVALID_ARGUMENT")),
            (403, "PERMISSION_DENIED", Some("SENDER_ID_MISMATCH")),
            (401, "UNAUTHENTICATED", Some("THIRD_PARTY_AUTH_ERROR")),
            (429, "RESOURCE_EXHAUSTED", Some("QUOTA_EXCEEDED")),
            (500, "INTERNAL", Some("INTERNAL")),
            (503, "UNAVAILABLE", Some("UNAVAILABLE")),
        ] {
            let answer = classify(status, &error(status, name, code));
            assert_eq!(
                answer,
                Answer { outcome: Outcome::Failed, why: format!("{status} {}", code.unwrap()) }
            );
        }
        assert_eq!(classify(502, b"<html>bad gateway</html>").outcome, Outcome::Failed);
        assert_eq!(classify(404, b"<html>not found</html>").outcome, Outcome::Failed);
    }

    /// `UNREGISTERED` counts wherever it stands, or a phone that is gone is pushed to for ever.
    #[test]
    fn a_dead_token_is_seen_behind_another_detail() {
        let body = json!({ "error": { "code": 404, "status": "NOT_FOUND", "details": [
            { "errorCode": "SOMETHING_ELSE" }, { "reason": "x" }, { "errorCode": "UNREGISTERED" },
        ] } });
        let answer = classify(404, body.to_string().as_bytes());
        assert_eq!(answer, Answer { outcome: Outcome::Dead, why: "404 UNREGISTERED".to_owned() });
    }

    /// A revoked key, told apart from Google being down.
    #[test]
    fn a_refused_sign_in_says_so() {
        let answer = sign_in_refusal(400, br#"{"error":"invalid_grant","error_description":"Invalid JWT"}"#);
        assert_eq!(answer, Answer { outcome: Outcome::Failed, why: "sign-in 400 invalid_grant".to_owned() });
        assert_eq!(sign_in_refusal(503, b"<html>").why, "sign-in 503");
    }

    #[test]
    fn the_message_is_data_only_at_high_priority() {
        let push = Push { id: "0f8e2a4c-1b3d-4e5f-8a9b-0c1d2e3f4a5b".to_owned(), tag: "tag".to_owned() };
        assert_eq!(
            message("token", &push),
            json!({
                "message": {
                    "token": "token",
                    "data": { "id": "0f8e2a4c-1b3d-4e5f-8a9b-0c1d2e3f4a5b", "tag": "tag" },
                    "android": { "priority": "HIGH", "ttl": "86400s" },
                }
            })
        );
    }
}
