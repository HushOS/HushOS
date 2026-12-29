import { writeFile } from 'node:fs/promises';
import { fixture } from '../src/groups/takeover-testkit';

/*
 * Take-overs as the worker builds them, for the Rust core to read
 * (crates/hushos-core/tests/takeover_fixtures.rs). Regenerate with `bun run fixtures:takeover` at the
 * repository root.
 */
await writeFile(
    new URL('../../../crates/hushos-core/fixtures/web-takeovers.json', import.meta.url),
    `${JSON.stringify({ generatedBy: 'packages/crypto/scripts/takeover-fixtures.ts', ...(await fixture()) }, null, 4)}\n`,
);
console.log('wrote crates/hushos-core/fixtures/web-takeovers.json');
