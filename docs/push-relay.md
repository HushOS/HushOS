# The push relay

`push.hushos.com` carries content-free pushes from HushOS servers to the phone apps and to the HushOS folder on a Mac, since Apple and Google deliver only for apps signed with HushOS's own credentials. This file covers the relay as built, how it deploys, and how to set it up again (a new host, a rotated key). Why it exists and what it may learn is in `docs/devices-design.md` 5 ("The relay"); how the apps and the web use it is in the same section ("As built").

## As built

- **Layout.** `crates/hushos-push`, a binary with a library beside it, so the tests reach the handlers without a network. The workspace already builds `crates/*`, so the core's `cargo` commands, its CI cache and the lockfile cover it with no new tooling. It shares no code with `hushos-core`. Its release profile overrides `opt-level` to 3. `panic = "abort"` stays, so a panic ends the process and the container restarts.
- **Routes.**
    - `POST /v1/register`: `{ platform, token }` → `{ handle, deleteSecret }`. `platform` is `apns` or `fcm` for a phone's notifications, or `apns-files` for the folder in a Mac's Finder (a PushKit token). `apns-sandbox` and `apns-files-sandbox` are Xcode builds'.
    - `DELETE /v1/register/:handle`: `{ deleteSecret }` → 204. A wrong secret and an unknown handle both get the same 404.
    - `POST /v1/ping`: `{ handle, id, class }` → 202. `class` is `security`, `other` or `files`. `id` must be a lowercase UUID, so a server cannot put words of its own in the payload.
    - `GET /healthz`.
    - `GET /`: a plain page saying what the relay is, what it keeps and how a self-hosted server turns it off.

    Bytes are base64url without padding.

- **What a push carries.** The event id and a tag, which is `base64url(SHA-256("hushos-push tag" ‖ 0x00 ‖ handle)[0..16])`. The tag tells an app signed in to several accounts which server to fetch from, without giving Apple or Google the handle itself. On APNs the push is an alert with `mutable-content` and the text "New activity in HushOS", with no sound. On FCM it is a high-priority data message with no `notification` block.
- **A push for the folder** is the relay's part of keeping Finder up to date with the Mac app closed. The server's and the Mac app's parts follow it, and no release has them yet. It goes to macOS itself (`apns-push-type: fileprovider`, topic `com.hushos.app.pushkit.fileprovider`), which wakes the Finder extension with the app closed. At priority 5: Apple answers 10 with `BadPriority`, which its page on these pushes doesn't say. It shows nothing, and every one is the same two fixed words: no id, no tag. A `files` ping reaches only such a token, and such a token takes nothing else: the larger budget can't be spent on making a phone ring. The relay settles that after it answered, like everything it learns from a handle.
- **Storage.** One table, `registrations`, with four columns:
    - `SHA-256(handle)`;
    - the platform;
    - the token;
    - `SHA-256(deleteSecret)`.

    There are no timestamps and no addresses. A leaked database gives no working handles. A token Apple or Google report dead is deleted, along with every handle that uses it.

- **A ping reveals nothing.** The relay answers before it looks the handle up, and the push goes out in the background. A known handle, an unknown one and a dead one get the same answer at the same speed. A spent budget refuses all three alike.
- **Limits.** These are token buckets, so a burst of the full budget is allowed, then one ping per `3600 / budget` seconds.
    - Per handle: `security` 20 an hour, `other` 60 and `files` 120, in separate buckets.
    - Per sending address, for each class: `PUSH_ADDRESS_SECURITY_PER_HOUR` (default 1000), `PUSH_ADDRESS_OTHER_PER_HOUR` and `PUSH_ADDRESS_FILES_PER_HOUR` (default 3000 each). An IPv6 address counts by its /64.
    - Per block (an IPv4 /24 or an IPv6 /48), for each class: four times the per-address budget, so one customer cannot spread a flood over the 65,536 /64s of a /48.
    - Registrations: 30 an hour per address, 120 per block. An FCM token is at most 512 characters.
    - Deletes: 60 an hour per address, 240 per block.
    - Addresses listed in `PUSH_TRUSTED_SENDERS` (hushos.com's own) skip the per-address and per-block limits, but never the per-handle ones. An IPv4 address matches whether it arrives plain or mapped into IPv6.
    - The sending address comes from `PUSH_TRUSTED_PROXY_HEADER` only on connections from `PUSH_TRUSTED_PROXIES`; from anyone else the header is ignored, so a client cannot claim a trusted sender's address or spend another server's budget. The header is read right to left, past every hop that is a listed proxy, so nothing a client wrote further left is reached. The relay refuses to start with the header and no proxies.
    - When the limit table is full, new keys are refused until a sweep frees room; a sweep runs at most once a second.
    - Every minute a sweep forgets each record that has refilled, so an address or handle is held at most about an hour after its last use however quiet the relay is. The public page (`GET /`) promises this; keep the two together.
    - Limits are kept in memory, so run one instance. A restart refills them.
- **Logs.** No requests or payloads. One line an hour of counts. It ends with what Apple and Google refused pushes for, by platform and their own one-word reason (`apns 403 InvalidProviderToken: 12`), since a wrong key or topic fails every push and shows nowhere else.

## Where it lives and how it deploys

- **Image.** CI builds `crates/hushos-push/Dockerfile` on pull requests that touch the relay. Every push to `main` publishes `ghcr.io/hushos/hushos-push:sha-<commit>` beside the other images.
- **Host.** A separate application, running a `ghcr.io/hushos/hushos-push:sha-<commit>` tag (nothing moves `latest` until the deploy job below exists):
    - domain `push.hushos.com`;
    - port 8080;
    - health from the image's own `HEALTHCHECK` on `/healthz`: the image has no shell, so a host check that wraps its command in one fails;
    - one replica, since limits are in memory;
    - a stop grace of 15 seconds.

    It is its own resource, apart from the web and worker. A relay deploy never waits on the app's suites, and an app deploy never restarts the relay.

- **Database.** `hushos_push` on the existing Postgres host, owned by its own role `hushos_push`, with no grants on `hushos` and no `hushos_*` role on it. It connects directly on 5432, not through pgbouncer, and keeps a small pool. Migrations run at start. It is in the same backups.
- **Deploying.** By hand for now: the owner deploys a `sha-` tag on the host. Migrations only go forward: a relay from before a migration refuses to start on a database that has it (`sqlx`), so going back takes the schema back first. Automatic deploys are not built yet. When they are, a push to `main` that changes `crates/hushos-push/**` or `Cargo.lock` runs:
    1. a `push-deploy` job, after the relay's tests and image, that moves `hushos-push:latest` forward only (the same rule as the app's `latest`);
    2. a call to `PUSH_DEPLOY_WEBHOOK_URL` with `PUSH_DEPLOY_WEBHOOK_TOKEN`;
    3. a wait for `https://push.hushos.com/healthz`.

    It is gated on the repository variable `PUSH_DEPLOY_ENABLED`.

- **Self-hosters** never run it. Their servers ping `push.hushos.com`.

## Setting it up

For a new host, a rotated key or a rebuilt database. Nothing here is done by an agent. Credentials go straight from the console into the host's settings or GitHub and are never pasted into a chat or committed.

**Apple**

- In Certificates, Identifiers & Profiles, **Push Notifications** is on for the App ID `com.hushos.app`.
- Under **Keys**, a key with **Apple Push Notifications service (APNs)** enabled. Its `.p8` downloads only once; note its **Key ID** and the **Team ID**. One key serves both sandbox and production.
- The Notification Service Extension has its own App ID, `com.hushos.app.notifications`, with the App Groups capability on the app's group (`group.com.hushos.app`). The provisioning profiles for the app (with Push Notifications) and the extension come from automatic signing in `scripts/archive.sh` when Xcode is signed in to the team.

**Google**

- A Firebase project with the Android app `com.hushos.app`. From its `google-services.json` (configuration, not a secret), the release build takes four Gradle properties: `hushos.firebase.projectId` (`project_info.project_id`), `hushos.firebase.appId` (`client[0].client_info.mobilesdk_app_id`), `hushos.firebase.apiKey` (`client[0].api_key[0].current_key`) and `hushos.firebase.senderId` (`project_info.project_number`), in `~/.gradle/gradle.properties` or as `HUSHOS_FIREBASE_*` variables. For `android-release.yml` they are the repository variables `HUSHOS_FIREBASE_PROJECT_ID`, `HUSHOS_FIREBASE_APP_ID`, `HUSHOS_FIREBASE_API_KEY` and `HUSHOS_FIREBASE_SENDER_ID`: a release build without them fails.
- In Google Cloud, the API key is restricted to the Firebase Installations and FCM Registration APIs and to the Android app `com.hushos.app` with both SHA-1 certificate fingerprints: the **Play App Signing key** (Play Console → Test and release → App integrity), which signs what Play installs, and the **upload key** (`keytool -list -v -keystore upload.jks`), which signs the APK attached to each GitHub release. With only one, the other build can't get a token.
- **Firebase Cloud Messaging API (V1)** is enabled.
- A service account with the **Firebase Cloud Messaging API Admin** role only, and a JSON key for it. If an organisation policy blocks key creation, lift it for this project.

**DNS and hosting**

- `push.hushos.com` points at the app host, DNS-only (not through Cloudflare's proxy), with no proxy access log on the way: the relay then sees each server's own address, and the public page's "the proxy in front of it keeps none" stays true. A deletion carries the raw handle in its URL, so an access log would tie a handle to a phone's address and time. `PUSH_TRUSTED_PROXY_HEADER=x-forwarded-for` (what the host's reverse proxy appends) and `PUSH_TRUSTED_PROXIES` set to that proxy's range on the container network.
    - If it ever has to go through Cloudflare's proxy, change the public page first, then add Cloudflare's published ranges (cloudflare.com/ips) to `PUSH_TRUSTED_PROXIES` too. The relay reads the header right to left past every listed proxy; without Cloudflare listed, every server through one Cloudflare location would share one budget, and `PUSH_TRUSTED_SENDERS` would never match.
- The GHCR package `hushos-push` is public, as the other images are, or the host has a pull token.
- The relay's application on the host, as above, with these settings:
    - `DATABASE_URL_FILE`;
    - `APNS_KEY_FILE` (the `.p8`, mounted as a file), `APNS_KEY_ID`, `APNS_TEAM_ID`, `APNS_TOPIC=com.hushos.app`;
    - `FCM_SERVICE_ACCOUNT_FILE` (the JSON, mounted as a file);
    - `PUSH_TRUSTED_PROXY_HEADER` and `PUSH_TRUSTED_PROXIES`;
    - `PUSH_TRUSTED_SENDERS` (the address hushos.com's web and worker reach `push.hushos.com` from).
- An uptime check on `https://push.hushos.com/healthz`.
- When the deploy job lands: the GitHub secrets `PUSH_DEPLOY_WEBHOOK_URL` and `PUSH_DEPLOY_WEBHOOK_TOKEN`, and the variable `PUSH_DEPLOY_ENABLED=true`.

**Database (`ssh db`, as the Postgres superuser)**

- `create role hushos_push login password '…'; create database hushos_push owner hushos_push;`
- A `pg_hba.conf` line that lets `hushos_push` connect to the `hushos_push` database only, from the app host, with TLS, as the other roles have. A `revoke connect … from hushos_push` would do nothing while `PUBLIC` holds `CONNECT` on `hushos`, so the restriction belongs in `pg_hba.conf`. The role has no table grants in `hushos` either way.
- `hushos_push` in the backup job.

## Known limits

- Limits are per process, so a second instance doubles them. Shared limits would mean keeping sending addresses in the database, which the relay avoids.
- Many blocks at once (a botnet, or dozens of /48s) can still fill the limit table, so new handles are refused until it frees room. One block cannot.
- A ping the full delivery queue has no room for gets 503, whether or not its handle is known (none has been looked up yet). A server asks again about a folder; a notice's device fetches what it missed when it next wakes.
- A failed push is not retried. The device fetches every pending event the next time it wakes, and every security notice also goes by email. An approval request does not: if its push is lost, the person opens HushOS on the approving device, where the request is listed (`docs/two-step-design.md` 12).
- Registrations never expire on their own. One is removed when the app deletes it, or when Apple or Google report its token dead on a ping.
- Anyone who learns a handle can spend its budgets, and so hold back that device's security pings for up to an hour. Only the device's own server is given the handle, and the app can register again for a new one.
