import { afterAll, beforeEach, expect, test } from 'vitest';
import { judgeKept, keptRef, type KeptInput } from '../../crypto/src/drive/kept';
import { garbage as noise, keptDrive, keyOf } from '../../crypto/src/drive/kept-testkit';
import { closeDatabase, resetDatabase } from '../test/helpers';
import { account, driveOf, holdKey, type Account, type Item } from '../test/kept-device';
import * as drive from './drive';
import * as keptRepair from './kept-repair';

/*
 * The cases both clients are held to (kept-cases.json) come from a model of what the server keeps
 * (packages/crypto/src/drive/kept-testkit.ts). Were the model wrong, both would be wrong together. So here
 * the same things happen to the model and to the server itself, and a device must make the same of both.
 */

let owner: Account;
let carol: Account;
let dave: Account;

beforeEach(async () => {
    await resetDatabase();
    owner = await account();
    carol = await account();
    dave = await account();
    await holdKey(owner.workspaceId, owner.userId);
});
afterAll(closeDatabase);

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
const signer = (id: string | null) => (id ? { id } : null);

/* What listKept answers, as a device is sent it. */
async function served(item?: string): Promise<KeptInput['page']> {
    const page = await keptRepair.listKept({
        workspaceId: owner.workspaceId,
        userId: owner.userId,
        ...(item ? { item } : {}),
    });
    if (page.status !== 'ok') throw new Error(page.status);
    const view = ({ node, needsNewKeys, keys, names }: (typeof page.items)[number]) => ({
        node: {
            ...node,
            parentId: node.parentId,
            keyEnvelope: b64(node.keyEnvelope!),
            prevKeyEnvelope: node.prevKeyEnvelope && b64(node.prevKeyEnvelope),
            metadataEnvelope: b64(node.metadataEnvelope!),
            metadataSigner: signer(node.metadataSignerId),
            trashedAt: node.trashedAt?.toISOString() ?? null,
            changeSeq: Number(node.changeSeq),
            envelopeSuite: 1,
        },
        needsNewKeys,
        keys: keys.map((key) => ({
            keyEpoch: key.key_epoch,
            keyEnvelope: b64(key.key_envelope),
            parentId: key.parent_id,
            parentKeyEpoch: key.parent_key_epoch,
            replacedBy: signer(key.replaced_by),
        })),
        names: names.map((name) => ({
            keyEpoch: name.key_epoch,
            metadataVersion: name.metadata_version,
            metadataEnvelope: b64(name.metadata_envelope),
        })),
    });
    return {
        items: page.items.map(view),
        above: page.above.map(view),
        steps: page.steps.map((step) => ({
            nodeId: step.node_id,
            keyEpoch: step.key_epoch,
            keyEnvelope: b64(step.key_envelope),
            parentId: step.parent_id,
            parentKeyEpoch: step.parent_key_epoch,
            previous: step.previous,
        })),
        cut: page.cut,
    };
}

/* A repeatable run of numbers. */
function dice(seed: number) {
    let state = seed;
    return (sides: number) => {
        state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
        return Math.floor((state / 2_147_483_648) * sides);
    };
}
const NAMES = ['a', 'b', 'c', 'd', 'e'];
/* Each a folder, by the one it starts in. */
const START: Record<string, string> = { a: 'top', b: 'a', c: 'top', d: 'b', e: 'c' };

test.each(Array.from({ length: 40 }, (_, seed) => seed))(
    'a device makes the same of what the server keeps as of the model of it (history %i)',
    async (seed) => {
        const roll = dice(seed * 7919 + 1);
        const my = driveOf(owner.workspaceId, owner.userId);
        const model = await keptDrive(`history ${seed}`);
        const items = new Map<string, Item>([['top', await my.root()]]);
        const nodes = new Map([['top', model.root]]);
        const parents = new Map(Object.entries(START));
        for (const name of NAMES) {
            items.set(name, await my.folder(items.get(START[name]!)!, name));
            nodes.set(name, await model.make(name, nodes.get(START[name]!)!));
        }
        /* The key each item is shown to have now, in the real drive: the model has its own. */
        const shown = new Map([...items].map(([name, { key }]) => [name, key]));
        const inside = (folder: string, name: string): boolean =>
            folder === name || (parents.has(folder) && inside(parents.get(folder)!, name));

        const gone = new Set<string>();
        for (let step = 0; step < 16; step++) {
            const name = NAMES[roll(NAMES.length)]!;
            const to = ['top', ...NAMES][roll(NAMES.length + 1)]!;
            if (gone.has(name) || gone.has(to)) continue;
            const real = items.get(name)!;
            const node = nodes.get(name)!;
            const by = roll(3) ? carol : dave;
            const people = { by: by === carol ? 'carol' : 'dave' };
            const what = roll(7);
            if (what === 6) {
                // Deleted forever, if it is empty: what was kept under it opens by the steps alone.
                if (NAMES.some((each) => !gone.has(each) && parents.get(each) === name)) continue;
                const of = {
                    workspaceId: owner.workspaceId,
                    nodeId: real.id,
                    writer: owner.userId,
                };
                expect((await drive.trashNode(of)).status).toBe('ok');
                expect((await drive.purgeNode(of)).status).toBe('ok');
                while (await drive.deleteExpiredTombstones(-1));
                model.remove(node);
                gone.add(name);
                continue;
            }
            if (what === 5) {
                // A rename, its name under the key the drive shows for the item now, or noise.
                const bad = roll(2) === 0;
                const now = { ...real, key: shown.get(name)! };
                const named = bad ? noise(`${seed} ${step}`) : 'Theirs';
                const sent = await my.rename(
                    now,
                    by.userId,
                    bad ? Buffer.from(`${named}${named}`, 'base64url') : named,
                );
                expect(sent.status).toBe('ok');
                await model.rename(node, {
                    by: people.by,
                    ...(bad ? { envelope: `${named}${named}` } : { name: named }),
                });
                continue;
            }
            if (inside(to, name)) continue;
            // The folder as a device that looks at the drive now has its key.
            const into = { ...items.get(to)!, key: shown.get(to)! };
            const swap = what === 1 ? keyOf(`${seed} ${step}`) : null;
            const key = swap ?? (what === 2 ? real.key : shown.get(name)!);
            shown.set(name, key);
            const envelope = what === 0 ? noise(`${seed} ${step}`) : undefined;
            const done = await my.move(real, into, by.userId, {
                key,
                ...(envelope ? { envelope: Buffer.from(envelope, 'base64url') } : {}),
            });
            expect(done.status).toBe('ok');
            await model.move(node, nodes.get(to)!, {
                by: people.by,
                key: swap ?? (what === 2 ? node.key : node.nowKey),
                ...(envelope ? { envelope } : {}),
            });
            parents.set(name, to);
        }

        const label = new Map([...items].map(([name, { id }]) => [id, name]));
        for (const [name, { id }] of nodes) label.set(id, name);
        const person = new Map([
            [carol.userId, 'carol'],
            [dave.userId, 'dave'],
            ['carol', 'carol'],
            ['dave', 'dave'],
        ]);
        /* A verdict with nothing in it that two drives can't share: names for ids, and how many keys opened. */
        const judged = async (input: Omit<KeptInput, 'family'>) => {
            const { verdicts, keys } = await judgeKept({ ...input, family: null });
            return Object.fromEntries(
                verdicts.map((judgement) => {
                    const { id, changeSeq, ...verdict } = judgement;
                    expect(changeSeq).toBe(
                        input.page.items.find(({ node }) => node.id === id)!.node.changeSeq,
                    );
                    const epoch = input.page.items.find(({ node }) => node.id === id)!.node
                        .keyEpoch;
                    const opened = keys.get(keptRef(id, epoch))?.length ?? 0;
                    if (verdict.do !== 'repair') return [label.get(id), { ...verdict, opened }];
                    const by = verdict.by && person.get(verdict.by);
                    const from = verdict.key?.from.map((folder) => label.get(folder)).sort();
                    return [
                        label.get(id),
                        { ...verdict, by, opened, key: verdict.key && { ...verdict.key, from } },
                    ];
                }),
            );
        };
        const { workspaceId } = owner;
        const workspaceKeys = [{ version: 1, key: my.top }];
        const page = await served();
        const modelled = model.read();
        // The same wraps, each as often, above what is kept, and the same folders above the items.
        const shape = ({ steps, above }: KeptInput['page']) => ({
            steps: steps
                .map(
                    ({ nodeId, parentId }) =>
                        `${label.get(nodeId)} in ${label.get(parentId ?? '')}`,
                )
                .sort(),
            above: above.map(({ node }) => label.get(node.id)!).sort(),
        });
        expect(shape(page)).toEqual(shape(modelled.page));
        const expected = await judged(modelled);
        expect(await judged({ workspaceId, workspaceKeys, page })).toEqual(expected);
        // Asked for by itself, each says the same.
        for (const { node } of page.items) {
            const alone = { workspaceId, workspaceKeys, page: await served(node.id) };
            const name = label.get(node.id)!;
            expect(await judged(alone)).toEqual({ [name]: expected[name] });
        }
    },
);
