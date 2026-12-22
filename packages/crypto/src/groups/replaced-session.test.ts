import { randomBytes } from 'node:crypto';
import { afterEach, expect, test, vi } from 'vitest';
import { chunkPlaintextLength, CONTENT_SUITE, contentLength, encryptChunk } from '../drive/drive';
import {
    CAROL,
    DAVE,
    garbage,
    keptDrive,
    keyOf,
    type KeptDrive,
    type KeptDriveNode,
} from '../drive/kept-testkit';
import { encode } from '../primitives/keys';
import type { GroupIntegrity } from './group-trust';
import {
    createReplacedSession,
    type JudgeReplaced,
    type ReplacedPage,
    type SignedBy,
} from './replaced-session';
import type { ServedRekey } from './rotation-records';

/*
 * Whose word counts where a signature may decide, and where it may not: with the family's verdicts on
 * each signer given, since who is trusted is group-trust.ts's to say. The whole of it, with real
 * signatures and stored files, is in packages/drive/src/client.replaced.test.ts.
 */
afterEach(() => vi.unstubAllGlobals());

type Host = Parameters<typeof createReplacedSession>[0];
type Said = { integrity: GroupIntegrity; bound?: boolean };
const signature = encode(randomBytes(64));
const by = (signer: string): SignedBy => ({ signer, signature });
/* Sealed again by CAROL from what `writer` signed. */
const again = (writer: string): SignedBy => ({
    signer: CAROL,
    signature,
    rekey: {
        signature,
        origin: {
            envelope: garbage('origin', 84),
            signerId: writer,
            signature,
            keyEnvelope: garbage('key'),
        },
    } as ServedRekey,
});

async function look(
    drive: KeptDrive,
    item: KeptDriveNode,
    signed: { name?: SignedBy; keptName?: SignedBy; keptVersion?: SignedBy },
    said: Record<string, Said>,
    active: string[] = [CAROL, DAVE],
) {
    const { workspaceId, page, ...keys } = drive.replaced(item);
    const session = createReplacedSession({
        pageKeys: () => keys,
        earlierKeys: async () => [],
        writers: () => ({
            verdicts: Object.assign(
                async (_: unknown, signer: string | null) => ({ ...said[signer!]!, via: null }),
                {
                    rekeyed: async (record: { origin: { signerId: string } }) => {
                        const { bound = true, integrity } = said[record.origin.signerId]!;
                        const origin = { integrity, via: null };
                        return { origin, rekeyer: origin, bound };
                    },
                },
            ) as unknown as ReturnType<Host['writers']>['verdicts'],
            active: (userId) => active.includes(userId),
        }),
    });
    const [only] = page.items;
    const items = [
        {
            ...only!,
            kind: 'file',
            name: signed.name ?? by(DAVE),
            versions: only!.versions,
            replaced: {
                keys: only!.replaced.keys,
                parts: only!.replaced.parts.map((part) => ({
                    ...part,
                    ...((part.versionId ? signed.keptVersion : signed.keptName) ?? by(DAVE)),
                })),
            },
        },
    ];
    const input: JudgeReplaced = {
        workspaceId,
        page: { ...page, items } as unknown as ReplacedPage,
        grants: [],
        group: null as never,
    };
    const [found] = await session.judge(input, () => {});
    return { found: found!, session, workspaceId };
}
async function unreadableVersion(label: string) {
    const drive = await keptDrive(label, { family: true });
    const item = await drive.make('item', drive.root);
    const version = await drive.version(item, 'first');
    await drive.batch(item, { versions: { [version.id]: garbage('version', 84) } });
    return { drive, item, id: version.id };
}
const back = (more: object) => ({ verdict: expect.objectContaining({ do: 'put-back', ...more }) });
const verified = { integrity: 'verified' } as const;

test('a record nothing opens now: the file needn’t be asked only on its writer’s own signature', async () => {
    const { drive, item, id } = await unreadableVersion('signed');
    const file = { files: [{ versionId: id, size: 5 }] };
    const lookAt = async (keptVersion: SignedBy, said: Record<string, Said>, active?: string[]) =>
        (await look(drive, item, { keptVersion }, said, active)).found;

    expect(await lookAt(by(DAVE), { [DAVE]: verified })).toMatchObject(back({ versions: [id] }));
    expect(await lookAt(again(DAVE), { [DAVE]: verified })).toMatchObject(back({ versions: [id] }));
    // Sealed again, but not what its writer signed: whoever sealed it says nothing of the file.
    expect(
        await lookAt(again(DAVE), { [DAVE]: { ...verified, bound: false }, [CAROL]: verified }),
    ).toMatchObject(file);
    // Whoever isn't in the family (any more), and a signature that is somebody's word at best.
    expect(await lookAt(by(DAVE), { [DAVE]: verified }, [CAROL])).toMatchObject(file);
    for (const integrity of ['former-member', 'seen', 'unchecked', 'unsigned'] as const)
        expect(await lookAt(by(DAVE), { [DAVE]: { integrity } })).toMatchObject(file);
});

test('a name that opens stays on its writer’s signature, not on that of whoever put another there', async () => {
    const drive = await keptDrive('names', { family: true });
    const item = await drive.make('item', drive.root);
    await drive.batch(item);
    item.metadataEnvelope = await drive.named(item.id, item.nowKey, 1, 'Something else');
    const said = { [DAVE]: verified, [CAROL]: verified };
    const lookAt = async (name: SignedBy) =>
        (await look(drive, item, { name, keptName: by(DAVE) }, said)).found;

    // DAVE gave the name of that version, and CAROL's own signature is on another.
    expect(await lookAt(by(CAROL))).toMatchObject(back({ name: 1 }));
    expect(await lookAt(by(DAVE))).toMatchObject({ verdict: { do: 'confirm' } });
    expect(await lookAt(again(DAVE))).toMatchObject({ verdict: { do: 'confirm' } });
    // Neither is anybody's for certain: the one that is there stays, and the other is kept.
    const nobodys = { [DAVE]: { integrity: 'unsigned' } as const, [CAROL]: verified };
    const { found } = await look(drive, item, { name: by(CAROL) }, nobodys);
    expect(found).toMatchObject({ verdict: { do: 'wait', for: 'signature' } });
});

test('a file the server has none of decides nothing, and one it can’t reach is asked again', async () => {
    const { drive, item, id } = await unreadableVersion('files');
    vi.stubGlobal('fetch', () => Promise.reject(new TypeError('Failed to fetch')));
    for (const [url, why] of [
        [null, 'file'],
        ['https://store.test/file', 'fetch'],
    ] as const) {
        const said = { [DAVE]: { integrity: 'unsigned' } as const };
        const { found, session, workspaceId } = await look(drive, item, {}, said);
        expect(found).toMatchObject({ files: [{ versionId: id }] });
        const { changeSeq } = found;
        const files = [{ versionId: id, url, contentNonce: encode(keyOf('nonce').slice(0, 16)) }];
        // Asked for as it was at another look: what that one found out isn't this one's.
        const older = { workspaceId, id: item.id, changeSeq: changeSeq - 1, files };
        expect(await session.settleFiles(older, () => {})).toEqual({
            id: item.id,
            changeSeq: changeSeq - 1,
            do: 'wait',
            for: 'fetch',
        });
        expect(
            await session.settleFiles({ workspaceId, id: item.id, changeSeq, files }, () => {}),
        ).toMatchObject({ do: 'wait', for: why });
    }
});

test('what goes back says whether anything of the item is left that couldn’t be', async () => {
    const drive = await keptDrive('left', { family: true });
    const item = await drive.make('item', drive.root);
    const [first, second] = [await drive.version(item, 'first'), await drive.version(item, 'two')];
    const noise = { [first.id]: garbage('one', 84), [second.id]: garbage('two', 84) };
    await drive.batch(item, { versions: noise });
    const goes = async (integrity: GroupIntegrity) => {
        const { found, session, workspaceId } = await look(
            drive,
            item,
            { keptName: by(CAROL) },
            { [DAVE]: { integrity }, [CAROL]: verified },
        );
        if ('files' in found) {
            const { changeSeq } = found;
            const [one, two] = found.files.map(({ versionId }) => ({ versionId }));
            // One of them the store has nothing of; a file is made of the other's own record.
            const files = [one!, two!].map((file, at) => ({
                ...file,
                url: at ? null : 'https://store.test/one',
                contentNonce: encode(keyOf('nonce').slice(0, 16)),
            }));
            const chunk = await encryptChunk(
                new Uint8Array(chunkPlaintextLength(contentLength(CONTENT_SUITE, 5, 0), 0)),
                keyOf('left first'),
                keyOf('nonce').slice(0, 16),
                {
                    workspaceId,
                    objectId: first.objectId,
                    suite: CONTENT_SUITE,
                    index: 0,
                    chunkCount: 1,
                    plaintextSize: 5,
                    thumbnailBytes: 0,
                },
            );
            vi.stubGlobal('fetch', async () => new Response(chunk, { status: 206 }));
            const settled = { workspaceId, id: item.id, changeSeq, files };
            expect(await session.settleFiles(settled, () => {})).toMatchObject({
                do: 'put-back',
                versions: [first.id],
            });
        }
        const due = session.of(workspaceId, item)!;
        expect(session.of(workspaceId, { ...item, changeSeq: item.changeSeq + 1 })).toBeNull();
        return { versions: [...due.versions.keys()], unsettled: due.unsettled };
    };
    expect(await goes('verified')).toEqual({ versions: [first.id, second.id], unsettled: false });
    // Held through the key change, so that the next look still has it.
    expect(await goes('unsigned')).toEqual({ versions: [first.id], unsettled: true });
});
