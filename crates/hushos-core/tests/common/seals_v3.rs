//! The people of the version 3 seals of both languages
//! (`fixtures/web-seals-v3.json` and the web's `core-seals-v3.json`): each has
//! the identity they had on version 2 and the one it was upgraded to. The web's
//! twin is `packages/crypto/src/drive/seals-v3-testkit.ts`.
#![allow(dead_code)]

use hushos_core::*;
use serde_json::{json, Value};

/// Jamie's identity version, then Maya's: every pair but two people on version 2.
pub const PAIRS: [(u32, u32); 3] = [(3, 3), (3, 2), (2, 3)];

pub struct SealPerson {
    pub user_id: String,
    pub account_key: Vec<u8>,
    pub v2: IdentityEnvelope,
    pub v3: IdentityEnvelope,
}

impl SealPerson {
    pub fn open(&self, version: u32) -> IdentityKeys {
        let (user, root) = (self.user_id.clone(), self.account_key.clone());
        match version {
            3 => identity_open_v3(user, root, self.v3.clone()),
            _ => identity_open(user, root, self.v2.clone()),
        }
        .unwrap()
    }
}

pub fn context_json(ctx: &ShareContextV5, granter_key_version: u64) -> Value {
    json!({
        "workspaceId": ctx.workspace_id,
        "nodeId": ctx.node_id,
        "keyEpoch": ctx.key_epoch,
        "granteeUserId": ctx.grantee_user_id,
        "granteeKeyVersion": ctx.grantee_key_version,
        "granterUserId": ctx.granter_user_id,
        "granterKeyVersion": granter_key_version,
    })
}
