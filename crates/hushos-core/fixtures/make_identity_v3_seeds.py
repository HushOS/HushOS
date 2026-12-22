"""Writes identity-v3-seeds.json: the seeds of an identity upgrade, worked out by a third implementation.

The derivation is stated in docs/identity-v3-design.md 2. Both twins (packages/crypto/src/account/identity-v3.ts
and src/account/identity_v3.rs) must make each case's new seeds from its old ones, so neither says who is right.
Python's standard library only:

    python3 crates/hushos-core/fixtures/make_identity_v3_seeds.py
"""

import hashlib
import hmac
import json
import pathlib


def hkdf(ikm, salt, info, length):
    prk = hmac.new(salt, ikm, hashlib.sha256).digest()
    out, block, count = b"", b"", 1
    while len(out) < length:
        block = hmac.new(prk, block + info + bytes([count]), hashlib.sha256).digest()
        out, count = out + block, count + 1
    return out[:length]


def derive(domain, halves, name, user_id, length):
    info = json.dumps([domain, 1, name, user_id.lower()], separators=(",", ":")).encode()
    return hkdf(b"".join(halves), f"{domain}/v1".encode(), info, length).hex()


def old(label, length):
    out = b"".join(
        hashlib.sha256(f"hushos-fixture:identity-v3:{label}:{part}".encode()).digest() for part in range(2)
    )
    return out[:length]


UPGRADE = "hushos/identity/upgrade-seeds"
MISSING = "hushos/identity/missing-seeds"
USER = "7A1C3E5F-0B2D-4C6E-8F10-ABCDEF123456"


def upgrade(user_id, label):
    seeds = [old(f"{label}:x25519", 32), old(f"{label}:ed25519", 32), old(f"{label}:ml-kem", 64), old(f"{label}:ml-dsa", 32)]
    return {
        "userId": user_id,
        "x25519": seeds[0].hex(),
        "ed25519": seeds[1].hex(),
        "mlKem768": seeds[2].hex(),
        "mlDsa65": seeds[3].hex(),
        "made": {
            "x25519": derive(UPGRADE, seeds, "x25519", user_id, 32),
            "mlKem1024": derive(UPGRADE, seeds, "ml-kem-1024", user_id, 64),
            "mlDsa87": derive(UPGRADE, seeds, "ml-dsa-87", user_id, 32),
        },
    }


def missing(user_id, label, kem):
    seeds = [old(f"{label}:x25519", 32), old(f"{label}:ed25519", 32)] + ([old(f"{label}:ml-kem", 64)] if kem else [])
    made = {} if kem else {"mlKem768": derive(MISSING, seeds, "ml-kem-768", user_id, 64)}
    return {
        "userId": user_id,
        "x25519": seeds[0].hex(),
        "ed25519": seeds[1].hex(),
        "mlKem768": seeds[2].hex() if kem else None,
        "made": {**made, "mlDsa65": derive(MISSING, seeds, "ml-dsa-65", user_id, 32)},
    }


cases = {
    "upgrade": [
        upgrade(USER, "one"),
        # The same seeds under another account, and other seeds under the same one.
        upgrade("00000000-0000-4000-8000-000000000001", "one"),
        upgrade(USER, "two"),
    ],
    "missing": [missing(USER, "one", True), missing(USER, "one", False)],
}
path = pathlib.Path(__file__).with_name("identity-v3-seeds.json")
path.write_text(json.dumps(cases, indent=4) + "\n")
