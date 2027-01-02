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
import { halfId } from '../drive/half-id';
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
/* The same in version 2, as a row has it: `written`, by an account's first keys. */
const HEAD = Buffer.from([2, 1, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0]);
const longer = (signer: string): SignedBy => ({
    signer,
    signature: encode(Buffer.concat([HEAD, randomBytes(64)])),
});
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
    /* What of a version 2 record's evidence isn't here. */
    without: { half?: SignedBy; person?: string } = {},
) {
    const { workspaceId, page, ...keys } = drive.replaced(item);
    const session = createReplacedSession({
        pageKeys: () => keys,
        earlierKeys: async () => [],
        // As the real ones: nothing can be told without the halves they are handed.
        writers: (_, { halves }) => ({
            verdicts: Object.assign(
                async (_: unknown, signer: string | null) => ({
                    ...(halves ? said[signer!]! : { integrity: 'unchecked' }),
                    via: null,
                }),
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
    const halves = Object.values(signed)
        .filter((one) => one !== without.half)
        .map(({ signature }) => ({ id: halfId(signature) ?? '', batch: 0, index: 0, path: '' }));
    const input: JudgeReplaced = {
        workspaceId,
        page: { ...page, items } as unknown as ReplacedPage,
        grants: [],
        group: {
            halves: { batches: [], records: halves },
            unanswered: without.person ? [without.person.toUpperCase()] : [],
        } as never,
    };
    const judged = session.judge(input, () => {});
    // It goes by what it was given, whatever becomes of that while it looks.
    Object.assign(input.group, { halves: undefined, unanswered: active });
    const [found] = await judged;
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

test('a name nobody can check now waits, and is never put back as this person’s to answer for', async () => {
    const drive = await keptDrive('untold', { family: true });
    const item = await drive.make('item', drive.root);
    await drive.batch(item);
    const [mine, theirs] = [longer(DAVE), longer(CAROL)];
    const can = { [DAVE]: verified, [CAROL]: verified };
    const cannot = (whose: string, integrity: 'unchecked' | 'newer-app' = 'unchecked') => ({
        ...can,
        [whose]: { integrity },
    });
    const lookAt = async (keptName: SignedBy, name: SignedBy, said: Record<string, Said>) =>
        (await look(drive, item, { name, keptName }, said)).found;
    const waits = { verdict: { do: 'wait', for: 'unchecked' } };

    // Another name of the same version opens now: whichever of the two can't be checked, neither is chosen.
    item.metadataEnvelope = await drive.named(item.id, item.nowKey, 1, 'Something else');
    for (const integrity of ['unchecked', 'newer-app'] as const) {
        expect(await lookAt(mine, by(CAROL), cannot(DAVE, integrity))).toMatchObject(waits);
        expect(await lookAt(by(DAVE), theirs, cannot(CAROL, integrity))).toMatchObject(waits);
    }
    // The present one is its writer's own: the other says nothing any more.
    expect(await lookAt(by(DAVE), mine, { [DAVE]: verified })).toMatchObject({
        verdict: { do: 'confirm' },
    });
    // In version 1 it is settled as ever.
    expect(await lookAt(by(DAVE), by(CAROL), cannot(CAROL))).toMatchObject(back({ name: 1 }));

    // The present one opens for nobody. Of the same version the kept one goes back with its writer's signature.
    item.metadataEnvelope = garbage('name', item.metadataEnvelope.length);
    expect(await lookAt(mine, by(CAROL), cannot(DAVE))).toMatchObject(back({ name: 1 }));
    // One of an earlier version would be signed as a new name.
    item.metadataVersion = 2;
    expect(await lookAt(mine, by(CAROL), cannot(DAVE))).toMatchObject(waits);
    expect(await lookAt(mine, by(CAROL), can)).toMatchObject(back({ name: 1 }));
    expect(await lookAt(by(DAVE), by(CAROL), cannot(DAVE))).toMatchObject(back({ name: 1 }));
});

test('without a half, or an answer about somebody, it waits whatever the check would say of whoever wrote it', async () => {
    const drive = await keptDrive('missing', { family: true });
    const item = await drive.make('item', drive.root);
    await drive.batch(item);
    item.metadataEnvelope = await drive.named(item.id, item.nowKey, 1, 'Something else');
    const [mine, theirs] = [longer(DAVE), longer(CAROL)];
    const lookAt = async (
        integrity: GroupIntegrity,
        without: { half?: SignedBy; person?: string },
    ) =>
        (
            await look(
                drive,
                item,
                { name: theirs, keptName: mine },
                { [DAVE]: { integrity }, [CAROL]: { integrity: 'unknown-signer' } },
                undefined,
                without,
            )
        ).found;
    for (const integrity of ['verified', 'unknown-signer', 'unchecked'] as const)
        for (const without of [
            { half: mine },
            { half: theirs },
            { person: DAVE },
            { person: CAROL },
        ])
            expect(await lookAt(integrity, without)).toMatchObject({
                verdict: { do: 'wait', for: 'unchecked' },
            });
    // With all of it here it is settled by what the check says.
    expect(await lookAt('unknown-signer', {})).toMatchObject({
        verdict: { do: 'wait', for: 'signature' },
    });
    expect(await lookAt('verified', {})).toMatchObject(back({ name: 1 }));
    // One that is no signature of version 2, by its form, has no half to wait for.
    const none = { signer: DAVE, signature: encode(randomBytes(76)) };
    const said = { [DAVE]: { integrity: 'bad-signature' }, [CAROL]: verified } as const;
    const { found } = await look(drive, item, { name: theirs, keptName: none }, said, undefined, {
        half: none,
    });
    expect(found).not.toMatchObject({ verdict: { do: 'wait', for: 'unchecked' } });
});

test('a file the server has none of decides nothing, and one it can’t reach is asked again', async () => {
    const { drive, item, id } = await unreadableVersion('files');
    vi.stubGlobal('fetch', () => Promise.reject(new TypeError('Failed to fetch')));
    const url = 'https://store.test/file';
    const from = { url, from: '0', bytes: '100' };
    for (const [address, why] of [
        [{ url: null }, 'file'],
        [{ url }, 'fetch'],
        [{ pieces: [{ ...from, bytes: '9000000' }] }, 'fetch'],
        // Pieces that are no file's: no answer about this one either, never that it has no such bytes.
        [{ pieces: [] }, 'fetch'],
        [{ pieces: [{ ...from, from: '5' }] }, 'fetch'],
    ] as const) {
        const said = { [DAVE]: { integrity: 'unsigned' } as const };
        const { found, session, workspaceId } = await look(drive, item, {}, said);
        expect(found).toMatchObject({ files: [{ versionId: id }] });
        const { changeSeq } = found;
        const contentNonce = encode(keyOf('nonce').slice(0, 16));
        const files = [{ versionId: id, ...address, contentNonce }];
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
