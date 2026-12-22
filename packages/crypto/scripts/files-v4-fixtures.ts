import { writeFile } from 'node:fs/promises';
import { makeFilesV4 } from '../src/drive/files-v4-fixture';

/*
 * Records signed in version 2 and a file in suite 4 as the web makes them, for
 * the Rust core to check and open (`crates/hushos-core/tests/files_v4_fixtures.rs`).
 * Writes `crates/hushos-core/fixtures/web-files-v4.json`; the core's mirror is
 * `examples/files_v4_fixtures.rs`, which signs and seals what is written here.
 * Regenerate both with `bun run fixtures:files-v4` at the root.
 */
await writeFile(
    new URL('../../../crates/hushos-core/fixtures/web-files-v4.json', import.meta.url),
    `${JSON.stringify(await makeFilesV4(), null, 4)}\n`,
);
console.log('Wrote crates/hushos-core/fixtures/web-files-v4.json');
