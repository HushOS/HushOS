import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import core from '../__fixtures__/core-device-ledger.json';
import { createDeviceKey, rememberAccountKey } from '../account/device';
import { decode } from '../primitives/keys';
import { createCryptoSession, type CryptoRequests, type CryptoResults } from '../session';
import type { GroupPin } from '../trust/pins';

/*
 * What a device kept of a family, opened before the server is asked: the cases both languages are held
 * to, among them families with some members on identity version 2 and some on 3
 * (`scripts/device-ledger-cases.ts` writes them, `crates/hushos-core/tests/device_ledger_cases.rs`
 * reads the same file), and what the core kept (`examples/device_ledger_fixtures.rs`).
 */

type KeptArea = CryptoRequests['groupOpenDevice']['areas'][number];
type Row = CryptoRequests['groupReadDevice']['nodes'][number] & { workspaceId: string };
type Cases = {
    account: { userId: string; root: string };
    groupId: string;
    family: string;
    records: Record<string, string>;
    guards: Record<string, GroupPin>;
    kept: Record<string, KeptArea>;
    rows: Record<string, Row>;
    cases: {
        name: string;
        record: string;
        guard: string;
        areas: string[];
        opens: string[] | { refused: string };
        reads?: [string, string | null][];
    }[];
};
const shared = JSON.parse(
    readFileSync(
        new URL(
            '../../../../crates/hushos-core/fixtures/device-ledger-cases.json',
            import.meta.url,
        ),
        'utf8',
    ),
) as Cases;
const { account, groupId, family } = shared;

/* A device that has just been unlocked: nothing of any family is open, and nothing was served. */
async function launched() {
    const deviceKey = await createDeviceKey();
    const bundle = await rememberAccountKey(decode(account.root), deviceKey, {
        userId: account.userId,
        keyVersion: 1,
        credentialVersion: 1,
        deviceKeyId: crypto.randomUUID(),
    });
    const session = createCryptoSession();
    let id = 0;
    const call = <O extends keyof CryptoRequests>(operation: O, input: CryptoRequests[O]) =>
        session.handle({ id: ++id, operation, input } as Parameters<
            typeof session.handle
        >[0]) as Promise<CryptoResults[O]>;
    await call('restore', { deviceKey, bundle });
    return {
        open: (record: string, guard: GroupPin, areas: KeptArea[]) =>
            call('groupOpenDevice', { userId: account.userId, groupId, record, guard, areas }),
        async read({ workspaceId, ...row }: Row) {
            try {
                const { nodes } = await call('groupReadDevice', {
                    groupId,
                    workspaceId,
                    nodes: [row],
                });
                return nodes[0]!.metadata?.name ?? null;
            } catch (error) {
                if (error instanceof Error && /isn’t open/.test(error.message)) return null;
                throw error;
            }
        },
    };
}

describe('a family read from what this device kept, as the core reads it', () => {
    test.each(shared.cases.map((at) => [at.name, at] as const))('%s', async (_, at) => {
        const device = await launched();
        const areas = at.areas.map((name) => shared.kept[name]!);
        const opening = device.open(shared.records[at.record]!, shared.guards[at.guard]!, areas);
        if (Array.isArray(at.opens))
            await expect(opening).resolves.toEqual({
                areas: at.areas
                    .map((name) => shared.kept[name]!.workspaceId)
                    .filter((id) => (at.opens as string[]).includes(id))
                    .map((workspaceId) => ({ workspaceId, family })),
            });
        else await expect(opening).rejects.toThrow(at.opens.refused);
        for (const [row, name] of at.reads ?? [])
            expect(await device.read(shared.rows[row]!), row).toBe(name);
    });
});

const keptByCore = core.kept as {
    guard: string;
    pin: GroupPin;
    record: string;
    areas: KeptArea[];
}[];
describe('what the core kept, opened here', () => {
    test.each(keptByCore.map((at) => [at.guard, at] as const))('at %s', async (_, at) => {
        const device = await launched();
        await expect(device.open(at.record, at.pin, at.areas)).resolves.toEqual({
            areas: at.areas.map(({ workspaceId }) => ({ workspaceId, family })),
        });
        expect(await device.read(shared.rows.files!)).toBe('Family files');
        expect(await device.read(shared.rows.photos!)).toBe('Photos');
    });
});
