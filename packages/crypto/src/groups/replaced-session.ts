import { historyListBy } from '../drive/history';
import { letGo as letGoPast, type ServedPast } from '../drive/replaced-history';
import { listedBytes } from '../drive/ring';
import {
    judgeReplaced,
    settleReplaced,
    type ReplacedAnswers,
    type ReplacedAsk,
    type ReplacedHeld,
    type ReplacedInput,
    type ReplacedPart,
    type ReplacedVerdict,
} from '../drive/replaced';
import { halfId, hasHalf } from '../drive/half-id';
import { longerSignature } from '../drive/row-verdict';
import { recordOfRow } from '../drive/signed-records';
import { whichOpens } from '../drive/stored-file';
import { bytesAt, type FileAddress } from '../drive/stored-pieces';
import { CryptoError } from '../primitives/errors';
import { decode } from '../primitives/keys';
import {
    metadataStatements,
    versionStatements,
    type MetadataStatement,
    type NodeKind,
    type SignatureForm,
    type VersionStatement,
} from '../primitives/signatures';
import type { DriveVersionEnvelope } from '../session';
import type { GroupIntegrity } from './group-trust';
import type { RecordVerdicts } from './group-verdicts';
import { isKeptInVersion2 } from './kept-records';
import { openVersionUnder, type PutBackRecords, type ServedRekey } from './rotation-records';
import { servedRekeyedRecord, type GroupRotationTrust } from './session-groups';

/*
 * A manager's look at what a member's batch replaced, in the worker: the comparison (drive/replaced.ts)
 * with the folder's keys, who signed what is there and what is kept, and the stored file where that
 * decides. What is to go back stays here, its keys with it, for the key change that puts it back
 * (session.ts, rotateOne): the page thread learns only what was decided.
 */

/* Who signed a record, as the server serves it beside the envelope. */
export type SignedBy = {
    signer: string | null;
    signature: string | null;
    rekey?: ServedRekey | null;
};
type SignedPart = ReplacedPart & SignedBy;
type Item = ReplacedInput['page']['items'][number];
export type ReplacedPage = Omit<ReplacedInput['page'], 'items'> & {
    items: readonly (Omit<Item, 'replaced' | 'versions'> & {
        kind: NodeKind;
        /* Who signed the name it has now. */
        name: SignedBy;
        versions: readonly (DriveVersionEnvelope & SignedBy & { earlier?: true })[];
        replaced: { keys: Item['replaced']['keys']; parts: readonly SignedPart[] };
    })[];
};
/* This account's own grant of a key the folder had before, as the server has it. */
export type EarlierGrant = {
    workspaceKeyVersion: number;
    granteeKeyVersion: number;
    granterUserId: string;
    rosterVersion: number;
    rosterDigest: string;
    envelope: string;
};
export type JudgeReplaced = {
    workspaceId: string;
    page: ReplacedPage;
    grants: readonly EarlierGrant[];
    group: GroupRotationTrust;
    /* Asked by a walk of the change that is under way (drive/replaced.ts). */
    changing?: boolean;
};
/*
 * Settled, or the files to ask first (settleReplaced), each with its size: a file is asked by `url`,
 * null where the server says there is none.
 */
export type ReplacedLook =
    | { id: string; changeSeq: number; verdict: ReplacedVerdict }
    | { id: string; changeSeq: number; files: { versionId: string; size: number }[] };
/*
 * What this device can open and check of a family folder, as a word that changes when that does: what an
 * earlier look couldn't be sure of may be settled then.
 */
export type ReplacedReach = { workspaceId: string; group: GroupRotationTrust };
export type SettleReplaced = {
    workspaceId: string;
    id: string;
    changeSeq: number;
    /* `url` null: the server has no stored file of it. */
    files: readonly ({ versionId: string; contentNonce: string } & (FileAddress | { url: null }))[];
};

/* What goes back of an item in the key change of it, at the change number it was compared at. */
export type PutBack = PutBackRecords & {
    changeSeq: number;
    /* The key it had, where the one it has opens for nobody. */
    key: Uint8Array | null;
    /* Something of it is kept that couldn't be opened here. */
    unsettled: boolean;
};

const HOLDS: ReadonlySet<GroupIntegrity> = new Set(['verified', 'seen', 'saved-from-link']);
const UNTOLD: ReadonlySet<GroupIntegrity> = new Set(['unchecked', 'newer-app', 'untold']);

/*
 * Whether something is missing of what a record in version 2 is checked with: a half, or an answer about somebody.
 * Nothing is of one that isn't signed so by its form: no half is ever kept of it, and what it is can be told as it is.
 */
function missingIn({ halves, unanswered = [] }: GroupRotationTrust) {
    const here = new Set(halves?.records.map(({ id }) => id));
    const silent = new Set(unanswered.map((id) => id.toLowerCase()));
    return ({ signer, signature, rekey }: SignedBy) => {
        const longer = (rekey ? [rekey.signature, rekey.origin.signature] : [signature]).filter(
            (each) => each !== null && hasHalf(each),
        );
        const people = [signer, rekey?.origin.signerId ?? null];
        return (
            longer.length > 0 &&
            (longer.some((each) => !here.has(halfId(each)!)) ||
                people.some((id) => id !== null && silent.has(id.toLowerCase())))
        );
    };
}

export function createReplacedSession(host: {
    /* The folder's keys here, for a page (session.ts, pageKeys). */
    pageKeys: (workspaceId: string) => Omit<ReplacedInput, 'workspaceId' | 'page'>;
    earlierKeys: (
        workspaceId: string,
        group: GroupRotationTrust,
        grants: readonly EarlierGrant[],
    ) => Promise<{ version: number; key: Uint8Array }[]>;
    writers: (
        workspaceId: string,
        group: GroupRotationTrust,
    ) => { verdicts: RecordVerdicts; active: (userId: string) => boolean };
    /* The version of the lists this account signs (ring.ts). */
    signs?: () => 1 | 2;
}) {
    type Asking = {
        workspaceId: string;
        ask: ReplacedAsk;
        held: ReplacedHeld;
        item: ReplacedPage['items'][number];
        answers: ReplacedAnswers;
        /* How an earlier name that goes back is signed. */
        signAs: SignatureForm;
    };
    const asking = new Map<string, Asking>();
    const back = new Map<string, PutBack>();
    const slot = (workspaceId: string, id: string) => `${workspaceId}/${id}`;

    const wipeHeld = (held: ReplacedHeld) => {
        for (const key of [
            held.key,
            held.name?.key,
            ...held.present,
            ...[...held.versions.values()].flatMap((version) => [version.key, version.own]),
        ])
            key?.fill(0);
        letGoPast(held.past);
    };
    function letGo(at: string) {
        const asked = asking.get(at);
        if (asked) wipeHeld(asked.held);
        asking.delete(at);
        const due = back.get(at);
        for (const key of [
            due?.key,
            due?.name?.key,
            ...[...(due?.versions ?? [])].map(([, v]) => v.key),
        ])
            key?.fill(0);
        letGoPast(due?.past ?? null);
        back.delete(at);
    }
    function forget(workspaceId?: string) {
        for (const at of new Set([...asking.keys(), ...back.keys()]))
            if (workspaceId === undefined || at.startsWith(`${workspaceId}/`)) letGo(at);
    }

    /*
     * Whose record it is, and whether their signature holds on it: the writer's own, which is the
     * origin's on a record a key change sealed again, and only while that is what the record says.
     * `untold`: it is signed in version 2, or after it, and that can't be checked now. In version 1 what
     * can't be checked is settled as a signature that doesn't hold. `missing`: something to check it with was left
     * out, or never came, so it can't be, whoever wrote it: what is asked at the next look never says whom this
     * account knows.
     */
    async function writerOf(
        verdicts: RecordVerdicts,
        at: {
            statement: MetadataStatement | VersionStatement;
            keyEpoch: number;
            envelope: string;
            /* A version's, as its row has it. */
            contentRoot?: string | null | undefined;
        },
        by: SignedBy,
        key: Uint8Array,
        missing: (by: SignedBy) => boolean,
    ): Promise<{ writer: string | null; integrity: GroupIntegrity; untold: boolean }> {
        const { statement, keyEpoch, envelope, contentRoot } = at;
        if (missing(by)) {
            const writer = by.rekey ? by.rekey.origin.signerId : by.signer;
            return { writer, integrity: 'unchecked', untold: true };
        }
        const named = 'versionId' in statement;
        if (by.rekey) {
            const { signerId } = by.rekey.origin;
            const record = servedRekeyedRecord(
                named ? 'version' : 'metadata',
                statement,
                keyEpoch,
                envelope,
                by.rekey,
                contentRoot,
            );
            const { bound, origin } = await verdicts.rekeyed(record, key, by.signer);
            return {
                writer: signerId,
                integrity: bound === true ? origin.integrity : 'bad-signature',
                untold: UNTOLD.has(origin.integrity) && isKeptInVersion2(record),
            };
        }
        const { integrity } = await verdicts(
            async () =>
                named
                    ? versionStatements(statement, decode(envelope))
                    : metadataStatements(statement, decode(envelope)),
            by.signer,
            by.signature,
            () =>
                recordOfRow(
                    named ? 'version' : 'metadata',
                    statement,
                    decode(envelope),
                    contentRoot,
                ),
        );
        const untold = UNTOLD.has(integrity) && longerSignature(by.signature) !== null;
        return { writer: by.signer, integrity, untold };
    }

    async function answersTo(
        input: JudgeReplaced,
        ask: ReplacedAsk,
        held: ReplacedHeld,
        item: ReplacedPage['items'][number],
        missing: (by: SignedBy) => boolean,
    ): Promise<Pick<Asking, 'answers' | 'signAs'>> {
        const { verdicts, active } = host.writers(input.workspaceId, input.group);
        const { node } = item;
        const at = { workspaceId: input.workspaceId, nodeId: node.id };
        let name: ReplacedAnswers['name'];
        let signAs: SignatureForm = 'resealed';
        if (ask.name && held.name) {
            const part = held.name.part as SignedPart;
            const statement = { ...at, kind: item.kind, metadataVersion: ask.name.version };
            const kept = await writerOf(
                verdicts,
                { statement, keyEpoch: part.keyEpoch, envelope: part.envelope },
                part,
                held.name.key,
                missing,
            );
            if (kept.integrity === 'saved-from-link') signAs = 'saved';
            else if (HOLDS.has(kept.integrity)) signAs = 'ordinary';
            let attested = false;
            // The kept one goes back as it is but where an earlier name does, which is signed anew.
            let unsure = kept.untold && (ask.name.opens || !ask.name.current);
            if (ask.name.opens)
                for (const key of held.present) {
                    const own = await writerOf(
                        verdicts,
                        { statement, keyEpoch: node.keyEpoch, envelope: node.metadataEnvelope },
                        item.name,
                        key,
                        missing,
                    );
                    // Somebody who has left wrote it all the same. Without its writer's own record
                    // beside it, only the writer of the kept one can have signed it.
                    attested ||=
                        (HOLDS.has(own.integrity) || own.integrity === 'former-member') &&
                        (!!item.name.rekey ||
                            own.writer?.toLowerCase() === kept.writer?.toLowerCase());
                    unsure ||= own.untold;
                }
            name = {
                attested,
                holds: HOLDS.has(kept.integrity),
                ...(unsure && !attested ? { unsure } : {}),
            };
        }
        const versions: Record<string, 'signed'> = {};
        for (const asked of ask.versions) {
            if (!asked.shut) continue;
            const { part, key } = held.versions.get(asked.id)!;
            const version = item.versions.find(({ id }) => id === asked.id)!;
            const { writer, integrity } = await writerOf(
                verdicts,
                {
                    statement: {
                        ...at,
                        versionId: version.id,
                        objectId: version.objectId,
                        contentSuite: version.contentSuite,
                    },
                    keyEpoch: part.keyEpoch,
                    envelope: part.envelope,
                    // The file's, whichever of its records is asked about: what a signature says of other bytes
                    // doesn't hold.
                    contentRoot: version.contentRoot,
                },
                part as SignedPart,
                key,
                missing,
            );
            if (integrity === 'verified' && writer && active(writer)) versions[asked.id] = 'signed';
        }
        return { answers: { ...(name ? { name } : {}), versions }, signAs };
    }

    /* The digest of a past key's list, by anybody who may sign one here (group-trust.ts, pastKeySigner). */
    async function listBy(
        verdicts: RecordVerdicts,
        workspaceId: string,
        nodeId: string,
        entry: ServedPast['entries'][number],
    ) {
        const { signerId: userId, signerKeyVersion: keyVersion } = entry;
        const list = {
            version: 1,
            workspaceId,
            nodeId,
            closes: { key: decode(entry.keyId) },
            signer: { userId, keyVersion },
        };
        const signer = await verdicts.listSigner(userId);
        return historyListBy(list, listedBytes(entry.listed), decode(entry.signature), signer);
    }

    /* The verdict; what is to go back stays for the key change, and every other key is let go of. */
    function settle(asked: Asking): ReplacedVerdict {
        const { workspaceId, ask, held, item, answers, signAs } = asked;
        const verdict = settleReplaced(ask, answers);
        const at = slot(workspaceId, ask.id);
        letGo(at);
        if (verdict.do !== 'put-back') {
            wipeHeld(held);
            return verdict;
        }
        // An earlier version of a file with past keys goes back in a change of its own, before what is wrong of
        // those: which versions are under a key, a list signed again says.
        const earlier = item.versions.filter(
            (each) => each.earlier && verdict.versions.includes(each.id),
        );
        const past = earlier.length ? null : held.past;
        const from = ({ part, key }: { part: ReplacedPart; key: Uint8Array }) => {
            const { envelope, keyEpoch, signer, signature, rekey } = part as SignedPart;
            return {
                envelope,
                keyEpoch,
                signer,
                signature,
                rekey: rekey ?? null,
                key: key.slice(),
            };
        };
        back.set(at, {
            changeSeq: verdict.changeSeq,
            key: verdict.key ? held.key!.slice() : null,
            name:
                verdict.name === null
                    ? null
                    : { ...from(held.name!), metadataVersion: verdict.name, signAs },
            versions: new Map(verdict.versions.map((id) => [id, from(held.versions.get(id)!)])),
            earlier,
            past,
            unsettled:
                ask.unsettled !== null ||
                answers.name?.unsure === true ||
                verdict.versions.length < ask.versions.length ||
                // What a move left of it is that look's to settle (drive/kept.ts).
                item.keys.length + item.names.length > 0,
        });
        // Handed on, not copied: nobody else may let go of it.
        if (past) held.past = null;
        wipeHeld(held);
        return verdict;
    }

    /* `stands` refuses once the session was locked, or another began, since the look did. */
    async function judge(handed: JudgeReplaced, stands: () => void): Promise<ReplacedLook[]> {
        // What is missing and who wrote what are judged of one state of it, as it was handed over.
        const input = structuredClone(handed);
        const { workspaceId, page, grants, group } = input;
        const missing = missingIn(group);
        const keys = host.pageKeys(workspaceId);
        const here = new Set(keys.workspaceKeys.map(({ version }) => version));
        const earlier = await host.earlierKeys(
            workspaceId,
            group,
            grants.filter(({ workspaceKeyVersion }) => !here.has(workspaceKeyVersion)),
        );
        let writers: ReturnType<typeof host.writers> | undefined;
        const judged = await judgeReplaced({
            workspaceId,
            ...keys,
            workspaceKeys: [...keys.workspaceKeys, ...earlier],
            page,
            changing: input.changing,
            signs: host.signs?.(),
            checked: (nodeId, entry) => {
                writers ??= host.writers(workspaceId, group);
                return listBy(writers.verdicts, workspaceId, nodeId, entry);
            },
            here: (userId) => (writers ??= host.writers(workspaceId, group)).active(userId),
        }).finally(() => {
            for (const { key } of earlier) key.fill(0);
        });
        const out: ReplacedLook[] = judged.verdicts.map((verdict) => {
            letGo(slot(workspaceId, verdict.id));
            const { id, changeSeq } = verdict;
            return { id, changeSeq, verdict };
        });
        try {
            for (const ask of judged.asks) {
                stands();
                const { id, changeSeq } = ask;
                const item = page.items.find(({ node }) => node.id === id)!;
                const held = judged.held.get(id)!;
                const asked: Asking = {
                    workspaceId,
                    ask,
                    held,
                    item,
                    ...(await answersTo(input, ask, held, item, missing)),
                };
                stands();
                judged.held.delete(id);
                const files = [];
                for (const { id: versionId } of ask.versions) {
                    if (asked.answers.versions[versionId]) continue;
                    const { key } = held.versions.get(versionId)!;
                    const { plaintextSize } = await recordOf(asked, versionId, key, true);
                    files.push({ versionId, size: plaintextSize });
                }
                if (!files.length) {
                    out.push({ id, changeSeq, verdict: settle(asked) });
                    continue;
                }
                const at = slot(workspaceId, id);
                letGo(at);
                asking.set(at, asked);
                out.push({ id, changeSeq, files });
            }
        } finally {
            for (const held of judged.held.values()) wipeHeld(held);
        }
        return out;
    }
    async function recordOf(
        { workspaceId, item, held }: Asking,
        versionId: string,
        key: Uint8Array,
        kept: boolean,
    ) {
        const version = item.versions.find(({ id }) => id === versionId)!;
        return openVersionUnder(key, workspaceId, item.node.id, {
            ...version,
            unopened: false,
            ...(kept ? { contentKeyEnvelope: held.versions.get(versionId)!.part.envelope } : {}),
        });
    }

    /* An item whose files were to be asked. Every file at once would be read at once: one, then the next. */
    async function settleFiles(
        input: SettleReplaced,
        stands: () => void,
    ): Promise<ReplacedVerdict> {
        const { workspaceId, id, changeSeq } = input;
        const at = slot(workspaceId, id);
        const asked = asking.get(at);
        if (!asked || asked.ask.changeSeq !== changeSeq)
            return { id, changeSeq, do: 'wait', for: 'fetch' };
        // Taken out while it is worked on; put back by nothing: the item is looked at again if this fails.
        asking.delete(at);
        try {
            const versions = { ...asked.answers.versions };
            for (const { id: versionId } of asked.ask.versions) {
                if (versions[versionId]) continue;
                const file = input.files.find((each) => each.versionId === versionId);
                if (!file) continue;
                if ('url' in file && file.url === null) {
                    versions[versionId] = 'neither';
                    continue;
                }
                const address = file as FileAddress;
                const version = asked.item.versions.find((each) => each.id === versionId)!;
                const { key, own } = asked.held.versions.get(versionId)!;
                const kept = await recordOf(asked, versionId, key, true);
                const present =
                    own &&
                    (await recordOf(asked, versionId, own, false).catch((error: unknown) => {
                        if (error instanceof CryptoError) return null;
                        throw error;
                    }));
                try {
                    versions[versionId] = await whichOpens(
                        {
                            workspaceId,
                            objectId: version.objectId,
                            contentNonce: decode(file.contentNonce, 16),
                            read: (start, end) => readRange(address, start, end),
                        },
                        present,
                        kept,
                    );
                } catch (error) {
                    if (!(error instanceof Unreachable)) throw error;
                    versions[versionId] = 'unreachable';
                } finally {
                    present?.contentKey.fill(0);
                    kept.contentKey.fill(0);
                }
                stands();
            }
            return settle({
                ...asked,
                answers: { ...asked.answers, versions },
            });
        } finally {
            wipeHeld(asked.held);
        }
    }

    return {
        judge,
        settleFiles,
        /* What goes back of an item, if it is still as it was compared. */
        of(workspaceId: string, node: { id: string; changeSeq?: number }) {
            const due = back.get(slot(workspaceId, node.id));
            return due && due.changeSeq === node.changeSeq ? due : null;
        },
        forget,
    };
}

class Unreachable extends Error {}
/* Those bytes of a stored file, or null where it has none there. One that isn't there opens under nothing. */
async function readRange(address: FileAddress, start: number, end: number) {
    const at = placeIn(address, start, end);
    if (!at) return null;
    const response = await fetch(at.url, {
        headers: { Range: `bytes=${at.start}-${at.end}` },
        cache: 'no-store',
    }).catch(() => {
        throw new Unreachable();
    });
    if (response.status === 416 || response.status === 404) return null;
    if (response.status !== 206) {
        await response.body?.cancel().catch(() => {});
        throw new Unreachable();
    }
    return new Uint8Array(
        await response.arrayBuffer().catch(() => {
            throw new Unreachable();
        }),
    );
}
/* Pieces that aren't a file's say nothing of it: that is no answer, never a file without those bytes. */
function placeIn(address: FileAddress, start: number, end: number) {
    if ('url' in address) return { url: address.url, start, end };
    try {
        const at = bytesAt(address.pieces, start, end);
        return at && { ...at, url: address.pieces[at.piece]!.url };
    } catch (error) {
        if (error instanceof CryptoError) throw new Unreachable();
        throw error;
    }
}
