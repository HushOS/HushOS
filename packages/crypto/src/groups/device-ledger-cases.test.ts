import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import core from '../__fixtures__/core-device-ledger.json';
import { createDeviceKey, rememberAccountKey } from '../account/device';
import { openMetadata } from '../drive/drive';
import { decode } from '../primitives/keys';
import {
    createCryptoSession,
    type CryptoRequests,
    type CryptoResults,
    type DriveNodeEnvelopes,
} from '../session';
import type { GroupPin } from '../trust/pins';
import { createAreaLedger, type AreaLedger } from './area-ledger';
import type { GroupPublicKey } from './groups';
import {
    createGroupSession,
    type GroupHost,
    type GroupRequests,
    type GroupResults,
    type ServedChain,
} from './session-groups';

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
    served: {
        firstKeys: GroupPublicKey;
        rosters: ServedChain['rosters'];
        me: object[];
        mlDsaKeys: Record<string, string>;
    };
    groupId: string;
    family: string;
    records: Record<string, string>;
    guards: Record<string, GroupPin>;
    kept: Record<string, KeptArea>;
    rows: Record<string, Row>;
    cases: {
        name: string;
        serves?: { list: number; accepted: boolean }[];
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
    return deviceOf(
        (input) => call('groupOpenDevice', input),
        (input) => call('groupReadDevice', input),
    );
}
type Ask<O extends 'groupOpenDevice' | 'groupReadDevice'> = (
    input: GroupRequests[O],
) => Promise<GroupResults[O]>;
function deviceOf(openDevice: Ask<'groupOpenDevice'>, readDevice: Ask<'groupReadDevice'>) {
    return {
        open: (record: string, guard: GroupPin, areas: KeptArea[]) =>
            openDevice({ userId: account.userId, groupId, record, guard, areas }),
        async read({ workspaceId, ...row }: Row) {
            try {
                const { nodes } = await readDevice({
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

/* The same account in a session the server serves too: `serve` says whether a list was accepted. */
function served() {
    const ledger = createAreaLedger();
    const [now] = shared.served.me;
    const session = createGroupSession({
        unlocked: () => ({ userId: account.userId, root: decode(account.root), keyVersion: 1 }),
        identity: () => ({ userId: account.userId, served: now, history: [] }),
        ledger,
        openNodes: (from: AreaLedger, workspaceId: string, nodes: DriveNodeEnvelopes[]) =>
            Promise.all(
                nodes.map(async (node) => {
                    const key = await from.openListedNode(workspaceId, node).catch(() => null);
                    if (!key) return { id: node.id, error: 'closed' };
                    const metadata = await openMetadata(decode(node.metadataEnvelope), key, {
                        workspaceId,
                        nodeId: node.id,
                        metadataVersion: node.metadataVersion,
                    });
                    return { id: node.id, metadata, content: null };
                }),
            ),
    } as unknown as GroupHost);
    session.useSettings(account.userId, {});
    const call = <O extends keyof GroupRequests>(operation: O, input: GroupRequests[O]) =>
        session.handle({ operation, input } as Parameters<typeof session.handle>[0]) as Promise<
            GroupResults[O]
        >;
    return {
        async serve(list: number, guard: GroupPin) {
            const { firstKeys, rosters, mlDsaKeys } = shared.served;
            const accepted = await call('groupAccept', {
                userId: account.userId,
                groupId,
                served: {
                    firstKeys,
                    rosters: rosters.slice(0, list),
                    successions: [],
                    signerKeys: mlDsaKeys,
                },
                record: null,
                checkedAt: guard.checkedAt,
                guard,
            }).catch((error: Error) => {
                expect(error.message).toMatch(/older member list/);
                return null;
            });
            return accepted?.status === 'accepted';
        },
        ...deviceOf(
            (input) => call('groupOpenDevice', input),
            (input) => call('groupReadDevice', input),
        ),
    };
}

describe('a family read from what this device kept, as the core reads it', () => {
    test.each(shared.cases.map((at) => [at.name, at] as const))('%s', async (_, at) => {
        const guard = shared.guards[at.guard]!;
        let device: ReturnType<typeof deviceOf>;
        if (at.serves) {
            const session = served();
            for (const { list, accepted } of at.serves)
                expect(await session.serve(list, guard), `list ${list}`).toBe(accepted);
            device = session;
        } else device = await launched();
        const areas = at.areas.map((name) => shared.kept[name]!);
        const opening = device.open(shared.records[at.record]!, guard, areas);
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
