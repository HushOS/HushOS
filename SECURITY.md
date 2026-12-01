# Security policy

## Reporting a vulnerability

Please report security issues privately, never in a public issue, discussion or pull request.

- **On GitHub:** [report a vulnerability to HushOS/HushOS](https://github.com/HushOS/HushOS/security/advisories/new) (in a fork, use this link rather than the fork's own Security tab). The report isn't public: it opens as a draft security advisory on HushOS/HushOS, and we work on it with you there.
- **By email:** [security@hushos.com](mailto:security@hushos.com).

Please include what is affected (the web app, the iOS or Android app, the server, or the Rust core), the version or commit, how to reproduce it, and what an attacker could do with it. A proof of concept helps.

We'll confirm we have your report, keep you told how the fix is going, and credit you in the advisory unless you'd rather not be named.

## What is covered

- The code in this repository: the web app, the server and its background worker, the iOS and Android apps, and the shared Rust core (`crates/hushos-core`).
- The hosted service at [hushos.com](https://hushos.com).

A server someone else runs is theirs: report a problem with how it's configured or operated to them (its `/.well-known/security.txt` names a contact when it has one). A flaw in HushOS's own code is ours, wherever it runs.

## Supported versions

Fixes land on `main`, which hushos.com runs, and ship in the next release. Released versions aren't patched in place, so if you run HushOS yourself, update to the version the advisory names as fixed once it's out.

## How the encryption is meant to work

[hushos.com/security](https://hushos.com/security) states what HushOS promises: what is encrypted, with which keys, and what the server can and can't see. A finding that the code doesn't do what that page says is a vulnerability too. The design documents in [`docs/`](docs/) are background on how it was built, and some describe plans that later designs replaced, so they aren't promises.
