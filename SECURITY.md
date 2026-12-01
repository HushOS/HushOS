# Security policy

## Reporting a vulnerability

Please report security issues privately, never in a public issue, discussion or pull request.

- **On GitHub:** open the repository's **Security** tab and choose **Report a vulnerability**. Only the maintainers see the report, and it becomes a draft advisory we can work on with you.
- **By email:** [security@hushos.com](mailto:security@hushos.com).

Please include what is affected (the web app, the iOS or Android app, the server, or the Rust core), the version or commit, how to reproduce it, and what an attacker could do with it. A proof of concept helps.

We'll confirm we have your report, keep you told how the fix is going, and credit you in the advisory unless you'd rather not be named.

## What is covered

- The code in this repository: the web app, the server and its background worker, the iOS and Android apps, and the shared Rust core (`crates/hushos-core`).
- The hosted service at [hushos.com](https://hushos.com).

A server someone else runs is theirs: report a problem with how it's configured or operated to them (its `/.well-known/security.txt` names a contact when it has one). A flaw in HushOS's own code is ours, wherever it runs.

## Supported versions

Fixes go into the latest release and into hushos.com, which runs `main`. Older releases don't get patches: update to the latest one.

## How the encryption is meant to work

[hushos.com/security](https://hushos.com/security) explains what is encrypted, with which keys, and what the server can and can't see. The design documents in [`docs/`](docs/) go further. A finding that the code doesn't do what those pages say is a vulnerability too.
