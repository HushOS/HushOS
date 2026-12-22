# Authentication, account keys, and recovery

Status: implemented account foundation. Email enrollment, OPAQUE login, remembered browser unlock, recovery-key password reset, authenticated password changes, master/recovery-key rotation, stable account identity keys, the personal workspace key and its grant, initial quota provisioning, and permanent account deletion are implemented. Drive encryption, file transfers, sharing, chat, and cryptographic suite migrations remain future work.

## Key hierarchy

The **account key** is the user's independent, random 32-byte encryption root. It is not derived from the password. OPAQUE provides a client-only export key used to derive a wrapping key; an independent recovery secret provides another way to wrap the same root. Replacing the password preserves the root and permanent account identity.

```mermaid
flowchart TD
    O[OPAQUE client export key] --> P[HKDF password wrapping key]
    P --> A[Random account key]
    R[Random recovery secret / 24 words] --> W[HKDF recovery wrapping key]
    W --> A
    A --> X[Wrapped X25519 private key]
    A --> S[Wrapped Ed25519 signing seed]
    A --> B[Wrapped recovery-secret backup]
    A --> G[Workspace grant: wrapped workspace key]
    G --> K[Independent random workspace key]
    K -. Future Drive .-> F[Folder and file keys]
```

Every workspace key is independent of the owner's account key, including personal workspaces. A member holds a **grant**: the workspace key wrapped under a key derived from that member's account root. Grant a member access to that workspace, never to another person's account root. Workspace keys can outlive their creator's membership because they are random, not derived. Folder and file keys will hang off the workspace key, so rotating an account root rewraps one grant per workspace and nothing beneath it.

The stable X25519 and Ed25519 identities prepare for recipient key exchange and signatures. They do not constitute a sharing protocol. Sharing still needs authenticated recipient-key verification, membership and key epochs. Chat additionally needs device identities, prekeys/session establishment, replay protection, and forward-secret session keys. Never use one static account encryption key directly for all chat messages. Removed recipients cannot be made to forget keys or plaintext already obtained.

## Version and encoding rules

`@hushos/crypto` owns the byte-level protocol. HTTP uses canonical unpadded Base64url; PostgreSQL uses `bytea` for our binary fields. Serenity's registration and handshake messages remain the library's opaque text strings. Unknown suites fail closed.

- OPAQUE profile 1: Serenity's Ristretto implementation, explicit Argon2id with 65,536 KiB memory, three iterations, parallelism four, and server identifier `hushos/opaque/profile/1`.
- Envelope suite 1: HKDF-SHA-256 and libsodium XChaCha20-Poly1305-IETF, combined ciphertext followed by its 16-byte tag.
- Account-key revisions begin at 1 and increment on master-key rotation; each root is 32 random bytes. Credential revisions increment on password change, password recovery, and either key rotation, independently of root revisions.
- Identity suite 1: independently generated `crypto_box_keypair` (X25519) and `crypto_sign_seed_keypair` (Ed25519 from a random 32-byte seed), plus an ML-KEM-768 (FIPS 203) key pair expanded from a random 64-byte seed, for hybrid share sealing. The KEM half is null on identities made before it existed and is minted on their next unlock.
- Recovery suite 1: a random 32-byte secret encoded as 24 English BIP39 words. Recovery revisions increment when that secret is replaced.
- Device suite 1: browser Web Crypto AES-256-GCM with a non-exportable device key, 12-byte nonce, and 16-byte tag.

UUIDs in authenticated contexts are lowercase. Contexts use UTF-8 encoding of the exact JSON arrays below, without additional whitespace. Versions are positive JSON integers. The root, recovery secret, nonces, salts, and signing seed come from a cryptographically secure random generator. Libsodium implements asymmetric key-pair generation and AEAD; Web Crypto implements HKDF and the browser device envelope. Argon2id stays inside Serenity's OPAQUE implementation, so the standard `libsodium-wrappers` package suffices.

## Password envelope

```text
accountKey = random(32)
salt = random(32)
nonce = random(24)
wrappingKey = HKDF-SHA-256(
    base64urlDecode(opaqueExportKey), salt,
    UTF8("hushos/account-key/password-wrap/v1"), 32
)
aad = UTF8(JSON.stringify([
    "hushos/account-key/password-wrap", 1,
    lowercase(userId), keyVersion, credentialVersion
]))
encryptedKey = XChaCha20-Poly1305-IETF(accountKey, wrappingKey, nonce, aad)
```

Use the full decoded export key, not its Base64 text or a truncated prefix. The password envelope stores its suite, root version, credential revision, salt (32 bytes), nonce (24 bytes), and ciphertext (48 bytes). Generate new salt and nonce on replacement.

OPAQUE's export key is client-only; its separate session key is shared with the server and must never encrypt the account root or content. Export-key stability applies to repeated logins of the same registration, not fresh registration or a password change. [Serenity interface](https://opaque-auth.com/docs), [HKDF specification](https://datatracker.ietf.org/doc/html/rfc5869#section-3), [XChaCha20-Poly1305](https://doc.libsodium.org/secret-key_cryptography/aead/chacha20-poly1305/xchacha20-poly1305_construction).

## The password envelope at rest

The server seals the 48 bytes of `encryptedKey` once more before storing them, and opens them before answering. Clients send and receive the envelope above, unchanged.

```text
sealKey = HKDF-SHA-256(opaqueServerSetup, "", UTF8("hushos/account-key/server-seal/v1"), 32)
keyId = SHA-256(sealKey)[0..8]
aad = UTF8(JSON.stringify([
    "hushos/account-key/server-seal", 1, lowercase(userId), credentialVersion, base64url(keyId)
]))
stored = 0x01 || keyId || nonce(24) || XChaCha20-Poly1305-IETF(encryptedKey, sealKey, nonce, aad)
```

**What it adds.** Someone with a copy of the database who also learns a password (it was reused, or phished) can ask the running server for one sign-in reply, work out the export key from it, and open the account key from the copy, without passing two-step sign-in. With the seal they also need the OPAQUE server setup.

**What it doesn't.** With the setup kept in the database, the copy holds the seal's key too, and the seal adds nothing. The same goes for a setup moved to the environment whose row was left in `server_secrets`, and for a backup from before the row was removed: the web service warns while the row is there. It adds nothing against someone who has both the database and the server's environment, or who controls the running server. The recovery envelope is not sealed: it is wrapped under 256 random bits. Copies of the database made before a row was sealed hold it unsealed.

**The row's form.** `account_keys.envelope_version` says how the row is stored, not the client's envelope version. The length of `encrypted_key` decides: 48 bytes are plain, 97 are sealed, and only version 2 may hold 97. The release before the seal refuses to serve version 2 (a 503, not a wrong password), and it never sets the column when it writes, so what it writes over a sealed row is version 2 with 48 bytes, read as plain.

**When a key is sealed.** Only beside a password record of the same account that this setup made or has just accepted:

- at sign-up, a password change and a reset, as the new envelope is stored;
- at a password sign-in, once OPAQUE has accepted the password, for a row that is still plain. It is written only if the row still holds the bytes and the credential version that were read.

So a wrong setup pasted in can't take a key from anyone the right one would let in: it accepts none of their passwords, and no sign-in touches another account's row. An account nobody signs in to keeps its plain row until someone does.

Each of these is a start and a finish, and behind a load balancer the finish can reach a process with another setup. OPAQUE doesn't notice: it checks the finish against the state the start saved. So the start keeps its seal key's id with the attempt (`seal_key_id`; on a sign-up, with the enrollment), and the finish seals only if that is its own key's id. Otherwise a new password's envelope is stored plain, and a sign-in leaves the row as it is. An enrollment started under two setups, or an attempt with no id, seals nothing.

A process seals nothing until it has been up for 30 minutes, so a rolling update has ended by then and one taken back at once leaves nothing sealed. A password changed on it before that is stored plain, and sealed at the next sign-in.

**A setup lost or wrong.** A row under another key, or one that doesn't open, is answered 503 before a session or a second step is made, and left as it is. At its first readiness check (`/api/ready`) each web process logs how many accounts are sealed under a setup it doesn't have. A process that finds no setup, in its environment or the database, in a database that has accounts, refuses to make one.

## Workspace key and grant

The client generates the personal workspace's UUID and a random 32-byte workspace key at registration, because the grant is bound to the workspace id. The server inserts the workspace under that id and refuses a collision.

```text
workspaceKey = random(32)
salt = random(32)
nonce = random(24)
wrappingKey = HKDF-SHA-256(accountKey, salt, UTF8("hushos/workspace/grant-wrap/v1"), 32)
aad = UTF8(JSON.stringify([
    "hushos/workspace/grant", 1,
    lowercase(userId), lowercase(workspaceId), keyVersion, workspaceKeyVersion
]))
encryptedKey = XChaCha20-Poly1305-IETF(workspaceKey, wrappingKey, nonce, aad)
```

`workspace_keys` holds one row per member per workspace: suite, the member's root revision (`key_version`), the workspace key epoch (`workspace_key_version`, starting at 1), salt, nonce, and 48-byte ciphertext. Password change and password recovery leave grants untouched because the root is unchanged. Master-key rotation opens every grant with the old root and rewraps it under the new root with fresh salt and nonce and the new root revision; the workspace key epoch stays the same, and the server requires every existing grant to be replaced with a matching epoch in the rotation transaction. Changing a workspace key (a future member removal) increments its epoch and rewraps that workspace's root folder key and the remaining members' grants, never the account roots.

## Stable account identity

At signup, create independent X25519 encryption and Ed25519 signing key pairs, and an ML-KEM-768 key pair. Encrypt the X25519 private key (32 bytes) and Ed25519 seed (32 bytes), each producing 48-byte ciphertext, and the 64-byte ML-KEM seed, producing 80 bytes; the ML-KEM key pair is expanded from the seed wherever it is used and never stored expanded. Only public keys and encrypted private material reach the server.

A single fresh identity wrapping salt is 32 bytes; each envelope uses its own random 24-byte nonce. HKDF input is the account root, with distinct `info` strings:

```text
hushos/identity/encryption-private-wrap/v1
hushos/identity/signing-seed-wrap/v1
hushos/identity/kem-seed-wrap/v1
```

Associated data is:

```text
["hushos/identity", 1, lowercase(userId), keyVersion, purpose, publicKeyBase64url]
```

`purpose` is respectively `encryption-private-wrap`, `signing-seed-wrap` or `kem-seed-wrap`. Public-key binding detects substitution when the client opens the envelope. The encrypted Ed25519 seed reconstructs its full signing key using libsodium; the encrypted ML-KEM seed reconstructs its key pair with noble's FIPS 203 implementation. Identity records are unchanged during password recovery; authenticated master-key rotation rewraps their private material while preserving the public keys, the KEM key included, and the server refuses a rotation whose bundle names a different KEM key or none. [Libsodium signatures](https://doc.libsodium.org/public-key_cryptography/public-key_signatures).

The KEM public key carries a binding signature by the identity's Ed25519 key over `["hushos/identity/kem", 1, lowercase(userId), x25519PublicKeyBase64url, kemPublicKeyBase64url]`. It names no key version, so it survives rotation. The server verifies it before storing the key, at registration and when an older identity adds one through `POST /api/auth/identity/kem` (once; a second device that raced is told so and re-reads), and serves the signature beside the key so contacts can verify it against the signing key they pinned. The fingerprint (v2) covers the X25519 key and this signing key, so the signing key a contact verifies the binding with is the one two people compared. A fingerprint over X25519 alone, as v1 was, let a server serve the real X25519 key beside a signing key and KEM key of its own, with a valid binding, and the words still matched.

## Recovery envelopes and authorization

Generate an independent 32-byte recovery secret, convert it to a 24-word English BIP39 phrase, and generate a fresh 32-byte recovery salt. Three HKDF derivations use different purposes:

| Purpose                 | HKDF input      | `info`                              |
| ----------------------- | --------------- | ----------------------------------- |
| Wrap account root       | Recovery secret | `hushos/recovery/account-wrap/v1`   |
| Back up recovery secret | Account root    | `hushos/recovery/secret-backup/v1`  |
| Authorize recovery      | Recovery secret | `hushos/recovery/authentication/v1` |

All use HKDF-SHA-256, the recovery salt, and 32-byte output. The authorization output is an Ed25519 signing seed. Only its public key is stored. It is a dedicated recovery identity and is separate from the stable account signing key.

Both encrypted envelopes use distinct random 24-byte nonces and this associated-data shape:

```text
["hushos/recovery", 1, purpose, lowercase(userId), keyVersion, recoveryVersion]
```

Purpose is `account-wrap` or `secret-backup`. Each ciphertext is 48 bytes. A user who has unlocked the root can decrypt the recovery-secret backup locally to redisplay the phrase. The recovery screen temporarily receives that phrase for display, QR encoding, and a local text download. It never puts the phrase in a URL, API request, persistent app store, or analytics event. The downloadable kit intentionally contains the secret phrase and encrypted recovery envelope and must be kept private.

Password recovery:

1. Request `/recover` email verification. Enrollment purpose is `recover`, distinct from signup. The link alone cannot reset credentials.
2. With a verified enrollment cookie, start fresh OPAQUE registration for the account's existing UUID. The server issues a five-minute, single-use random attempt bound to the enrollment, user, and current credential revision.
3. In the crypto worker, decode the 24-word phrase, derive its recovery signing key, verify its public key matches the stored recovery identity, and decrypt the original root.
4. Finish the new OPAQUE registration and rewrap that same root with the new export key and incremented credential revision. Generate a replacement recovery secret, envelope, and verification key.
5. Sign the canonical reset message below with the **old** recovery signing key. Send the new OPAQUE record, encrypted envelopes, and signature. The new password and recovery phrase never leave the client.
6. The server consumes the attempt before proof verification. It checks the signature and all bindings, then locks the user, rechecks the credential revision and verified enrollment, replaces credentials and envelopes atomically, revokes every session/login/recovery attempt, and consumes recovery enrollments.
7. Complete a fresh OPAQUE login using the new password. Save the replacement recovery phrase.

Canonical signed message:

```text
[
  "hushos/recovery/reset", 1, lowercase(userId), attemptToken, currentCredentialVersion,
  registrationRecord,
  [envelopeVersion, keyVersion, newCredentialVersion, wrappingSalt, wrappingNonce, encryptedKey],
  [recoverySuite, keyVersion, newRecoveryVersion, wrappingSalt, wrappingNonce, encryptedKey,
   backupNonce, encryptedRecoveryKey, recoveryPublicKey]
]
```

The server's signature check binds every replacement field; it does not establish that an arbitrary client constructed its ciphertext correctly. An honest client must verify local recovery and preserve the root. Serenity documents reset as new OPAQUE registration replacing the old record; preserving encrypted content requires this additional envelope/proof protocol. [Password reset guide](https://opaque-auth.com/docs/guides/password-reset).

Replacing a recovery phrase revokes its future server recovery authorization. It **cannot** invalidate an old phrase paired with an old encrypted root envelope: that offline kit still opens the root it contains. Password recovery and recovery-key rotation preserve that root. Master-key rotation replaces the root separately and also replaces the recovery phrase. It does not erase an old root or private identity keys already extracted from an old kit; content-key migration remains future work. Email alone cannot restore a lost root; loss of password, remembered access, and recovery kit means losing access to the encryption keys.

## Enrollment and session state

Signup progresses through `/register`, `/register/check-email` (the code), `/register/complete`, and `/setup/recovery-key`, where keeping the phrase and choosing Continue opens `/app`; the emailed link opens `/register/complete` directly. The phrase remains viewable at `/app/settings/security/recovery-phrase`. Plain `/register` renders the email form during SSR; verified fragment processing happens only on the completion page. TanStack Form and local Zod schemas validate form values. The backend independently validates nonsecret fields and wire payloads. It cannot validate a plaintext password it never receives.

Email addresses must be a single bare mailbox, without display names, comments, or address lists. They are trimmed and lowercased consistently for lookup, rate limiting, and delivery, without provider-specific alias rules. Recovery email delivery and verified recovery attempts have separate rate-limit budgets. Display names use NFC and 1–100 Unicode code points. These are server-readable metadata, not encryption identifiers. The immutable account UUID is the OPAQUE identifier.

Email enrollment lasts 30 minutes. A random 32-byte verification token is stored only as SHA-256 and sent in a URL fragment; it never enters an HTTP path. Verification atomically consumes it and issues a different random hashed enrollment token in an HttpOnly cookie. A sign-up's email also carries a six-digit code, for a tab or a phone app that asks for one, which verifies the one that asked ("The sign-up code", below). One browser has one such cookie for all its tabs, so a web page names the enrollment it was opened for (`enrollmentId` in `register/start` and `register/finish`), and the server refuses with `enrollment-changed`, before it looks at anything else, when the cookie's is another: a second address verified in another tab never gets the account the first tab was making. A password reset names its own the same way, in `recover/start` and `recover/finish`. The phone apps name none; each sends the token its own code or link gave it. Registration inserts the user, credential, password/recovery/identity bundles, personal workspace, its workspace grant, and base quota in one transaction, then consumes enrollment. Existing users cannot be reinitialized by signup.

Login attempts last five minutes, use random 32-byte handles stored as hashes, and are consumed even for a bad finish. Unknown emails use OPAQUE decoy records. After OPAQUE verification, the server locks the user, checks the credential revision and matching envelope, and creates a session with a fresh independent 32-byte token. Sessions slide: the idle deadline moves to thirty days from the last request (updated at most every five minutes), and no session lives more than ninety days from sign-in; the cookie carries the ninety-day bound and the server enforces both. (Seven and thirty days until 2026-11-30: a week unused is short for a drive, and the phones, which share these sessions and cannot renew one, went back to the password every month however much they were used.) A public page's header reads the session without sliding it. Only its SHA-256 hash is stored in PostgreSQL. Reauthentication replaces the current browser session. Requests join the session to the current credential revision and to its device (`account_devices`, docs/devices-design.md): every session belongs to one device, at most one live session per device, and only a session on an approved, unrevoked device resolves. A device that holds its Ed25519 device key proves it in `login/finish` and comes back to its own row; anything else signs in as a new device. Signing out revokes the device; removing a device from another ends its sessions at once and records their token hashes for seven days, so `/api/auth/session` can answer `removed: true` and the device can clear what it kept. Revocation takes effect on subsequent requests.

Cookies use HttpOnly, SameSite=Lax, Path=/, no Domain, and Secure plus the `__Host-` prefix under HTTPS. Auth mutations require the exact configured Origin and JSON content type, enforce a streaming 16 KiB body limit before parsing, and are rate-limited per client address (120 per minute, from `TRUSTED_PROXY_HEADER` behind a proxy; an IPv6 client counts as its whole /64, here and in every other limit keyed on where a request came from, since one host can take any address in it) with an instance-wide circuit breaker; verification emails are additionally limited to 20 per address and 600 per instance per hour. Responses use private/no-store and no-referrer. Expired rows are removed by the background worker in bounded batches every five minutes and at worker start, never inside a request.

### The sign-up code

Sign-up can prove an email address where it was asked for: in the browser tab, or in the phone app. The email carries a six-digit code beside its link, and either one is enough. Recovery has no code, and the phone apps up to 1.15.1 ask for a link alone, as before. Below, "the tab" is whichever asked, a tab or an app, unless the two differ.

What passing this step gives is an account under that address. Someone who passed it for an address that isn't theirs would hold the account other people find there, and new shares to that address would be sealed to their keys. So a code is guarded as a way to take an address, not as a formality.

**Making it.** `POST /api/auth/register/email` with `code: true` makes the ordinary enrollment (id, link token, 30 minutes) and:

```text
code   = crypto.randomInt(0, 1_000_000), six digits, leading zeros kept
handle = Base64url(expiry(8 bytes) || random(16) || HMAC-SHA-256(K, JSON.stringify(
             ["hushos/signup-code/handle", 1, expiry, Base64url(random), normalizedEmail])))
row.code_handle_hash = SHA-256(handle)
row.code_hash        = HMAC-SHA-256(K, JSON.stringify(
             ["hushos/signup-code/code", 1, Base64url(code_handle_hash), normalizedEmail, code]))
```

`K` is the server hash key (`packages/db/src/hash-key.ts`): derived from `OPAQUE_SERVER_SETUP` when that is in the environment, otherwise random and kept in that process's memory. It is never in the database. The code goes only into the email; the handle goes only into the answer to the browser or app that asked. A browser keeps it in that tab's `sessionStorage` beside the address, never in a URL. A phone app is to keep it in memory only, never on disk: it goes when the code is used, when the person leaves sign-up, and when the app ends, and the link then still finishes the sign-up. A database check allows them only on a `register` row, 32 bytes each, and never a code hash without its handle's. The handle hash stays alone once the code is used, which is how a second use is told from a wrong code.

**A copy of the database.** A plain or salted hash of six digits is undone in a moment, so the hash is keyed with a key the database does not hold. Even the code itself would not be enough: the handle is needed too, and only the hash of its 128 random bits is stored.

**Using it.** `POST /api/auth/register/code` takes `{ email, handle, code }`. The checks run in this order, and a call refused at one never reaches the next:

1. The shapes; the handle's HMAC for this address; its expiry. Nothing is counted, so nobody spends a budget without first having an email sent.
2. The four budgets below, each taken before the code is looked at, so parallel guesses can't slip past. A shared budget that is spent is left as it is, and those taken before it are given back, so a refused call adds nothing to the count of wrong codes. A use is given back only in the day it was taken in.
3. One `UPDATE` that names the handle hash, the code hash, `purpose = 'register'` and an unexpired row, and in the same statement clears the code and the link, and stores a new enrollment token. Two servers, or two copies of one request, get one success. When it matches nothing, one lookup by the handle tells a code already used here from a wrong one.

A right code gives back the three shared budgets it took, and answers like the link does: the enrollment, and its cookie. The handle is taken only as its one canonical Base64url spelling, so a respelled one has no tries of its own.

**Tries.** Only wrong codes are spent.

| Budget            | Wrong codes     | Then                                                                        |
| ----------------- | --------------- | --------------------------------------------------------------------------- |
| One emailed code  | 5               | That code is dead. Send a new one, or use the link.                         |
| One client        | 20 in 24 hours  | No codes from there until then. So one client can't spend the server's 300. |
| One email address | 10 in 24 hours  | No codes for that address until then.                                       |
| The whole server  | 300 in 24 hours | No codes for anyone until then; one warning in the log, with no address.    |

The numbers are named constants in `packages/auth/src/signup-code.ts`. Honest typos count towards the server's 300. If one sign-up in ten types one wrong code, the budget runs out at about 3,000 sign-ups a day, and from there people use the link until the day is over. Raising it is a decision about the odds below: N wrong codes a day are N chances in a million a day. The log warning says both things to do: block whoever is guessing, or raise the number.

A client is an IPv4 address or a whole IPv6 /64, since one host can take any address in its /64 (`client-network.ts`); the limit on emails counts the same way. A try refused because one of the shared budgets is spent still costs the emailed code one of its five, taken first.

There is no account yet, so the email address stands for it. A spent budget stops codes, never links: a link is 256 random bits, and it gains a guesser nothing. While a budget for the address, the client or the server is spent, `register/email` sends the email without a code and answers without a handle, and the page asks for the link. Whoever spends a budget to be a nuisance puts sign-up back to what it was before codes. The limits on sending stay: 3 emails in 15 minutes for an address, 20 an hour for a client, 600 an hour for the server.

**What guessing is worth.** For one chosen address, ten guesses a day in a million: 1 in 100,000 a day, about 1 in 270 after a year of it, with at least two emails a day landing in that person's inbox. Across any number of sign-ups, client addresses and email addresses: 300 guesses a day in all, so one success in about nine years, for an address the guesser didn't get to pick from those tried. More client addresses change neither figure. Windows are fixed, not sliding, so a day's end can allow two budgets close together.

**Sending a new code.** It makes a new enrollment with its own code, handle, link and five tries. The tab keeps only the newest handle, so an older email's code is a wrong code there. Every link still works until it is used or runs out, as before.

**One handle in two tabs.** A duplicated tab copies `sessionStorage`, and a page brought back from the browser's back-forward cache still holds what it held, so two pages can have one handle. They share its five tries, which are counted by the handle. The right code works in one of them. The other sends it under the enrollment cookie the first was given, and where the server would say `code-over` it answers with that enrollment again: only when its code was used with this very handle, never because an older sign-up has the same address or this email's link was opened here. That answer sets no cookie: late, it would replace what another tab has verified since. Both then go on to the name and password; if both send that form, the second is told its registration session is over, as two tabs that opened one link always were.

**The code and the link.**

- The code works only with the handle: only in the tab that asked. The link works in any browser, and verifies only the browser that opens it. **The tab that asked never moves on because a link was opened somewhere else;** it may belong to someone who typed another person's address.
- Using the code spends that email's link.
- Opening the link does not spend the code. Mail scanners that run a page's scripts open links before the person does. The code, used later within its own 30 minutes, replaces the enrollment token the link gave out, so a browser that opened the link and has not finished is asked to verify again. Once the account exists the enrollment is gone, and with it both.

**Who has an account.** A request for an address that has one sends the "You already have an account" email, with no code, and stores nothing, as before. It answers with a handle of the same form, made with the same steps. Codes tried against it pass the same checks and budgets, fail in the same words and do the same work at step 3, because the handle carries its own expiry and its tries are counted by its hash, not on a row. So neither the answers, the number of tries, nor the moment they run out tell the two apart. A tab whose address got an account by the link meanwhile hears `code-wrong`, not that an account was made.

**Someone else's address.** Typing another person's address sends that person the code. The code is then one phone call away from the wrong hands, which a link was not: a link opened by its owner moves only the owner's browser. The email therefore says, above the button: "Type this code only on the HushOS page or app where you asked for it. Don't tell it to anyone, and we will never ask you for it. Whoever has it can create an account with your email address." The code is not in the subject or the preview line, which show on a locked screen. This is a warning, not a barrier, and nothing tells the address when an account is made under it.

**Logs.** The action `register/code` and its outcome (success, rejected, unavailable). Never the code, the handle or the address. With `EMAIL_ADAPTER=log` the whole message is in the log, code and link, as the link is today.

**Time.** The handle's expiry and the row's are written and read by the web servers' clocks. A clock set forward ends codes and budgets early; set back, both last longer, and the five tries still hold: they are counted for twice the handle's 30 minutes, so two servers whose clocks differ don't start them over. A server without `OPAQUE_SERVER_SETUP` in its environment forgets its codes and counts when it restarts, and a second process doesn't know the first one's: a handle it didn't make fails at step 1, nothing is counted, and the page says to open the link.

**Refusals a client acts on by code.** `code-wrong` (it can be tried again), `code-over` (used, out of time, or five wrong), `code-limited` (a shared budget is spent), `code-unavailable` (a handle this server did not make for this address). The last two point to the link.

**Who asks for a code, and who for a link alone.** Whoever sends `code: true` gets a code and a handle, a page or an app: the same code, under the same four budgets, so asking as the other kind gives nobody more tries. `app: true` says only that the email's link is to carry `?app=1`, which the apps open. A request without `code: true`, which is every phone app up to 1.15.1 and any older page, gets the email with the link and no code, and an answer with no handle. That is not a step in a rollout: it stays, for the apps that people have installed.

## Remembered browser unlock and portability

The crypto worker owns the plaintext root. Zustand's persisted state contains only a versioned encrypted device bundle and lock revision. A non-exportable AES-GCM device key is stored as a `CryptoKey` in IndexedDB. The root is wrapped inside the worker, never exported to UI state. If localStorage is blocked or a write fails, the client continues in memory and warns that device access could not be saved. Persistence failures cannot prevent sign-out from attempting device-key cleanup and server-session revocation. The web revokes the session before it deletes anything on the device (apps/web lib/auth/sign-out.ts): other tabs are told on a `hushos-signed-out` BroadcastChannel (each ignores its own messages), stop queueing uploads until a new sign-in, and release the uploads they began while the session can still release their reservations; the signing-out tab waits up to four seconds for those that answered, and gives its own uploads up to five. Then the logout, then the wipe: nothing is opened to be emptied, and every part gives up after six seconds, so a database another tab holds never keeps the session alive or the sign-in page waiting. Signing out removes the persisted entry and deletes the device key and device identity databases outright; nothing writes the entry back until a sign-in saves a device. A lock keeps the entry with no device and the new lock revision, which is how other tabs hear of it.

Device associated data:

```text
["hushos/device-unlock", 1, lowercase(userId), keyVersion, credentialVersion, deviceKeyId]
```

A reload/new tab reads the encrypted bundle, validates a live server session and matching user/credential revision, loads the device key, then unwraps in its worker. Explicit lock/sign-out clears the encrypted bundle and device keys (sign-out also the Ed25519 device key in its own `hushos-device-identity` database, which a lock keeps), terminates the worker, and propagates lock state through storage events and BroadcastChannel. `removeItem` and `clear` storage events count as locks. `pagehide` clears only memory so a later valid session can restore access. Epoch checks prevent a pending restore from reopening a deliberately locked worker. Protected pages also recheck sessions on focus and periodically.

Non-exportability prevents ordinary raw-key export; it does not stop malicious same-origin code from using the key. XSS, a compromised client build, browser profile compromise, and hostile device software remain distinct threats. JavaScript cannot guarantee zeroization of strings or garbage-collector copies.

`createCryptoSession` has no React, fetch, IndexedDB, or Worker dependency. It serializes operations; resetting invalidates queued and active work and rejects its callers immediately. Cancelled work cannot publish a result or restore unlocked state. Operations own temporary root copies and wipe them when they finish. `CryptoTransport` is the coordinator boundary, with a browser Worker implementation. `DeviceKeyStore` contains the browser Web Crypto persistence adapter. Electron can use this secure renderer arrangement with its normal isolation/CSP requirements. React Native needs a JSI/native crypto and secure-storage adapter; Rust/Swift implementations must reproduce the exact suites, OPAQUE profile, Base64url encoding, and associated-data bytes. They should keep private material in their native vault and use OS-protected device wrapping. Those native integrations are not implemented by this web scaffold.

## Quota and permanent deletion

New accounts receive a personal workspace and a configurable base allowance (default 2 GiB). `workspace_storage` uses bigint for base quota, used bytes, and reserved bytes. `storage_entitlements` holds separate positive grants with unique source references and optional expiry/revocation. APIs return byte counts as decimal strings. Entitlements are written only by the billing integration (`@hushos/billing`), from the provider's customer state; there is no public quota mutation.

Future uploads must reserve ciphertext bytes transactionally before presigning, reconcile actual object sizes, and count retained versions/trash. Quota records alone do not enforce a file-transfer protocol.

Deletion requires a current session plus a fresh OPAQUE password exchange explicitly tagged `delete` and bound to that session hash. Ordinary login attempts cannot authorize deletion. The delete transaction rechecks session/revision and removes the personal workspace, storage records, account, all key bundles, and all sessions. Client cookies and remembered access are cleared. Before the transaction, any active billing subscription is revoked and the billing customer deleted at the provider; if that fails, the account is kept. There are no Drive objects yet; object cleanup must join the deletion workflow when they exist. Backups and provider email retention remain operator policies.

## Logs and trust limits

Nitro/evlog owns request completion events. Auth code adds only allowlisted action/outcome fields. Runtime redaction excludes arbitrary auth context and raw errors before console output and drains; development uses the same policy as production. No passwords, recovery phrases, raw/private keys, OPAQUE messages, session/verification tokens, request bodies, or cookies belong in logs. Correlation IDs are server-generated. Client crypto code has no logger.

The operator can see email, name, account/workspace IDs, quotas, timestamps, public keys, encrypted bundles, and access patterns. This is not an anonymous-account design. E2EE cannot protect against a malicious server that delivers hostile client code. Associated-data binding detects cross-context substitutions; it does not prevent rollback of an entire consistent server database snapshot. Version fields identify suites and revisions; safe migrations and independent cryptographic review remain separate work.

## Packages and migrations

- `@hushos/crypto`: OPAQUE profile, key derivation/envelopes, identity/recovery, device envelope, portable crypto session.
- `@hushos/auth`: HTTP-independent server services, cookies, auth coordination, worker transport and browser device storage.
- `@hushos/db`: typed schema/relations and transactional repositories; migrations are generated with Drizzle Kit.
- `@hushos/env`: T3 Env/Zod server-only configuration validation.
- `@hushos/emails`: React Email templates and SMTP/Resend/SES adapters.
- `@hushos/logging`: evlog integration and redaction policy.

`OPAQUE_SERVER_SETUP` must persist and be backed up with the database. Never regenerate it at startup. Suite/profile migrations require explicit client support, authentication, local rewrapping, revision checks, and transactional replacement; never relabel old ciphertext or records. Development accounts made before recovery/identity/quota provisioning finish that setup after their next unlock. The worker creates only missing private-key bundles under the existing account key. The authenticated setup transaction rechecks the live session and credential revision, locks the user, and inserts missing records without overwriting established keys. Database migrations never fabricate private keys.

## Authenticated password changes and key rotation

Account settings expose three operations, each authorized by a fresh OPAQUE exchange with the current password. `/api/auth/security/start` binds the one-use attempt to its action (`password`, `master-key`, or `recovery-key`), current session hash, user, credential revision, and five-minute expiry. The client starts a separate OPAQUE registration for the replacement credential. The worker opens the existing root with the old login export key and wraps the resulting root with the new registration export key, using fresh salt and nonce. Neither password nor export key is sent to the server.

- **Password change:** use the new password for registration, preserve the root, recovery envelopes, and identity envelopes, and increment the credential revision.
- **Recovery-key rotation:** register again with the same password, preserve the root and identity envelopes, generate a new recovery secret and authorization key, and increment both recovery and credential revisions.
- **Master-key rotation:** register again with the same password, generate a new random 32-byte root, increment the root and credential revisions, rewrap both existing identity private keys and every workspace grant under the new root, and generate a new recovery secret with an incremented recovery revision. The worker verifies that decrypted identity private keys reconstruct the stored public keys. The server also requires unchanged identity public keys and a replacement for every grant the member holds, with unchanged workspace key epochs.

`keyVersion` is the root revision, beginning at 1; it is not the envelope suite. Recovery associated data uses that revision in the position previously fixed at 1, retaining byte-for-byte compatibility for existing accounts. Identity associated data used it too until identity succession; an identity's `keyVersion` now numbers its own generations and a master-key rotation keeps it (see `integrity-design.md`). Password recovery after rotation preserves the current root revision. Remembered-device bundles also bind that revision.

`/api/auth/security/finish` consumes the attempt before OPAQUE verification. The database transaction locks the user and rechecks the live session, credential revision, root revision, recovery revision, and operation-specific replacement fields. It replaces all affected records together, revokes every session and outstanding login/recovery attempt, and invalidates pending email-recovery enrollments. A stale concurrent operation cannot overwrite the winning transaction. The browser clears remembered access across tabs and signs in again to establish a fresh session and device envelope. If automatic sign-in fails after the change commits, the UI takes the user to sign-in. Both rotation actions then lead to `/setup/recovery-key` to save and confirm the new phrase.

Master-key rotation covers the password envelope, recovery envelopes, identity envelopes, and workspace grants. Because folder and file keys will hang off workspace keys rather than the root, future Drive envelopes do not need to join this transaction. Rotation cannot erase previously copied ciphertext or revoke identity private keys already extracted from an older root and bundle.
