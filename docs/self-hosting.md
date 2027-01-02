# Self-hosting HushOS

The stack has four parts:

- a web service;
- a background worker;
- a migration job;
- PostgreSQL.

TanStack Start and Nitro host the UI and the Elysia API together.

What is implemented:

- Email-first OPAQUE authentication, client account-key wrapping, recovery, password changes, master/recovery-key rotation, remembered device access, and permanent deletion.
- Drive's encrypted folder tree, resumable uploads and streaming downloads, against the object store described under [Drive object storage](#drive-object-storage).

## Contents

1. [Run the full stack locally](#run-the-full-stack-locally)
2. [The worker](#the-worker)
3. [Public HTTPS deployment](#public-https-deployment)
4. [Container publishing](#container-publishing)
5. [Startup migrations and rolling updates](#startup-migrations-and-rolling-updates)
6. [PlanetScale or another external Postgres](#planetscale-or-another-external-postgres)
7. [Updating and backups](#updating-and-backups)
8. [Remote development](#remote-development)
9. [Authentication and email](#authentication-and-email)
10. [Sharing](#sharing)
11. [Operators and the management area](#operators-and-the-management-area)
12. [Reports](#reports)
13. [Referrals and affiliates](#referrals-and-affiliates)
14. [Security headers](#security-headers)
15. [Billing (optional)](#billing-optional)
16. [PostgreSQL 18 upgrades](#postgresql-18-upgrades)
17. [Drive object storage](#drive-object-storage)
18. [Groups](#groups)
19. [Logs and storage allowances](#logs-and-storage-allowances)
20. [Upgrading from older versions](#upgrading-from-older-versions)

## Run the full stack locally

Install Docker with Compose 2.24.4+ (needed for the external-database override). Then:

```sh
git clone https://github.com/HushOS/HushOS
cd HushOS
cp .env.production.example .env
docker compose up -d --build
```

That is the whole first run. The template works as it is on `http://localhost:5173`:

- The bundled [Garage](https://garagehq.deuxfleurs.fr/) holds the files. The web service reaches it inside Compose; browsers reach it on `127.0.0.1:9000`.
- The OPAQUE server setup is made on first start and kept in the database.
- Email goes to the web container's log (`EMAIL_ADAPTER=log`). `docker compose logs web` shows each verification link.

Stop any host development server using port 5173 first, or set `PORT`.

### Before anyone else uses it

Edit `.env`:

1. Give `POSTGRES_PASSWORD`, `STORAGE_SECRET_ACCESS_KEY`, `GARAGE_RPC_SECRET` (`openssl rand -hex 32`) and `GARAGE_ADMIN_TOKEN` real random values before the first start. They are baked into the database and Garage volumes.
2. Set `APP_ORIGIN` and `STORAGE_ENDPOINT` to the public HTTPS origins your proxy serves.
3. Switch the mail adapter to `smtp`, `resend` or `ses`.

### What Compose starts

| Service       | Role                                                         |
| ------------- | ------------------------------------------------------------ |
| `db`          | PostgreSQL 18                                                |
| `garage`      | The object store for Drive                                   |
| `garage-init` | One-shot bootstrap: layout, key, bucket, CORS, lifecycle     |
| `migrate`     | One-shot job: waits for Postgres, runs `drizzle-kit migrate` |
| `web`         | UI and API                                                   |
| `worker`      | Background jobs                                              |

- The migration job must complete before the app starts. It uses `packages/db/drizzle.config.ts` and the checked-in SQL migrations.
- `/api/health` checks the app process.
- `/api/ready` checks a real database query and is the container health check.

Open [http://localhost:5173/app](http://localhost:5173/app). API health is at [http://localhost:5173/api/health](http://localhost:5173/api/health).

- Compose publishes the app on `127.0.0.1:5173`.
- PostgreSQL stays inside the container network.
- The development override publishes PostgreSQL on port 5433 for host tools.

### Changing the port

- Set `PORT=8080` in `.env`, or run `PORT=8080 docker compose up -d --build`, to publish a different host port.
- The container still listens on `5173`. Update a host-based proxy's upstream port to match.
- Outside Docker, `PORT=8080 bun run start` changes the app's listening port directly.

### The images

- **Web.** Nitro v3 with the `bun` preset.
    - `bun run build` produces the deployable `apps/web/.output` directory; `bun run start` runs its server entry on Bun.
    - Nitro serves static assets, the TanStack Start SSR handler, and the mounted Elysia API.
    - The image holds that `.output` directory, Bun, and Drizzle Kit for optional startup migrations.
    - Its entrypoint drops root privileges before starting the web process as `bun`.
- **Migrations.** `packages/db/Dockerfile` builds the migration image with Bun and Drizzle Kit. It runs as the unprivileged `bun` user.
- **Worker.** A Bun base plus one bundled file, built from `packages/jobs/Dockerfile`. See [The worker](#the-worker).

## The worker

The worker runs background jobs with [pg-boss](https://pgboss.io). pg-boss keeps its queue in a `pgboss` schema inside the same database. Each job also runs once at start, so a backlog after downtime clears.

| Job                    | When                                           | What it does                                                                                                                                                                                                                                                 |
| ---------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Auth cleanup           | Every five minutes                             | Sweeps expired sessions, attempts and rate-limit rows                                                                                                                                                                                                        |
| Two-step re-seal       | Every ten minutes                              | Moves authenticator secrets sealed under an older two-step key to the current one. See [Two-step sign-in](#two-step-sign-in)                                                                                                                                 |
| Billing reconciliation | Daily                                          | Re-reads every billing customer from the provider, when billing is enabled. Queues the end of any pooled family member's personal plan still live or not yet refunded                                                                                        |
| Affiliates' codes      | Every five minutes                             | Ends the codes of paused, removed and deleted affiliates at Polar, and brings those of resumed ones back, where that didn't go through at once. Only with billing on. See [Pausing and removing](#pausing-and-removing)                                      |
| Refunds of orders      | Daily                                          | Reads every refund and dispute from Polar, for the commissions on their orders. Only with billing on. See [Refunded and disputed orders](#refunded-and-disputed-orders)                                                                                      |
| Dissolved family plans | When queued                                    | Sets a dissolved family's plan that can still charge, or a renewing plan whose payer is no longer in the family, to end at its period's end, with no refund. See [Dissolved families](#dissolved-families)                                                   |
| End personal plans     | When queued                                    | Ends a family member's own personal plan at Polar once their files draw from the family's pool, and refunds the unused days. See [Members who pay for a personal plan](#members-who-pay-for-a-personal-plan)                                                 |
| Expire uploads         | Hourly                                         | Aborts uploads past their expiry                                                                                                                                                                                                                             |
| Finish uploads         | Every ten minutes                              | Finishes uploads whose device is gone, where the store has all of it, and lets go of the others                                                                                                                                                              |
| Deletion outbox        | Every five minutes                             | Drains the object deletion outbox                                                                                                                                                                                                                            |
| Replication            | Every five minutes; large objects every minute | Copies every completed object to the replica bucket, when one is configured. See the notes below                                                                                                                                                             |
| Purge                  | Every fifteen minutes                          | Purges trash and superseded versions past 30 days, and deletes tombstones past 90 days. See the notes below                                                                                                                                                  |
| Older versions mail    | Every fifteen minutes                          | Emails whoever has older versions that go because their plan ended, 30 days before. Only with billing on. See [Keeping more earlier versions](#keeping-more-earlier-versions)                                                                                |
| Dissolved families     | Hourly                                         | Deletes the records of a family dissolved more than 30 days ago, once Purge has deleted its folders. See the notes below                                                                                                                                     |
| Dissolved family mail  | Every minute                                   | Emails a dissolved family's last member, and whoever was still joining it, each once. Only with families on. See [Dissolved families](#dissolved-families)                                                                                                   |
| Accounting audit       | Nightly                                        | Logs any drift between `used_bytes` and the objects                                                                                                                                                                                                          |
| Object audit           | Nightly                                        | Confirms a page of objects at the store, least recently confirmed first. See the notes below                                                                                                                                                                 |
| Replica audit          | Weekly                                         | Audits the replica the same way; a miss re-queues the copy                                                                                                                                                                                                   |
| Repair                 | Nightly                                        | Copies the replica's copy back over a damaged one. See [Damaged objects](#damaged-objects)                                                                                                                                                                   |
| Tiering                | Nightly                                        | A no-op unless `STORAGE_COLD_CLASS` is set                                                                                                                                                                                                                   |
| Evidence copies        | Every five minutes                             | Copies reported objects to the evidence bucket, when one is configured                                                                                                                                                                                       |
| Orphan sweep           | Nightly                                        | Lists a bounded page of the bucket and deletes objects older than seven days that neither the object table nor an open row of the deletion outbox names. Continues from where it stopped. Also ends copies to the replica that were begun and never finished |

More on some jobs:

- **Dissolved family plans** emails the payer the date, once a period. It runs again every time they resume the plan.
- **Purge** also fans deletions out under purged folders. It deletes family folders deleted, or retired by dissolving their family, more than 30 days ago.
- **Dissolved families** also retires the folders of a family dissolved before this release. See [Dissolved families](#dissolved-families).
- **Dissolved family mail** tells the last member the day the family's folders are deleted. It tells whoever was still joining (accepted or invited) that the family no longer exists.
- **Replication** copies objects over 64 MiB in a job of their own, beside the small ones. It copies four parts at once and holds about 32 MiB of them in memory. Stopping or updating the worker loses nothing: the next one goes on from the parts the replica has. For that, the replica's credentials must be allowed to list multipart uploads and their parts. Without it, or at a store that doesn't name parts by their MD5, copies still work, but one that is cut off starts again.
- **Replication** asks the replica to delete every deleted file, 30 days after the primary, also when a worker was stopped before it could write the copy down.
- **Orphan sweep** also deletes what a store that keeps versions only hid. See [Buckets that keep versions](#buckets-that-keep-versions).
- **Orphan sweep** also counts what the replica holds that no row names, older than a week, and deletes none of it. Its event says how many objects and bytes under `leftAtReplica`, of how many `listed`. `tooYoung` are those that no row names but that aren't a week old there yet. If `listed` is 0 though files were copied, check the bucket's name. A large replica takes several nights: add them up to the one that says `completed`.
- **Replication** and the **Deletion outbox** end a run after five failures in a row, each on another object: the store is away or refuses everything. The queue tries again within minutes, and comes first to what hasn't failed yet, so a few bad objects never hold up the rest.
- **Object audit** marks a lost object `missing`, so the app says the file is unavailable rather than failing to decrypt. With a replica, a primary copy that is gone or has the wrong size is copied back from there instead. One of the wrong size that a report holds stays as it is until the report lets go.
- **Replication**, the **Object audit** and evidence copies hold a file whose stored bytes are signed to that signature, wherever they read it anyway. See [Damaged objects](#damaged-objects).

### Settings

What the worker needs:

- **Always:** `DATABASE_URL`, and the same `STORAGE_*` settings as the web service. It deletes from and finalises uploads in the bucket.
- **Optional:** the `STORAGE_REPLICA_*` and `STORAGE_EVIDENCE_*` settings.
- **With billing enabled:** `APP_ORIGIN`, `BILLING_PROVIDER`, `POLAR_ACCESS_TOKEN`, `POLAR_ENVIRONMENT` and `BILLING_GRACE_DAYS`. Never the webhook secret.
- **With families on:** `GROUPS_ENABLED`, which the worker reads as the web service does. Give both the same value.
- **For the HushOS folder on a Mac, and with families on:** `NOTIFICATIONS_ENABLED` and `PUSH_RELAY_URL`, the same as the web service's when you set them there.
- **For two-step sign-in:** the same `TWO_STEP_KEY` and `TWO_STEP_PREVIOUS_KEY` (or their `_FILE` forms) as the web service, and `OPAQUE_SERVER_SETUP` when you keep the setup in the environment. The worker re-seals authenticator secrets after a key rotation. See [Two-step sign-in](#two-step-sign-in).
- **With families on, for email and for pushes to browsers:** `APP_ORIGIN` and the same `EMAIL_*` settings as the web service, plus the `SMTP_*`, `RESEND_API_KEY` or `AWS_*` ones its adapter uses.

- **With billing on, for email:** `APP_ORIGIN` and the same `EMAIL_*` settings, as for families.

What the worker emails with billing on: whoever has older versions of files that go because their plan ended. In a family, every manager.

What the worker emails, with families on:

- a dissolved family's last member, and whoever was still joining it;
- whoever manages a family whose stand-in is taking it over, and the stand-in;
- with billing on too, the family's payer when it sets their plan to end;
- with billing on too, the payer of a family plan who is no longer in the family, when it sets that plan to end.

Without the email settings:

- The plan is still set to end.
- The worker logs `Plan ending email not sent` or `Family dissolved emails not sent` each time it tries.
- The dissolved family emails wait a week for settings that work, then are left unsent.
- No older version is deleted because a plan ended, however long that takes. The worker logs `Emails about older versions not sent` once a day while somebody is to be told.
- No stand-in can take a family over: the people who manage it have to be told by email first. The same holds while your email provider takes no email at all. One address that refuses email doesn't matter. Once a day the worker logs `Mails about a family’s take-over are not going out`, with how many families wait. The same line comes when the settings are there and an email hasn't got through for a day.
- With `EMAIL_ADAPTER=log` the last two are the same: a log tells nobody. See [the `log` adapter](#the-log-adapter).

`compose.yaml` passes them to both services.

On some platforms, the worker runs as a second service from the published image:

- Run it without a domain or published ports.
- Allow at least 45 seconds for shutdown, so its 30-second graceful stop can finish.

### Schema and privileges

- The worker migrates only pg-boss's own schema on start.
- The application schema is migrated by the `migrate` job or the web image's startup migration, never by the worker.
- At start it waits up to ten minutes for the newest migration it was built against. It exits if that never arrives, so a release can roll the two images in any order.

Its database role needs:

- `CREATE` on the database (the Compose role has it), and ownership of the `pgboss` schema it creates.
- `SELECT`, `INSERT`, `UPDATE` and `DELETE` on every application table, with `USAGE` on their schema. These are the same privileges as the web app: the worker purges trash, drains the deletion outbox, replicates objects, expires uploads and answers reports.
- `USAGE` on the `drizzle` schema with `SELECT` on `drizzle.__drizzle_migrations`.

It checks all of this before taking a job. It refuses to start without it, naming what is missing. The GRANT block for a split-role setup is under [One role per process](#one-role-per-process).

## Public HTTPS deployment

Use your hosting platform's HTTPS ingress or a reverse proxy you manage. Point one hostname, such as `https://hushos.example.com`, at the app:

| Proxy location         | Upstream                |
| ---------------------- | ----------------------- |
| On the same host       | `http://127.0.0.1:5173` |
| On the Compose network | `http://web:5173`       |

- Route all paths to that upstream, including `/api` and static assets.
- The UI and API share the public origin. The application needs no separate API hostname.
- Your proxy or platform owns domain routing and TLS.

### Settings the proxy decides

- `APP_ORIGIN`: the exact public HTTPS origin. It controls email links, social metadata, and allowed auth mutations.
- `TRUSTED_PROXY_HEADER`: the header your proxy fills with the client address.
    - Use `x-forwarded-for` for Caddy, nginx and Traefik, and `cf-connecting-ip` behind Cloudflare.
    - Without it, every visitor shares the proxy's address and one rate-limit budget.
    - Without it, Polar (which picks the checkout currency from that address) sees the proxy's country.
- `TRUSTED_COUNTRY_HEADER`: if the proxy also geolocates, the header carrying the visitor's country code (`cf-ipcountry` behind Cloudflare).
    - The pricing page then opens in their currency.
    - Without it, the browser's language decides, and a selector on the page lets anyone change it.
    - It is also the country of the rough place below.
- `TRUSTED_REGION_HEADER` and `TRUSTED_CITY_HEADER`: the same proxy's headers for the visitor's region and city (`cf-region` and `cf-ipcity` behind Cloudflare).
    - When one device asks another to confirm a sign-in or a change ([Two-step sign-in](#two-step-sign-in)), the approving device is shown roughly where the asking one is: "Sign-in on Chrome on Windows, near Lyon, France", or "in France" with only the country.
    - Behind Cloudflare, these two need **Add visitor location headers** turned on (Rules, Transform Rules, Managed Transforms). `cf-ipcountry` is sent without it.
    - The server looks nothing up and asks no outside service: it reads the headers named here and no others. With neither the country nor the city header set, no place is ever shown.
    - Cloudflare sends names with letters beyond ASCII as UTF-8; the server reads them as that. A value is shown only when it has the shape of a place name: letters, single spaces, hyphens and apostrophes between them, a period only after an abbreviation of one to three letters ("St. John’s"), 40 characters at most, no more than two combining marks on a letter. Anything else is dropped whole. This does not tell a place from other short words of that shape: what the header says is the proxy's word.
    - The place is kept on the request until it ends, and deleted with that: used, denied, replaced. A request left unanswered ends when the server next clears timed-out requests: before it reads that account's requests again, or at a readiness check (`/api/ready`, which sweeps once a minute while something asks it). Where nothing asks, the worker deletes the whole row two days after it was made.
- **The proxy must be the only way in.** All four headers are believed as they arrive, from whoever sent the request. Where a client can reach the app past the proxy (a published container port, an origin address that is not firewalled to the proxy), it can write its own address, country, region and city: its own rate-limit budget, and a few words of its choosing, in the shape of a place name, in another device's prompt. Behind Cloudflare, let only Cloudflare reach the origin (a tunnel, or a firewall on its published ranges with Authenticated Origin Pulls).

### How the pieces talk

- The browser's auth client is an Eden Treaty client typed by the Elysia app, so request and response types come from the route schemas.
- Server-side rendering reads sessions in process without HTTP.
- Database credentials are supplied to the app at runtime and never enter browser assets.
- Remote browser crypto APIs need HTTPS. Localhost has a [secure-context exception](https://developer.mozilla.org/en-US/docs/Web/Security/Defenses/Secure_Contexts) for local development.

Upgrading from a deployment with a separate API service? See [Separate API service](#separate-api-service).

## Container publishing

The GitHub Actions workflow runs `bun run check` (lint, format, and typecheck), `bun run test`, and `bun run build` on pull requests and pushes to `main`. Successful pushes to `main` then build and publish these Linux AMD64 images on native AMD64 runners:

| Service    | Image                           |
| ---------- | ------------------------------- |
| Web        | `ghcr.io/hushos/hushos-web`     |
| Migrations | `ghcr.io/hushos/hushos-migrate` |
| Worker     | `ghcr.io/hushos/hushos-worker`  |

### Tags and labels

- Each image receives a `sha-<full-commit-sha>` tag.
- `latest` moves to a commit's images once its Linux test suites pass, and only forward. An older commit's run that finishes late, or a re-run of one, leaves it on the later commit.
- A release (CONTRIBUTING.md, Releasing) also tags its images `X.Y.Z`, `X.Y` and `X`. They are copied by digest from that commit's `sha-<commit>` images: the same images main published, not a rebuild.
- The version tags appear shortly after the GitHub release, once CI for the commit has finished.
- Pin a deployment to one version, or one commit tag, for all three.
- Each image is labelled `org.opencontainers.image.version` (the product version in `package.json`, which between releases is still the last release's) and `org.opencontainers.image.revision` (the commit).

### Registry and forks

- Image names derive from the lowercase GitHub repository name, so forks publish under their own namespace.
- All three HushOS images are public and support anonymous pulls.
- Publishing uses the workflow's `GITHUB_TOKEN` with `packages: write`. No separate registry secret is required.
- Forks create private GHCR packages by default. Set their visibility to public to allow anonymous pulls. See [GitHub's container registry documentation](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry).
- The web image includes both the UI and Elysia API. It uses the current origin, so the same image runs behind any hostname without an API URL build argument.

### Deploy webhook

The optional deployment job calls `DEPLOY_WEBHOOK_URL` with `DEPLOY_WEBHOOK_TOKEN` after `latest` moves to the commit. It then verifies `/api/ready` reports that commit (or a later one). Last, it asks `/api/health` once a second until thirty answers in a row name that release, and fails after three minutes without that: an older copy your platform never stopped would go on serving pages beside the new one.

- Enable it with the repository variable `DEPLOY_ENABLED=true`, and set `DEPLOY_ORIGIN`.
- Point the platform at the `latest` tags.
- Deploys run one at a time.
- A commit is skipped rather than deployed if `latest` has moved past it (a later commit's run then deploys), or if it is older than the release `/api/ready` reports. A late or re-run job never rolls production back.
- Keep hosting configuration and credentials in your platform and GitHub settings.

### Running the published images

Copy `compose.yaml`, `compose.images.yaml`, and `.env.production.example` (as `.env`) to the host, then:

```sh
docker compose -f compose.yaml -f compose.images.yaml up -d
```

`latest` follows `main`, every merged change, as hushos.com does. To run releases instead, pin all three images to one version:

| `HUSHOS_IMAGE_TAG` | Follows                             |
| ------------------ | ----------------------------------- |
| `1.4.2`            | That release only                   |
| `1.4`              | Its patch releases                  |
| `1`                | Everything until a breaking release |
| `sha-<commit>`     | One exact build                     |

Releases and their notes are at `https://github.com/HushOS/HushOS/releases`. Read them before moving a pin.

The OPAQUE server setup can be generated without the repository:

```sh
docker run --rm oven/bun:1-slim sh -c 'cd /tmp && bun add --silent @serenity-kit/opaque >/dev/null && bun -e "import { ready, server } from \"@serenity-kit/opaque\"; await ready; console.log(server.createSetup())"'
```

Put the output in `OPAQUE_SERVER_SETUP` if you want the setup in the environment rather than in the database. Keep it: existing credentials depend on it.

### Building the images yourself

```sh
docker build -f apps/web/Dockerfile -t hushos-web:local .
docker build -f packages/jobs/Dockerfile --target worker -t hushos-worker:local .
```

The included Nitro configuration targets Bun. A different runtime needs a compatible deployment preset and database driver configuration.

## Startup migrations and rolling updates

Compose runs migrations as a separate job. Platforms that roll individual web containers can instead let the web image migrate on start:

1. Set `MIGRATION_DATABASE_URL_FILE` to a mounted file containing a direct PostgreSQL connection with migration permissions.
2. Mount it read-only, owned by root with mode `0400`.
3. Keep `DATABASE_URL` restricted to application queries.

How the web image uses it:

- It starts as root and applies migrations using that file.
- It removes migration environment variables, then permanently drops privileges to `bun` before opening the HTTP server.
- The web process cannot read the root-owned migration secret.
- Without `MIGRATION_DATABASE_URL_FILE`, the web image skips migrations. Keep running the separate migration job first, as the included Compose configuration does.

The image runs the same `bun run db:migrate` command, Drizzle Kit configuration, and SQL as local development and the separate migration image.

### Rolling out safely

- Serialize deployments so only one migration process runs at a time.
- Failure exits the new container before it becomes ready. Configure the platform to retain the old healthy container until its replacement passes `/api/ready`.
- Supply `SERVER_SHUTDOWN_TIMEOUT=30` and a container stop grace period of at least 40 seconds. Requests get 30 seconds to finish, then the notices and pushes they started get 5.
- Old and new versions overlap, so schema changes must be backward compatible. Add new structures first. Remove obsolete columns or constraints in a later release, after old containers have stopped.
- A failed application rollout does not undo migrations already applied.
- Some releases lock tables, need checks first, or must not overlap with older containers. Read [Release migration notes](#release-migration-notes) for every release you move past.

### One role per process

With an owner that migrates, an application role and a worker role, the two runtime roles need the same table privileges. The owner grants them for the tables that exist and for the ones later migrations add:

```sql
grant usage on schema public, drizzle to hushos_app, hushos_worker;
grant select, insert, update, delete on all tables in schema public to hushos_app, hushos_worker;
grant usage, select on all sequences in schema public to hushos_app, hushos_worker;
alter default privileges for role hushos_owner in schema public
    grant select, insert, update, delete on tables to hushos_app, hushos_worker;
alter default privileges for role hushos_owner in schema public
    grant usage, select on sequences to hushos_app, hushos_worker;
grant select on drizzle.__drizzle_migrations to hushos_worker;
```

## PlanetScale or another external Postgres

Drizzle ORM and Kit are pinned to the matching **v1 release candidate**, `1.0.0-rc.4`. The `pg` driver supports local PostgreSQL and PlanetScale Postgres using the same schema.

1. Run the setup step to create `.env`.
2. Set `DATABASE_URL` to the connection string from PlanetScale's Connect panel. Preserve `sslmode=verify-full`; certificate verification is not disabled in code.
3. If your application connection uses a pooler, optionally set `MIGRATION_DATABASE_URL` to a direct connection with migration permissions.
4. Configure your public HTTPS origin as above.
5. Run:

```sh
docker compose -f compose.yaml -f compose.external-db.yaml up -d --build
```

What the override does:

- It disables the local database service by default.
- It removes the migration job's local database dependency.
- It passes your external connection to the web service and migrator.
- `POSTGRES_PASSWORD` may remain as the unused generated local value, because the base Compose file still validates it during configuration.

No PlanetScale account or database is provisioned automatically. When running the app outside Docker, provide `DATABASE_URL` at runtime and run migrations from the repository root with the target environment loaded:

```sh
bun run db:migrate
```

Migrations create the workspace, account, OPAQUE credential, wrapped-key, enrollment, session, recovery, identity, and quota schemas. They do not create a Drive file tree or object-storage protocol.

## Updating and backups

Back up before applying schema changes. To export the bundled Postgres database without exposing credentials on the command line:

```sh
mkdir -p backups
docker compose exec -T db sh -c 'pg_dump -U "$POSTGRES_USER" "$POSTGRES_DB"' > backups/hushos.sql
```

After reviewing changes and migrations:

```sh
docker compose up -d --build
```

### On the published images

1. Read the release notes of every version between yours and the next one (`https://github.com/HushOS/HushOS/releases`). An **Upgrade notes** section at the top of a release says what to do before or after moving to it: a setting to change, a migration that takes a while, a minimum client version raised.
2. Move `HUSHOS_IMAGE_TAG`.
3. Run `docker compose -f compose.yaml -f compose.images.yaml up -d`.

Each release's **Server images** section lists the web, worker and migrate images with the digest the version tag names, to pull or pin exactly those.

### Keeping data

- The migrator tracks applied migrations and can run repeatedly. Keep the same `.env` and persistent volumes.
- `docker compose down` stops services and retains data; adding `--volumes` deletes it.
- Back up the `postgres18_data` volume/data and the OPAQUE server setup according to your deployment policy. For PlanetScale, use its database backup facilities as well.

## Remote development

Expose the development server on port 5173 through Tailscale Serve or another trusted HTTPS proxy. The browser uses `/api` on that same origin, so only one upstream is needed.

- Vite listens on all interfaces and answers LAN addresses and `*.ts.net` hostnames. Add other hostnames to `allowedHosts` in `apps/web/vite.config.ts`.
- Signing in from a remote hostname needs `APP_ORIGIN` set to that HTTPS origin, because auth requests are rejected unless their `Origin` matches it.
- Development API CORS allows all origins for external tooling; production uses same-origin access.
- Browser crypto APIs require a secure context. HTTP localhost works on the same device; remote hostnames and LAN IPs need HTTPS.

The repository does not configure DNS, certificates, or Tailscale.

## Authentication and email

### The OPAQUE server setup

- With no `OPAQUE_SERVER_SETUP` in the environment, the web service makes one on first start and keeps it in the database.
- `bun run setup` generates one for the environment instead.
- Either way, preserve it and never regenerate it on restart: existing credentials depend on it.
- Prefer the environment. Kept in the database, the setup sits beside the password records, and a copy of the database is then all an offline password guess needs.
- A production instance without it in the environment warns at start.
- In the environment, it also seals the stored account keys, so a copy of the database without it opens no sealed key, not even with the account's password. Kept in the database, the seal adds nothing: the copy holds both. See [the protocol](opaque-auth-design.md#the-password-envelope-at-rest). Each account's key is sealed at its next password sign-in or password change on a server that has been up for 30 minutes. The key of an account nobody signs in to stays as it was.
- To move one the database made:
    1. Copy the `value` of its `server_secrets` row (`opaque-setup:<OPAQUE_SERVER_SETUP_ID>`) into `OPAQUE_SERVER_SETUP`, on the web service and the worker, and restart both. Keep a copy of it somewhere safe that isn't a database backup.
    2. Sign in with a password on an account made before the move.
    3. Only once that worked, delete the row. While it is there, a copy of the database still holds the setup. The web service warns of it at its first readiness check (`/api/ready`) after each start.

        ```sql
        delete from server_secrets where name = 'opaque-setup:primary'; -- or your OPAQUE_SERVER_SETUP_ID
        ```

    4. Database backups and WAL from before that still hold the setup, and it can't be changed. Delete them when you no longer need them.
- **Sign-up codes need it in the environment to outlive a restart.** The email for a sign-up has a six-digit code and a link. The code is kept under a key that is never in the database: made from `OPAQUE_SERVER_SETUP` when that is in the environment, otherwise made at random by each web process when it starts.
    - Without it, a code asked for before a restart, or from another web process, can't be checked. The person sees "Codes don’t work right now. Open the link in the email instead.", loses no try, and the link in the same email works. So does Send a new code.
    - The limits on wrong codes are then counted by each process on its own, and start over with it.
    - To make codes work across restarts and processes, set `OPAQUE_SERVER_SETUP`. An instance that already has accounts moves the one the database made, as above; never put a new one in its place.
- **Behind a proxy, sign-up codes need `TRUSTED_PROXY_HEADER` too.** Without it every person has the proxy's address, and wrong codes are limited to 20 a day for each client: 20 typos in a day, all together, and emails go out with the link alone until the day is over.

If it is lost, wrong or changed:

- **Every password stops working**, and no sealed account key opens. Nothing is deleted or overwritten: put the right value back and restart, and everything works again.
- **Wrong value:** sign-ins fail as a wrong password would, because the server can't tell the two apart. The web service's log says how many accounts are sealed under another setup, at its first readiness check. Accounts made, or passwords reset, under the wrong one stop working when the right one is back: those people reset their password.
- **No value:** with accounts in the database and no setup in the environment or the database, sign-in answers 503 and the log says `OPAQUE_SERVER_SETUP is missing`. The server makes no new one.
- **Lost for good:** set a new one. Each person then resets their password with their email and recovery phrase, and keeps their files. Someone without the phrase can't get back in.
- **It can't be rotated.** Changing it has the same effect as losing it.

To back up and restore, keep the setup and the database backup apart but both: a backup restores only with the setup it was made under. A backup from before the account keys were sealed restores as it is, and each is sealed again when its person next signs in.

The startup plugin validates server environment with T3 Env and Zod. An invalid email adapter fails startup.

### Auth and email settings

| Setting                                                                                                     | Purpose                                                                                                                                                                                                                                                        |
| ----------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `APP_ORIGIN`                                                                                                | Exact public origin, HTTPS except HTTP localhost. No path, query, or credentials.                                                                                                                                                                              |
| `OPERATOR_NAME`, `OPERATOR_JURISDICTION`, `OPERATOR_CONTACT`                                                | Optional legal name, jurisdiction and contact email of whoever runs the instance. See [notes](#operator-and-contact-settings).                                                                                                                                 |
| `OPERATOR_ADDRESS`, `OPERATOR_PHONE`                                                                        | Optional postal address and phone of whoever runs the instance, shown on `/support`. Write line breaks in the address as `\n`.                                                                                                                                 |
| `SALES_CONTACT`                                                                                             | Optional email for teams and sales questions. The website's "Talk to us" writes to it; unset, there is no "Talk to us".                                                                                                                                        |
| `HELP_CONTACT`                                                                                              | Optional email for people using this instance. Help in the app's account menu writes to it; unset, there is no Help.                                                                                                                                           |
| `SECURITY_CONTACT`                                                                                          | Optional email for vulnerability reports. Set, the web serves `/.well-known/security.txt`. See [notes](#operator-and-contact-settings).                                                                                                                        |
| `APPLE_APP_IDS`                                                                                             | Optional. The iOS apps allowed to open this instance's links and fill its saved passwords. See [phone apps](#phone-app-settings).                                                                                                                              |
| `ANDROID_APP_PACKAGE`                                                                                       | The Android app's package; default `com.hushos.app`.                                                                                                                                                                                                           |
| `ANDROID_APP_CERT_SHA256`                                                                                   | Optional. SHA-256 fingerprints of the certificates that sign your Android build. See [phone apps](#phone-app-settings).                                                                                                                                        |
| `PLAY_STORE_URL`                                                                                            | Optional. The Android app's Google Play listing. See [phone apps](#phone-app-settings).                                                                                                                                                                        |
| `APP_STORE_URL`                                                                                             | Optional. The iPhone app's App Store listing. See [phone apps](#phone-app-settings).                                                                                                                                                                           |
| `OPAQUE_SERVER_SETUP`                                                                                       | Optional. The server-side OPAQUE setup every password depends on. Never change it once set. See [above](#the-opaque-server-setup).                                                                                                                             |
| `OPAQUE_SERVER_SETUP_ID`                                                                                    | Stable identifier for that setup; default `primary`.                                                                                                                                                                                                           |
| `INITIAL_STORAGE_QUOTA_BYTES`                                                                               | Initial allowance for newly created accounts; default `2147483648` (2 GiB).                                                                                                                                                                                    |
| `REFERRAL_BONUS_BYTES`, `REFERRAL_SIGNUP_CAP_BYTES`, `REFERRAL_PAID_BONUS_BYTES`, `REFERRAL_PAID_CAP_BYTES` | Referrals, paid in storage. `0` turns a reward off. See [Referrals and affiliates](#referrals-and-affiliates).                                                                                                                                                 |
| `TRUSTED_PROXY_HEADER`                                                                                      | Header your proxy sets with the client address, such as `x-forwarded-for`. Required behind a proxy so rate limits key on clients.                                                                                                                              |
| `TRUSTED_COUNTRY_HEADER`                                                                                    | Optional. Header a geolocating proxy sets with the visitor's country code, such as `cf-ipcountry`. Picks the currency the pricing page shows first.                                                                                                            |
| `TRUSTED_REGION_HEADER`, `TRUSTED_CITY_HEADER`                                                              | Optional. Headers the same proxy sets with the visitor's region and city, such as `cf-region` and `cf-ipcity`. With the country, the rough place shown when one device asks another to confirm. See [Settings the proxy decides](#settings-the-proxy-decides). |
| `EMAIL_ADAPTER`                                                                                             | `smtp`, `resend`, `ses`, or `log`. See [the `log` adapter](#the-log-adapter).                                                                                                                                                                                  |
| `EMAIL_FROM`                                                                                                | Sender address, optionally with display name.                                                                                                                                                                                                                  |
| `SMTP_HOST`, `SMTP_PORT`                                                                                    | SMTP endpoint; local defaults `127.0.0.1:1025`.                                                                                                                                                                                                                |
| `SMTP_SECURE`, `SMTP_REQUIRE_TLS`                                                                           | Implicit TLS and required STARTTLS respectively.                                                                                                                                                                                                               |
| `SMTP_USER`, `SMTP_PASSWORD`                                                                                | Set both if SMTP requires authentication.                                                                                                                                                                                                                      |
| `RESEND_API_KEY`                                                                                            | Required for the Resend adapter.                                                                                                                                                                                                                               |
| `AWS_REGION`                                                                                                | Required for SES. The AWS SDK supports workload credentials or environment credentials.                                                                                                                                                                        |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`                                           | Optional explicit AWS credentials; access key and secret must be supplied together.                                                                                                                                                                            |

#### Operator and contact settings

- `OPERATOR_NAME`, `OPERATOR_JURISDICTION` and `OPERATOR_CONTACT` are shown on the terms, privacy and GDPR pages, for example `HushOS, Inc.` and `a Delaware corporation`. They are named in the terms and privacy policy.
- `OPERATOR_ADDRESS` and `OPERATOR_PHONE` are shown on `/support` with the legal name and contact email. The App Store asks for a support page with both.
- `SECURITY_CONTACT`: the served `/.well-known/security.txt` follows RFC 9116 and names it. Its `Expires` is six months out and moves forward each day. Unset, the file is not served.

#### Phone app settings

`APPLE_APP_IDS`:

- Format: `TEAMID.bundle.id` (for example `ABCDE12345.com.hushos.app`), comma separated.
- Set, the web serves `/.well-known/apple-app-site-association`. Share links, family invitations and app pages then open in the app.
- Your build's Associated Domains must list `applinks:` and `webcredentials:` with this host (`HUSHOS_LINK_HOST` in `App/Local.xcconfig`, docs/release/signing.md).

`ANDROID_APP_CERT_SHA256`:

- Format: colon separated hex, comma separated. Get them from `keytool -list -v` or the Play Console's app signing page.
- Set, the web serves `/.well-known/assetlinks.json`. Android then opens share links, family invitations and app pages in the app.
- Your build must answer this host (`-PdefaultOrigin=https://<your host>`, docs/release/signing.md).

`PLAY_STORE_URL`:

- Format: `https://play.google.com/store/apps/details?id=…`.
- Set, the home page, the family plans and phone apps posts, and the family page show Google's Get it on Google Play badge linking to it. Unset, no Google Play badge.
- hushos.com sets its own listing. Leave it unset unless the people using your server should install that app.

`APP_STORE_URL`:

- Format: `https://apps.apple.com/app/…/id…`.
- Set, the same pages show Apple's Download on the App Store badge linking to it. Unset, no App Store badge.
- hushos.com sets its own listing.

#### Storing the OPAQUE setup

Unset, `OPAQUE_SERVER_SETUP` is made on first start and kept in the database (`server_secrets`), so it lives and dies with the database backup. Set it to carry an existing setup to a new database.

#### The `log` adapter

- `EMAIL_ADAPTER=log` writes each message to the web service's log instead of sending it.
- It is the template's default, for a first run. Never use it for an instance other people use.
- The code and the link of a sign-up are both in it. Anyone who can read that log can finish another person's sign-up, so an instance using it warns at start.
- The worker doesn't take what it logs for sent where somebody has to be told first: older versions stay after a plan ended, and no stand-in takes a family over. Only with `NODE_ENV` set to `development` or `test` does it. `bun run dev` sets that; the images set `production`, and `bun run worker` nothing.

### Mail in development and production

- The development override runs Mailpit at SMTP port 1025 with its inbox at `http://localhost:8025`. `bun run infra:up` starts it with PostgreSQL.
- For a local full-stack preview, use `docker compose -f compose.yaml -f compose.dev.yaml up -d --build`. The override points container SMTP to `mailpit`.
- The base production stack has no mail capture service. Configure a reachable SMTP provider, Resend, or SES, and verify your sender/domain with it.
- Mail images use absolute URLs under `APP_ORIGIN`, which must be reachable by recipients.

### What email and the database hold

- Verification links expire after 30 minutes and use a URL fragment, so their tokens do not enter HTTP paths or access logs.
- Recovery additionally requires the independently generated recovery phrase.
- Email delivery never includes passwords or encryption keys.
- The database stores account metadata, public keys, encrypted private/root-key bundles, and hashed session/challenge tokens. See [the protocol](opaque-auth-design.md) for the precise boundary.

### Sessions

- Account sessions use HttpOnly, SameSite=Lax, Path=/ cookies. HTTPS adds Secure and the `__Host-` prefix.
- Session validity and credential revision are checked before remembered device unlock.
- Serve production over HTTPS.
- A cookie or database backup alone does not contain the plaintext account key. The OPAQUE setup is still a sensitive server secret and must be protected.

### Recovery and deletion

- The server cannot recover lost encryption keys from email alone. Users must retain their recovery kit.
- Back up the OPAQUE setup as well as the database, encrypted and access controlled. Keep the two in different places: whoever has both can guess passwords offline.
- A reset replaces the recovery phrase for future reset authorization. An old recovery kit plus its old wrapped-key bundle can still recover the unchanged root key offline.
- Deleting an account removes live database records. Operator backups and mail-provider retention follow your separate retention policy.

### Password changes and key rotation

- Account settings require a fresh current-password exchange for password changes and key rotation. Each operation revokes existing sessions and pending recovery attempts.
- Recovery-key rotation replaces the phrase. Master-key rotation replaces the root and phrase while preserving identity keys. Users must save a new recovery kit after either.
- Master-key rotation is restricted to accounts with no used or reserved storage, until encrypted Drive objects can participate in the operation.
- Old backups and recovery kits can still expose their old roots. Rotating a root does not revoke identity private keys already extracted from those copies.

## Sharing

Shares to accounts and links for anyone both keep the server out of the key:

- An account share is sealed between two identity keys. The recipient is told by email, through the same adapter as verification mail.
- A link's key rides in the URL fragment, which browsers never send. Its optional password is stretched on the visitor's device.

Configuration:

- Nothing is needed beyond `APP_ORIGIN` (the address in the email and in links) and the email adapter.
- Visitor routes under `/api/drive/links/` take no session. They are bounded per address and per token.
- So a reverse proxy must pass the real client address, the way it does for sign-in.

### Link tokens and access logs

- A link's token names the link to the server. Whoever holds it can fetch the link's encrypted tree; the key to open it stays in the fragment.
- The API takes the token only in the `x-link-token` request header, never in a path, so it does not land in a proxy's access log through the API.
- A proxy must pass that header through unchanged.
- A client from before this release used paths with the token in them. Those paths now answer 410 "Update HushOS to open links".

The page itself is still `/s/<token>`, or `/add/<token>` for a link that lets people add files, so the token is in the path of that one request. The app's own logs record it as `/s/:token` and `/add/:token`. Keep `/s/` and `/add/` out of your reverse proxy's access logs too, or log those requests without the path.

With nginx:

```nginx
location ~ ^/(s|add)/ {
    access_log off;
    proxy_pass http://127.0.0.1:5173;
}
```

With Caddy 2.8 and later: `log_skip /s/*` and `log_skip /add/*` in the site block.

A link page does not ask for the session until the visitor chooses to sign in or save a copy. But the request for the page itself is a top-level navigation. A visitor who is signed in to this instance sends their session cookie with it, and the server could tie that request to their account.

### Live folders

Open folders stay current without a reload. While the tab is visible, the app polls every eight seconds:

- the workspace's change feed, `GET /api/drive/workspaces/:id/changes?since=`;
- the feed of every share it holds, `GET /api/drive/shares/:id/changes?cursor=`, which answers 410 once the share ends.

The share feed:

- carries only changes inside the share, deletions included;
- uses an opaque cursor sealed by the server and bound to the share;
- so a grantee learns nothing of the rest of the owner's drive or how often it changes.

Only the folders a change touched are refetched. A poll with nothing new costs one row.

### Stopping a share or a link

Stopping cuts the server off at once and then rotates keys. The owner's device gives the shared item and everything beneath it fresh keys. It re-seals what is still shared: remaining shares, remaining links, every version's content key. Whoever was cut off holds no key that still opens anything.

- Rotation runs in the background of the owner's tab, in batches of up to 200 nodes. If the tab closes first, it resumes the next time that account opens Drive.
- While it runs, nothing can be moved out of the rotated folder.
- Objects are never re-encrypted. A former member gets nothing further from the API. Once any download URL they held has expired (fifteen minutes for shared content), they get nothing further from the store.
- A password link made before this release cannot be re-sealed without its password, and is stopped by the rotation. Its owner makes a new one.

### Sharing from family folders

A family's managers choose who may share from its folders (docs/family-sharing-design.md): No one (every family starts there), Managers or Everyone.

- The server refuses, with 409 `family-sharing`, a share or link the family's latest member list does not allow, and one without a record its maker signed.
- A member list that turns sharing off or narrows it ends, in its own transaction, every share and link it no longer allows.
- Shares and links a server of an earlier release stored without a record (from an API client; no HushOS app made them) are never carried by a key change, which ends them.

To find any (hushos.com, with families off, has none):

```sql
select 'share' as kind, s.id, s.workspace_id, s.node_id from drive_shares s
  join workspaces w on w.id = s.workspace_id
  where w.owner_kind = 'group' and s.revoked_at is null
union all
select 'link', l.id, l.workspace_id, l.node_id from drive_links l
  join workspaces w on w.id = l.workspace_id
  where w.owner_kind = 'group' and l.revoked_at is null;
```

To stop them:

- Use the API: `DELETE /api/drive/shares/:id` or `/api/drive/links/:id` with `{ workspaceId }`, as any member of the family. This also marks the folder due for a key change, so whoever held it is cut off.
- Stopping them in SQL instead must also set `rotation_due_at = coalesce(rotation_due_at, now())` on the folder's `workspaces` row. Otherwise the recipient keeps a key that opens it.

## Operators and the management area

Every account is a member. An operator is a member whose role was raised from the command line; no request can do it:

```bash
bun run admin:grant someone@example.com
```

`bun run admin:revoke` reverses it.

Operators see a Management entry in the sidebar and `/app/admin`, which shows:

- counts of accounts, workspaces, stored bytes and objects;
- the deletion and replication backlogs, without deletions that only wait out the replica's 30 days, and with those the replica is late with. Deletions that a store refused, or didn't answer, are counted on their own as well;
- when the store audit last ran, and every object the audit could not find at the store;
- objects whose primary copy turned out damaged, and how many files are without their list of hashes. See [Damaged objects](#damaged-objects);
- how many reports are open.

What operators never see there:

- Names and file contents are never shown. The operator holds no key that could show them, except the key a reporter sealed to them (next section).
- The API answers a member on `/api/admin/*` with 404, the same as a page that does not exist.

## Reports

Anyone who can see something through a link or a share can report it, signed in or not:

- the Report button on a link's page;
- "Report…" on an item under Shared with me.

How the item's key reaches operators:

- The reporter's device seals the item's key to the identity key of every current operator (a sealed box per operator). The server stores only sealed copies, and the operators alone can open them.
- That key is the item's node key. It opens everything beneath the item, every version of a file, and anything the owner adds under it later, not only the snapshot below.
- The operators are the ones the server lists, which is to say whoever runs the instance.
- An instance with no operator takes no reports. Grant one first.
- An operator promoted later cannot open reports filed before the promotion, since nothing was sealed to them. Another operator can.
- Each copy is sealed under X25519 and ML-KEM-768 together. The first releases sealed under X25519 alone; the server no longer takes such a copy, and one stored then still opens. To count those you have, by the state of their report:

    ```sql
    select r.status, r.held_at is not null as held, count(distinct r.id) as reports, count(*) as sealed_copies
    from drive_report_keys k join drive_reports r on r.id = k.report_id
    where octet_length(k.key_envelope) = 112 group by 1, 2;
    ```

### What a report holds

- The category and the reporter's reason.
- Who reported: the account and the share they saw it through, or an optional email and, for an anonymous visitor, an HMAC of their address. The HMAC allows one open report per address and node. All of it, and the reason, is deleted when the report is released.
- Whose Drive it is in, and how the reporter could see it. That is not always who uploaded it: a file that came through a link people can add to says "Came through a link. Sender unknown."
- No digest of the content. An operator who needs one (to file with an authority, say) works it out on their own device from the opened file, with SHA-256 on the report page, for files up to 64 MiB.
- A snapshot of the reported subtree: every live node beneath the reported one, up to 2,000, with the envelopes and object framing needed to open it later. The snapshot is what makes a report outlive the owner's deletions.

### The server hash key

- The address HMAC, and every rate-limit bucket built from an address, an email or an account, is keyed under the server hash key.
- That key is never written to the database. A plain hash of an IPv4 address is undone in seconds, and a key kept beside the hashes would undo them as quickly.
- With `OPAQUE_SERVER_SETUP` in the environment, the key is derived from it (HKDF-SHA-256), so every web process and every restart agree.
- Without it, each process makes its own at random. Rate limits then count per process. Both they and the one-open-report check start over when the process restarts.
- Set `OPAQUE_SERVER_SETUP` for an instance that runs more than one web process.

### Triage

Reports are triaged at `/app/admin/reports`. The queue orders open reports by age and shows a clock per category:

- one hour for terrorist content;
- 48 hours for intimate images;
- a day for child sexual abuse material;
- longer for the rest.

These are defaults for ordering, not legal advice.

Opening a report's content decrypts on the operator's device under their own identity. It writes a "viewed" entry to the report's record. Every action is on the record with who took it:

- Dismiss.
- Remove content: what was reported, or items picked in it. It is trashed in the owner's workspace where they cannot restore it, with every share and link on it revoked, in the same step that closes the report. The page first says how many items people put there would go too, and how many the report doesn't show. Nothing is removed if something came or changed there by then.
- Turn off the link, when what was reported is a "Can add files" page. Only that link ends: the folder, what was added and what waits for the owner stay. Such a report holds the page's title and no file, so "Open the title" is all there is to open.
- Mark as filed with an authority and their reference.
- Keep on or release a hold.
- Suspend or reinstate the owner of the Drive it is in. Their sessions end at once and sign-in is refused until reinstated.
- Add a note.

Only an open report is resolved. A closed report that is still held is reopened first, then resolved again. A released one is not resolved at all.

### Holds and evidence

While a report is open, and afterwards for as long as it is held, the deletion outbox leaves the reported objects in the primary bucket whatever the owner does. The operator reads them from there.

When a report is released:

- A report marked filed is always held.
- A report closed without a hold (dismissed or removed), or whose hold is released after it closed, is released.
- Release is final. The report cannot be resolved again, held, reopened, re-sealed to a new operator or read again. A report about the same thing must be filed anew.
- The report records when it was released. Every one of those actions checks that under a lock on the report, so two operators acting at once cannot undo it.

A release:

- lets the bytes go to ordinary deletion;
- deletes the operators' sealed copies of the item's key;
- deletes who reported it (the account and the share it was seen through, or the anonymous reporter's address HMAC and email), the reason in the reporter's words, and the owner's email;
- clears the snapshot's envelopes, signatures and signers;
- deletes the report's evidence requests, and has the worker delete its evidence copy.

What stays: the category, the record of what operators did (the "reported" entry loses its actor), and the snapshot's shape. The worker needs its object ids to find the evidence copies it deletes.

The release ends the server's part, not what an operator kept. An operator who opened the report had the item's node key on their device and could have kept it. That key opens the item, every version, and everything the owner adds beneath it later, for anyone who also has the ciphertext. Whoever runs the instance should treat operator devices accordingly.

#### The evidence bucket

Optionally, the worker also copies every reported object to a separate evidence bucket:

- within five minutes of the report;
- under `reports/<reportId>/<objectId>`;
- and deletes the copies of every released report, however it closed, unfinished ones too.

A report released before the worker reached it is never copied.

- Give that bucket its own credentials and set them on the worker only, so a compromised web container cannot reach it.
- Turn on object lock or a retention rule there where the provider offers one.
- If its credentials may not list unfinished uploads, add a rule to the bucket that ends them after a day: a worker that is stopped in the middle of a copy leaves its parts.
- Without these settings, every report shows "no evidence store configured" and the hold is the only preservation.

The operator reads the evidence copy from the report page ("Fetch from the evidence store"):

1. The web service records a request.
2. The worker answers it within seconds with a presigned URL per object, fifteen minutes long.
3. The operator's browser reads the objects from the evidence bucket directly, decrypting on their device.

That is how a held report stays readable if its primary copy goes missing, without the web service ever holding the evidence credentials. Once the report is released, no request is taken, answered or served.

What this means for the bucket:

- Its endpoint must be reachable from the operator's browser, not only from the worker.
- It needs a CORS rule allowing `GET` with the `Range` header from `APP_ORIGIN`, the same rule as the primary bucket.
- Add it to `CSP_CONNECT_SRC` (see [Content Security Policy](#content-security-policy)).

| Variable                                                                                                                                                                                       | Purpose                                                                                                                               |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `STORAGE_EVIDENCE_ENDPOINT`, `STORAGE_EVIDENCE_REGION`, `STORAGE_EVIDENCE_BUCKET`, `STORAGE_EVIDENCE_ACCESS_KEY_ID`, `STORAGE_EVIDENCE_SECRET_ACCESS_KEY`, `STORAGE_EVIDENCE_FORCE_PATH_STYLE` | Optional bucket the worker copies reported objects to; set all or none. Worker only. Nothing in the web app can read or delete there. |

### Evidence packets and filing

"Download evidence packet" builds a zip on the operator's device. It holds:

- the report as text and JSON;
- the record;
- every file's MD5, SHA-1 and SHA-256;
- the category's guidance on handling and where to file;
- the files themselves.

For child sexual abuse material, the packet carries hashes and metadata only. Possessing the files is itself the offence, and the reporting channels take them directly. Every packet download is on the report's record.

Reporting to authorities is the operator's act, not the software's. HushOS records what was filed where; it does not file. Which authority applies depends on where the instance is operated and where the people involved are:

- NCMEC's CyberTipline for child sexual abuse material seen by a US provider;
- the national hotline in the INHOPE network elsewhere;
- the police for threats.

Keep the report held while any of that is pending.

## Referrals and affiliates

Every account has an invite link (`/r/<code>`, shown under Invite friends in Drive).

| Setting                     | Default | What it is                                                  |
| --------------------------- | ------- | ----------------------------------------------------------- |
| `REFERRAL_BONUS_BYTES`      | 1 GiB   | What each side of an invite earns at sign-up                |
| `REFERRAL_SIGNUP_CAP_BYTES` | 5 GiB   | The most an inviter earns that way                          |
| `REFERRAL_PAID_BONUS_BYTES` | 5 GiB   | What an inviter earns when an invitee first pays for a plan |
| `REFERRAL_PAID_CAP_BYTES`   | 50 GiB  | The most they earn that way                                 |

- Someone who signs up through the link gets `REFERRAL_BONUS_BYTES` of extra storage, and so does the inviter, until the inviter has earned `REFERRAL_SIGNUP_CAP_BYTES` that way.
- When someone they invited first pays for a plan, the inviter earns `REFERRAL_PAID_BONUS_BYTES` more, up to `REFERRAL_PAID_CAP_BYTES`.
- `0` turns a reward off.
- Every reward is a storage entitlement, never money. Rewards are ordinary entitlements, granted when the new account finishes setting up or when Polar reports the first paid order.
- When either person deletes their account, the other keeps the storage they were given. What an inviter keeps still counts toward their limits, and on their Invite friends page. Nothing left names an inviter who has gone: not their account, nor their invite code.

### Affiliates

Affiliates are creators an operator enrols at `/app/admin/affiliates`. The Polar access token needs the `discounts:read` and `discounts:write` scopes as well as the ones billing already uses, or enrolment is refused.

Each affiliate gets:

- a page at `/go/<slug>` that shows the plans with their percentage off;
- a coupon code, registered as a discount with Polar when billing is on, so it applies at checkout and can be typed there;
- a commission on the net amount of every paid order from people who signed up through them or used their code, also after their discount has run out.

Commissions:

- are recorded from Polar's `order.paid` webhook, once per order;
- wait for 30 days from the moment the customer paid. A commission recorded by a version older than 2.0.0 counts from when it was recorded;
- are ready after that. Paying them is done outside HushOS. **Mark as paid** then marks exactly the earnings the page showed. If those changed meanwhile (a refund, or another operator's payout), nothing is marked and the page says so;
- follow what goes back of their order. See [Refunded and disputed orders](#refunded-and-disputed-orders);
- are kept as a payout with its amounts, the time and the operator, in `affiliate_changes`. There is no way to undo one in HushOS.

An affiliate can be placed below another one, three levels deep. An order then pays everyone from the seller up out of the top one's commission, never more than that. The menu of each affiliate at `/app/admin/affiliates` has **Add below** and **Move**, and their page shows their orders and every change made to them. The discount of somebody added below is that of the one at the top unless another is given.

An affiliate whose HushOS account is linked has a page of their own, **Affiliate** in the sidebar, with their link, their earnings and whoever is below them. There they change the commission and code of those directly below, pause and remove them, and say who may add people. What an operator turned off, only an operator turns on again.

- The operator links the account by email.
- An email with no account yet is kept, and linked once an account signs up with it.
- An order earns for the affiliate whose discount it carries. HushOS keeps the id of every discount an affiliate has had (`affiliate_past_discounts` holds the earlier ones), so renewals go on earning after they get another.
- Without one, it earns for the affiliate its customer signed up through.
- Without that too, it earns for the affiliate whose code the customer used last before it, by when the orders were paid. HushOS keeps every order with an affiliate's discount for that, also one with nothing to pay (`affiliate_customers`, deleted with the customer's account). It gives them no discount at a later checkout.
- Without billing, affiliates can still be enrolled and attributed, but no discount exists to apply.

#### Refunded and disputed orders

A commission is on what the customer paid and kept paid. When part of an order's net amount is refunded, the same part of everybody's commission on it goes. An order refunded whole, or whose dispute was lost, earns nothing.

- **Not paid out yet**: the commission gets smaller, or goes. The day it is ready stays the same.
- **Paid out already**: what was paid too much comes off that affiliate's next payout. Until then **Ready** is less by it. Below zero it waits for later commission, and there is no **Mark as paid**.
- **The payment is disputed**: what isn't paid out waits until the dispute is decided. It also waits from the moment Polar refuses a refund by HushOS for a dispute.
- **A refund that fails after all** gives back what it took.

The affiliate's page says of each order what was refunded and what comes off. The amounts are by currency, and a refund in another currency than the order's takes nothing off; the worker logs those orders.

HushOS learns of refunds from Polar's `order.refunded` and `refund.*` events, and once a day the worker reads every refund and every dispute (the **Refunds of orders** job). Disputes are read by that job only, so a new one shows up to a day later. The access token needs `refunds:read` and `disputes:read`. Without one of them, commissions don't follow what it is for, and the worker logs which is missing. Without `disputes:read`, a commission that waits for a dispute goes on waiting, however that ends; the first daily run after you grant it settles that. One reading takes up to 50,000 refunds and 50,000 disputes; if Polar lists more, the worker logs it and changes nothing.

What Polar says is kept in `affiliate_order_refunds`, by order id.

#### Pausing and removing

Pausing an affiliate stops their page and code, and those of everybody below them. Removing one stops theirs for good, and those below come under the one above. Neither touches what customers they already brought pay: those keep their discount, as far as Polar does what is said below, and the affiliate goes on earning.

- **Somebody nothing ever came of** is deleted with their discount, and the code is free again. That is one with no order, refunded ones included, no sign-up, no order with their code, nobody ever below, no earlier discount, and whose discount Polar says nobody ever used. If Polar doesn't answer, they stay in the list as removed.
- **Anybody else** stays in the list as removed, with what they are owed. Their code is never given to somebody else.
- **An affiliate who was invited and deletes their HushOS account** is removed the same way and earns nothing more. Their code and address are replaced at once, here and at Polar. Their name and your notes stay only while they are owed something, so that you know whom to pay.

At Polar, a stopped code is ended by the discount's end date, a minute ahead of the change. As Polar's code stands today (read in December 2026, not promised in its documentation), a discount past its end date can't be redeemed, and goes on applying to the subscriptions that have it. A resumed affiliate's end date is taken away again.

- HushOS asks Polar right after the change. What Polar didn't take, the worker asks again: after 5 minutes at first, then after pauses that double, up to a day.
- Until Polar has answered, the affiliate's page and checkout promise no discount, and `/app/admin/affiliates` says that the code still works at Polar, or isn't back yet.
- Once a day the web server or worker logs an error for it, with the affiliate and the discount under `billing`. `The access token needs the discounts:write scope` means what it says; otherwise set the end date of that discount in the Polar dashboard yourself if it can't wait.
- If a new affiliate can't be saved after Polar made their discount, HushOS deletes it again. The log line `Discount made at Polar for a new affiliate` has its id, in case the server stopped in between.

If an affiliate is deleted in the moment one of their orders is recorded, that order's commission can't be:

- The web server logs an error, `Commission not recorded: its affiliate was removed while the order was paid`.
- The log names the order, discount, affiliate, code and currency, under `billing` in its console output (JSON in production).
- `owed` lists each affiliate the order owes something, with the amount: the removed one, and any above them, by their commission when it was paid, less what was refunded by then. It is empty if the order was paid after the removal.
- Pay those by hand. HushOS keeps the order as settled this way and records no commission for it later.
- If that order is refunded whole later, an error says so once: `An order whose commission was to be paid by hand was refunded whole`. If a refund of it fails after that, HushOS doesn't log it: look at the order at Polar before paying anything. A refund of part of it isn't logged.

### Codes made at Polar

Any discount created directly at Polar with a code has a page too, at `/go/<code>`, with no affiliate and no commission.

- It shows the discount as Polar holds it: a percentage or a fixed amount, its plans and its end date.
- It carries the code to checkout the same way.
- A code that has ended, not started or run out of redemptions has no page.
- That lookup needs the `discounts:read` scope.

## Security headers

### Release header and self-reload

Every response carries two headers:

- `x-hushos-release`: the git commit the image was built from (`HUSHOS_RELEASE_SHA`, set by the published images).
- `x-hushos-version`: the product version the build carries (from `package.json` at build time; between releases, the last release's).

An open tab asks `/api/ready` for it every minute while visible, when it comes back into view, and on navigation. After a deploy, the tab reloads itself at the next quiet moment:

- at once on a public page;
- on the next navigation from a sign-in form;
- in the app, once no upload is running, with a banner until then.

### Headers on every response

- `X-Content-Type-Options`, `X-Frame-Options: DENY`, `Referrer-Policy`, `Cross-Origin-Opener-Policy`.
- A `Permissions-Policy` that turns off camera, microphone, location and payment.
- `Strict-Transport-Security` for a year, when `APP_ORIGIN` is HTTPS.

### Content Security Policy

Every page carries one:

- Scripts run only from the app's origin and, for the page's own inline scripts, under a nonce minted per request.
- WebAssembly is allowed (`wasm-unsafe-eval`, for OPAQUE, libsodium, argon2 and pdf.js); `eval` is not.
- Previews draw from blob and data URLs the page makes itself.
- Workers and the media player frame come from the app.
- The page may connect only to itself, to the object store as presigned URLs address it (derived from `STORAGE_ENDPOINT`, `STORAGE_BUCKET` and `STORAGE_FORCE_PATH_STYLE`), to whatever `CSP_CONNECT_SRC` adds and, on public pages, to the analytics script's origin when [Analytics](#analytics) is set.

| Variable                                       | Purpose                                                                                                                                                                     |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ANALYTICS_SCRIPT_URL`, `ANALYTICS_WEBSITE_ID` | Optional, web only. A self-hosted [Umami](https://umami.is) script (`https://analytics.example.com/script.js`) and the website id it gave you. See [Analytics](#analytics). |
| `CSP_CONNECT_SRC`                              | Optional, web only. Extra origins the browser may fetch from, space or comma separated.                                                                                     |

- Set `CSP_CONNECT_SRC` to the evidence bucket as presigned URLs address it (`https://<bucket>.<endpoint host>`, or the endpoint itself in path style), so operators can read evidence copies.
- A reverse proxy that adds its own `Content-Security-Policy` would combine with this one (browsers enforce both). Leave that to the app.
- The policy does not cover the object store itself. The store's CORS rule is what lets the browser read from it, as described under [Drive object storage](#drive-object-storage).

#### Analytics

- Set both `ANALYTICS_SCRIPT_URL` and `ANALYTICS_WEBSITE_ID` and the public pages load the script: home, pricing, blog, comparisons, offer and invite pages, legal pages.
- Nothing under `/app`, the sign-in, sign-up and recovery pages, or shared links ever does.
- A navigation from a public page into one of those is filtered before the beacon leaves.
- The script's origin is added to the Content Security Policy for scripts and connections.
- Umami sets no cookie.

#### Search engines (IndexNow)

| Variable       | Purpose                                                                                                                                               |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `INDEXNOW_KEY` | Optional, web and worker. An [IndexNow](https://www.indexnow.org) key: 8 to 128 letters, digits or dashes, of your choosing (`openssl rand -hex 16`). |

- Unset, nothing is ever sent to a search engine and there is no key file.
- Set it on both services. The web app serves the key at `/<key>.txt`; every other name is a 404, and neither answer is cached.
- Anyone who reads the key can announce this site's pages in its name. The app's own logs record the path as `/:indexnow-key.txt`, but a reverse proxy or CDN logs what it sees: keep that path out of their access logs, as for `/s/` (see [Link tokens and access logs](#link-tokens-and-access-logs)), before you set the key.
- Once per release, the worker's `release.indexnow` job waits until the web app answers with that release, reads its `/sitemap.xml`, and sends the pages on `APP_ORIGIN` to IndexNow, which shares them with Bing, Yandex and the other engines that take part. The worker needs `APP_ORIGIN` for this.
- A release is the image's commit (`HUSHOS_RELEASE_SHA`, set when the images are built). A worker started from source has none and sends nothing; restarting the same release sends nothing again.
- A failure is retried with backoff for about two hours, then left for the next release. That includes IndexNow answering 403 (it couldn't verify the key yet, as can happen mid-rollout) or 429. IndexNow refusing a URL (422) or the request (400) is logged as a warning and not retried.
- Only a worker with both `INDEXNOW_KEY` and `APP_ORIGIN` takes these jobs, so set them on every worker.

## Notifications

On by default: `NOTIFICATIONS_ENABLED=false` turns them off. The web service and the worker read it and `PUSH_RELAY_URL`: give both the same. The worker also deletes events past 30 days, flag or not. The design is `docs/devices-design.md` 5; the relay is `docs/push-relay.md`.

- **What happens.** Each event (a new sign-in, a device removed, something shared, a family invitation, someone waiting to join) is a row. A push names it by a random id, and the device fetches it over its own session and writes the notification itself. Nothing in a push says what happened.
- **The phone apps** can only be reached through Apple and Google with HushOS's own credentials, so pings for them go to the relay: `PUSH_RELAY_URL`, `https://push.hushos.com` by default. Set it empty to send none.
    - The server names its relay to the apps in `GET /api/notifications/settings` (`relay`). An app registers its token there and hands the server only the handle.
    - The apps use `https://push.hushos.com` only (a debug build also a relay on the developer's computer). A server with `PUSH_RELAY_URL` empty, or naming another relay, gets no phone pushes, and the apps hide their Notifications section: a push token is never handed to a host a server chose.
- **What the relay learns:** that a handle got a ping, from your server's address, at a time, and its class: `security` (a sign-in, a device removed, a change to two-step sign-in) or `other`. It holds each device's APNs or FCM token, which identifies the device to Apple or Google, never the account or what happened. Apple and Google learn that a device received a ping at a time, and its tag, which stays the same for each account on that device: they can tell how many HushOS accounts a phone holds and how often each is pinged.
- **A ping can locate a device.** Every ping wakes the device to fetch from your server, so your server, or anyone who learns a handle, can make a phone connect and log its address, up to the relay's limits. Every ping shows a notification, so this is seen, not prevented.
- **The HushOS folder on a Mac** (the Mac app is in development) is told that its drive changed, so Finder can look with the app closed. The worker looks every five seconds and pings the relay about once each half minute for a drive that keeps changing, class `files`. Such a push carries nothing, not even a tag, and **shows nothing**. Apple learns that a HushOS folder on that Mac changed, and when; the relay learns the same, with your server's address. Unlike a notice, it isn't seen: your server, or anyone who learns the handle, can make the Mac connect and log its address without its person noticing. The app asks your server every 30 seconds while it runs, so it learns the same from that. It is a registration of its own (`PUT /api/notifications/folder`), made at sign-in and gone with it.
- **Browsers** need no relay: the server pushes to the browser's own push service (Google's, Mozilla's, Apple's or Microsoft's, and no other host), encrypted to the browser and signed with this server's VAPID key, which it makes at first use and keeps in the database (`server_secrets`). The push carries only the event id; an open, unlocked HushOS tab writes the words, and otherwise the browser shows "New activity in HushOS". The push service learns that a browser received an encrypted push at a time.
- **What the server keeps:** each device's relay handle or browser subscription, the events for 30 days, and two toggles per account (Shared with you, Families). Security notices cannot be turned off.

## Two-step sign-in

Every server offers it: accounts turn it on in Account. There is no switch (`TWO_STEP_ENABLED` was removed; a value left in your environment is ignored). The web service and the worker both read the two keys below, and must be given the same ones: the worker re-seals authenticator secrets after a key rotation, and trims the security log. The design is `docs/two-step-design.md`.

- **What it is.** After the password, an account that has the step on gets no session and no keys until it passes a second step: a passkey or security key, a code from an authenticator app, an approval from another of its devices, a backup code, or its recovery phrase. The account's usual way (its default) is offered first, and the others are one press away. The same step is asked before a password change, a key rotation, deleting the account, and any change to the step itself.
- **What it protects.** It is the server's rule. It stops someone who has a password from signing in to your server. It does not change how files are encrypted, and it does nothing against whoever controls the server, or holds a copy of its database with the OPAQUE setup.
- **Clients.** A client that cannot answer the step is told to update (409 `update-required`) when it signs in to an account that has it. The web app and the iPhone and Android apps from version 1.6 offer the settings and answer the step. An older phone app is told to update when it signs in to an account that has the step on.
    - **A client says what it can answer.** From the release with passkeys, a client names the methods it can use beyond a code and the phrase (`twoStepMethods`), and the server lists only those. A 1.6 app names none, so it is never shown a passkey: on an account with a passkey and an app it is asked for the app's code; on one with only passkeys it is asked for a backup code or the recovery phrase, which every account with the step has.
    - The server says it reads that field in every `login/start` reply, for any address, and a client sends it only to a server that says so. A 1.6 server ignores the field if it ever arrives.
- **Approve on another device.** A device already signed in confirms a sign-in on another one: the new device shows a code of two digits and a word, and the person types it on the other device, or scans the new screen with a phone. Turning it on takes one real approval from another device.
    - Only a device with a device key and a live session that passed the step approves, and never the device asking. A change to the account (the password, the keys, the step, deletion) is approved only between two devices that have each been on the account for seven days.
    - Requests are limited by who asks: ten a day for sign-ins the server cannot tie to a known device, ten a day for each known device, and for changes five a day for a device and ten for the account. The limits do not share room.
    - A request denied, answered with a wrong code or left unanswered counts as a failed second step, with the notices that go with it.
    - The prompt can say roughly where the asking device is, from headers your proxy sets ([Settings the proxy decides](#settings-the-proxy-decides)). It is kept only while the request is open. The server looks nothing up.
- **Passkeys and security keys** (WebAuthn). A person adds up to ten, from the web app or, on hushos.com, from the phone apps. Synced passkeys are allowed.
    - **The domain is part of every key.** The RP ID is the host of `APP_ORIGIN`, and a key's answer must come from `APP_ORIGIN` exactly. **Move the instance to another domain and every registered key stops working there.** Nothing can carry them over. People sign in with their authenticator app, a backup code or their recovery phrase, and add their keys again. Changing only the port or the scheme of `APP_ORIGIN` changes the origin too: a key added on `http://localhost:5173` does not answer for `https://localhost`.
    - Keys need a secure context: HTTPS, or `localhost`. On plain HTTP elsewhere the browser offers none, and the page says so.
    - The server asks for no attestation, so it learns no maker or model. It keeps each key's credential id, public key, use counter, transports, whether it is synced, and the name the person gave it, which is not encrypted.
    - **A counter that does not go up** is refused, the account is told its key may have been copied, and the log gets a line. Synced passkeys report 0 every time, and give no such signal.
    - **Android apps.** An Android app's answer names the app as its origin, not the site: `android:apk-key-hash:` followed by the SHA-256 of the app's signing certificate, the raw 32 bytes, in Base64url without padding. The server takes a key's answer from `APP_ORIGIN` and from these origins, and no other.
        - **You set nothing new.** The origins are worked out from `ANDROID_APP_CERT_SHA256`, one for each fingerprint in it: the certificates `/.well-known/assetlinks.json` already names with `get_login_creds`, which is what lets Android hand the app your site's keys at all. A server that vouches for an app takes that app's answers. Without `ANDROID_APP_CERT_SHA256`, no Android app's answer is taken.
        - **`WEBAUTHN_ANDROID_ORIGINS`** (optional) overrides that. Set, it is the whole list: `android:apk-key-hash:…` origins, comma-separated, up to eight, and the fingerprints add nothing to it. `none` takes no Android app's answer, for a server that vouches for an app's links but wants none of its keys. Anything else in it (a web origin, a malformed value) fails the environment check: a web origin there would let a page on another site answer for yours. Only the web service reads it.
        - To see the origin a fingerprint gives:

            ```bash
            printf 'android:apk-key-hash:%s\n' "$(printf '%s' "$FINGERPRINT" | tr -d ':' | xxd -r -p | openssl base64 -A | tr '+/' '-_' | tr -d '=')"
            ```

    - **The phone apps on your own server.** The apps use the phone's own passkey sheet, and Apple and Google let an app ask only for the domains it is associated with: the store apps, for hushos.com. Signed in to your server, they list, rename and remove keys, but cannot use or add one. They do not name passkeys as something they can answer, so they are asked for the account's other methods, and say "Your usual way isn’t available for this sign-in." when a passkey was the default. The browser path the design describes for this case is not built. An app you build yourself, associated with your domain (`HUSHOS_LINK_HOST` on iOS, `ANDROID_APP_CERT_SHA256` for Android), uses and adds them natively.
- **The default.** The first method an account turns on is the one it is offered first. Settings says Asked first beside it, and Ask first in the other's menu (Default and Make default in the phone apps); changing it needs a session that passed the step, and is a line in the security log. Removing the last method of the default's kind clears it. When the default cannot be used for a sign-in (the app paused, a client that cannot use a passkey here), the next method comes first and the client says so in one line that names no reason.
- **`TWO_STEP_KEY`** (optional): 32 bytes, Base64url without padding. It seals authenticator secrets and keys the hash backup codes are stored under.
    - Unset, the key is derived from the OPAQUE server setup (HKDF-SHA-256, with its own `info`), wherever the setup lives. Moving the setup from the database to the environment changes nothing here.
    - Keep it outside the database, as you keep the setup. With the setup in `server_secrets`, the derived key sits beside what it seals and protects nothing against a copy of the database.
    - To make one: `openssl rand -base64 32 | tr '+/' '-_' | tr -d '='`.
    - **From a file:** set `TWO_STEP_KEY_FILE` to the path of a file that holds the key, instead of `TWO_STEP_KEY`: a Docker or Kubernetes secret mounted into the container, so the key is in no environment listing. `TWO_STEP_PREVIOUS_KEY_FILE` does the same for the previous key.
        - The file holds the key and nothing else. A newline at its end is ignored.
        - It must be readable by the user the container runs as (`bun`).
        - These fail the environment check, and what a file holds is never printed: a key set both ways (`TWO_STEP_KEY` and `TWO_STEP_KEY_FILE`), a file that is missing or cannot be read, an empty file, and one that does not hold a key. The web service then answers 500 and fails its health check, and the worker exits when it starts. A file is never read as "no key": the server would seal under the derived key while you believe it uses yours.
        - `compose.yaml` passes both variables to the web service and the worker. Mounting the secret is yours:

            ```yaml
            services:
                web:
                    secrets: [two_step_key]
                    environment:
                        TWO_STEP_KEY_FILE: /run/secrets/two_step_key
                worker:
                    secrets: [two_step_key]
                    environment:
                        TWO_STEP_KEY_FILE: /run/secrets/two_step_key
            secrets:
                two_step_key:
                    file: ./secrets/two_step_key
            ```

    - **Give the web service and the worker the same keys.** The worker also needs the OPAQUE setup the derived key comes from: `OPAQUE_SERVER_SETUP` when you keep it in the environment (`compose.yaml` passes it to both), otherwise it reads the setup from `server_secrets`, as the web service does. A worker without it cannot open what is sealed under the derived key, and leaves those rows where they are.
- **Rotating the key.** Set the new key as `TWO_STEP_KEY` and the old one as `TWO_STEP_PREVIOUS_KEY`, on the web service and the worker, and restart both.
    - **Keep the new key from its first start.** From the moment one web process starts with it, new authenticator secrets and backup codes are made under it. Never start a process without it again. To go back to the old key, swap the two (`TWO_STEP_KEY` the old one, `TWO_STEP_PREVIOUS_KEY` the new one): everything stays readable, and the worker moves the secrets back.
    - Each row records which key it was made under, and the server reads under the current key, the previous one, and the derived one. So setting `TWO_STEP_KEY` for the first time needs no previous key.
    - **The worker re-seals.** When it starts and every ten minutes, it opens every authenticator secret that is under an older key and seals it under the current one. The secret does not change, so nobody's authenticator app notices, and a sign-in at the same moment is not disturbed.
    - **It waits for every web process.** Each web process says, at its readiness checks (`/api/ready`), which key it seals under and which keys it can read, as key ids in the table `two_step_key_readers`. The worker moves secrets to the new key only when every web process seen in the last five minutes can read that key and seals under it, and each has for 30 minutes. So:
        - in a rolling update, nothing moves while a process on the old settings is still answering, since it could not read a moved secret;
        - a rollout you take back within half an hour finds every secret still under the old key;
        - a worker given a key the web service does not have moves nothing;
        - a web process that restarts starts its 30 minutes again, and one that has stopped answering stops counting after five minutes;
        - your platform must ask each web process `/api/ready`, as the included Compose health check does. A process nobody asks is never seen, and the worker waits for ever (`no-reader`).
    - **How you see it waiting.** While it waits, each run logs a warning (`Two-step re-seal is waiting: …`) whose `twoStep` field has `reseal: "waiting"` and a `reason`:

        | `reason`      | Meaning                                                                                                            |
        | ------------- | ------------------------------------------------------------------------------------------------------------------ |
        | `no-reader`   | No web process has answered a readiness check in the last five minutes                                             |
        | `cannot-read` | A running web process does not have the worker's current key: it is on the old settings, or the worker's are wrong |
        | `other-key`   | A running web process has the key but seals under another                                                          |
        | `grace`       | Every running web process seals under it; `readyAt` is when the 30 minutes are over                                |

        `webProcesses` is how many were seen, `webSealsWith` the ids of the keys they seal under, `sealedWith` the id of the worker's own.

    - **How you know it has finished.** Each run of the queue `auth.two-step-reseal` logs one event. Its `twoStep` field has:

        | Field              | Meaning                                                                                                    |
        | ------------------ | ---------------------------------------------------------------------------------------------------------- |
        | `reseal`           | `done`; `waiting` (see above); or `no-key`, when the worker has neither a `TWO_STEP_KEY` nor a setup       |
        | `sealedWith`       | The id of the current key                                                                                  |
        | `moved`            | Secrets this run moved to the current key                                                                  |
        | `left`             | Authenticator secrets still under another key after this run. **The rotation has finished when this is 0** |
        | `leftUnder`        | The same, by key id                                                                                        |
        | `unknown`          | Secrets under a key the worker does not have, by key id. They are left exactly as they are                 |
        | `unopened`         | Secrets that did not open under the key they name: damaged, or not written by the server. Left as they are |
        | `changed`          | Secrets that changed while the run was writing them. The next run takes them                               |
        | `backupCodesUnder` | Accounts that still have unused backup codes under another key, by key id (see below)                      |

        A key's id is the first 8 bytes of its SHA-256, in hex. It is not a secret. To work one out:

        ```bash
        printf '%s=' "$TWO_STEP_KEY" | tr '_-' '/+' | openssl base64 -d -A | openssl dgst -sha256 -r | cut -c1-16
        ```

        The database says the same thing as `leftUnder`:

        ```sql
        select encode(totp_key_id, 'hex') as key_id, count(*) from two_step_factors where kind = 'totp' group by 1;
        ```

    - **Rotating again.** Once a run says `left: 0`, no authenticator secret needs the previous key any more, and the next rotation can take its place. Rotations can follow one another, each after the worker has finished the one before. Before a run has said so, a second rotation drops a key that secrets are still under.
    - **Backup codes are never re-keyed,** because the server never holds them in plain text. A set keeps verifying under its own key until its owner makes a new one, or has used every code. `backupCodesUnder` counts the accounts that still have unused codes under each older key. Dropping a key while that count is not 0 makes those accounts' backup codes unavailable, until they make a new set in their settings; their authenticator app and their recovery phrase still pass. Sets under the derived key are never lost: that key is always there.
    - A row whose key the server no longer has is never treated as a wrong answer. The person is told that two-step sign-in is unavailable on this server right now (503) and to use their recovery phrase, and nothing is counted against them. The server logs an error with the row's kind and the id of the key it was made under (`twoStep.row`, `twoStep.sealedWith`). Putting the missing key back as `TWO_STEP_PREVIOUS_KEY`, on the web service and the worker, repairs it, and the worker then moves the secret to the current key. Until then only the recovery phrase gets that person in. A backup-code set is unavailable only when none of its unused codes is under a key the server has.
- **What the server keeps:**
    - each method's kind, when it was added, and when it was last used, to the hour, and which kind is the default;
    - each passkey's or security key's credential id, public key, counter, transports, whether it is synced, and its name. None of these is a secret;
    - each authenticator secret, sealed under the key above, which the running server can open;
    - backup codes only as a keyed Argon2id hash;
    - a security log per account for 90 days: the kind of event, the kind of method and the kind of device, never a name, an address or a browser.
- **Limits on wrong answers.** A step allows five answers. Codes, from an app or a backup set, have a budget of ten in 15 minutes. Each known device has its own, for sign-ins that prove the device's key and for changes made from its session; every sign-in that proves no device shares one. Wrong answers in a row are also counted, and the hundredth from devices HushOS doesn't recognise pauses the authenticator app on such devices until a backup code or the recovery phrase is used.
    - The 15-minute budgets are rate-limit buckets under [the server hash key](#the-server-hash-key). With the OPAQUE setup kept in the database, they count per process and start over when a process restarts. So do the hourly caps on the failed-step notice (one) and on failed-step lines in the security log (ten).
    - The count to 100 is a row in the database: it holds across processes and restarts, whatever the setup.
- **Notices.** Every change to the step, a backup code or the recovery phrase used, a key whose counter did not go up, and a run of wrong answers after a correct password are emailed to the account. They cannot be turned off, and they name only the kind of method and the time. With [notifications](#notifications) on, each also goes to the account's devices, as every security notice does: the push carries an event id, and the device writes the words ("Two-step sign-in is on."). A phone app from before this release shows "New activity in HushOS" for them. A change that signs devices out ends their push registrations too: a reset every device's, a password change or a rotation every device's but the one that made it. Those devices hear by email alone until they sign in again.
- **You can turn anyone's step off.** Anyone with write access to the database can delete a person's methods, because the step is a server rule. The management area has no button for it.
- **Losing everything.** The recovery phrase passes the step. Someone who has lost every method, their backup codes and the phrase cannot sign in, and neither email nor the operator's pages can let them in.
- **Rolling back** past the release that added the tables is covered under [Release migration notes](#release-migration-notes).

## Billing (optional)

Self-hosted instances have no billing. Leave `BILLING_PROVIDER=none`, and every account keeps the allowance set by `INITIAL_STORAGE_QUOTA_BYTES`.

The hosted service sells storage plans through [Polar](https://polar.sh) as merchant of record. Polar collects payment, handles sales tax and VAT, and issues invoices. HushOS keeps the customer and subscription mapping locally and derives storage entitlements from it. Polar never sees file names, content, or keys.

| Setting                | Purpose                                                                                                                   |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `BILLING_PROVIDER`     | `none` (default) or `polar`.                                                                                              |
| `POLAR_ACCESS_TOKEN`   | Organisation access token. Its scopes are listed [below](#access-token-scopes).                                           |
| `POLAR_WEBHOOK_SECRET` | Secret of the webhook endpoint pointed at `https://<APP_ORIGIN>/api/billing/webhook`.                                     |
| `POLAR_ENVIRONMENT`    | `production` (default) or `sandbox`. Tokens and webhook secrets are specific to each environment.                         |
| `BILLING_GRACE_DAYS`   | Days an allowance outlives its billing period, so a late renewal or a payment retry does not cut anyone off. Default `3`. |

`BILLING_GRACE_DAYS` does not cover a lapsed plan. A plan whose retries ran out (`unpaid`), whose first payment never went through (`incomplete`), or that is paused gives nothing from the reconcile that sees it.

### Access token scopes

`POLAR_ACCESS_TOKEN` needs:

- always: `checkouts:write`, `customers:read`, `customers:write`, `customer_sessions:write`, `subscriptions:read`, `subscriptions:write`, `orders:read`, `products:read`;
- with families on: `members:write`, `refunds:read` and `refunds:write`;
- for affiliates: `discounts:read`, `discounts:write`, `refunds:read` and `disputes:read`;
- for `bun run polar:seed` runs that change products: `products:write`.

The token needs no scopes beyond those.

### Polar dashboard settings

- Keep "Enable subscription unit changes" off (confirmed off in the sandbox, spike E7). Then no portal raise makes an order HushOS didn't ask for, and every change of places goes through HushOS's checks.
- In the Customer Portal settings, keep "Enable subscription plan changes" and "Enable subscription seat management" off.
    - With plan changes on, Polar's portal lets any subscriber move to any product in the organisation: a family onto a personal plan, or the reverse. That goes around HushOS's storage check and tier rules.
    - HushOS's own pages already make every plan change: "Switch to …" for a personal plan, under Billing; Change plan for a family.
- In the same Customer Portal settings, keep "Allow multiple subscriptions" off. Polar then refuses a second paid checkout for a family's customer (proved in the sandbox), on top of HushOS's one open checkout per family.

### Plans are Polar products

Prices and names are edited in the Polar dashboard, never in code.

#### Seeding the catalogue

- `bun run polar:seed` creates the launch catalogue (Plus, Pro, Max; monthly and yearly) in whichever organisation `POLAR_ACCESS_TOKEN` belongs to. It skips products that already exist.
- With `--update`, it also brings existing products' prices, descriptions, and metadata in line with the script. A changed price replaces the old one for new checkouts and plan changes; current subscribers keep theirs.
- The token needs `products:write` for those runs.

#### Currencies

- Each product carries one fixed price per currency. The organisation's default currency (USD) is required; the others are optional.
- Polar charges a customer in their local currency when the product has one, and falls back to the default otherwise.
- The pricing page shows the same currency. It is chosen from `TRUSTED_COUNTRY_HEADER`, then the browser's language, with a selector to change it.
- The currencies and amounts live in the seed script's table.

#### What makes a product a plan

A product is offered as a HushOS plan when:

- it is recurring;
- it has a fixed price in the default currency;
- it carries two metadata keys: `hushos_plan` (any value) and `quota_bytes` (the storage it grants, as an integer).

Monthly and yearly are separate products. Archiving a product hides it from the pricing page while existing subscribers keep it.

#### Family plan products

A product that also carries `hushos_group_kind` is a group plan, and is never offered as a personal one.

A **family plan** has:

- `hushos_group_kind: family`;
- `hushos_plan`;
- `quota_bytes`: the whole family's pool, the same whatever the member count;
- `included_members`.

Per currency, it has one fixed base price and one graduated unit price:

- the first tier free up to `included_members`;
- the second tier at the per-member rate, with no upper bound;
- `minimum_units` equal to `included_members`.

Polar checks only that currencies share that structure. So HushOS drops a family product:

- whose currencies disagree on the free tier's bound or the minimum;
- whose bound differs from `included_members`;
- whose per-member amount is not a whole number of minor units;
- that carries `quota_bytes_per_member` (reserved for company plans, whose pool grows per member).

A family product may also carry `hushos_tier` (`plus`, `pro` or `max`):

- One with any other value is dropped.
- One without it is read as the single Family plan from before the tiers. The pages stop offering it as soon as any tier is on sale. Families on it keep it.

#### Seeded prices

`bun run polar:seed` creates the three family tiers, monthly and yearly. Four members are included in each.

| Family tier | Pool   | Monthly (USD, EUR) | Monthly (GBP) | Monthly (INR) | Yearly (USD, EUR) | Yearly (GBP) | Yearly (INR) |
| ----------- | ------ | ------------------ | ------------- | ------------- | ----------------- | ------------ | ------------ |
| Family Plus | 800 GB | 10                 | 8             | 399           | 96                | 72           | 3,900        |
| Family Pro  | 2 TB   | 20                 | 16            | 799           | 192               | 144          | 7,800        |
| Family Max  | 4 TB   | 30                 | 24            | 1,399         | 288               | 216          | 13,800       |

- A member past the included ones costs 1.50 USD or EUR, 1.20 GBP or 59 INR a month.
- Yearly, a member past the included ones costs ten months: 15 USD or EUR, 12 GBP, 590 INR.
- A year is a round total that splits into twelve.
- Personal plans likewise cost 48, 96 and 144 USD or EUR, 36, 72 and 108 GBP, and 1,980, 3,900 and 6,900 INR a year.
- The prices are in `packages/billing/src/seed-prices.ts`.

#### Pricing rules

Before it calls Polar, the script refuses a yearly price that:

- doesn't split into twelve whole units of its currency; or
- costs more than ten months (the pages say "2 months free").

Those are HushOS's own pricing rules, not the app's. To price otherwise, change `priceProblem` in that file. Then:

- With a year that doesn't split, the pricing page shows every yearly price in that currency as a yearly total.
- With a year dearer than ten months, it drops the saving label everywhere.

A changed price reaches Polar only with `--update`, for new checkouts and plan changes. Subscribers keep the price they have.

#### Archiving the old Family plan

- `--archive-legacy-family` archives the single "Family (monthly)" and "Family (yearly)", only once all six tier products exist.
- Families already on them keep them.
- It runs only when you run it, and the archive needs `products:write`.

### Family plans

With `BILLING_PROVIDER=polar` and `GROUPS_ENABLED=true`, a family's storage and seats come from its plan instead of `GROUP_AREA_QUOTA_BYTES` and `GROUP_SEAT_LIMIT_DEFAULT`.

#### The family at Polar

- Each family is one Polar team customer, external id `group:<groupId>`.
- It is created when a member holding the family's `billing` role starts checkout.
- That member is the team's owner (external id: their user id) and the family's payer.
- Polar is told the family is a "HushOS family", never its name or its members.

#### The pool

- The plan's `units` is the number of places bought.
- A family without a live plan has one place (its organizer) and an empty pool. Nothing is stored in its folders free.
- Every folder of a family draws from the one pool. So do its members' own files (My files) while the plan is live: until its period ends, plus `BILLING_GRACE_DAYS`.
- Each member's own allowance (the free base, referral bonuses, operator grants) is set aside, not added. It counts again the moment they leave, are removed or the plan ends.
- Someone whose files then take more than their own allowance can still read, download and delete everything. Uploads are refused until they make room or buy a plan. Nothing is deleted.
- A member who pays for a personal plan draws from the pool too, from the moment they're let in (or the family's plan goes live). See [Members who pay for a personal plan](#members-who-pay-for-a-personal-plan).
- Letting someone in is refused (`409 pool-full`) when their own files are more than the pool has free (docs/families-shared-pool.md 3).

What each person sees of usage:

- A family's managers (the organizer and anyone holding `members` or `billing`) see each member's own usage, rounded up to the whole GiB. Never names, counts or contents.
- Every member sees the family's total and the family folders' total, counted part by part in whole GiB.
- So no figure gives away one person's exact usage.

#### Buying places

- Only the payer adds places.
- A place is charged at once, prorated by the second.
- The newcomer is let in only after Polar accepts the charge.
- HushOS refuses a family above 20 members, since Polar caps nothing. One raise may fill a family to that limit, and the payer sees its charge before confirming.

When the charge doesn't go through:

- A declined card (402 `PaymentFailed`) changes nothing at Polar or here, and is reported as such.
- A bank that wants the payer to confirm (402 `PaymentActionRequired`) sends them to the portal.
- Polar answers a raise, or an upgrade, before it charges the order the change makes (a second or two later in the sandbox). So HushOS waits up to six seconds before it tells the payer their bank wants them to confirm.

Timing:

- A place purchase or plan change answers within about 25 seconds, however slowly Polar answers.
- Its reads are cut short and the wait shrinks to fit. The change itself always gets its full 15 s, and is sent only while that still fits.
- A change whose answer is lost (a timeout, a 5xx) is answered from the plan as Polar holds it when read again.
- If it can't be read, the payer is told it isn't clear yet, never that nothing was charged.

When a raise counts as paid:

- Only once its own order is there and paid, with no other order waiting.
- Its own order is a `subscription_update` order for the product that wasn't among the plan's orders just before the raise. Polar leaves a change order's `units` null, so it can't be told by its places.
- No order yet is not a paid one.
- A decline is answered with `code: declined`. The page offers Card and invoices beside a retry.

When a place opens:

- Only once it is paid for.
- HushOS counts the places Polar holds as paid only while no order of the plan waits for payment (`orders:read`). Waiting means a `pending` order with something due, or a `draft` Polar hasn't finalized.
- So a raise awaiting the bank opens nothing until its `order.paid` arrives, or the next reconcile finds it paid.

#### Raises waiting on the bank

- A raise whose order has waited more than 7 days for the bank (an unanswered 3-D Secure or e-mandate prompt) is cut back, at the end of the period, to the places paid for.
- The cut is withdrawn if the order is paid later.
- A raise made within 7 days of a renewal can therefore be billed once at that renewal before it is cut back.
- The order itself stays at Polar.

#### Fewer places

- Fewer places take effect at the end of the period.
- Never below the members already in the family, or the plan's included count.
- They block new admissions from the moment they are made.
- A raise deletes a scheduled cut at Polar. HushOS records the cut and schedules it again.
- If Polar refuses, the worker retries it (`billing.reissue-cut`, with backoff). The daily reconcile asks again until it is in place.

#### Changing tier

The payer moves the family between tiers billed the same way. Places carry over.

- **A bigger tier** starts at once. The product changes at Polar with `invoice` proration, so the difference for the rest of the period is charged now. A refused charge changes nothing.
- **A smaller tier** starts at the end of the period (`next_period`) and refunds nothing. It is refused while the family (its folders and its members' own files) stores more than its pool.

Which tier a family has paid for, and so its pool, comes from Polar's orders, re-read on every reconcile. It is the product of the subscription's newest paid, unrefunded checkout, renewal or change order.

- A paid upgrade gives its tier.
- An unpaid one leaves the last paid order's tier in force. The pool is the lesser of that tier's and the product's, so a smaller tier at a renewal counts at once.
- A paid renewal of the bigger tier gives it, even while the change order still waits.
- A refund in full (status `refunded`, or refunds reaching what the order charged) falls back to the order paid before.
- A partial refund keeps the tier.
- A plan first seen with nothing paid has no pool until it is.

Guards:

- If an unpaid upgrade's paid plan is no longer offered (archived), nothing is scheduled. The family keeps the smaller storage and is listed under **Plan changes stuck** with the reason, until the upgrade is paid or the plan is set by hand.
- No place can be bought while the product differs from the tier paid for, read from Polar's orders just before.
- A place purchase and an upgrade never run at once for a family. Each holds a two-minute claim on the family's row. The other is told "This plan is already changing. Try again in a moment."
- A raise Polar bills on a product other than the one it was asked on (the plan changed in the dashboard meanwhile) lets nobody in. Its order is recorded as never paying for a tier.
- If the product has been bigger than the tier paid for for more than 7 days, the plan is moved back to the tier paid for at the end of the period. The 7 days count from the oldest unpaid change order for it, or from when HushOS first saw the difference. The move is withdrawn as soon as the two match.

#### An upgrade paid after its revert

**It is not credited back.** If an upgrade's order was paid only after the 7-day rule had moved the family back at a renewal, the family is on the smaller tier and Polar has the money for the bigger one.

- HushOS logs `Unconfirmed upgrade reverted at the period end` when it schedules the revert.
- To refund, open the subscription's `subscription_update` order for the bigger product in the Polar dashboard (Sales → Orders, filter by the customer `group:<groupId>`). Refund it in full, or for the part of the period the family did not have.
- Or call `refunds.create` with that order's id.
- The payer can also choose the bigger tier again.

#### Scheduled changes and retries

Polar keeps a scheduled move and a scheduled cut side by side, one call each. An upgrade drops both, so HushOS records them and asks again for the cut (not the move, which the upgrade replaced).

- A re-issue is sent only when Polar holds something else.
- A reconcile within 15 minutes of the same re-issue sends nothing, and queues a retry for when the window ends. So the deliveries a re-issue causes never repeat it, and a needed one is not lost.
- Retries go to `billing.reissue-pending`, a `stately` queue keyed by the family. The family's row also claims its one pending retry, so a family never has more than one.
- A re-send that fails (Polar down, a 5xx, a timeout) is retried with backoff for as long as it takes, up to six hours apart.
- Only answers of 200 that Polar then didn't keep count. After 5 in a row, HushOS stops and logs `Family plan’s scheduled change given up: Polar would not keep it` at error level.
- It lists the family under **Plan changes stuck** on the management page (Management, `/app/admin`), with the change it wanted. Set the change on the subscription in the Polar dashboard. The row goes, and the count starts again, once Polar holds it.
- If a retry can't be queued (the worker hasn't made `billing.reissue-pending` yet after an upgrade), the family's claim is let go so the next reconcile queues it.
- `billing.reissue-cut`, the queue before it, is still worked so jobs already in it drain. It can be deleted once empty.

#### The payer

- While a family's plan is live (active and not set to cancel), its payer cannot delete their account, leave the family or be removed from it. This holds even when another member holds `billing`.
- Meanwhile, nobody can dissolve the family by leaving last or deleting their account.
- They are told to cancel the plan first. Handing billing over is not built yet.
- Cancelling (at the end of the period, in Polar's portal) frees the payer at once. They can leave, be removed or delete their account.
- The family keeps its paid places and pool until the period ends. Then the plan ends as any other does. `BILLING_GRACE_DAYS` covers only a renewal that is late, not a plan that has ended.
- A payer who is no longer a member can still open the portal and schedule fewer places while the plan is live. So they can always stop paying.
- A live plan whose payer's account is gone (a checkout paid after they deleted it) is revoked at Polar as soon as a sync or a delivery sees it, and logged. A plan already set to cancel runs out instead.

#### A family plan whose payment failed, or that is paused

A plan that is `unpaid`, `incomplete` or `paused` gives the family no pool and no extra places, from the reconcile that sees it.

**What the family page says.** "Family Pro's payment didn't go through", with the way forward for whoever reads it:

- the payer: choose a plan, or the billing portal if it offers to retry the payment;
- another `billing` holder: choose a plan, and pay from then on;
- a member: a plain statement, no payment actions.

**When it is revoked.** Polar still holds such a plan. So it is revoked before anything could leave it charging beside another plan, or on the card of someone who has gone:

- before a family checkout (and the payer takeover in it);
- before its payer leaves the family or is removed;
- before its payer's account is deleted;
- by the job for a dissolved family (see [Dissolved families](#dissolved-families)).

**Where they are found.** In the mirror, and in Polar's list of the team customer's subscriptions.

- One whose delivery never arrived is then written to the mirror.
- One whose product the catalogue can't read (archived or edited) is written as it stands, giving nothing. It is named "Family plan" on the page rather than by Polar's product id.
- Every reconcile keeps that one as Polar has it. So it leaves the page once ended, and a payment on it is the family's.
- Every read of a family's plans at Polar reads every page of the list.

**Each is read again first.** Any plan live at Polar is the family's plan: the checkout is refused and the plan written to the mirror. Live means paid again in the portal, or a past-due one the mirror missed, which Polar's customer state doesn't list.

##### Confirming before a checkout

- A checkout ends them only once the person has confirmed them, in a dialog that says they end now, even if the checkout isn't finished.
- The request carries the ids of the plans the dialog showed.
- The family is read again. Unless every plan found is among those ids, the person is asked again (`ends-lapsed`). One the page still showed that has ended since is no matter.
- They are ended before a payer takeover changes anything at Polar. So a revoke Polar refuses leaves the payer as they were, with the plan still on their card for their own leave and deletion.
- A takeover that fails after the revoke leaves the plan ended, as the dialog said.

##### Confirming before a leave or removal

A leave and a removal each end the plan only once confirmed, by plan id:

- The call carries `endsLapsed`: the ids of the plans the person was shown.
- Unless every such plan the person pays for is among them, the server answers `ends-lapsed` with each plan's id, name and standing, ending nothing.
- The dialog names them and asks again.

A leave:

- runs the leave's own rule first. A leave it refuses ends nothing.
- Its dialog names the plan up front, for a payer whose `billing` was taken too.
- A member's summary says whether they pay for it, with the ids only for that person.

A removal:

- asks first: `POST /api/groups/:id/members/:userId/remove-preview`, for `members` holders.
- The preview changes nothing at Polar, though it may write the family's plans it finds to the mirror. It refuses at once a payer of a live plan.
- It runs before any demotion, hold or folder walk, so cancelling changes nothing.
- It ends the plan only after every check of the call and every rule of the write itself. Those run first in a transaction that is rolled back. So removing the family's only `billing` holder, or a member list a departure overtook, ends nothing.
- Only a race between that preview and the write can refuse it after the revoke. The retry removes them.

The question, and every leave or removal of a payer, read Polar. So they are paced at twenty a person a family every ten minutes.

The member list doesn't offer to remove the only `billing` holder. It says someone else must be made the organizer first.

##### A payer whose plan runs again

A payer whose plan Polar shows live again and not set to end can't leave, be removed or delete their account. That covers a plan paid in the portal a moment ago, before its delivery, or one resumed while HushOS was ending it (which the revoke then leaves alone).

- Exception: if they are the last member, they can leave, and the dissolved family's job sets the plan to end.
- They are told that it runs, on their card, and to cancel it in the billing portal at hushos.com or contact support. Those words work in the apps, and where the family's page doesn't open.
- The family is read again.

##### Plans on a product HushOS can't read

- They are written to the mirror whatever their state, live included, so a plan that can charge is never lost.
- But such a plan is never the family's plan, its places or pool. Nor does it make its payer one who pays for the family, since its tier can't be read.
- Its payer is told the same as above, and support resolves it in Polar.
- Whether a plan's product reads is kept in its own column (`group_billing_subscriptions.product_unread`). So a plan Polar moves from one unreadable product to another stays unread.

##### When Polar can't list the plans

- The dissolved family's job reads the list first, so a plan the mirror never held is set to end too.
- A list that can't be read, or whose plans can't all be read and recorded, is owed (`group_billing_customers.plans_unlisted_since`, cleared only once every plan listed is recorded).
- While owed, the daily reconcile reads it again until it can, the management page lists it under **Family plans not listed**, and the family isn't purged.
- A lapsed plan paid as its revoke reads it is read again and set to end by the job's retry, never left renewing.
- Polar refusing to list or read the family's plans for this lookup refuses the change.
- A 4xx other than 404 (a token without the scope, a request Polar rejects) is also logged at error level each time: `Polar refused to read a family’s plans; checkouts, leaves and removals wait`. One that lasts refuses every such change for every family until it is fixed.

##### When Polar refuses the revoke

- Every refusal (a period Polar shows paid, locked, any other 4xx, no answer) is logged once at error level with the subscription. The message is `A lapsed family plan could not be revoked`, or, when locked, Polar's reason.
- It is listed on the management page under **Lapsed plans not ended** until a revoke lands or the plan is no longer lapsed (live again, or ended). What asked for it (a deletion, a leave, a new plan) waits on it.
- A locked plan says "The family's Family Pro plan is still changing, so it can't be ended yet." and logs `A lapsed family plan could not be revoked: Polar says it is locked` at error level.
- A 5xx or no answer refuses but keeps the ending.

##### Plans HushOS won't end yet

Never ended by a checkout, a leave, a removal or a deletion (both are refused, with what to do instead):

- an `incomplete` plan younger than a day: a checkout still waiting on the bank. Polar documents no window, and Stripe, under it, expires an incomplete first payment after 23 hours.
- an `unpaid` plan whose current period has a paid order: a payment Polar hasn't applied, or a failed seat-change invoice marking the whole plan unpaid.

##### Payments after the revoke

- The ending is written before Polar is asked, keyed by the family's id. `personal_plan_endings.user_id` is then the family's id and `group_id` is null. Whether an ending is a family's is told by the subscription's row in `group_billing_subscriptions`.
- The orders already paid are noted as used.
- A payment Polar takes for the plan afterwards is refunded whole by the `billing.end-personal-plan` job, run for the family. Its comment is "Paid after HushOS ended this plan, which no longer runs".
- It is retried, and listed under **Refunds owed** (as "family <id>") after five failures.
- If Polar still shows the plan running (the revoke never landed and the payment restored it), the ending is dropped and the payment is the family's.
- The job then grants what its delivery would have earned: the affiliate commission (by its discount, else the creator the payer signed up through, else the one whose code they used last), and the paid bonus for whoever invited the payer.

#### One plan per family

##### One open checkout

- A family has one checkout open at Polar at a time (`group_checkouts`). It is claimed in one statement, so two requests at once can't both win.
- It holds while it can still be paid: until the `expires_at` Polar gives the checkout. Polar's checkout sessions last 24 hours, which HushOS assumes only when Polar gives none.
- Meanwhile, another `billing` holder is refused, before the takeover or anything else changes: "Someone else in the family is at the checkout. You can choose a plan in about 24 hours."
- A holder who left, was removed or lost `billing` keeps the family's claim while their checkout can still be paid.

For the person holding the claim:

- Choosing the same plan with the same places and currency gets the same link back, from any network. The billing address is not part of the choice.
- Choosing anything else later (another plan, or other places or currency) lets their own open checkout go and opens a new one.
- One of theirs still being opened in another tab is never replaced, so two tabs at once make one checkout.
- Their earlier checkout may still be paid. If both are, the reconcile keeps one plan and refunds the other whole.

Before refusing, and before giving the same link back, HushOS asks Polar about that checkout:

- One it says expired or failed frees the family at once.
- One paid sends the family to be read again.

The claim:

- is held by a token, renewed before the payer takeover and before Polar's checkout is made. So a request that stalled while another took the family's claim stops before it changes anything more.
- Only the request holding the claim records its checkout.
- A checkout Polar fails to make, or one refused on the way, lets the claim go.
- A plan that goes live clears it.
- The daily reconcile deletes expired ones. A family's purge deletes its row, and an account's deletion its claims.

##### When two plans run anyway

This can happen through checkouts opened before this release, a plan made in Polar's dashboard, or a cancelled plan Polar reinstated beside the one bought since.

Any reconcile keeps the plan supplying the family now:

- That is the one with `group_billing_subscriptions.served_since`: when a plan began supplying the family without a break. Only the family's plan has it.
- With none, it keeps the oldest by Polar's `created_at`.

`served_since` is cleared the moment a plan stops: when it lapses (unpaid, paused, incomplete), ends, is superseded, or runs beside the family's plan. `served_until` is brought back to that moment if its period ran on. So a plan that lapses and resumes after the family bought a replacement is the one revoked, and its new charge refunded.

For every other plan, the reconcile:

1. Marks it superseded, in the same write that applies Polar's state. It chooses the plan to keep in that write, under the family's lock and from its rows, so two reconciles curing at once never end both. The pool, places and tier never act on a superseded plan, nor does a later run take it for the family's, while its revoke waits on Polar.
2. Revokes it.
3. Refunds whole every payment on it made (by `created_at`) after the last period it served the family (`served_until`, or its own end if earlier). For a plan that never served it, that is everything: one made beside the family's plan, recorded while still incomplete, or written by a delivery racing another.

Safeguards:

- A reconcile never marks ended a plan another delivery wrote after it began reading Polar. So two deliveries at once can't sweep each other's plan.
- With any plan missing Polar's `created_at`, none is revoked, on that reconcile or any later one. It is logged at error level each time: `A family has two live plans and Polar gives no creation time; none revoked`. Both stay under **More than one plan** for an operator to decide in Polar.

The refund:

- goes through the `billing.end-personal-plan` job, run for the family's id;
- is logged as `A family had two live plans: one is revoked and its overlap refunded`, and listed under **Plans revoked to refund**;
- Polar keeps its fee on that refund.

Affiliate commission on an order refunded whole:

- It earns nothing from then on, also while Polar doesn't list the refund yet. What was paid out of it comes off the affiliate's next payout. See [Refunded and disputed orders](#refunded-and-disputed-orders).
- An order whose commission wasn't recorded yet is kept (`affiliate_withdrawn_orders`), so a delivery arriving after never records it.
- If Polar refuses the refund because the payment is disputed, the dispute decides about the commission instead.

##### More than one plan

**More than one plan** on the management page lists every family and every account with more than one subscription that can still charge, with their statuses. That means a double charge, or one waiting to happen. Check them in Polar's dashboard.

- Can still charge: live, or unpaid, incomplete or paused.
- A live one already set to end at its period's end is left out, since it charges no more unless resumed.

#### Products HushOS can no longer read

A subscription whose product HushOS can no longer read (its metadata or prices edited, so the catalogue drops it) is left as it was and logged.

- The family keeps its places and pool, and its payer stays the payer, until the product is fixed.
- It follows Polar's status, end and period all the same. Only its product, tier and places stay as last read.
- Once Polar ends it, it is recorded as ended. It never counts as live or keeps a dissolved family from the purge.
- If Polar reinstates it, it is the family's plan again with its tier, and a dissolved family's job sets it to end.

#### Switching billing off

Switching back to `BILLING_PROVIDER=none` stops reading pools.

- Every family folder falls back to its own allowance. That is 0 for folders created while billing was on.
- So their owners can read, download and delete, but not upload, until an operator grants storage to those workspaces (see the admin storage grants).
- Seat limits a plan wrote stay as they were.
- `group_storage` and the billing tables are left in place, and are read again if billing returns.

#### Members who pay for a personal plan

A member who pays for a personal plan stops paying for it when their files join the pool. Once let in (or once the family's plan goes live), the worker's `billing.end-personal-plan` job:

- revokes their personal subscription at Polar at once;
- refunds the unused part of the current period, prorated by the second from the revoke, before tax, on every order that paid for that period: a renewal, and a mid-period upgrade's change order.

How the refund is worked out:

- Every order's unused share is summed. A mid-period downgrade's credit is taken off; an upgrade paid from that credit is added.
- Each order's share is of its net amount, less other people's pending or succeeded refunds, rounded down.
- It is placed on the orders, at most what Polar will refund on each (net amount plus any balance applied).
- Polar refunds the matching tax itself, and keeps its own fee.
- Credit left in the customer's balance is not paid out.
- An order paid after HushOS saw them pooled (a renewal that slipped past the revoke) is refunded whole.

Never refunding twice:

- Each refund carries HushOS's key in its `hushos_refund` metadata. It is matched against the order's refunds at Polar before every call. So retries, replayed deliveries and the daily reconcile never refund twice.
- One person's runs never work one plan at once. Each holds a two-minute lease on the plan's row, on the database's clock, renewed between steps and checked before every refund. It uses rows, not an advisory lock, so it holds behind a transaction-mode pooler.
- After a refund call that timed out or got a 5xx, HushOS doesn't ask again for 10 minutes, since Polar can still make it.

What Polar won't refund on the period's orders (as when the customer's balance paid them):

- is refunded on the customer's earlier card-paid orders, newest first, within what Polar takes back on each, counting refunds already made first;
- unspent balance is never paid out;
- a disputed order's share is dropped, never moved;
- an earlier order that fails five times in a row is given up and listed under Refunds owed. (A charge too old for Stripe comes back from Polar as a 500.)
- What no order can carry, and what a dispute dropped, is logged and listed under **Not refundable through Polar** on the management page, for an operator to decide.

Failures:

- A failure is retried ten times over about a day.
- A refund that fails five times in a row is listed under **Refunds owed** on the management page, with the order and amount, and logged at error level.
- It is asked for again at most once a day, until it lands or an operator refunds it by hand in Polar's dashboard.
- Any refund on the order from HushOS's first ask on, with or without its key, counts as HushOS's.
- A pending refund, anyone's, keeps the order open, so one that later fails is owed again.

Other rules:

- A personal plan Polar answers as `unpaid`, `incomplete` or `paused` is revoked by this job with nothing refunded, since nothing paid for it is still in force (see [When a personal plan's payment fails, or it is paused](#when-a-personal-plans-payment-fails-or-it-is-paused)). A payment Polar takes for it afterwards is refunded whole.
- While their files draw from a family's pool, buying or resuming a personal plan is refused (`409`, `code: in-family`).
- Someone who leaves before the job runs keeps their plan.
- The token needs `refunds:read` and `refunds:write` for this. Without them, plans are still ended and every refund is listed as owed.

### Webhooks and reconciliation

Subscribe the webhook endpoint to these events:

- `customer.*`;
- `subscription.*`;
- `order.*`;
- `refund.created`, for the commissions of affiliates;
- `refund.updated`. It tells HushOS at once when a refund fails after it succeeded.

Without the refund events, HushOS finds refunds in its daily runs, up to a day later.

Set the endpoint's API version to `2026-10`, the version HushOS calls the API with.

- Polar shapes webhook payloads by the version set on the endpoint (its `api_version`), never by the client's.
- Changing it affects only events created afterwards.
- Polar releases an API version each quarter, and removes a deprecated one at the next release.
- `2026-04`, which HushOS used before, became deprecated when `2026-10` became Current on 1 October 2026. By Polar's schedule it goes at the January 2027 release, so move an endpoint still on it before then.

How deliveries are handled:

- Every delivery is verified with the Standard Webhooks signature and recorded by its message id.
- It is answered by re-reading the customer's state from Polar. So duplicate, reordered, or missed deliveries cannot corrupt local state.
- The worker also re-reads every billing customer once a day.
- Both the web and worker services need the billing settings.

For local development, use a sandbox organisation and relay deliveries with Polar's CLI:

```sh
polar listen http://localhost:5173/api/billing/webhook
```

### When a subscription ends

- Its entitlement is revoked and the allowance returns to the base quota.
- Content is never deleted or made unreadable.

Deleting an account:

- revokes every personal plan that can still charge: the customer's active and trialing plans, every subscription Polar lists for the customer that hasn't ended, and every one the mirror holds as not ended (past due, unpaid, incomplete, paused);
- deletes the Polar customer first;
- refuses to proceed if Polar cannot be reached.

### When a personal plan's payment fails, or it is paused

What each Polar status means for a personal plan:

| Polar status                                                                               | Storage                                                     | Mirror                                               | Billing page, checkout                                                                                                                                           |
| ------------------------------------------------------------------------------------------ | ----------------------------------------------------------- | ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `active`, `trialing`                                                                       | the plan's, until its period ends plus `BILLING_GRACE_DAYS` | kept                                                 | the current plan: switching changes it in place, prorated                                                                                                        |
| `past_due` (Polar retrying a renewal)                                                      | the plan's, until its period ends plus `BILLING_GRACE_DAYS` | kept                                                 | the current plan, shown as payment overdue with Update card                                                                                                      |
| `unpaid` (Polar's retries ran out), `incomplete` (a first payment that never went through) | Free's, from the reconcile that sees it, mid-period too     | kept with Polar's status, read again every reconcile | not the current plan: Free, with "the payment didn't go through", a new plan (which revokes this one first), or Polar's portal if it offers to retry the payment |
| `paused`                                                                                   | Free's, from the reconcile that sees it                     | kept, read again every reconcile                     | not the current plan: Free, with "paused", Resume in portal or a new plan, which revokes this one first                                                          |
| `canceled`, `incomplete_expired`, or gone at Polar (404)                                   | Free's                                                      | recorded as ended (Polar's `ended_at`, or now)       | Free                                                                                                                                                             |

#### The grace days

- They stretch a period that ran out (a renewal that is late while Polar retries), not a payment that has lapsed.
- Once they are over too, the plan gives nothing, whatever Polar calls it. With no other live plan it stays the current one, with Polar's status, so choosing a plan switches it and never sells a second beside it. It gives its storage again from the reconcile that sees a new period.
- Polar's Failed payments page says a renewal starts the next period before it charges (read 30 December 2026). So a `past_due` plan has its storage for the whole new period while Polar retries, and the grace days matter only where Polar renews late. Neither has been seen in the sandbox.
- That matches the terms ("If payment still fails, the plan ends and your allowance returns to the free tier").
- From the person's side, an `unpaid` plan has ended, though Polar may still take the payment.

#### Nothing is deleted

- Nothing is deleted when storage drops to Free.
- Someone over it can still read, download and delete everything.
- Uploads, and anything else that adds to the space, are refused until they make room, pay or choose a plan.
- Trash and earlier versions are purged after 30 days whatever the plan, as always. A later save purges a file's earlier version sooner, though usually not another save in the same editing session. The storage-full dialog removes them only on a click.

#### A new checkout revokes a lapsed plan first

Why: Polar's portal can retry what is owed when a card is added (it does for `past_due`), and a paused plan resumes on its date. Leaving one beside a new plan could charge for both.

Before a checkout, HushOS reads each `unpaid`, `incomplete` or `paused` personal plan at Polar:

- One Polar shows live again (paid in the portal a moment ago) is the current plan. The choice switches it in place, prorated.
- Otherwise, it records the ending and the orders already paid, then reads the plan again. One paid in between is kept and switched in place, never revoked with that payment counted as used.
- Then it revokes it.
- Gone at Polar (404), or already ended, is nothing to do.
- A family ending its owner left before it was revoked is dropped and taken over.

The billing page asks first: "Choose Max? 1 TB for $15 a month. This ends Pro, then opens checkout". It asks even when the person arrives from the pricing page, or from a plan chosen at sign-up.

When the revoke doesn't go through:

- A refusal Polar answers (a 4xx: 403 without an end, 409 `SubscriptionLocked`) refuses the checkout and leaves the plan its owner's.
- A locked plan says "Your Pro plan is still changing, so it can’t be ended yet. Try again later, or contact support." and logs `A lapsed personal plan could not be revoked: Polar says it is locked` at error level.
- A 5xx or no answer at all (a timeout) also refuses the checkout, but keeps the ending, since the revoke may have landed. The plan-ending job reads Polar before refunding anything.
- A checkout while the plan-ending job holds the plan's ending is refused ("still being ended"), so the two never work it at once.

An unpaid or incomplete plan whose current period already has a paid order not refunded whole is never revoked. That is a payment Polar hasn't applied to its status yet.

- This assumes Polar starts a new period when a renewal fails. Polar's Failed payments page says so (the grace days, above); it is not yet confirmed in the sandbox.
- The checkout says "A payment for your Pro plan is still going through, so it can’t be ended yet. Try again later, or contact support."

Nothing paid for is still in force:

- Polar pauses a plan only at the end of a period, which was used in full.
- A resume (on its date, or by hand) starts a new period and charges for it at once (Polar's Managing subscriptions page).
- An unpaid plan's renewal, and an incomplete plan's first payment, were never paid.

#### A payment taken after HushOS revoked a lapsed plan is refunded whole

- The ending is written before Polar is asked (`personal_plan_endings.group_id` null, settled), with every order already paid noted `none`.
- An `order.paid` for an order of that plan that wasn't paid then (paid in the portal, or a dunning email answered) is noted, and the ending opened again, in one transaction.
- The worker's `billing.end-personal-plan` job then decides.

If Polar shows the plan ended (gone at Polar, 404, counts as ended):

- The order is refunded whole, before tax. Polar refunds the tax.
- The comment is "Paid after HushOS ended this plan, which no longer runs".
- It is keyed and retried as every plan-ending refund is.
- After five failures in a row, it is logged at error level and listed under **Refunds owed**.

If it still runs, the revoke never landed and the payment restored a plan its owner kept:

- The ending is dropped. In the same transaction, its noted orders are settled `none` (no later lapsed ending of the plan refunds them) and marked `rewards_pending`.
- Their affiliate commission and the inviter's referral reward, which the delivery held back, are granted by the job after it refreshes the person's plans. If granting fails, the next run grants them (the daily reconcile queues it).
- The mark is apart from the refund's status, so a family ending that later refunds part of the order doesn't erase it.
- If its owner joins a family while the plan runs again under such an ending, the job drops it first. The family's ending then takes the plan over in the same run.

Edge cases:

- A redelivery of an order noted and never worked queues the job again.
- An ending isn't closed while a payment noted on it is still unworked. So one that lands while the job runs is refunded by its retry.
- A late delivery of an order already paid at the revoke (a paused plan's last period, used in full) is left alone, and earns its commission as usual.
- A part paid from the customer's balance isn't moved onto earlier card orders. It is listed under **Not refundable through Polar**.

#### Someone whose files join a family's pool

- Their lapsed personal plan is revoked by the same job, with nothing refunded, for the same reason: nothing paid for is still in force.
- It is recorded the same way, so a payment taken for it afterwards is refunded whole.
- A paused plan left alone would resume on its date and charge, only to be refunded with Polar keeping its fee.
- An ending its owner's leaving dropped, or an earlier lapsed one whose revoke never landed, is taken over.
- A lapsed plan Polar won't revoke (locked, an outage) is logged and retried, without holding back the person's other endings.
- The family screens say so before they pay or are let in: "Your Pro plan, unpaid, ends when the family's plan starts. Nothing is refunded."

#### Plans not revoked

- A lapsed plan whose owner never starts another checkout, isn't pooled and doesn't delete their account stays at Polar until Polar ends it.
- It gives nothing meanwhile.
- It comes back if its owner pays in the portal or resumes it, or, for a paused plan, when Polar resumes it on its date. Polar then charges for a new period, and the reconcile gives its storage again.

#### Untested at Polar

- Whether its portal takes a payment for an `unpaid` plan (as it does for `past_due`) is not documented, and the sandbox hasn't been tried. If it doesn't, choosing a plan is the way back.
- Polar's docs disagree on whether dunning ends in `unpaid` or `canceled`. Both are handled.
- **A plan change left unpaid.** If a mid-period upgrade's invoice is never paid and Polar then answers the whole plan as `unpaid`, the storage the person had paid for at the old tier stops at once too. Nothing of that period is refunded. Whether Polar ever does this for a change invoice is not known.

## PostgreSQL 18 upgrades

The bundled image is `postgres:18-alpine`, with a named `postgres18_data` volume mounted at `/var/lib/postgresql`.

- PostgreSQL 18 uses a versioned data directory under that mount.
- A PostgreSQL 17 data directory must not be mounted into PostgreSQL 18 and started as-is.

For an existing 17 installation:

1. Keep the old volume and take a logical `pg_dump`/`pg_dumpall` backup.
2. Restore into a fresh PostgreSQL 18 volume and verify accounts/data.
3. Point the application at it and run the checked-in migrations.

Alternatively, use a planned `pg_upgrade` procedure for your deployment.

- Retain the old volume and verified backup until the upgrade is accepted.
- `docker compose down --volumes` is not an upgrade procedure.

## Drive object storage

Drive keeps file bytes in an S3-compatible bucket and the folder tree in PostgreSQL. The store only ever holds ciphertext, under keys named by workspace and object id.

Browsers upload to and download from the bucket directly, through presigned URLs. So:

- the bucket's endpoint must be reachable from every browser, not only from the containers;
- it needs a CORS rule allowing `PUT` and `GET` (with the `Range` header) from `APP_ORIGIN` and exposing `ETag`. Allow the headers `x-amz-checksum-sha256`, `x-amz-content-sha256` and `content-md5` as well, for [what is to come](#checking-uploads-at-the-store).

### The download service worker

- Downloads are decrypted in the browser and streamed to disk through a service worker. The app registers it from `/download-sw.js` with scope `/hushos-download/`.
- Audio and video previews play through the same worker.
- Both paths are static files served by the web container.
- A reverse proxy in front of it must pass them through unchanged: same origin, `text/javascript` content type, no caching that outlives a deploy. Otherwise browsers fall back to holding each download in memory.

### Storage settings

| Variable                                                                                                                                                                                 | Purpose                                                                                                                                                                                                               |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `STORAGE_INTERNAL_ENDPOINT`                                                                                                                                                              | Optional. Where the web and worker services reach the store when that differs from the browser's URL: `http://garage:3900` for the bundled Garage inside Compose. Presigned URLs keep `STORAGE_ENDPOINT`.             |
| `STORAGE_ENDPOINT`                                                                                                                                                                       | Public S3 endpoint URL the browser can reach                                                                                                                                                                          |
| `STORAGE_REGION`                                                                                                                                                                         | Region the endpoint expects (`auto` for R2, `us-east-1` for the bundled Garage)                                                                                                                                       |
| `STORAGE_BUCKET`                                                                                                                                                                         | One bucket per instance                                                                                                                                                                                               |
| `STORAGE_ACCESS_KEY_ID`, `STORAGE_SECRET_ACCESS_KEY`                                                                                                                                     | Credentials scoped to that bucket                                                                                                                                                                                     |
| `STORAGE_FORCE_PATH_STYLE`                                                                                                                                                               | `true` for Garage and most self-hosted stores, `false` for R2, B2 and S3                                                                                                                                              |
| `STORAGE_PART_CHECK`                                                                                                                                                                     | Optional, `auto` by default. How the store checks what it is sent. See [Checking uploads at the store](#checking-uploads-at-the-store).                                                                               |
| `DRIVE_MAX_FILE_BYTES`                                                                                                                                                                   | Per-file upload limit; default 32 GiB, at most just under 78 GiB                                                                                                                                                      |
| `DRIVE_CLIENT_MINIMUMS`                                                                                                                                                                  | Optional. The oldest client version the Drive API still serves, per client name, as product versions. See [Client minimums](#client-minimums).                                                                        |
| `DRIVE_PAST_KEYS_ENABLED`                                                                                                                                                                | Optional, off by default. Leave it off: not every app is ready for it, and it stays on once it was on. See [Earlier versions in a key change](#earlier-versions-in-a-key-change).                                     |
| `DRIVE_KEEP_VERSIONS_ENABLED`                                                                                                                                                            | Optional, off by default. Leave it off: it is being built, and it stays on once it was on. See [Keeping more earlier versions](#keeping-more-earlier-versions).                                                       |
| `STORAGE_REPLICA_ENDPOINT`, `STORAGE_REPLICA_REGION`, `STORAGE_REPLICA_BUCKET`, `STORAGE_REPLICA_ACCESS_KEY_ID`, `STORAGE_REPLICA_SECRET_ACCESS_KEY`, `STORAGE_REPLICA_FORCE_PATH_STYLE` | Optional second bucket the worker copies every object to; set all or none. Only the worker receives these settings. Before you change them, see [Changing or removing the replica](#changing-or-removing-the-replica) |
| `STORAGE_COLD_CLASS`                                                                                                                                                                     | Optional. The provider's infrequent-access storage class as the S3 API spells it (`STANDARD_IA` on R2 and AWS). Worker only. See [Cold storage](#cold-storage).                                                       |
| `DRIVE_ORPHAN_SWEEP_PAUSED_UNTIL`                                                                                                                                                        | Optional ISO timestamp. Until then the worker skips the orphan sweep. Worker only. See [After restoring the database](#after-restoring-the-database-from-a-backup).                                                   |

#### Changing or removing the replica

The worker knows one replica: the one in its settings. It takes files that were copied to an earlier bucket for copied, and sends their deletions to the new one. **The old bucket keeps everything it holds, deleted files included, until you delete it.**

To move to another bucket:

1. Stop the worker.
2. Copy everything from the old bucket to the new one, for example with `rclone copy`. This includes the files that are in their 30 days after deletion.
3. Change the `STORAGE_REPLICA_*` settings and start the worker.
4. Check the new bucket, then delete the old one with everything in it.

To have the worker fill an empty bucket instead, stop the worker, change the settings and run this in the database before you start it. It copies every file again, and also those that were deleted but are still in the primary bucket, such as the files of an open report:

```sql
update drive_objects set replicated_at = null;
update drive_object_deletions set replicated = false
where replicated and done_at is null and primary_deleted_at is null;
```

Files deleted in the last 30 days are then only in the old bucket. Delete it when those 30 days are over, when the admin page shows 0 under **Awaiting replica** and under **Objects missing**, and when the event of `drive.delete-objects` says `waiting: 0`. A missing file may be in the old bucket still.

Without the settings nothing is copied any more, and new deletions only reach the primary bucket:

- When you configure the same bucket again, the worker catches up and deletes there what was deleted meanwhile.
- When you don't want a replica any more, delete its bucket yourself. Then run this in the database, or the admin page goes on counting the deletions that were due there:

```sql
update drive_object_deletions set done_at = now()
where done_at is null and primary_deleted_at is not null;
```

#### Damaged objects

The writer of a file in the new form signs its stored bytes. The worker compares them whenever it copies such a file: to the replica, back from it, or for a report. It never reads a file only to check it, so damage in a file that is already copied shows when somebody opens it, not here.

A file whose primary copy doesn't fit, or has another size, is marked, and listed under **Damaged objects** on the admin page:

- Every night, **Repair** (`drive.repair-objects`) copies the replica's copy back over it, if each part there is what the writer signed. The file then leaves the list, and the event names the first few in `repairedObjects`.
- One that a report holds stays as it is until the report lets go.
- No other job copies it, writes over it or changes its storage class, and deleting it waits for no copy.
- **Replica** says what is known of the other copy: `good` was compared when it was made, `present` never was, `damaged` was compared and doesn't fit, `absent` is none that HushOS knows of. **Repair** never reads a `damaged` one again.

What is left after a night is yours. To put such a file right, stop the worker and copy a good object from a backup to the primary bucket. It has the same key and the same size everywhere:

```sql
select object_key, ciphertext_size from drive_objects where id = '<object id>';
```

Compare the size of the object with that. Then say that the file is there again, take the mark off, and start the worker. It compares each part as it copies the file to the replica, and marks it again if it still doesn't fit:

```sql
update drive_objects set status = 'ready', damaged_at = null, replicated_at = null, copy_fits = null
where id = '<object id>';
```

A file whose primary copy is gone comes back from the replica in the nightly audit, compared in the same way. If the replica's doesn't fit, it stays under **Missing objects** with `damaged`. Put a good object in the replica bucket, and have the worker try it again. This goes for a file under **Damaged objects** as well:

```sql
update drive_objects set copy_fits = null where id = '<object id>';
```

**Without their list of hashes** counts files whose list is gone from the database, so nothing can be compared. They still open, but the apps fetch such a file whole first. The worker doesn't copy them to the replica, and doesn't bring one back from it. More than a few of them point to a database that lost rows. A list of the right length with other content isn't in that number: its file stays under **Awaiting replica**, and the events of `drive.replicate` and `drive.audit-objects` name the first few in `lostLists`. This names the others:

```sql
select o.id from drive_objects o left join drive_object_hashes h on h.object_id = o.id
where o.content_root is not null and octet_length(h.hashes) is distinct from 32 * o.chunk_count;
```

Put their rows of `drive_object_hashes` back from a backup of the database. A list never changes, so any backup since the file was uploaded has the right one. The worker does the rest by itself: a file that wasn't copied yet is copied in its next run, and one that is missing comes back in the next audit.

#### Checking uploads at the store

An app sends a file in parts, straight to the store. For a file whose stored bytes are signed, it gives the server the hash of each part first, and the address it gets is good for a part with that hash alone: the hash is a header that is signed into the address, and a store that looks at it refuses any other bytes. A part that was damaged on its way is then sent again at once, instead of being found when somebody opens the file. The apps refuse such a file in any case.

Nothing uploads this way yet, so this has no effect until a later version says so in its release notes. You can prepare the bucket's CORS rule before that.

| `STORAGE_PART_CHECK` | The header that carries the hash                   |
| -------------------- | -------------------------------------------------- |
| `sha256-checksum`    | `x-amz-checksum-sha256`                            |
| `sha256-payload`     | `x-amz-content-sha256`                             |
| `md5`                | `content-md5`                                      |
| `auto` (default)     | The first of these that the store is seen to check |
| `off`                | None: the store takes whatever arrives             |

- Stores differ in which header they look at, and some take one they never compare with the bytes. So the web server tries it when it starts, and once a day: it sends a few parts of 1 KB, right and wrong ones, to objects under `part-check/`, and deletes them again. What a stopped server leaves there, the worker deletes later.
- The bundled Garage checks `sha256-checksum` and `md5`. Cloudflare R2 checks `sha256-payload` and `md5`. Other stores haven't been tried; `auto` finds out.
- With a form set by hand, no other is used. If the store doesn't check it, the log says so as an error, and uploads go on without a check.
- If the store checks none of them, uploads go on too, and the log says so at every start.
- Until the store has answered once, such an upload is told to try again in a minute. After that, a store that can't be asked changes nothing. The log says each time why it gave no answer; if it never does, set a form by hand or `off`.
- The bucket's CORS rule must allow the header, or uploads from the web fail; the log says so if it doesn't. The bundled Garage allows every header.
- The web service's credentials need the same rights as for uploads, and no more.

#### Client minimums

- Format: `web/1.0.0,ios/1.0.0,android/1.0.0`.
- Every request carries `HushOS-Client: name/version`.
- Drive and families ask for it, and so do the account's routes that hand out or take keys: signing in and up, recovery, a new password, contacts, and the settings that keep the contacts. The session check, signing out, devices, approving a sign-in and deleting the account serve every version.
- A client below its minimum is refused with 426 and told to update. The web app tells the person to reload. A phone shows one screen with the way to the update, until it is updated or the server serves it again. Nobody is signed out, and a phone's kept files still open.
- **Before raising a phone's minimum,** let people finish their uploads. What waits to upload on a phone below it is not sent until the app is updated:
    - An iPhone upload that was already on its way goes on by itself after the update, from the start if it took longer than 24 hours. In version 1.15 or earlier it is lost at once.
    - On Android it waits, and goes on by itself after the update.
    - A phone too old for the update can never send it.
- Clients from before 1.0.0 sent a protocol number (`ios/3`). They count as older than any product-version minimum.
- Clients with no entry are served whatever their version, unless something you turned on needs a newer one: [`DRIVE_PAST_KEYS_ENABLED`](#earlier-versions-in-a-key-change) does.
- Whole-number minimums written before 1.0.0 (`web/3`) still work as they did for those old clients, and every product-version client passes them. The server logs a deprecation warning at startup: replace them with product versions.

#### Earlier versions in a key change

When someone loses access to a folder, the folder and all in it get new keys. As things are, every earlier version of every file in it is sealed again too. With `DRIVE_PAST_KEYS_ENABLED=true` the earlier versions stay as they are and each file takes its past keys along, so a file with many versions costs no more than one with few.

**Once you have turned it on, go forward, not back:** leave it on, and don't go back to a release that doesn't have it.

- **Leave it off for now.** The phone apps that can do it come with 2.0.0.
- **Older apps aren't served any more once it is on.** Phone and Mac apps and open web tabs from before 2.0.0 get 426 from Drive, families and shares, and when they sign in, sign up or reset a password, whatever `DRIVE_CLIENT_MINIMUMS` says: that can only set the minimum higher. An app asks for the update, a tab to be reloaded. Nobody is signed out, files kept on the phone still open, and what waits to upload goes up after the update. Read [Client minimums](#client-minimums) first, for uploads that are on their way.
- **An app that is served and still can't do it,** such as a build of your own, is refused every key change (426, "Update HushOS to finish this."). The change stays open until an app that can finishes it.
- **If it is turned off anyway,** nothing is lost and every version still opens:
    - An earlier version of a file that has past keys can't be restored until it is on again.
    - A file that has past keys goes on with them, on or off. An app that can't take them along is refused when it comes to such a file (409, `unsupported`), and nothing of the file changes.
    - Every other file goes the old way, by any app.
- **While a key change runs** it can be turned on or off. Each file is changed whole in one transaction, one way or the other. An app that read a file's work before and sends it after is told to read it again, and goes on by itself.
- **If you go back to an earlier release anyway,** the database lets it change no keys of a file that has past keys, since earlier versions there couldn't be opened. Until you go forward again:
    - A key change that comes to such a file fails there (500) and stays open. Nobody can save or add anything in what the change hasn't reached.
    - None of that file's earlier versions can be restored, and those under a past key don't open.
    - Everything else works.

    How many files that concerns; with none, you can go back as from any release:

    ```sql
    select count(distinct node_id) from drive_history_keys;
    ```

#### Keeping more earlier versions

A file has one earlier version, for 30 days. With `DRIVE_KEEP_VERSIONS_ENABLED=true` it keeps every version of the last 30 days, and then the last one of each month for a year.

**Leave it off for now.** No screen shows more than one earlier version yet, and joining a family or changing to a smaller plan still counts all of them.

**Once you have turned it on, go forward, not back:** leave it on, and don't go back to a release that doesn't have it.

- **It needs `DRIVE_PAST_KEYS_ENABLED=true`.** The server doesn't start with this one alone. Read [Earlier versions in a key change](#earlier-versions-in-a-key-change) first.
- **Only the web container is told.** The worker goes by what each file says of itself, and by what the web container wrote down.
- **They use only space that nothing else needs.** An upload is checked against the files alone, and the worker then deletes the versions replaced longest ago until the drive is back within its space. What is protected stays, so a drive can hold up to twice its space for a while. Plan your disks for that. At twice its space an upload waits (503, "Making room. Try again in a few minutes.") and protected versions go as well. So the worker has to run: the job is `drive.make-room`, every minute.
- **How long the monthly ones stay** is chosen for each drive: 30 days, a year or ten. In a family any manager chooses for all of its folders. No screen offers it yet.
- **`A drive’s storage was counted wrongly and is set right.`** in a log is an error in HushOS, not in your setup. No version was deleted by the wrong number. Please report it.
- **What there is at most:** 1,000 earlier versions of a file. On a server with billing, 30 days is all without a plan, and with one a file's earlier versions take a tenth of the drive's space or 50 GB, whichever is less. A server without billing goes by the rules of a plan: a year, a tenth and 50 GB. The newest earlier version always stays, and so do those that are protected, such as one that somebody else saved over, for 30 days.
- **When a plan ends** (servers with billing), nothing is deleted for it until the worker has emailed the person, or every manager of the family, and 30 days have gone by. So the worker needs [its email settings](#settings). The job is `drive.version-notices`, every fifteen minutes. An address that takes no mail counts as told after a week, but only if others got theirs between its failures. Where few of these are sent that can take very long, and nothing is deleted until then.
- **A failed card** is waited for: nobody is told and nothing is deleted while Polar has the subscription as `past_due`. Once it is `unpaid`, or while it is `paused`, it gives nothing, so it counts as ended.
- **An app that doesn't say which key a new version is under** is refused (426, "Update HushOS to save this."). Every app from 2.0.0 on says so.
- **If it is turned off again,** files that kept more versions go on doing so. Every other file has one earlier version again.
- **If you go back to an earlier release anyway,** the database doesn't let it delete the versions such a file has kept. Until you go forward again nobody can save over the file or delete it for good there, and that release's clean-up of old versions and of the Trash fails (500, and errors in the worker's log). Nothing is lost.

    How many files that concerns; with none, you can go back as from any release:

    ```sql
    select count(distinct node_id) from file_versions where retained;
    ```

#### Cold storage

- With `STORAGE_COLD_CLASS` set, the worker moves objects nobody has read for 90 days to that class nightly.
- It moves them back to `STANDARD` once read again.
- Leave it unset on Garage and B2, which have one class.

### The bundled Garage

The `garage` service runs a single [Garage](https://garagehq.deuxfleurs.fr/) node from `scripts/garage.toml`.

- It keeps one copy of each object, written with fsync, in the `garage_meta` and `garage_data` volumes.
- Its S3 API listens on `127.0.0.1:9000`. Change the host port with `STORAGE_PORT`.
- Its RPC and admin ports are not published.

On every start, `garage-init` (`scripts/garage-init.ts`):

1. assigns the node's layout the first time;
2. imports the access key from `STORAGE_ACCESS_KEY_ID` and `STORAGE_SECRET_ACCESS_KEY`;
3. creates `STORAGE_BUCKET`;
4. allows browser requests from `APP_ORIGIN`;
5. adds the rule that aborts incomplete multipart uploads after 8 days.

#### Keys

- Garage wants a key identifier of at least 8 characters.
- It cannot change a key's secret or reuse a deleted identifier.
- To rotate the secret, set a new `STORAGE_ACCESS_KEY_ID` with it. The old key stays until you delete it:

```sh
docker compose exec garage /garage key delete --yes <old id>
```

#### Behind a public hostname

1. Route a second hostname, such as `https://storage.hushos.example.com`, to `127.0.0.1:9000`.
2. Set `STORAGE_ENDPOINT` to that URL.
3. The web and worker services reach it inside Compose through `STORAGE_INTERNAL_ENDPOINT=http://garage:3900`, while presigned URLs carry the public one.
4. `STORAGE_REGION` stays `us-east-1`, the region `scripts/garage.toml` names.

#### Backups and upgrades

- One node on one disk is not a backup. Configure the replica bucket, or back up both Garage volumes with the database.
- `compose.yaml` pins the Garage release (v2.5.0).
- Garage does not support downgrades from v2.5.0. A node that has run it must not go back to v2.4 or older.
- So back up both Garage volumes before you pull a `compose.yaml` that moves the pin. Keep the backup until the new release has run cleanly.

Any hosted S3-compatible bucket works instead. Point the `STORAGE_*` settings at it and drop the `garage` services from your Compose command.

### After restoring the database from a backup

Objects the restored database no longer knows about must not be deleted before the object audit has listed what is missing.

1. Set `DRIVE_ORPHAN_SWEEP_PAUSED_UNTIL` on the worker before starting it, to at least the backup's age plus a day. It also keeps unfinished copies at the replica.
2. Let the nightly object audit run, or trigger it by restarting the worker, which runs every job once at start.
3. Read its events for objects marked `missing`, and recover those from the replica.
4. Only then let the pause lapse.

### Cleanup at the store

Cleanup is the application's job. Nothing at the bucket should expire objects on its own.

- The worker aborts abandoned multipart uploads and deletes objects through an outbox.
- It deletes for good, at the primary and the replica: in a bucket that keeps versions it deletes every version of the object, and the markers over them. See [Buckets that keep versions](#buckets-that-keep-versions).
- With a replica configured, a published object's primary copy is deleted only once the replica holds it. The replica copy goes 30 days later, which is the window for undoing a bad purge.
- A lifecycle rule that aborts incomplete multipart uploads after 8 days is the second layer. `garage-init` sets it on the bundled Garage. On R2, B2 and S3, add it in the provider's console. Not sooner than 8 days: a phone may take up to 7 to send a large video.

#### Buckets that keep versions

A store that keeps versions only hides an object that is deleted by name. Its bytes stay, and are paid for. A Backblaze B2 bucket always keeps versions, an AWS one where you turned versioning on. Cloudflare R2 and Garage keep none.

The worker lists the versions of each object it deletes and deletes them one by one. Its key needs the right to:

| Store        | Rights of the worker's key on the bucket                                                                                                                                                                         |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Backblaze B2 | `listFiles`, `readFiles`, `writeFiles`, `deleteFiles`                                                                                                                                                            |
| AWS S3       | `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject`, `s3:DeleteObjectVersion`, `s3:AbortMultipartUpload`, `s3:ListMultipartUploadParts`, `s3:ListBucket`, `s3:ListBucketVersions`, `s3:ListBucketMultipartUploads` |

- **Don't turn on Object Lock or a bucket lock for the primary bucket.** On the replica a retention of up to 30 days from the upload does no harm, as nothing is deleted there sooner. A longer one, or a legal hold, keeps deleted files for as long as it lasts.
- When the store refuses, the deletion stays open and the worker tries again. The event of `drive.delete-objects` says what the store answered, and the admin page counts it under **Deletions failing**.
- No lifecycle rule is needed for this. B2's "Keep only the last version of the file" does no harm and is a second layer: it deletes what is hidden after a day.
- Versions before this one only hid the files they deleted at such a store. The nightly orphan sweep finds those and deletes them, a week after they were hidden. A large backlog takes several nights. When the key may not list versions, its event names the store under `hidden.unlisted`.

## Groups

Families (groups of accounts that share family folders, docs/groups-design.md) are on by default on the web and in both phone apps.

Upgrading from a release where families defaulted off? See [Families on by default](#families-on-by-default).

### Storage without billing

With `BILLING_PROVIDER=none`, nothing is pooled:

- A family folder's storage is its own allowance (`GROUP_AREA_QUOTA_BYTES`), drawn from nobody's plan.
- So every family folder is free storage, bounded only by the limits below.
- Each member's own files keep their own allowance (`INITIAL_STORAGE_QUOTA_BYTES` and any grants).
- There is no setting for one pool per family without Polar.

### Storage with billing

- With Polar billing, a family's folders and its members' own files share its plan's pool.
- Its seats come from the plan (see [Family plans](#family-plans)).
- No setting was added for the shared pool. `GROUP_SEAT_LIMIT_DEFAULT`, `GROUP_AREA_QUOTA_BYTES` and `GROUP_AREA_LIMIT` mean what they did.

### Group settings

| Setting                       | Purpose                                                                                                                                              |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GROUPS_ENABLED`              | Default `true`. Set `false` to hide families. See [Turning families off](#turning-families-off).                                                     |
| `GROUP_SEAT_LIMIT_DEFAULT`    | Active members a group may have, its creator included; default `6`, at most `10000`. Ignored with `BILLING_PROVIDER=polar`.                          |
| `GROUP_AREA_QUOTA_BYTES`      | The allowance each new group area starts with; default `10737418240` (10 GiB). Ignored with `BILLING_PROVIDER=polar`.                                |
| `GROUP_AREA_LIMIT`            | Areas a group may have; default `10`, at most `50`. A higher value stops the server at startup.                                                      |
| `GROUP_OWNED_LIMIT`           | Live groups one account may create and still belongs to; default `3`. For company groups, which are not available yet.                               |
| `GROUP_WRITE_CLIENT_MINIMUMS` | Optional, same format as `DRIVE_CLIENT_MINIMUMS`. The oldest client the family-changing routes serve. See [Family-write rules](#family-write-rules). |

#### Turning families off

With `GROUPS_ENABLED=false`:

- The group and invitation routes answer 501.
- `/api/drive/spaces` lists only the personal space.
- `/api/drive/capabilities` tells clients families are off, so the web shows none.

hushos.com sets it `true`, with paid family plans.

A deployment that turns it off keeps existing family data, but does not stop serving all of it:

- Drive's own routes (listing, download, upload, rename, trash) still answer an active member who names a family folder by its id. No HushOS client does that with the switch off.
- The worker keeps purging, sweeping and expiring invitations there.
- Turning it back on serves the families as they were.

#### Seats and areas

`GROUP_SEAT_LIMIT_DEFAULT`:

- Seats are counted when someone is admitted, never when they are invited.
- A lower limit never removes anyone.
- With `BILLING_PROVIDER=polar`, a family has the places its plan bought, or only its organizer without one.

`GROUP_AREA_QUOTA_BYTES`:

- An area's storage is its own, and is not drawn from any member's allowance.
- With `BILLING_PROVIDER=polar`, a family's areas share its plan's pool instead (see [Family plans](#family-plans)).

`GROUP_AREA_LIMIT` and `GROUP_OWNED_LIMIT`:

- A group they handed on and left no longer counts toward `GROUP_OWNED_LIMIT`.
- An account is in one family at most, whatever `GROUP_OWNED_LIMIT` says (see [One family per account](#one-family-per-account)).
- So without billing, one account can hand itself one family's areas: by default 10 × 10 GiB. With Polar billing, a family's areas draw on its plan's pool instead.
- Each area also adds about 2.7 MiB to the largest request body a group's managers may send, since a roster carries every area's workspace documents again.
- That is about 48 MiB at the default and about 155 MiB at the maximum of 50, which is why the maximum is 50.

#### Family-write rules

`GROUP_WRITE_CLIENT_MINIMUMS`:

- covers letting people in, roles, removals, family folders, key seals and successions;
- does not floor reads, invitations, accepting, leaving and joining;
- the floor is the higher of this and `DRIVE_CLIENT_MINIMUMS`, so it can only raise it;
- it doesn't change the built-in family-write number web tabs are held to.

Servers that run families refuse family changes from web tabs that follow older family-write rules. They answer 426 and "Update HushOS to do this. Reload the page to get the latest version."

- A tab opened before an upgrade that changed those rules keeps opening files and sharing until it reloads. It can't let anyone in or change roles (docs/optional-verification.md 7.3).
- The web sends the rules it follows as a number in the `HushOS-Group-Write` header. The lowest one served goes up only when an older tab would change a family wrongly (`GROUP_WRITE_CHANGES` in `packages/groups/src/protocol.ts`).
- So an upgrade that leaves them alone refuses no open tab, whatever the release version says.
- A tab that sends no number counts as old. Phones aren't asked for it.
- Once a stand-in has taken over a family, a tab from before 2.0.0 isn't sent its member lists either, since it can't read them. It gets the same answer. Phones that old are held back by `DRIVE_CLIENT_MINIMUMS`.
- The number is built in and needs nothing set. Raise `GROUP_WRITE_CLIENT_MINIMUMS` to hold back particular client versions as well.

### One family per account

An account is in one family at most, with billing or without it (docs/families-shared-pool.md).

- Creating a family while in one, accepting an invitation to another, and being let into another are refused (`409 in-family`).
- The database holds the rule with a unique index on active family memberships.
- Accepting an invitation is refused too, not only being let in. So the other family's managers never see someone who is in a family waiting to join.
- Someone may still be in any number of company groups when those exist.

Upgrading to the release with this rule needs a check first. See [One-family release](#one-family-release-20261018222928_one_family).

### Dissolved families

A family is dissolved when its last active member leaves or deletes their account.

1. Its folders are retired at once, as deleting a family folder retires one.
2. Nothing can reopen the family. Invitations, acceptances and every change to it are refused, and no member sees it.
3. 30 days later, the Purge job deletes the folders with their files, versions and key changes. Their stored objects go through the deletion outbox. With a replica, the replica copy goes 30 days after the primary one.
4. Then the `groups.purge-dissolved` job (hourly) deletes the family's records: memberships, signed member lists, key changes, invitations and its storage pool. The keys sealed to members already went when each of them left.

Members' own files are never touched, including files they moved out of the family folders.

#### Who is emailed

- The last member: the day on or after which the folders are deleted. That day is in UTC. The purge runs every fifteen minutes, and a report holding a folder delays it further.
- Everyone who had accepted and was not let in, or held an invitation still open: that the family no longer exists. Dissolving ends those acceptances and revokes those invitations.
- When the last member deleted their account, only the people still joining are emailed.
- Nobody else is emailed by it (the payer has the plan-ending email), and nobody at all with `GROUPS_ENABLED=false`.

How sending works:

- The rows are written in the dissolving transaction, and each email is claimed before it is sent. So a refused leave emails nobody, and two runs never both send one.
- A send that fails is tried again 15 minutes later, behind the others, so addresses that always fail never hold up the rest. Failing includes the provider being down, or its reply lost to a timeout (the person may then get the email twice).
- A run stops after three failures.
- A worker that crashes between the claim and the send loses that email.

#### What holds the purge

- **A report holds a folder, and the family's records with it.** While an open or held report names a folder, that folder stays, and so does the family's row. Both go on the first runs after the report is released.
- **A plan that can still charge holds the records, not the files**, with billing on. That is any subscription of the family not ended, `canceled` or `incomplete_expired`. The folders still go after 30 days. The family's row waits until the plan has ended.

#### Dissolving a family ends its plan at the period's end

- The worker's `billing.cancel-dissolved` job sets every plan of a dissolved family that can still charge, and isn't already ending, to cancel at its period's end (`cancel_at_period_end`).
- It emails the payer the date.
- Nothing is revoked or refunded. The payer keeps what they paid for until then, as when they cancel the plan themselves.
- Leaving queues the job at once. Every reconcile queues it too. So a family dissolved by its last member deleting their account, or a missed delivery, is caught by the daily reconcile at the latest.
- The job reads Polar first, sets each plan under the same per-plan claim raises take, and reads it again under the claim. So retries, deliveries and two workers never set it twice or mail twice.
- A failure at Polar is retried ten times, backing off from a minute to six hours.
- The mail goes once the plan shows as ending. A set whose answer was lost (a timeout) is mailed by the retry.
- A mail that failed (the worker has no email settings, the provider was down) is sent by the next run, which every reconcile queues while the mail is owed.

**A payer who resumes it** in Polar's portal has it set to end again on the next delivery, every time. A payer who is no longer a member can still open the portal. A resume is the payer's own click, so this never loops. They are emailed at most once per plan per period.

#### When Polar refuses to end it

A 403 `InactiveSubscription` refusal (Polar won't change a plan that isn't active, such as one past due) is handled like this. (An unpaid, incomplete or paused plan is never sent; see below.)

- It is not retried.
- It is logged as `Polar refused to end a dissolved family’s plan: cancel it in Polar` at error level.
- The plan is listed on the management page until it is set to end.
- Neither the job nor any reconcile asks Polar again until the plan's status, period or ending changes.
- Cancel it in Polar.

Every other error is retried with backoff:

- 409 `SubscriptionLocked` (an update pending, as during a renewal);
- a token error (401, or any 403 other than `InactiveSubscription`);
- 402, 422, 429, a 5xx and a timeout.

A job that fails all ten tries is queued again by the next reconcile.

A failure Polar keeps repeating (a token without `subscriptions:write`, or a revoked one) would leave the plan renewing.

- So the first failed run is recorded (`dissolve_failing_since`).
- A plan no reconcile has seen ending a day later is listed on the management page as failing. So is one that renews within two days, at once.
- Fix the token or cancel it in Polar. The row goes once a reconcile sees the plan ending.

#### A paused, unpaid or incomplete plan

That is a plan paused in Polar's portal, one whose payment retries ran out, or one whose first payment never went through.

- It counts as one that can still charge.
- The reconcile keeps it with Polar's status and reads it again each time. It records it as ended only once Polar ends it (`ended_at`, or `canceled` or `incomplete_expired`), or no longer has it.
- It gives the family no storage and no extra places.

Polar sets only an active plan to end. Left alone, such a plan resumes, or is paid for a family that is gone. So the `billing.cancel-dissolved` job revokes it, as a family checkout revokes a lapsed plan (see [A family plan whose payment failed, or that is paused](#a-family-plan-whose-payment-failed-or-that-is-paused)):

- Its ending is written first, keyed by the family's id, so a payment Polar takes afterwards is refunded whole.
- An `incomplete` plan less than a day old (a first checkout still waiting on the bank) is left for a day, and asked about again by the next reconcile.
- Nothing paid for it is still in force.
- A revoke Polar refuses (a 4xx, or a period it shows paid while the plan is unpaid) is recorded. It is logged as `Dissolved family’s lapsed plan couldn’t be revoked: revoke it in Polar` at error level, and listed on the management page as not active until it has ended. The purge waits for the end.
- An outage, or the plan-ending job holding the plan, is retried.
- A scheduled change HushOS gave up on is listed only while its plan is live.

#### Plans an earlier release recorded as ended while unpaid or incomplete

- An earlier release's reconcile ended them, and they are not read again. So a payment taken after that renews for a family that may be gone.
- The query below lists them (`swept_unpaid`).
- Since this release, a new match is one Polar no longer has, which needs nothing. An older one may be a plan Polar still holds.
- Check it in Polar, or have the next reconcile read it again:

```sql
update group_billing_subscriptions set ended_at = null where id = '<subscription id>'
```

The reconcile then records what Polar answers (ended, or kept), and ends it again if Polar no longer has it.

#### A deleted family's plan that Polar bills again

That is a plan reinstated or resumed after it ended, after the purge deleted the family. It is revoked: nothing it charges for exists.

How it is found:

- Every delivery for the family's customer. It also reads the subscription the delivery names (`data.id` of a `subscription.*`, `data.subscription_id` of an `order.*`) whatever its status, and lists the customer's subscriptions at Polar once.
- The daily reconcile, which already reads every family customer HushOS made, deleted ones included. This costs one customer-state read a deleted family a day, and nothing more unless that state lists a plan or HushOS is still ending one.
- The daily read sees only `active` and `trialing` plans. A plan reinstated straight into `past_due` or `unpaid` is found by its own deliveries, and by the daily run only once it is active.

What HushOS does:

1. Writes the plan to the mirror.
2. Logs `A deleted family’s plan is billing again: revoked, and what it took refunded` at error level.
3. Works it as a lapsed plan's revoke (see [When a personal plan's payment fails, or it is paused](#when-a-personal-plans-payment-fails-or-it-is-paused)), keyed by the family's id: the ending first, under the plan-ending lease, then the plan's orders, then the revoke.

Which orders are refunded:

- Every order made (by its `created_at`) at or after the cutoff, whenever it is paid, is refunded whole. The `billing.end-personal-plan` job does it, run for the family's id, once Polar shows the plan ended, with the usual retries and **Refunds owed**.
- The cutoff is `personal_plan_endings.paid_after`, written once with the ending, from `group_billing_subscriptions.served_until`.
- `served_until` is the end of the last period in which it was the family's plan while active or trialing, or its own end if earlier. A past-due or unpaid period gave nothing and never counts.
- For a plan that never served the family, the cutoff is the epoch, since HushOS gave nothing for it.
- Earlier orders paid for time the family had, and are never refunded, even when paid late. One an earlier ending already owes a refund for stays owed.
- The cutoff is read only from `served_until`, which nothing on this path writes. So a run that fails midway (Polar's order list unavailable) and is retried computes the same one.
- A plan HushOS had already revoked, that Polar reinstates, charges and ends again between two reads, is guarded by each charge's own `order.paid` delivery. That delivery notes it on that ending for the job to refund.
- It is refunded automatically because a payment on it buys nothing: the family, its folders and its pool are gone.
- An order to be refunded earns no commission. Its `order.paid` delivery reconciles the family first, which notes the order on the ending before the delivery decides rewards.

When the revoke doesn't go through:

- A revoke Polar refuses or doesn't answer is logged and never given up.
- The job revokes it before refunding anything, and the next delivery or daily reconcile asks again.
- Once Polar shows the plan ended (or no longer has it), the end is recorded from Polar's `ended_at`. So an ending whose revoke answer was lost stops being read.

A `group:` customer HushOS never made (made by hand in Polar) is logged, never revoked.

The management page lists these under **Deleted families billed** while one still bills, while its refunds are made, and for 30 days after.

#### With billing off

With `BILLING_PROVIDER=none`, a dissolved family is purged by the same rule:

- It waits while the mirror holds a plan of it that can still charge: not ended, not `canceled` or `incomplete_expired`, and not set to end with its period over.
- It goes once its plans have all ended. So a family dissolved with billing on, whose plan was set to end and ran out after billing was turned off, is purged.
- With billing off, nothing reads Polar, so the mirror's last word stands.
- A family whose plan was still running when billing was turned off waits until billing comes back on, or until an operator who has checked it in Polar records its end.

#### Staging copies

**Never run a copy of the production database against the production Polar organisation.** For example, a staging server restored from a backup, with the production `POLAR_ACCESS_TOKEN`.

- Billing acts on every customer the database names. Since this release, that includes revoking plans and refunding payments.
- Give a staging copy a sandbox token, or `BILLING_PROVIDER=none`.

#### Kept after the purge

- The family's billing records, by the family's ID, for accounting: its Polar customer and subscriptions, and any personal plan ended because someone joined it, with its refunds.
- Reports and their snapshots.
- The deletion outbox's rows.
- The area key commitments its member lists named (32-byte digests and the family's ID), so no folder key it used is ever another family's.

A purged family's ID stays taken:

- Creating a family under it is refused while any of those commitments or billing records name it.
- A family whose member lists named no folder key, and that never had a billing record, leaves nothing that names its ID. Its creator could make a new, empty family under it again.
- Every family the apps make names one.

#### Finding what is waiting

- **Families dissolved before the dissolved families release** get 30 days from the upgrade. See [Dissolved families release](#dissolved-families-release-20261020151204_group_billing_no_group_fk).
- The job takes an advisory lock per family, so a run started while another is working skips that family.

To find what is waiting, and why:

```sql
select g.id, g.dissolved_at,
    (select count(*) from workspaces w where w.group_id = g.id) as folders_left,
    exists (select 1 from drive_reports r join workspaces w on w.id = r.workspace_id
            where w.group_id = g.id and (r.status = 'open' or r.held_at is not null)) as report_hold,
    -- With billing on or off: a plan the mirror holds as able to charge keeps the family.
    exists (select 1 from group_billing_subscriptions b
            where b.group_id = g.id and b.ended_at is null and b.status not in ('canceled', 'incomplete_expired')
              and not (b.cancel_at_period_end and b.current_period_end < now())) as plan_live,
    exists (select 1 from group_billing_subscriptions b
            where b.group_id = g.id and b.ended_at is null and b.dissolve_refused_at is not null
              and not b.cancel_at_period_end) as refused_at_polar,
    exists (select 1 from group_billing_subscriptions b
            where b.group_id = g.id and b.ended_at is null
              and (b.dissolve_failing_since < now() - interval '1 day'
                   or (b.dissolve_failing_since is not null
                       and b.current_period_end < now() + interval '2 days'))) as failing_at_polar,
    exists (select 1 from group_billing_subscriptions b
            where b.group_id = g.id and b.ended_at is not null
              and b.status in ('unpaid', 'incomplete')) as swept_unpaid
from groups g
where g.dissolved_at is not null
order by g.dissolved_at;
```

What the server stores for a group, and what it can and cannot read, is in `docs/groups-server.md`.

## Logs and storage allowances

### Logs

Nitro emits one evlog completion event for each request, including pre-parser auth rejections.

- Production output (`NODE_ENV=production`, which the images and `bun run start` set) is JSON. Development output is readable text.
- Redaction is enabled in both environments, with an auth-specific field allowlist.
- Logs contain request IDs, routes, status, duration, and operation outcomes.
- They exclude auth bodies, cookies, keys, passwords, recovery phrases, every field named for an envelope or a signature, the settings key, link tokens, and raw protocol/provider/database errors.
- No external drain is configured.

### Allowances

- A personal workspace and initial quota are created in the signup transaction.
- Quota counts use PostgreSQL bigint and serialize as decimal strings.
- Extra entitlements are separate, expiring/revocable records, keyed by what granted them: a billing subscription, a referral, or an operator.
- Changing the initial-quota environment variable affects new accounts only.

Operator grants:

- An operator adds storage from an account's page under Management: Add storage, an amount up to 100 TB, optionally an end date and a note.
- It counts at once, and is listed with the account's other grants with who added it.
- It is logged as `storage-granted` with the operator's and the account's ids.
- Only these grants can be revoked there (`storage-revoked`). A plan's or an invite bonus's ends through its own system.
- Revoking never deletes files. While they take more than the allowance, uploads are refused.

### Enforcement

Drive's folder tree is live: folders, names and moves are encrypted end to end, and every write is serialised per workspace. Upload enforcement lands with uploads:

- ciphertext bytes are reserved atomically before upload URLs are issued;
- object sizes are verified at completion;
- retained trash and versions count against the allowance;
- usage is released only after object deletion.

## Upgrading from older versions

Read the release notes of every version you move past first (see [On the published images](#on-the-published-images)). The notes below cover changes that still matter if you run an older version.

### Separate API service

From a deployment that still runs a separate API service:

- Remove the old API service and its separate hostname routing.
- `--remove-orphans` removes the old service container while preserving database volumes.
- Remove unused `WEB_ORIGIN`, `VITE_API_URL`, and `API_INTERNAL_URL` settings.
- Deploy matching versions of the web, worker, and migration images.

### Commissions while upgrading

From a version older than 2.0.0, with billing on and affiliates enrolled:

- Between the database migration and the start of the new web container, the old one can't record a commission. It answers Polar's `order.paid` webhook with an error.
- Polar delivers that webhook again, and the new container records it. Start the new web container soon after the migration.
- Going back to an older version afterwards leaves commissions unrecorded until you upgrade again.

### Codes of paused affiliates

From a version older than 2.0.0, with billing on and affiliates enrolled:

- Older versions stopped a paused affiliate's page, but their code could still be typed at Polar's checkout. The new worker ends those codes at Polar within minutes of its first start, through the discount's end date. Customers who have the discount keep it, as [Polar's code stands today](#pausing-and-removing).
- The `billing.settle-affiliates` event of that first run counts them (`codes.ended`), without names. To keep a code working, resume the affiliate.
- It needs the `discounts:write` scope, as enrolling does.
- Going back to an older version leaves those codes ended. Resume the affiliate in the new version first, or take the end date away in the Polar dashboard.

### Families on by default

**Upgrading to the families release changes behaviour.**

- `GROUPS_ENABLED` used to default to `false`, and now defaults to `true`.
- A deployment that never set it starts offering families to every account once the new web containers are up.
- To keep families off, set `GROUPS_ENABLED=false` before upgrading.

### Notifications on by default

**Upgrading to 1.11 changes behaviour.**

- `NOTIFICATIONS_ENABLED` used to default to `false`, and now defaults to `true`.
- A deployment that never set it starts recording notification events once the new web containers are up, and offers each browser and phone to turn notifications on.
- The published `compose.yaml` carries the default itself (`${NOTIFICATIONS_ENABLED:-false}` before 1.11). An upgrade that changes only `HUSHOS_IMAGE_TAG` keeps the old file, so notifications stay off: take the new `compose.yaml`, or set `NOTIFICATIONS_ENABLED=true`.
- A phone that turns on **On this phone** registers with `push.hushos.com`, and from then on its events are pinged through it, which learns your server's address (see [Notifications](#notifications)). Signing in alone sends nothing there. Set `PUSH_RELAY_URL` empty to keep browser notifications and send none to phones.
- To keep notifications off, set `NOTIFICATIONS_ENABLED=false` before upgrading.

### Unfinished uploads kept for 8 days

**Upgrading to 2.0 needs one change at the store. The bundled Garage makes it itself, once it has the new script.**

- A large file may now take up to 7 days to send, and so may a large video that a phone backs up in several lots. The rule that aborts incomplete multipart uploads has to wait longer than that: raise it from 3 days to 8.
- `garage-init` does it for the bundled Garage on the next start, with the new `scripts/garage-init.ts`. The published images don't carry that file, it is read from your copy of the repository: an upgrade that changes only `HUSHOS_IMAGE_TAG` keeps the old rule. Take the new file, then run `docker compose -f compose.yaml -f compose.images.yaml up -d --force-recreate garage-init`. On R2, B2 and S3, change it in the provider's console.
- With the old rule nothing is lost, but a file that takes longer than 3 days is sent from the beginning again.

### Release migration notes

Common to most of these:

- Drizzle applies all pending migrations in one transaction. Locks are held until it commits.
- A migration waits at most five seconds for each lock (`lock_timeout`), and fails rather than queue requests behind it. Run it again.
- "Containers of the previous release" means old containers still running beside new ones during a rolling update.
- With a split-role setup, the default privileges under [One role per process](#one-role-per-process) cover new tables.

#### Devices release (`20261016013230_devices`)

- Gives every live session a device, and adds `sessions.device_id` as nullable.
- Drizzle applies all pending migrations in one transaction. So `sessions` stays locked against every signed-in request from the moment the column is added until the run commits.
- On a table of a few thousand sessions, that is milliseconds. On millions, it is a short outage, so pick a quiet moment there.
- The migration waits at most five seconds for that lock (`lock_timeout`) and fails rather than queue requests behind it. Run it again.
- While old containers still run, a sign-in through one of them makes a session without a device. The new containers do not accept it: that person is asked to sign in again.
- A later release deletes sessions still without a device and makes the column `NOT NULL`. Take it only once no container of the previous release is left.

#### Groups release (`20261016032459_workspace_owners` through `20261016081643_group_tables`)

- Labels every workspace with its owner and adds the group tables.
- It first counts workspaces without a `personal_workspaces` row, with an ordinary read. It refuses to run if there are any, naming how many. Assign or delete those before migrating.
- It then takes an exclusive lock on `workspaces` until drizzle's single transaction commits. That blocks reads as well as writes of the table, and every Drive request touches it.
- The new columns are added without rewriting the table, and its checks without scanning it. But a unique index is built under that lock: seconds on a large instance, so pick a quiet moment.
- The group tables' foreign keys to `users` hold a lock on `users` until the same commit. That blocks sign-ups and account changes (not reads) meanwhile.
- It waits at most five seconds for the lock (`lock_timeout`) and fails rather than queue requests behind it. Run it again.
- Containers of the previous release keep signing people up meanwhile, since `owner_kind` defaults to `personal`. The next release drops that default and validates the checks.

#### Re-keyed records release (`20261017062152_rekeyed_origins`)

What it changes:

- Adds the origin and drop columns to `drive_nodes` and `file_versions`, the origin signers to `drive_report_items`, and the new table `drive_origin_drops`.
- Replaces the signature checks.
- The columns are nullable with no default, and every check on an existing table is added `NOT VALID`. So nothing is rewritten or scanned.
- A later release validates the six checks.

Locks:

- The `ALTER`s hold an exclusive lock on both Drive tables (every Drive request) until drizzle's single transaction commits: milliseconds.
- The new table is created first. Its foreign key locks `workspaces` against writes until then, so the migration takes `workspaces` before the Drive tables, as live writes do.
- It waits at most five seconds for each lock (`lock_timeout`) and fails rather than queue requests behind it. Run it again.

Before migrating, check that no row has a signer without a signature. The replaced checks refuse that on any later update of that row. This must answer 0 and 0 (it does on hushos.com):

```sql
select (select count(*) from drive_nodes where metadata_signature is null and metadata_signer is not null) as nodes, (select count(*) from file_versions where signature is null and signer is not null) as versions;
```

Who it affects:

- Origins are written only in family folders (behind `GROUPS_ENABLED`). Personal workspaces, and the shipped iOS and Android apps, see no change.
- Only with families on, while containers of the previous release still run beside the new ones:
    - Their purges and sweeps of re-keyed family rows fail the new origin checks: purging a node or a version, releasing an upload, purging a displaced version. They clear the envelope but not the origin. That fails closed, and the job or request is retried by a new container.
    - Their renames and rotations of re-keyed rows leave a stale origin. Readers show it as "couldn't confirm" (never as anyone's fault). The next honest rotation drops it for good (recorded as a drop).
- So roll quickly. Turn families on only after the server and web of this release are out (they deploy together).

#### Group billing release (`20261017121401_group_billing`)

- Adds three empty tables: `group_billing_customers`, `group_billing_subscriptions` and `group_storage`.
- Their foreign keys briefly lock `groups` and `users` against writes until the run commits (milliseconds; five-second lock timeout).
- Nothing changes for an instance without billing or groups.
- A family created before billing was turned on keeps its folders' free allowances (`GROUP_AREA_QUOTA_BYTES` each) until it buys a plan, which may be never. Turning billing on does not take them away.
- None exist on hushos.com, where groups have never been on.

#### Drop evidence release (`20261017153848_origin_drop_evidence`)

- Adds five nullable columns to `drive_origin_drops` (`previous_envelope`, `previous_key_epoch`, `node_kind`, `object_id`, `content_suite`), and a check added `NOT VALID`.
- Nothing is rewritten or scanned. The lock on that table (written only when a rotation drops an origin in a family folder) lasts milliseconds; five-second lock timeout.
- Rows recorded before it stay all null, and cannot be checked against the previous re-keyer's signature. Every drop after it records them.
- While containers of the previous release still run, a drop through one of them records a row without them, which the check allows. So with families on, roll quickly.
- None exist on hushos.com, where groups have never been on.
- A later release validates the check.

#### Family folder deletion release (`20261017170455_group_area_deletion`)

What it adds:

- `workspaces.deleted_at`, and a partial index on it.
- A check (`NOT VALID`) that only a group's area is ever deleted.
- The empty table `group_area_commitments`: every area and top-folder key commitment a stored roster lists, refused across groups. It has no foreign key, so it outlives a group.
- Rosters stored before this release are not backfilled, so their commitments are not guarded.

Locks and running it:

- The column is nullable with no default, so nothing is rewritten.
- The index starts empty. Building it reads `workspaces` once under the lock.
- It waits at most five seconds for each lock and fails rather than queue requests. Run it again.
- Deleted family folders are purged by the existing `drive.purge` job 30 days after deletion (Drive's trash retention). Nothing to configure.
- A later release validates the check.

#### One-family release (`20261018222928_one_family`)

What it adds (see [One family per account](#one-family-per-account)):

- `group_memberships.group_kind`, copied from each group;
- a unique constraint `groups_id_kind`;
- the composite foreign key `group_memberships_group_kind_fk`;
- the partial unique index `group_memberships_one_family_idx`.

It first counts accounts active in more than one family, since the previous release allowed it. If there are any, it stops and changes nothing. The new containers then fail their startup migration, and the previous ones keep serving.

Find those accounts on the release you run now:

```sql
select m.user_id, array_agg(g.name) as families
from group_memberships m
join groups g on g.id = m.group_id
where g.kind = 'family' and m.state = 'active'
group by m.user_id
having count(*) > 1;
```

Have each person listed leave every family but one (Leave family, on the family's page), then upgrade.

- The migration does not pick a family for them.
- The organizer, the payer and a family's last manager can't simply be marked as gone, because the family's signed member list depends on them. They hand those roles on first, as leaving asks.

Locks:

- Its `ALTER`s take an exclusive lock on `groups` and then `group_memberships`, and hold it until drizzle's single transaction commits.
- That blocks every read of either table meanwhile, Drive's access checks included: a family folder's authorization joins `group_memberships`. So every Drive request to a family folder waits.
- That is milliseconds on a small instance, and seconds on one with many memberships, since the backfill rewrites each row and the index is built under the lock.
- It waits at most five seconds for each lock (`lock_timeout`). A lock it can't get in time, or a deadlock with a live request, fails the migration with nothing applied. It is simply run again.

Containers of the previous release keep working beside the new ones:

- They insert memberships without the new column, which defaults to `family`, the only kind they can create. A later release drops the default.
- They don't know the rule. Through one of them, someone in a family can still accept another family's invitation; a new container then refuses letting them in.
- An admission or creation the index refuses there answers `invalid` instead of `in-family`.
- Nobody gets into two families either way.

To take the schema back by hand, in one transaction:

```sql
drop index group_memberships_one_family_idx; alter table group_memberships drop constraint group_memberships_group_kind_fk; alter table group_memberships drop column group_kind; alter table groups drop constraint groups_id_kind;
```

Then delete the `20261018222928_one_family` row from `drizzle.__drizzle_migrations`, and run the previous release's images only.

#### Invitation address index (`20261018235021_invitation_email_index`)

- Adds a partial index on the address of open invitations, for the list of invitations an account sees under Account → Family.
- Building it locks `group_invitations` against writes until the run commits: milliseconds, five-second lock timeout. Run it again if it times out.
- Containers of the previous release are unaffected.

#### Refund-disputed release (`20261019171449_refund_disputed`)

- Adds `disputed` to the status check on `personal_plan_refunds`.
- Re-adding the check scans that small table under its lock: milliseconds, five-second lock timeout.
- Containers of the previous release don't cascade, and treat a disputed refund as a failure.

#### Personal plan endings release (`20261019161551_personal_plan_endings`)

- Adds two empty tables, `personal_plan_endings` and `personal_plan_refunds`. The second's foreign key points at the first only.
- So nothing existing is locked, rewritten or scanned; five-second lock timeout.
- Containers of the previous release don't queue `billing.end-personal-plan`. The worker of this release creates the queue, and the daily reconcile catches any pooled member a previous container let in.
- With a split-role setup, the default privileges under [One role per process](#one-role-per-process) cover the new tables.

#### Family moves release (`20261019181225_drive_moves`)

- Adds six nullable `move_*` columns to `drive_uploads`.
- Adds a check that they are all set or all null (`NOT VALID`: nothing is rewritten or scanned; a later release validates it).
- Adds the partial unique index `drive_uploads_one_move_idx`, which holds no row yet. Building it reads `drive_uploads` once while the run holds its lock: milliseconds, five-second lock timeout.
- Moves exist only with families on (`GROUPS_ENABLED`).
- While containers of the previous release still run beside the new ones, a move begun on a new container and completed (or expired) on an old one publishes the copy without deleting the original. Both count, until the person deletes one.
- So roll quickly, and turn families on after the rollout.

#### Dissolved families release (`20261020151204_group_billing_no_group_fk`)

- Drops the foreign keys from `group_billing_customers` and `group_billing_subscriptions` to `groups`. So a family's billing records are kept, by its id, when the worker purges a family dissolved more than 30 days ago (see [Dissolved families](#dissolved-families)).
- Dropping them takes a brief lock on those tables and on `groups`: milliseconds, nothing scanned or rewritten, five-second lock timeout.

**Families dissolved before the upgrade get 30 days from the upgrade, not from when they were dissolved.**

- The migration retires their folders as of the upgrade, and sets their `dissolved_at` to the upgrade time.
- So nothing of theirs is deleted for 30 days after it, however long ago they were dissolved. The previous release's privacy policy said nothing deletes them.
- This runs whether or not families are on (`GROUPS_ENABLED`): the purge jobs are scheduled either way.
- To keep such a family's data past those 30 days, export or copy it first. There is no switch to turn the purge off.
- The migration updates only dissolved families' rows, under the same lock.

Containers of the previous release never delete a group, so they are unaffected. One that dissolves a family during the rollout leaves its folders live. The worker of this release retires them on its next hourly run, as of then.

#### Dissolved family plans release (`dissolve_cancels`)

- Adds six columns to `group_billing_subscriptions`:
    - `dissolve_cancels` (`integer not null default 0`, which Postgres adds without rewriting the table);
    - the nullable `dissolve_cancelled_at`, `dissolve_mailed_period_end`, `dissolve_refused_at`, `dissolve_refusal` and `dissolve_refused_state`.
- Its second migration (`dissolve_failing`) adds a nullable `dissolve_failing_since`.
- It also stops the reconcile from recording a paused family plan as ended.
- The lock on that small table lasts milliseconds; five-second lock timeout.
- Containers of the previous release don't queue `billing.cancel-dissolved`. The worker of this release creates the queue. Its first daily reconcile queues the job for every dissolved family whose plan can still charge.

#### Change numbers release (`20261020213416_change_seq_renumber`)

It changes no schema.

The problem it fixes:

- Before it, a batch of folders took one `change_seq` for the whole batch. Such batches come from `POST /api/drive/folders`, which only the create-folder dialog sends with more than one folder, for a path such as `one/two/three`.
- A change feed page that ended inside such a batch made every later pull skip the rest of it.
- New batches take one number per folder.

What the migration does:

- It gives every row that still shares a number a new one at the head of its workspace, parents first. It moves that workspace's counter up by as many.
- Devices that skipped those folders receive them again, and apply them like any change, without a rebuild.
- Only rows that still share a number move, so running it twice is harmless.

Locks:

- No table lock.
- The new numbers stay unique because every number comes from the workspace's counter (`nextChangeSeq`/`moreChangeSeqs`, under the `workspaces` row). The migration moves that counter past the numbers it hands out.
- It also locks, `FOR UPDATE` in id order, the `workspaces` rows of the workspaces that have a shared number. That only keeps those workspaces quiet.
- Writes that number nodes there wait until drizzle's single transaction commits: the time of two scans of `drive_nodes`' numbered rows, plus the update.
- Not every Drive write takes that row (an upload's first step inserts its node without a number), but none of those number a node. Reads, sign-ups and every other workspace carry on.
- It waits at most five seconds for a row and fails rather than queue requests behind it.
- A deadlock aborts it with nothing applied. Run it again. Deadlocks can come from the tombstone sweep (it deletes `drive_nodes` rows before updating `workspaces`), or a move between a family folder and a personal workspace (it locks the family folder's row first, not in id order).

Nothing breaks during a rolling update. Containers of the previous release keep giving a batch one number until they stop. The next release (which makes the index unique) renumbers those first.

Before migrating, run these read-only checks.

(1) What will move, and whether every shared number looks like a folder batch. `not_a_folder_batch` must be 0:

```sql
with g as (select workspace_id, change_seq, count(*) n, count(*) filter (where kind <> 'folder') non_folders, count(*) filter (where purged_at is not null) tombstones, count(distinct created_at) created_ats, count(distinct created_by) creators from drive_nodes where change_seq is not null group by 1,2 having count(*) > 1) select count(*) groups, coalesce(sum(n),0) rows_to_renumber, count(distinct workspace_id) workspaces, max(n) largest_group, (select max(c) from (select sum(n) c from g group by workspace_id) x) max_rows_one_workspace, count(*) filter (where non_folders > 0 or tombstones > 0 or created_ats > 1 or creators > 1) not_a_folder_batch from g;
```

(2) No node is numbered above its workspace's counter. Must be 0:

```sql
select count(*) from drive_nodes n join workspaces w on w.id = n.workspace_id where n.change_seq > w.change_seq;
```

(3) The table's size:

```sql
select reltuples::bigint rows, pg_size_pretty(pg_relation_size('drive_nodes')) heap, pg_size_pretty(pg_relation_size('drive_nodes_change_idx')) idx from pg_class where relname = 'drive_nodes';
```

Right before migrating, check there is no long transaction that would hold a lock past the five seconds:

```sql
select pid, state, now() - xact_start age, left(query, 80) from pg_stat_activity where xact_start < now() - interval '5 seconds';
```

#### Unique change numbers release (`20261020214235_change_seq_unique`)

It must follow the change numbers release (`20261020213416_change_seq_renumber`), and only once no container older than that release runs.

- An older container gives a batch of folders one number, which this release's index refuses.
- So its multi-folder creations (the create-folder dialog's `one/two/three` paths) would fail as a conflict.

What it does:

1. Renumbers, exactly as that release did, any rows that still share a number: the batches older containers wrote while it rolled out. Check with query (1) there.
2. Builds a unique index under a temporary name.
3. Drops `drive_nodes_change_idx`, and renames the new one in its place.

Locks, in the order live writes take them:

- The `workspaces` rows of workspaces that still have a shared number (`FOR UPDATE`; none if the previous release ran alone).
- Then `drive_nodes` in `SHARE` mode. Reads go on, and every Drive write waits while the rows move and the index is built: milliseconds on a small instance, seconds on a large one.
- The drop and rename then hold `drive_nodes` exclusively, reads included, until drizzle's single transaction commits: milliseconds.
- The drop first waits for every open read of `drive_nodes` to finish (share-feed polls, a `pg_dump`), while new reads queue behind it. So it waits at most one second. The other locks wait at most five.
- A lock not had in time, or a deadlock with a live write (the tombstone sweep, or a move between a family folder and a personal workspace), fails it with nothing applied. Run it again.
- If a number is still shared when the index is built, the build fails with nothing applied.

**Don't deploy it during the backup window.** A `pg_dump` holds its read of `drive_nodes` until it finishes, so the drop would time out on every attempt.

Before migrating, run checks (1) to (3) of the previous release again, and the long-transaction check right before.

To take the schema back by hand:

```sql
drop index drive_nodes_change_idx; create index drive_nodes_change_idx on drive_nodes (workspace_id, change_seq) where change_seq is not null;
```

Then delete the `20261020214235_change_seq_unique` row from `drizzle.__drizzle_migrations`.

#### One plan per family release (`20261026164003_family_one_checkout`)

What it adds:

- An empty table, `group_checkouts`, which takes no lock on any existing table.
- Nullable columns with no default:
    - on `affiliate_earnings`: `order_refunded_at`;
    - on `group_billing_subscriptions`: `superseded_at`, `superseded_by`, `superseded_paid_after`, `served_since`;
    - on `personal_plan_endings`: `orders_noted_at`, and `attempt` (NOT NULL with a constant default).
- Only the catalog changes. Then each family's current plan is given `served_since`: its current period's start, one row per family. So a plan Polar reinstates beside it before the first reconcile is not taken for the family's.

Locks:

- Each table's ACCESS EXCLUSIVE lock blocks its reads as well as its writes until drizzle's single transaction commits (milliseconds); five-second lock timeout.

Containers of the previous release neither read nor write `group_checkouts`.

- While they run, they don't refuse a second family checkout, and their live-plan read doesn't skip a superseded plan.
- Every reconcile on this release still keeps the family to one plan.
- With a split-role setup, the default privileges under [One role per process](#one-role-per-process) cover the new table.

The same release's `20261104093754_affiliate_withdrawn_orders` adds an empty table, `affiliate_withdrawn_orders`.

- It holds order ids HushOS refunded whole, so a late delivery never records commission on one.
- It takes no lock on any existing table.
- With a split-role setup, the default privileges cover it.

#### Unpaid family plans release (no migration)

- It stops the reconcile from recording a family plan Polar answers as `unpaid` or `incomplete` as ended.
- Plans an earlier release ended so stay ended until read again (see [Plans an earlier release recorded as ended while unpaid or incomplete](#plans-an-earlier-release-recorded-as-ended-while-unpaid-or-incomplete)).

#### Unpaid personal plans release (`20261021073123_personal_plan_lapsed`)

What it changes:

- Drops NOT NULL from `personal_plan_endings.group_id` (catalog only).
- Adds `personal_plan_refunds.rewards_pending` (`boolean not null default false`, no rewrite).
- A null group marks a lapsed plan HushOS revoked itself (see [When a personal plan's payment fails, or it is paused](#when-a-personal-plans-payment-fails-or-it-is-paused)).

Locks:

- Both run in one transaction, holding each table's ACCESS EXCLUSIVE lock until it commits: milliseconds. Both tables are small (empty on hushos.com on 2026-10-21); five-second lock timeout.
- Endings are locked before refunds. A refund insert landing at that instant takes them the other way round (its foreign key's check), so the two can deadlock.
- Postgres then aborts one, and running the migration again finishes it.

During the rollout:

- Containers of the previous release never write a null group.
- A worker of the previous release could run the plan-ending job for such an ending during the rollout (only once a payment arrives for a revoked plan). It would refund by its own rule, prorated over the period, not the order whole.
- So roll the worker together with the web service.

Behaviour:

- It stops the reconcile from recording a personal plan Polar answers as `unpaid`, `incomplete` or `paused` as ended.
- It keeps such a plan with Polar's status and reads it again on every reconcile. A checkout revokes it at Polar first.
- Storage is unchanged: such a plan gave nothing before and gives nothing now.
- Plans an earlier release ended so stay ended here. One Polar makes active again comes back through the customer's state on its next delivery, as before.

#### Dissolved family emails release (`20261104085718_group_dissolve_notices`)

- Adds one empty table, `group_dissolve_notices`.
- Its foreign keys briefly lock `groups`, `users` and `group_invitations` against writes until the run commits (milliseconds; five-second lock timeout).
- A family dissolved by a container of the previous release during the rollout owes no email, and closes nothing pending.
- One dissolved by this release before its worker runs waits for it (a week at most).
- Nothing is written with `GROUPS_ENABLED=false`.

#### Two-step sign-in tables release (`20261112160538_two_step`, `20261112174853_two_step_session_guard`)

This release adds the database side of two-step sign-in ([docs/two-step-design.md](two-step-design.md)) and nothing else. No route makes a second-step method yet, so nothing changes for anyone until a later release turns the feature on.

What the first migration adds:

- Five empty tables: `two_step_factors`, `two_step_backup_codes`, `two_step_attempts`, `two_step_state` and `account_security_events`.
- `sessions.two_step_at`, nullable with no default, and `account_devices.two_step_failures`, with a constant default. Neither rewrites its table.
- `two-step` among the purposes the check on `opaque_login_attempts` accepts.

What the second adds:

- A trigger on `sessions`, `sessions_two_step_guard`, the first trigger in the schema. It refuses a new session that did not pass the second step (`two_step_at` is null) for an account that has a confirmed method. It also refuses an `UPDATE` that hands such a session to that account or gives it a new token.
- It is there for rolling updates and rollbacks. A release from before two-step sign-in does not know the step, and would sign such an account in with the password alone. With the trigger, that sign-in fails instead: the older container answers 500. Its log carries only the error's code, `23514` (a check violation); Postgres's own log names `sessions_two_step_guard`.
- Accounts without a confirmed method are not affected, and neither are sessions that were open before an account turned the step on.
- It covers sign-in only. An older container still skips the step at a password change, a rotation and account deletion, which need a live session and the password. So finish a rollout before people turn the step on, and don't roll back past this release once they have.
- The trigger's function runs as the role that owns it, the one that migrates (`SECURITY DEFINER`, with a fixed `search_path`). So it reads `two_step_factors` whatever the application role was granted, and a split-role setup that missed a grant on the new table still signs people in. Nobody else may call it: `EXECUTE` is revoked from `PUBLIC`, which a trigger does not need.

Locks:

- The two `ALTER TABLE ... ADD COLUMN` take an exclusive lock on `account_devices` and then `sessions`, and hold it until drizzle's single transaction commits. Every signed-in request waits meanwhile: milliseconds, since no row is rewritten. The check on `two_step_failures` reads `account_devices` once under that lock.
- The new tables' foreign keys lock `users` and `account_devices` against writes, and the trigger locks `sessions` against writes, until the run commits.
- Replacing the check on `opaque_login_attempts` takes an exclusive lock on it and reads it once. Every sign-in and password confirmation that starts or finishes meanwhile waits: milliseconds, since the table holds only attempts of the last few minutes.
- Each lock waits at most five seconds (`lock_timeout`). A lock not had in time, or a deadlock with a live request, fails the migration with nothing applied. Run it again.

Containers of the previous release keep working beside the new ones: they never write the new columns, and no account has a method yet.

To take the schema back, run the two undo scripts that ship beside the migrations, as the role that migrates, in this order:

```bash
psql "$MIGRATION_DATABASE_URL" -v ON_ERROR_STOP=1 -f packages/db/drizzle/20261112174853_two_step_session_guard/undo.sql
psql "$MIGRATION_DATABASE_URL" -v ON_ERROR_STOP=1 -f packages/db/drizzle/20261112160538_two_step/undo.sql
```

- Each is one transaction, and removes its own row from `drizzle.__drizzle_migrations`. `ON_ERROR_STOP=1` makes `psql` stop and report the first error instead of running on.
- The first removes only the trigger. From then on an older container signs every account in with the password alone, whatever methods it has.
- The second drops the tables and columns. That deletes every account's methods, backup codes and security log, and so turns the second step off for everyone who had it. Take a backup first; nothing else brings them back.
- The second stops, changing nothing, in two cases:
    - while the trigger is still there;
    - while any account has a confirmed method, until you say the deletion is meant. It names how many accounts. To go ahead:

        ```bash
        PGOPTIONS="-c hushos.delete_two_step=yes" psql "$MIGRATION_DATABASE_URL" -v ON_ERROR_STOP=1 -f packages/db/drizzle/20261112160538_two_step/undo.sql
        ```

        A pooler may refuse startup options. Then set it in the same session instead:

        ```bash
        psql "$MIGRATION_DATABASE_URL" -v ON_ERROR_STOP=1 -c "set hushos.delete_two_step = 'yes'" -f packages/db/drizzle/20261112160538_two_step/undo.sql
        ```

        Either form needs a connection that keeps its session for the whole run: a direct one, as `MIGRATION_DATABASE_URL` is meant to be, or a pooler in session mode. Through a pooler in transaction mode the setting may not reach the script, which then refuses as if it were never given.

- It locks `two_step_factors` and `opaque_login_attempts` exclusively until it commits, so sign-ins wait for it: milliseconds. The first lock is taken before the accounts are counted, so no method can be confirmed between the count and the drop.
- Because it locks `two_step_factors` first, it can deadlock with a sign-in that is under way. Postgres then aborts one of the two. The script is one transaction, so it applies whole or not at all: stop the app first, or run it again.
- Then run the previous release's images only: this release's worker waits for the migrations and exits without them.
- `packages/db/src/two-step.migration.test.ts` runs both scripts against a migrated database and checks that the schema is exactly what it was before.

#### Two-step notices release (`20261113170753_two_step_notices`, `20261113181124_two_step_key_readers`)

This release sends two-step sign-in's security notices to the account's devices as well as by email, re-seals authenticator secrets after a rotation of the two-step key, and reads the two-step keys from files ([Two-step sign-in](#two-step-sign-in)).

What the migrations do:

- The second adds an empty table, `two_step_key_readers`. Nothing waits on it.
- The first replaces the check on `notification_events.kind` with one that also accepts the thirteen kinds of two-step notice. No row changes.
- It takes an exclusive lock on `notification_events` and reads it once (30 days of events at most). Notifications recorded or fetched meanwhile wait: milliseconds. The lock waits at most five seconds (`lock_timeout`); not had in time, the migration fails with nothing applied. Run it again.

What changes for the worker:

- It now reads `TWO_STEP_KEY`, `TWO_STEP_PREVIOUS_KEY` and their `_FILE` forms, and `OPAQUE_SERVER_SETUP`. Give it the same values as the web service. `compose.yaml` does; on a platform where the worker is its own service, add them there.
- A worker without them does no harm. It has only the keys it was given, moves nothing until every running web process seals under its current key, and leaves every row it cannot open as it is.
- Each web process writes one row to the new table `two_step_key_readers` at its readiness checks: the ids of the keys it has, never a key. The worker deletes rows not seen for an hour.
- Do not rotate the two-step key in the same rollout as this release. Web containers of the previous release do not say which keys they have, so the worker cannot wait for them.

Containers of the previous release beside the new ones:

- A previous web container cannot serve an event of a new kind: its reply fails its own check. A device that asks it for one gets 500, and shows "New activity in HushOS" for that push. A device whose list reaches one gets 500 for that request and is not offered that page of its list again. The email carries the notice either way.
- A previous web container still on the old two-step key cannot open a secret the new worker has already moved to the new one. It answers that sign-in 503 (`step-unavailable`), counts nothing, and the person's next try reaches a new container. The worker moves nothing in the first 30 minutes of a new key, so finish the rollout within them.

To roll back to the previous release:

- Delete the events it cannot serve first. They stay for 30 days otherwise, and a device whose list reaches one gets 500 and loses that page of its list (up to 100 events):

    ```sql
    delete from notification_events where kind in ('two-step-on', 'two-step-off', 'two-step-app-added', 'two-step-app-removed', 'backup-codes-made', 'backup-code-used', 'phrase-used', 'phrase-replaced', 'password-reset', 'account-key-rotated', 'step-failed', 'change-step-failed', 'totp-frozen');
    ```

- The schema can stay: the previous release writes none of the new kinds, the wider check refuses nothing it writes, and it never looks at `two_step_key_readers`. This release's worker exits without the migration, and the previous worker does not look for it.
- Keep `TWO_STEP_KEY` and `TWO_STEP_PREVIOUS_KEY` as they are. Secrets the worker moved to the current key stay readable, since the previous release reads under the same keys. It does not read the `_FILE` forms: put the keys in the variables before rolling back, or it seals under the derived key and cannot open what is under yours.

#### Who is told when a family's stand-in takes over (`20261229201652_takeover_notices`)

- Adds the table `group_takeover_notices`, the column `group_takeovers.reminded`, and eight kinds to the check on `notification_events.kind`. No row changes. Nobody can name a stand-in yet, so nothing is sent.
- `notification_events` and `group_takeovers` are locked, reads included, and writes of `users` and `groups` wait, until the migration commits: milliseconds, in which it reads the notifications once (30 days of them at most). An autovacuum of one of them is ended for it. It takes the locks together or not at all and tries again for 30 seconds. Not had in time, the migration fails with nothing applied. Run it again.
- The worker has a new job, `groups.takeover-notices`, once a minute while `GROUPS_ENABLED=true`. It sends pushes too: give it `APP_ORIGIN`, `NOTIFICATIONS_ENABLED` and `PUSH_RELAY_URL` as the web service has them. `compose.yaml` does. Without them it starts and runs all the same.
- Containers of the previous release can run beside the new ones, and rolling back can leave the schema.

#### A family's links for adding files go on without their maker (`20261229102310_add_links_family`)

- With `DRIVE_ADD_LINKS_ENABLED=true`, such a link can't be made in a family's folder for now: the server asks for something no app sends yet, and says "Update HushOS to make this link." In My files nothing changes. The setting stays off unless you turn it on; leave it unset.
- Ends the live links for adding files in families' folders, once, since nobody but whoever made one could open what it brings. There is none unless the setting was on. What was sent and waits stays, and whoever made the link takes it in as before. In My files the links stay as they are. Have the setting off while containers of the previous release still run: a link one of them makes in a family's folder in between isn't provided for.
- From then on, when somebody leaves a family, their links for adding files stay, and so does what was sent through them. When they are removed, their links take nothing more until a manager has decided. Until now both went with them.
- Adds five columns to `drive_sent_files` and five to `drive_add_links`, and lets `drive_add_links.maker_user_id` be empty: a trigger clears the maker's record as the account goes. `title_by`, who sealed the link's title, is filled for live links; the others are empty for every row. The foreign key to `users` and the checks of both tables are replaced.
- It locks `users`, `drive_add_links` and `drive_sent_files` together, reads included, until it commits: milliseconds, with a row for each such link and each file on its way in to go through. It tries for them for 30 seconds. Where something still reads or writes `users`, requests that need that table wait behind each try, up to five seconds. An autovacuum of one of them is ended and starts again later. Not had by then, it fails with nothing applied. Run it again.
- Rolling back: the schema can stay. The previous release can't list the links of a folder where the maker of one has deleted their account, and answers with an error there. There is none unless the setting was on.

#### Keeping more earlier versions (`20261229101652_keep_versions`)

- Adds nine columns and five indexes to `file_versions`, a trigger that refuses to have a kept version deleted without a reason, and the table `drive_version_settings`. Nothing uses them until you turn on [`DRIVE_KEEP_VERSIONS_ENABLED`](#keeping-more-earlier-versions), which is off.
- No row is rewritten. `file_versions` is locked, reads included, and writes of `workspaces` and `groups` wait, until the migration commits: under a second with 1.3 million versions. It takes the three locks together or not at all and tries again for 30 seconds. Not had in time, the migration fails with nothing applied. Run it again.
- Containers of the previous release can run beside the new ones, and rolling back can leave the schema.

#### Earlier versions make room (`20261229120624_versions_space`)

- Adds the table `drive_room`, four columns to `workspace_storage`, one to `drive_object_deletions`, and a trigger on `drive_nodes` that counts what a drive's files take without their earlier versions. Two more reasons are added to the trigger on `file_versions`.
- Only the `workspace_storage` rows of people who left a family are rewritten. `workspace_storage` and `drive_object_deletions` are locked, reads included, and writes of `workspaces` and `drive_nodes` wait, until the migration commits. An autovacuum of one of them is ended for it. It takes the locks together or not at all and tries again for 30 seconds. Not had in time, the migration fails with nothing applied. Run it again.
- The worker then counts each drive once, in the background. Until you turn on [`DRIVE_KEEP_VERSIONS_ENABLED`](#keeping-more-earlier-versions) nothing goes by it.
- Containers of the previous release can run beside the new ones, and rolling back can leave the schema.

#### Choosing how long versions are kept (`20261229183316_versions_setting`)

- Adds the table `drive_rounds`, where the worker notes which drive a clean-up got to, and drops the foreign key from `drive_version_settings` to `groups`. The worker deletes a family's row there when it deletes the family for good.
- Rewrites the `workspace_storage` rows of people who left a family through a container of the previous release while [the last migration](#earlier-versions-make-room-20261229120624_versions_space) was rolled out, if there are any.
- `groups` and `drive_version_settings` are locked, reads included, and writes of `workspace_storage` wait, until the migration commits: milliseconds. It takes the three locks together or not at all and tries again for 30 seconds. Where something still reads or writes `groups`, requests that need that table wait behind each try, up to five seconds. Not had in time, the migration fails with nothing applied. Run it again.
- Containers of the previous release can run beside the new ones, and rolling back can leave the schema.

#### Damaged stored files (`20261230175243_damaged_objects`)

- Adds the columns `damaged_at` and `copy_fits` to `drive_objects`, with an index over the rows that have the first, and `content_suite` to `drive_object_deletions`. See [Damaged objects](#damaged-objects). They are for files in the new form only, so they stay empty for now.
- No row is rewritten. Both tables are locked together, reads included, while `drive_objects` is read once for the index. The migration tries for the locks for 30 seconds without making requests wait behind it. An autovacuum of either is ended and starts again later. Not had by then, it fails with nothing applied. Run it again.
- Containers of the previous release can run beside the new ones, and rolling back can leave the schema.

#### A file sent through a link says what form it is in (`20261230160605_sent_file_box`)

- Lets the sealed details of a file on its way in come with the end of its upload: `key_envelope` and `body` of `drive_sent_files` may be empty while a file is still being sent, and are emptied for those. The table is locked, reads included, for milliseconds. Nothing reads or writes it unless `DRIVE_ADD_LINKS_ENABLED=true`.
- With that setting on, files sent before this and still waiting can't be opened after it: take them in first. One that is left shows in the folder as damaged, takes up its space, and can only be deleted. Pages for adding files that are open need a reload, and a file under way starts over. No release had the setting.
- Rolling back can leave the schema, with `DRIVE_ADD_LINKS_ENABLED` unset: the previous release and this one can't open each other's sent files.

#### Uploads in the new form of stored files (`20261230151224_upload_hashes`)

- Adds the table `drive_upload_hashes` and the columns `part_check` and `hashed_parts` to `drive_uploads`, for uploads in the form that [the migration before it](#room-for-a-new-form-of-stored-files-20261230034905_content_suite_4) made room for. The server doesn't take them yet, so all of it stays empty.
- No row is rewritten. `drive_uploads` alone is locked, reads included, while it is read once: 0.1 s with a million uploads, measured on a laptop. The migration waits at most five seconds for the lock (`lock_timeout`), and requests that need the table wait behind it. Not had by then, it fails with nothing applied. Run it again.
- Containers of the previous release can run beside the new ones, and rolling back can leave the schema.

#### Room for a new form of stored files (`20261230034905_content_suite_4`)

- Lets the database hold files in a form whose writer signs the stored bytes as well. It adds the table `drive_object_hashes` and a column `content_root` to `drive_objects`, `drive_origin_drops` and `drive_report_items`. No app writes that form yet and the server takes no upload of it, so all of it stays empty.
- No row is rewritten. `drive_objects`, `file_versions`, `drive_origin_drops` and `drive_report_items` are locked together, reads included, until the migration commits: 0.3 s with a million stored files and a million versions, measured on a laptop. It tries for the locks for 30 seconds. Where something still reads or writes `drive_objects`, requests that need that table wait behind each try, up to five seconds. An autovacuum of one of the four is ended and starts again later. Not had by then, it fails with nothing applied. Run it again.
- Containers of the previous release can run beside the new ones, and rolling back can leave the schema.

#### The email before older versions go (`20261230005249_versions_notices`)

- Adds the table `drive_version_notices`, who is owed an email about a plan that ended, the column `told_at` to `drive_version_settings`, and `gave_until` to `group_storage`: until when a family's plan is known to have given storage. It is empty until billing writes the family's storage next. No row is rewritten.
- Both are locked together, reads included, for milliseconds. The migration tries for that for 30 seconds, and requests that need `group_storage` wait behind each try, up to five seconds. Not had by then, it fails with nothing applied. Run it again.
- Containers of the previous release can run beside the new ones, and rolling back can leave the schema. That release knows of no email, so with `DRIVE_KEEP_VERSIONS_ENABLED` on it deletes older versions 30 days after a plan ended, told or not.

#### Links for adding files end once (`20261229040710_add_links_pin`)

- Ends every live link that lets people add files, since the addresses made from here on hold more. There is none unless `DRIVE_ADD_LINKS_ENABLED=true`. What was sent and waits stays, and whoever made the link takes it in as before. Make a new link in its place.
- It locks `drive_add_links` for milliseconds, and waits at most five seconds for the lock (`lock_timeout`). Not had in time, it fails with nothing applied. Run it again.
- Rolling back can leave the links ended, but the previous release can't make new ones: the table takes only the longer form. Leave `DRIVE_ADD_LINKS_ENABLED` unset there.

#### Who wrote a family's files, after their account is deleted (`20261228230500_former_writers`)

- Files, versions and names in a family's folder keep the id of the account that wrote them when that account is deleted. In every other drive the deletion empties it, now also in `file_versions.written_by`, which had kept it.
- Drops two foreign keys to `users` (`drive_nodes.metadata_signer`, `file_versions.signer`). Three triggers do their work: `drive_writer_left` on `users`, `drive_nodes_writer` and `file_versions_writer`. Two more keep public keys: `drive_writer_keys` on `users` and `drive_former_sealers_signed`. If you load rows with triggers off (`session_replication_role = replica`), nothing checks these columns.
- Empties `written_by` where it names an account already gone, outside families' folders, and adds an index on that column. `users`, `drive_nodes`, `file_versions` and `drive_former_sealers` are locked together, reads included, until it commits: 0.6 to 0.9 s with a million items and a million versions, and up to 2.5 s where 50,000 versions had a writer to forget, measured on a busy laptop. It tries for them for 30 seconds. Where something still reads or writes `users`, requests that need that table wait behind each try, up to five seconds; for the other three none waits until they are locked. An autovacuum of one of them is ended and starts again later. Not had by then, it fails with nothing applied. Run it again. Applied in one go with earlier migrations that lock tables as well, it may fail like that where a request came between: a server that is stopped meanwhile can't cause it.
- The public keys of a deleted account that had ever replaced them stay in `drive_former_sealers`, without a name or an address, for what it signed with the ones before. The job `drive.clean-halves` lets them go on a Sunday, once nothing needs them.
- Containers of the previous release can run beside the new ones. The database itself forgets or keeps who wrote what, and keeps those keys, of an account deleted through one as well. The previous release's weekly job would let keys go that are still needed: the database leaves them (the trigger `drive_former_sealers_signed`), and the job goes on.
- Rolling back can leave the schema, and should: without its triggers those keys would be deleted, and they can't be had again. The previous release reads an id without an account as somebody it can't name. While it runs, no kept keys are let go.

#### Family links from before this version (`20261228230100_link_choices`)

- Marks every live link in a family’s folder. If such a link is ever turned into one that lets people edit, it needs a new address first. It goes on showing what it shows, and nothing marks it on any screen. Links in people’s own files aren’t marked. A link made by a container of the previous release after this ran isn’t either: finish the rollout before setting `DRIVE_EDIT_LINKS_ENABLED=true`.
- It locks `drive_links` until the marks are written, and waits at most five seconds for the lock (`lock_timeout`). Not had in time, it fails with nothing applied. Run it again.
- Rolling back can leave the marks: the previous release doesn’t read them.

#### Links that let people edit, not offered yet (`20261228230000_edit_links`)

- Adds columns to `drive_links`, empty for every link there is, and the table `drive_link_generations`. Nothing writes to either unless `DRIVE_EDIT_LINKS_ENABLED=true`. Leave it unset: such a link’s visitors can’t save anything yet.
- It locks `drive_links` while it reads the table once for a new index, and holds off writes to `workspaces` and `users`, until the migration commits. It takes the three locks together and tries for about 30 seconds. Not had in time, it fails with nothing applied. Run it again.
- The worker has a new job, `drive.end-edit-links`, once a minute. It clears up such links once their end date has passed. The web server refuses them from that moment, whether or not the worker runs.
- Rolling back can leave the columns, the table and the trigger’s new function while the switch was never on: the previous release reads none of them.

#### Room for a new form of signatures (`20261228164421_statements_v2`)

- Lets the columns that hold signatures of files and folders take a longer form as well, and adds two tables for its second half, `drive_signature_batches` and `drive_signature_halves`. No account writes that form yet, so both stay empty.
- No row is rewritten. `drive_nodes`, `file_versions`, `drive_uploads` and four smaller tables are locked, reads included, from when the migration reaches them until it commits. With a million items and a million versions that took 0.4 s in memory, and 4.5 s right after they were written, measured on a busy laptop. It waits at most five seconds for each lock (`lock_timeout`). Not had in time, the migration fails with nothing applied. Run it again.
- Containers of the previous release can run beside the new ones, and rolling back can leave the schema.
- A new job, `drive.clean-halves`, runs on Sundays and deletes from the two tables what no file or folder names any more.

#### A family’s shares and a deleted account (`20261228102405_former_sealers`)

- A share or link of a family's folder stays when whoever made it, or whose device sealed it last, deletes their account. Before, it went with the account. The table `drive_former_sealers` keeps the public keys such a share opens with, without a name or an address, until the family ends the share or gives the folder new keys.
- Adds that table and the column `former_sealer_id` to `drive_shares`, and lets `granter_user_id` be empty in `drive_shares` and `drive_links`. No row is rewritten. Both tables are locked, reads included, and writes of `users` wait, from when the migration reaches them until it commits: 0.4 s with a million shares and a million links, measured on a laptop. It waits at most five seconds for each lock (`lock_timeout`). Not had in time, the migration fails with nothing applied. Run it again.
- Containers of the previous release can run beside the new ones. A share whose sealer deletes their account through one isn't listed for its recipient until the folder's next key change.
- Only with families on: a container of the previous release that narrows a family's sharing setting, or turns it off, leaves what somebody without an account had shared. It ends with the family's next member list stored by a new container, and somebody who manages the family can end it by hand at any time. So roll quickly.
- Rolling back can leave the schema. The previous release lists no share without a granter, and the point above holds for as long as it runs: take back this release only with sharing settings left as they are.

#### The second copy goes on, and deletions reach it (`20261228063226_copy_marks`)

- **Nothing can list, open, save or delete a file while the migration runs.** It takes both object tables, adds five columns without rewriting a row, removes outbox rows whose id a file uses again, and builds three indexes. That took 0.8 to 1.7 seconds with a million objects and a million outbox rows on a busy laptop.
- When it can't have a table within seconds it fails and changes nothing. Start the deployment again.
- **Check the worker's key at a store that keeps versions** (Backblaze B2, AWS with versioning) before you upgrade: it now deletes for good, and says so when it may not. The rights are under [Buckets that keep versions](#buckets-that-keep-versions). If you count on the store's own versions to undo a deletion, that no longer works: configure a replica.
- With a replica, deletions that earlier versions closed without asking it are opened again once. The admin page may count more **Deletions queued** for a few hours.
- Containers of the previous release can run beside the new ones, and you can go back to it.

#### Uploads of a deleted account (`20261224051329_upload_begun_by_index`)

- Adds an index to `drive_uploads`. Writes of that table wait while it is made, which reads the table once. It waits at most five seconds for its lock (`lock_timeout`). Not had in time, the migration fails with nothing applied. Run it again.
- From this release on, deleting an account also takes its id off `drive_uploads` (`begun_by`, `edited_by`) for what it sent into other people's drives. What it sent into a family stays there.
- Rolling back can leave the index.

#### Who began an upload (`20261224044749_upload_begun_by`)

- Adds the column `begun_by` to `drive_uploads`: the account that began an upload in a batch, as the phones' photo backup will. It is empty for every upload there is and for every single one. No row is read or rewritten. It waits at most five seconds for its lock (`lock_timeout`). Not had in time, the migration fails with nothing applied. Run it again.
- A container of the previous release neither reads nor fills it. Rolling back can leave the column.

#### Earlier versions in a key change (`20261223074450_past_keys`)

- Adds `drive_history_keys` and `drive_replaced_history`, three columns to `file_versions`, and three triggers on `file_versions` and `drive_nodes`. No row is read or rewritten.
- Writes of `workspaces` and `drive_nodes`, and every use of `file_versions`, wait until drizzle's single transaction commits: milliseconds.
- Containers of the previous release can run beside the new ones. Turn on `DRIVE_PAST_KEYS_ENABLED` only once none is left, and read [Earlier versions in a key change](#earlier-versions-in-a-key-change) first: after that, go forward, not back.

#### A private note on a link (`20261223032212_link_note`)

- Adds the column `note_envelope` to `drive_links`, empty for every link there is, and clears it with the rest when a link ends. No row is read or rewritten. It waits at most five seconds for its lock (`lock_timeout`). Not had in time, the migration fails with nothing applied. Run it again.
- No app writes a note yet. A container of the previous release neither shows a note nor changes one.
- Rolling back can leave the column.

#### Ended shares and links (`20261223024606_ended_grants`)

- **Take a backup first.** The migration clears the shares and links that ended before it for good: sealed keys, salts, password marks, dates, use counts and signed records. Only their ids, who and when they ended stay. What is cleared is still in backups from before, and in the database's files until Postgres vacuums the two tables, which it does by itself.
- One that ends from now on is cleared as it ends. It keeps its ids, who, when it was made and when it ended. Triggers on `drive_shares` and `drive_links` do it, so it holds for containers of the previous release too, which run beside the new ones unchanged.
- Both tables are locked, reads included, from when the migration reaches them until it commits. Each is read once for its checks, and its ended rows are written: 2.5 s for `drive_shares` and 0.3 s for `drive_links` with 20,000 ended ones and 5,000 live ones each, measured on a busy laptop. It waits at most five seconds for each lock (`lock_timeout`). Not had in time, the migration fails with nothing applied. Run it again.
- The previous release runs on the migrated database, so rolling back needs no script.

#### Reports of a link's page (`20261223002032_report_pages`)

- Adds the column `page_title` to `drive_reports`, empty for every report there is, lets `node_id`, `node_kind` and `key_epoch` be empty, and adds a check that a report is of an item or of a page. No report of a page can be filed unless `DRIVE_ADD_LINKS_ENABLED=true`. Leave it unset: no app offers this yet.
- Reports filed or read meanwhile wait while the check reads the table once: milliseconds. The lock is waited for at most five seconds (`lock_timeout`). Not had in time, the migration fails with nothing applied. Run it again.
- Rolling back can leave all of it while the switch was never on.

#### Reports of what came through a link (`20261222232724_report_links`)

- Adds three columns to `drive_report_items`, and an index. Items reported before say nothing in them: no link that adds files was offered yet.
- An operator now removes the items they pick, or the whole of what was reported once they were told how many items people put there would go with it ([Triage](#triage)). A review page open since before the upgrade can't remove anything until it is loaded again.
- Reports filed or read meanwhile wait while the index is made: milliseconds, up to seconds with many reports. Each lock is waited for at most five seconds (`lock_timeout`). Not had in time, the migration fails with nothing applied. Run it again.
- Rolling back can leave the columns.

#### Notices about links that aren't offered yet (`20261222230828_link_notices`)

- Adds three columns to `drive_add_links`, empty, with an index, and lets `notification_events.kind` be `link-files`, `link-quarter`, `link-half` or `link-full`. No such event is made unless `DRIVE_ADD_LINKS_ENABLED=true`. Leave it unset: no app offers this yet.
- Notifications recorded or fetched meanwhile wait while the check on `notification_events` reads it once (30 days of events at most): milliseconds. Each lock is waited for at most five seconds (`lock_timeout`). Not had in time, the migration fails with nothing applied. Run it again.
- Rolling back can leave all of it while the switch was never on.

#### What a link brought, undone (`20261222221158_others_seq`)

- Adds the columns `created_link` and `others_seq` to `drive_nodes`, empty for every item there is, two functions, and triggers on `drive_nodes`, `drive_shares` and `drive_links`. Nothing writes to the columns unless `DRIVE_ADD_LINKS_ENABLED=true`. Leave it unset: no app offers this yet.
- No row is read or rewritten. It waits at most five seconds for its locks (`lock_timeout`). Not had in time, the migration fails with nothing applied. Run it again.
- Rolling back can leave the columns and the triggers: they do nothing to an item no link brought.

#### Which link a file came through (`20261222203957_taken_in`)

- Adds the column `writer_link` to `file_versions`, empty for every version there is, with an index of those that have one, and an index on `drive_add_links`. Nothing writes to the column unless `DRIVE_ADD_LINKS_ENABLED=true`. Leave it unset: no app takes in what is sent yet.
- **Nothing can list, open or save a file until the run commits**, the whole build of the index included. Drizzle applies all pending migrations in one transaction, where an index can't be built while the table is in use. That reads `file_versions` once and rewrites nothing. A million versions (a table of 313 MB, in memory) took 0.17 seconds at most, in five runs on an Apple laptop. A table that isn't in memory takes as long as your disk needs to read it: `SELECT pg_size_pretty(pg_table_size('file_versions'));` says how much that is.
- It waits at most five seconds for its locks (`lock_timeout`). Not had in time, the migration fails with nothing applied. Run it again.
- Rolling back can leave the column: the previous release doesn't read it.

#### Files sent through links that aren't offered yet (`20261222194603_sent_files`)

- Adds the table `drive_sent_files`, a count of them on `drive_add_links`, and two triggers' functions. Nothing writes to the table unless `DRIVE_ADD_LINKS_ENABLED=true`. Leave it unset: what is sent can't be taken in yet.
- The new table's foreign keys hold off writes to `workspaces`, `drive_objects` and `drive_add_links` until the migration commits: milliseconds, since the table is empty. Each waits at most five seconds (`lock_timeout`). Not had in time, the migration fails with nothing applied. Run it again.
- The worker's `drive.end-add-links`, once a minute, now also lets go of uploads through such links that ran out.
- Rolling back can leave the table while the switch was never on: the previous release doesn't read it.

#### A table for links that aren't offered yet (`20261222191505_add_links`)

- Adds the table `drive_add_links`, with a trigger that empties a row as it ends. Nothing writes to it: the routes that would are not served unless `DRIVE_ADD_LINKS_ENABLED=true`. Leave it unset. What such a link brings in can't be received yet.
- The new table's foreign keys hold off writes to `workspaces`, `drive_nodes` and `users` until the migration commits: milliseconds, since the table is empty. Each waits at most five seconds (`lock_timeout`). Not had in time, the migration fails with nothing applied. Run it again.
- The worker is what empties such a link once its end date has passed: it looks once a minute (`drive.end-add-links`). The web server only refuses it, so while the worker is down the row keeps what it held.
- Rolling back can leave the table: the previous release never reads it.

#### Stored account keys sealed (`20261222053518_account_key_seal`)

- Replaces the check on `account_keys` so that a row may hold a sealed key, and adds a nullable `seal_key_id` to `opaque_login_attempts`, `account_recovery_attempts` and `account_enrollments`. No row changes. It takes an exclusive lock on all four (`account_enrollments`, `account_recovery_attempts`, `opaque_login_attempts`, `account_keys`) while it reads `account_keys`, one small row an account, and waits at most five seconds for each (`lock_timeout`). Not had in time, it fails with nothing applied. Run it again.
- The web service then seals each account's stored key at its next password sign-in or password change, once the process has been up for 30 minutes. Finish the rollout within them. An account nobody signs in to keeps its key as it was.
- If you moved the setup from the database to the environment, delete the row it was in, or the seal adds nothing: [The OPAQUE server setup](#the-opaque-server-setup).
- Backups and WAL from before a key was sealed hold it unsealed until they expire.
- To roll back within those 30 minutes, nothing needs doing. After keys were sealed, the previous release answers a sign-in to a sealed account with 503 until you upgrade again. No key is lost, and a session already open keeps working. The check can stay. A password changed or reset on the previous release is stored plain, and that account can't sign in there either until its row says so:

    ```sql
    update account_keys set envelope_version = 1 where envelope_version = 2 and octet_length(encrypted_key) = 48;
    ```

#### What a link allows (`20261222021246_link_roles`)

- Adds `role` to `drive_links`, `viewer` for every row there is, and a check that it is `viewer` or `editor`. Nothing is rewritten; the `ALTER`s hold an exclusive lock on the table while the check reads it once. It waits at most five seconds for the lock (`lock_timeout`). Run it again if it fails.
- Every link stays a view link: no route makes another kind. The previous release never reads the column, and its links are view links by the default. Rolling back can leave it.

#### Items that don't open in a key change (`20261222002305_frozen_items`)

- Adds false-by-default columns: `drive_nodes.metadata_unopened`, `file_versions.unopened`, `drive_kept_keys.frozen` and `held`, `drive_kept_names.unopened` and `held`, and `drive_rotations.frozen`. It builds no index. The defaults are constants, so nothing is rewritten; each `ALTER` takes its table for a moment, and waits at most five seconds for it.
- A key change no longer stays open for good on one item that doesn't open: the owner's device carries a name or a version that opens under no key as it is, and freezes an item whose own key opens under none (docs/drive-design.md, "Items that don't open in a key change"). A frozen item and what is in it take no new folder, upload, name, share or move until it has new keys: 409 `frozen`.
- A personal drive's key changes take targets above 10,000 from now on, so a folder made while one runs can't be above it.
- Adds nullable `drive_nodes.prev_metadata_*` columns, with no default. During a key change only, a batch by a family member who doesn't manage the family keeps the name record it replaces, as the previous key envelope is kept. If that batch's key opens for nobody, freezing the item puts both back, so it keeps its name. The finish clears them. Each is saved with the epoch of the key it was sealed under (`prev_metadata_key_epoch`) and counts only beside a previous key of that epoch, so one a container of the previous release leaves behind at its finish is never put back by a later change.
- A trigger clears `metadata_unopened` whenever a name is written over a marked one, so a rename by a container of the previous release doesn't leave a good name marked as never opening.
- Report snapshots keep both marks (`drive_report_items.metadata_unopened`, `version_unopened`), so an operator's view tries no key on a part a key change carried.
- A container of the previous release beside the new ones reads the other new columns as nothing: it walks a frozen item as work again and can't finish that change, takes writes into a frozen folder (and, in a personal drive, under a folder a key change is walking), and confirms a frozen item's repair, which ends the freeze with no new keys. A freeze it makes puts back the key envelope only. Keep the overlap to the minutes of a rolling deploy.
- To roll back, the columns can stay. Frozen items are then work again for every key change, as before this release.

#### Accounts that invited someone (`20261221225431_referrals_outlive_inviter`)

- Before this release, an account whose invite link anyone had signed up through could not be deleted: the server answered 503, and with billing on it had already stopped the person's plan at Polar. They can delete it now. The plan is stopped only once the deletion has been tried and undone in the database.
- Loosens the check on `referrals`, and lets its `code` be null. The lock on `referrals` (sign-ups through a link, the Invite friends page, paid orders) lasts until the run commits: the check reads the table once, about 90 ms for a million rows. It waits at most five seconds for the lock (`lock_timeout`) and fails rather than queue requests behind it. Run it again.
- A container of the previous release beside the new ones deletes such an account too, but leaves its invite code on its friends' rows and on what their sign-ups kept of the link. Once none is left, run this whole, in this order: the first two find the codes by the third's rows.

    ```sql
    begin;
    update account_enrollments set intent = intent - 'referral'
    where lower(intent->>'referral') in (
        select code from referrals where kind = 'user' and referrer_user_id is null
    );
    update account_intents set referral_code = null
    where lower(referral_code) in (
        select code from referrals where kind = 'user' and referrer_user_id is null
    );
    update referrals set code = null
    where kind = 'user' and referrer_user_id is null and code is not null;
    commit;
    ```

- To roll back, the schema can stay: the previous release writes nothing the new check refuses.

#### Envelopes kept after a move or a rename (`20261220074555_kept_envelopes`)

- Adds three empty tables: `drive_kept_keys`, `drive_kept_steps` and `drive_kept_names`. They hold what a move, a restore or a rename replaced, until the owner's device has checked the item (docs/drive-design.md, "Envelopes kept after a move or a rename"). Nothing existing is rewritten. Their foreign keys lock `drive_nodes` and `workspaces` against writes until the run commits: milliseconds. It waits at most five seconds for each lock (`lock_timeout`), and fails rather than queue requests behind it. Run it again.
- A kept key is under half a kilobyte on disk with its indexes (10,000 items moved: 3 MB); a kept name adds its own size. An owner who only uses apps from before this release gets one for each move, and one for an item's first rename. They go once the owner's device confirms the item, with a key change that re-keys it, or when it is deleted forever.
- A container of the previous release beside the new ones keeps nothing: a key its move overwrites is lost as before. A key change it finishes leaves the kept keys of what it re-keyed, which no device can put back; confirming the item clears them. Roll quickly.
- To roll back, the tables and their rows can stay: the previous release never reads them, and after upgrading again they still hold what was replaced before it.

#### Family items due for new keys (`20261201204048_family_rekeys_due`)

- Adds the table `family_rekeys_due` (a folder, an item, since when): an item whose family share or link ended and that still needs new keys. Nothing existing is rewritten. The previous release never reads it; rolling back leaves the rows, and their items keep their keys until a key change reaches them.

#### Records beside family shares (`20261201180508_family_share_records`)

- Adds four nullable columns with no default to `drive_shares` and to `drive_links` (`shared_by`, a foreign key to `users` that becomes null when that account goes, `record`, `record_signature`, `record_ml_dsa_key`) and a check that the last three are set together. Nothing is rewritten; the `ALTER`s take a brief exclusive lock on both tables.
- The previous release never reads the columns. Shares and links made in family folders on this release carry records; a container of the previous release beside it still refuses every share in a family folder, and a walk it runs ends every one (its old rule). Roll quickly, or keep sharing Off until every container is on this release.
- To roll back, the columns can stay. Family shares made meanwhile are then ended by the next key change of their folder.

#### One version per editing session (`20261201055842_upload_edit_sessions`)

- Adds three nullable columns with no default to `drive_uploads` (`edit_session_id`, `edited_by`, `amends_version_id`) a check added `NOT VALID` (the session's two set together; an amend names a non-null version the upload expected), and a partial index on `version_id`. Nothing is rewritten, but the index is built with one scan of `drive_uploads`, and the `ALTER`s hold an exclusive lock on the table (every upload's begin, completion and state read) until drizzle's transaction commits, the scan included (see below). A later release validates the check.
- A later save from the same editing session replaces that session's own version: completion takes the replaced version out of the file's history and sends its object to the deletion outbox in the same transaction, and gives its bytes back at once. The deletion job removes the object from the store on its usual schedule (held reports and the replica's undo window apply as for any deletion). The version from before the session stays as the earlier version.
- A begin refused `stale` for an existing file now names the version current there (`data.currentVersionId`), and says `data.amendRefused` when only the amend was refused.
- Containers of the previous release beside the new ones drop the two new fields from a request (unknown fields are stripped) and never read the columns: an editor's save that one of them begins is a new version, as before, and one it completes after a new container began it is published as a plain new version too. A plain new version keeps the version it displaces as the earlier one and purges the version before that, for good: for a later save of an editing session, the session's last save stays and the version from before the session (the person's recovery point) is lost. Roll quickly.
- One thing the previous release cannot do with an upload this one began: attach a conflicted amend as a new file. Its attach clears `expected_version_id` and leaves `amends_version_id`, which the new check refuses (a `NOT VALID` check still applies to every row written), so that attach fails and the upload stays conflicted until it expires. While both releases run, this only delays that one save's copy.
- This release's worker exits without the migration. To roll back, the columns, the index and the check can stay: the previous release never reads them. First, on this release, let go of the amends still waiting, so no attach on the previous release meets the check:

    ```sql
    update drive_uploads set amends_version_id = null
    where amends_version_id is not null and status in ('open', 'completing', 'conflicted');
    ```

    Such an upload, completed or attached afterwards, is published as a plain new version, which is what the previous release does with every save: it keeps the version it displaces (the session's last save) as the earlier one and purges, for good, the one before that, the version from before the session. To keep those, let the waiting amends finish on this release before rolling back (`select count(*) from drive_uploads where amends_version_id is not null and status in ('open', 'completing', 'conflicted')` is 0), and run the update only for what is left. The index (`drive_uploads_edit_version_idx`, partial: only rows with an editing session) is built when the migration runs, inside its transaction: the `ADD COLUMN`s' exclusive lock is held through one scan of `drive_uploads`, so uploads' begins, completions and state reads wait for that scan. Plan the migration for a quiet moment on a server with many upload rows.

#### Editor saves held to their folder (`20261118201135_upload_expected_parent`)

- Adds one nullable column with no default, `drive_uploads.expected_parent_id`, so nothing is rewritten or scanned. The `ALTER` holds an exclusive lock on `drive_uploads` (every upload's begin and completion) until drizzle's transaction commits: milliseconds.
- A new version saved from the text editor or a file tool names the folder it checked. Begin and completion refuse it once the file has moved out of that folder, and nothing is published.
- Containers of the previous release beside the new ones drop the field from a request (unknown fields are stripped) and never read the column. An upload one of them begins or completes is published without that check, as before. Roll quickly.
- This release's worker exits without the migration. To roll back, the column can stay: the previous release never reads or writes it.

#### Approve on another device release (`20261114020537_two_step_device`)

This release adds approving on another device as a second step ([Two-step sign-in](#two-step-sign-in)). Nothing changes for an account until it turns the method on. No new setting is needed.

What the migration does:

- Lets `two_step_factors.kind` be `device`, at most one such row per account. The row has no secret and no name. The session guard (`sessions_two_step_guard`) is untouched: it already counts a confirmed method of any kind, so an account whose only method is another device is covered by it.
- Adds one empty table, `two_step_device_requests`: a request to approve, from the asking device's commitment to its end. It holds no secret. The rough place of the asking device, where the proxy's headers are configured, is in it only while the request is open. The worker deletes its rows two days after they were made.
- Replaces the check on `account_security_events.method` with one that also accepts `device`, and the check on `notification_events.kind` with one that also accepts `two-step-device-added`, `two-step-device-removed` and `approval-request`.

Locks:

- With a split-role setup, the default privileges under [One role per process](#one-role-per-process) cover the new table.
- The replaced checks take an exclusive lock on `two_step_factors`, `account_security_events` and `notification_events` and read each once; the new table's foreign keys lock `users` and `account_devices` against writes. All are held until drizzle's transaction commits: milliseconds. Each waits at most five seconds (`lock_timeout`); not had in time, the migration fails with nothing applied. Run it again.

What runs where:

- **The web service ends requests whose time is up,** at its readiness checks (`/api/ready`), once a minute at most. A request that a sign-in without a known device left unanswered is a failed second step, and counting it can send the account its notice, which is the web service's to send. Something has to ask `/api/ready` for this, as every health check does; without it the count waits until the account's requests are next read.
- **Pushes.** A request pings the account's devices through the same relay and Web Push as every notice, with an event id and nothing else. With `NOTIFICATIONS_ENABLED=false` nothing is pinged, and a person opens HushOS on the other device themselves: the request is listed in Account, Your devices.
- **The rough place.** The prompt names the device asking, what it asks for and, where you set `TRUSTED_COUNTRY_HEADER` or `TRUSTED_CITY_HEADER` ([Settings the proxy decides](#settings-the-proxy-decides)), roughly where it is. The server looks nothing up; with none of those set the prompt names no place.

Containers of the previous release beside the new ones:

- A previous web container lists no other device at a step and takes none as an answer. Someone whose sign-in reaches it is asked for their other methods, a backup code or the phrase, and their next try may reach a new container.
- It cannot serve a method, a log line or an event of the new kinds: a new client that asks it for an account's methods while one is `device` gets a 500 from it. **Finish the rollout before people turn the method on.**
- It still enforces the step for an account whose only method is another device: the guard refuses a session that did not pass it.

To roll back to the previous release, run the undo script that ships beside the migration, as the role that migrates:

```bash
psql "$MIGRATION_DATABASE_URL" -v ON_ERROR_STOP=1 -f packages/db/drizzle/20261114020537_two_step_device/undo.sql
```

- It is one transaction. It deletes every account's `device` method, every request, the notification events of the three new kinds, and the method named on log lines that name `device` (the lines stay). An account whose default was another device is offered another kind it has first.
- **An account whose only method was another device has no method left afterwards:** its step is off, and its backup codes are deleted with it, as when the last method is removed in the app. So while any such account exists the script stops, changing nothing, until the session says it is meant, as the tables' undo does:

    ```bash
    PGOPTIONS="-c hushos.delete_two_step=yes" psql "$MIGRATION_DATABASE_URL" -v ON_ERROR_STOP=1 -f packages/db/drizzle/20261114020537_two_step_device/undo.sql
    ```

    Tell those people first: after it, their password alone signs them in until they turn a method on again.

- `packages/db/src/two-step.migration.test.ts` runs the migration and the script against a migrated database and checks that the schema is exactly what it was before.
- Run it before the undo scripts of the migrations above it, if those are being taken back too.

#### Passkeys and the default method release (`20261113195154_two_step_passkeys`)

This release adds passkeys and security keys as a second step, and the default method ([Two-step sign-in](#two-step-sign-in)). Nothing changes for an account until it adds a key.

What the migration does:

- Adds one empty table, `two_step_key_registrations`: a key being added, for the five minutes between the options the server hands out and the key's answer. The keys themselves are rows of `two_step_factors`, whose columns for them have been there since `20261112160538_two_step`.
- Adds `two_step_state.default_kind` (nullable, no default, no rewrite), and sets it to `totp` for every account that has a confirmed authenticator app. That was the only method there was, so it is what those accounts are offered first, and adding a passkey later does not move it.
- Replaces the check on `notification_events.kind` with one that also accepts `two-step-key-added`, `two-step-key-removed` and `key-counter`.
- The session guard (`sessions_two_step_guard`) is untouched: it already counts a confirmed method of any kind, so an account whose only method is a key is covered by it.

Locks:

- `ADD COLUMN` and the new check take an exclusive lock on `two_step_state`; replacing the other check takes one on `notification_events` and reads it once; the new table's foreign key locks `users` against writes. All are held until drizzle's transaction commits: milliseconds. Each waits at most five seconds (`lock_timeout`); not had in time, the migration fails with nothing applied. Run it again.

No new setting is needed. The Android app's answers are taken from the origins of the certificates in `ANDROID_APP_CERT_SHA256`; `WEBAUTHN_ANDROID_ORIGINS`, on the web service only, overrides that list when set.

Containers of the previous release beside the new ones:

- A previous web container lists no key at a step and takes none as an answer. Someone whose sign-in reaches it is asked for their app's code, a backup code or the phrase, and their next try may reach a new container.
- It ignores `twoStepMethods`, and its `login/start` does not advertise it. A client whose `login/start` and `login/finish` reach different releases asks again without the field if it is refused.
- It cannot serve a notification event of the three new kinds, as with the kinds of the release before.
- It still enforces the step for an account whose only method is a key: the guard refuses a session that did not pass it.

To roll back to the previous release, run the undo script that ships beside the migration, as the role that migrates:

```bash
psql "$MIGRATION_DATABASE_URL" -v ON_ERROR_STOP=1 -f packages/db/drizzle/20261113195154_two_step_passkeys/undo.sql
```

- It is one transaction. It deletes the notification events of the three new kinds (the previous release cannot serve them), every account's choice of default, and any key being added at that moment, and drops the table and the column.
- **It leaves the keys.** The previous release does not offer them, so an account whose only method is a key signs in there with a backup code or its recovery phrase; the session guard still counts the key, so the password alone never signs it in. Rolled forward again, the keys work as before, and the migration makes the app the default again for accounts that have one.
- `packages/db/src/two-step.migration.test.ts` runs the migration and the script against a migrated database and checks that the schema is exactly what it was before.
- Run it before the undo scripts of the two migrations above it, if those are being taken back too.

#### pg-boss 12.40 release (no application migration)

- This release moves the job queue library, pg-boss, from 12.38 to 12.40. Its own schema, `pgboss`, goes from version 46 to 48 by adding two nullable columns, `schedule.sent_on` and `queue.paused_on`. The worker adds them when it starts.
- A web container never migrates `pgboss`. The first time it queues a job it checks that the version is exactly its own, and keeps that client for the life of the process. Until this release's worker has started, a new web container cannot queue: each attempt fails, and the next one checks again. Billing queues its cut retries, a pooled member's plan ending and a dissolved family's plan ending this way, and a plan ending that fails to queue waits for the daily reconcile. So start this release's worker first, and roll the web containers only once its log says `Worker started`: that line follows the migration. The web's readiness check does not wait for it.
- Containers of the previous release: a previous worker runs against version 48 unchanged. A previous web container that has already queued a job since it started keeps queueing; one that has not refuses until `pgboss` is back at 46.

To roll back to the previous release, stop every container of this release, web and worker: the worker would migrate again, and a web container that has queued since it started keeps using the columns the script drops. Then run this as the worker's role, which owns `pgboss`:

```bash
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 <<'SQL'
BEGIN;
DO $$ BEGIN
    IF (SELECT version::int FROM pgboss.version) IS DISTINCT FROM 48 THEN
        RAISE EXCEPTION 'pgboss is not at version 48: nothing to roll back';
    END IF;
END $$;
ALTER TABLE pgboss.queue DROP COLUMN paused_on;
ALTER TABLE pgboss.schedule DROP COLUMN sent_on;
UPDATE pgboss.version SET version = '46';
COMMIT;
SQL
```

- It is one transaction, and it refuses to run unless `pgboss` records version 48. Jobs, queues and schedules stay; only the two columns go.
- Then start the previous release's containers. Rolled forward again, this release's worker adds the columns back.

#### Affiliates' payouts release (`20261230032939_affiliate_payouts`)

- Adds columns to `affiliates` (`provider_discount_works`, with a constant default, `provider_discount_refused`, `account_deleted_at`) and `affiliate_earnings` (`payout_id`), an index on the last, a list of whose the order was to `affiliate_withdrawn_orders` (`affiliate_ids`, empty by default), and `paid` among the kinds `affiliate_changes` takes. Nothing is rewritten.
- It takes `affiliates`, `affiliate_changes`, `affiliate_earnings` and `affiliate_withdrawn_orders` whole, together or not at all, trying for up to 30 seconds. They are held until drizzle's transaction commits: milliseconds. An order paid meanwhile waits, or is delivered again by Polar.
- The worker of this release ends the codes of paused affiliates at Polar on its first run. See [Codes of paused affiliates](#codes-of-paused-affiliates).
- With a split-role setup, the default privileges cover it: no new table.
- Containers of the previous release beside the new ones go on recording orders. A pause made through one of them reaches Polar with the new worker's next run. **Mark paid** in one of them marks everything unpaid at once, waiting commission included, so don't use it during the rollout.

#### Affiliates' customers release (`20261230073315_affiliate_customers`)

- Creates `affiliate_customers` (which orders used whose code) and adds a column to `affiliate_earnings` (`seller_id`, empty on what is there). Nothing is rewritten. The new table is filled once from the commissions there are, but for customers who are or were in a family: they are known from their next order with a code.
- It takes `affiliates` and `affiliate_earnings` whole, and `users` against writes, together or not at all, trying for up to 30 seconds. They are held until drizzle's transaction commits: milliseconds. A sign-up or an order meanwhile waits, or the order is delivered again by Polar.
- From then on, an order without a discount earns for the affiliate whose code its customer used last, if they signed up through nobody. Orders recorded before stay as they are.
- With a split-role setup, the default privileges cover the new table.
- Containers of the previous release beside the new ones go on recording orders, but don't keep whose code was used. An order with nothing to pay that one of them handles leaves nothing to go by later, so replace them soon after the migration.

#### Refunds of affiliates' orders release (`20261230081440_affiliate_refunds`)

- Creates `affiliate_order_refunds` and adds two empty columns to `affiliate_earnings` (`paid_amount`, `settled_at`), with a check. Nothing is rewritten.
- It takes `affiliate_earnings` whole until drizzle's transaction commits: milliseconds. It waits for it for up to 5 seconds, then fails and can be run again.
- Before the upgrade, give the Polar access token `disputes:read`, and `refunds:read` if it hasn't got it, and subscribe the webhook endpoint to `refund.created`. See [Access token scopes](#access-token-scopes).
- The worker reads every refund and dispute there ever was on its first start. Commissions on orders refunded before are corrected then: look at the affiliates' pages before the next payout. A commission that an earlier version logged as paid out on an order refunded whole, for you to settle, counts as settled (`order_refunded_at`): nothing more comes off for it.
- With a split-role setup, the default privileges cover the new table.
- **Mark as paid** in a container of the previous release marks commissions whole, whatever was refunded. What is too much comes off the next payout. Don't use it during the rollout.

#### Affiliates' own page release (`20261230151302_affiliate_own_page`)

- Creates two tables; both start empty, and nothing is rewritten.
    - `affiliate_former_handles`: the slugs and codes affiliates have given up, as hashes without a key. Codes are public while they are in use, and no account is named.
    - `affiliate_invitations`: the open invitations affiliates have sent, with the address each went to. A row goes when it is answered or taken back, and the cleanup job deletes one 14 days after it was sent.
- It holds `users` and `affiliates` against writes, trying for up to 5 seconds, until drizzle's transaction commits: milliseconds.
- With a split-role setup, the default privileges cover the new tables.
- A code changed through a container of the previous release isn't kept there, but it is in the record of changes, which is asked too. Such a container doesn't know that an open invitation holds a code: if an operator gives it to somebody there, whoever was invited needs a new invitation.
- Without `OPAQUE_SERVER_SETUP`, the limits on invitations, and that nobody is invited again by the same person for a year after saying no, start over when the server restarts, as every rate limit does.
