# packages/crypto

The web's half of the protocol. The phones' half is `crates/hushos-core`, whose AGENTS.md says which file is whose twin and how the two are held to the same bytes and verdicts.

- An async function goes by what it was handed when it was called: whatever it needs after its first `await` it copies before (`copyOf`, never `slice`, which is no copy of a Node Buffer), and it wipes its copy of a secret. `src/asked.test.ts` runs each exported one while everything it was handed is changed, and fails for a new one that isn't in its table.
