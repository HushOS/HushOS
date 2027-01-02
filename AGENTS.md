<!-- intent-skills:start -->

## Skill Loading

Before editing files for a substantial task:

- Run `bunx @tanstack/intent@latest list` from the workspace root to see available local skills.
- If a listed skill matches the task, run `bunx @tanstack/intent@latest load <package>#<skill>` before changing files.
- Use the loaded `SKILL.md` guidance while making the change.
- Monorepos: when working across packages, run the skill check from the workspace root and prefer the local skill for the package being changed.
- Multiple matches: prefer the most specific local skill for the package or concern you are changing; load additional skills only when the task spans multiple packages or concerns.

<!-- intent-skills:end -->

# HushOS development

- Tests are required for code that handles money, keys, or quota: billing, crypto, and transactional repository functions get Vitest suites beside them (see CONTRIBUTING.md). Elsewhere, validate with the lint, formatting, typecheck, and build commands plus focused manual smoke checks. Where a test would be appropriate, say where and why and ask whether to add it; do not add it unasked.
- No tautological tests. Every test must fail on a defect a user, operator, or attacker would notice: boundaries, state transitions, wrong keys, tampered inputs, replays, stale preconditions. Never assert that a mock returned what it was told to return.
- Never commit or push unless the user says so in the current request. Finish the work, report it, and leave it in the working tree.
- Push when the work is finished, not after every step: each push to a pull request that is ready runs its tests on GitHub again. To share or keep unfinished work, open the pull request as a draft, which runs nothing. Mark it ready (`gh pr ready <number>`) once it is finished and reviewed; further review fixes go up in one push.
- Before a pull request is marked ready: `bun run format`, `bun run check` (lint, format, typecheck), and the tests of what you changed. GitHub then runs the suites the change can reach, and its green `CI ok` is what a merge needs. Don't repeat here what runs there, and never run a whole suite after each change. `bun run verify --list` says which tests and browser specs a change reaches; `bun run verify` runs them here, for work that can't be pushed yet.
- A new browser spec goes in `e2e/areas.ts`, beside the code it tests.
- While iterating, `bunx vitest run --since-last-run` (or `--changed origin/main`) in a package runs only the tests a change can reach through imports. It misses migrations and fixtures read from disk, which `verify` looks for, and `.env`. On the phones, run one test class (`--tests`) or a HushOSKit filter, and the test files a change reaches before a merge: GitHub runs Android's whole suite on the pull request, and HushOSKit's on `main`.
- Worktrees share build caches: Rust through `sccache` (`rustc-wrapper` in `~/.cargo/config.toml`), and Turbo through `TURBO_CACHE_DIR=$HOME/.cache/hushos-turbo`, so a new worktree doesn't rebuild or retest what another already did.
- Commit messages follow Conventional Commits: `type(scope): summary`, the summary in the imperative, lowercase, without a trailing period. Types: `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`; the scope is the package or area (`web`, `drive`, `crypto`, `db`, `worker`, `e2e`). One change per commit; the body says why, not what.
- Be direct and critical. Name a weakness first and specifically (what, where, what it costs), then the fix. Do not soften assessments, lead with praise, or let impatience or a half-finished feature pass without saying so.
- Use four spaces for indentation. Oxfmt owns formatting; Oxlint owns linting.
- Keep the structure simple: web pages and layouts use TanStack directory routes (`app/route.tsx`, `app/index.tsx`); reusable UI is in `components/` and helpers in `lib/`, both in feature folders, with tests and workers beside the code they cover. Extract modules when reuse or complexity warrants it.
- `apps/web/src/lib/`: `account`, `admin`, `auth`, `billing`, `drive` (`runs/`, `transfers/`), `editor`, `families`, `groups`, `trust` (contacts, the contact guard, integrity), `viewers` (`markdown/`), the file tools (`tools`, `archives`, `compress`, `extract`, `images`, `images-pdf`, `pdf-tools`), `site` (the public site), `platform` (app-wide helpers; `platform/server/` for server-only ones) and `api` (Elysia). Only `utils.ts`, `server-only.ts`, `api.server.ts` and the server-imports test stay at its root.
- `apps/web/src/components/`: `account`, `admin` (the operators' pages), `affiliates` (an affiliate's own page, and what the operators' tree shares with it), `app` (the shell), `auth`, `drive` (`dialogs/`, `sharing/`, `tags/`, `viewers/`), `families`, `site` (`pricing/`), `marks` (logo, QR code, brand marks), `shared` (pieces several features use), `theme`, shadcn's `ui`, and the illustration kits (`family-scenes`, `stageshow`, `dither-kit`). Keep a file's basename when moving it: chunk names and e2e's `appModule()` match by it.
- Elysia API handlers live in one Elysia instance per feature in `apps/web/src/lib/api/` (`auth`, `billing`, `drive`, `admin`, `groups`, `notifications`, `system`), with shared context, schemas and helpers in `api/shared.server.ts`. `apps/web/src/lib/api.server.ts` composes them into one app, and `apps/web/src/routes/api/$.ts` mounts it at `/api`. Nitro owns the HTTP server and request logging.
- Use `@/*` within the web app and `@hushos/*` package exports between workspaces.
- Use shadcn's Base UI components and Fontsource Variable Geist Sans (text) and Geist Mono (codes). Keep Tailwind configuration in the web app.
- HushOS is an open-source, self-hostable E2EE productivity suite, beginning with Drive. Encryption and key management live in `packages/crypto`, `packages/drive`, `packages/groups` and `crates/hushos-core`; product claims must match what that code does, and hushos.com/security is where they are stated.
- A PR that reaches hushos.com (merged and switched on), starts, drops or changes something on the public roadmap updates `apps/web/src/content/roadmap.ts` (and its `updated` date) in the same PR.
- Keep secrets and database access in server-only code. Use `import type` for API contracts and `createIsomorphicFn` for distinct server/client implementations; server runtime imports must be eliminated from browser builds.
- Before writing or changing a browser test, read `e2e/README.md` ("Writing e2e for CI"): WebKit's quirks, timing on slow runners, shared data, and how the shards are balanced.
- Read `README.md` and `CONTRIBUTING.md` for local setup; read `docs/self-hosting.md` before changing Docker, environment variables, or database deployment.
