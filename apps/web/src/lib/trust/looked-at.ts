import type { DriveClient, DriveNode } from '@hushos/drive/client';
import { isLongerRecord } from '@hushos/drive/named-records';
import {
    integrityIssues,
    PENDING,
    type IntegrityIssue,
    type NodeIntegrity,
    type Pending,
} from '@hushos/drive/trust';

/*
 * What this page found of the items somebody looked at, each asked about alone: a file in the viewer, an earlier
 * version opened from its list, the item Info shows (DriveClient's `lookAt`). A list never asks, and says by this what
 * is known: rows, viewer and Info say the same of an item, and a late answer reaches them all.
 *
 * It goes by what is signed, so what it says is never of a record changed since, and it belongs to one unlocked
 * session of one drive. An item in version 1 never comes here.
 *
 * A look is over once nobody shows the item: what is on its way then is called off, and what had no answer is asked
 * about again the next time. One with an answer isn't, until this person trusts others than before.
 */
export type VersionRow = Awaited<ReturnType<DriveClient['versions']>>[number];
export type LookedAt = Pick<
    DriveNode,
    'workspaceId' | 'id' | 'metadataSignature' | 'metadataRekey' | 'currentVersion' | 'integrity'
>;
/*
 * `late`: whoever waits to show it goes on, and an answer still counts. `over`: whoever looked had what there was.
 * `found`: what is said of it, while it is asked about again too.
 */
export type Look = { is: 'asked' | 'late' | 'answered' | 'over'; found: NodeIntegrity | null };
type Entry = {
    look: Look;
    node: DriveNode;
    version: VersionRow | undefined;
    shownBy: number;
    asking: AbortController | null;
};

/* How long whoever shows an item waits with showing it. */
const SHOWN_AFTER_MS = 10_000;

const signedIn = (record: Parameters<typeof isLongerRecord>[0]) => [
    record.signature,
    record.rekey?.signature,
    record.rekey?.origin.signature,
];
const recordsOf = (node: LookedAt, version = node.currentVersion) => [
    { signature: node.metadataSignature, rekey: node.metadataRekey },
    ...(version ? [{ signature: version.signature, rekey: version.rekey }] : []),
];
/* Whether there is anything to ask about it. */
export const isLookedAt = (node: LookedAt, version?: VersionRow) =>
    node.integrity !== null && recordsOf(node, version ?? node.currentVersion).some(isLongerRecord);
const keyOf = (node: LookedAt, version?: VersionRow) =>
    JSON.stringify([
        node.workspaceId,
        node.id,
        (version ?? node.currentVersion)?.id,
        ...recordsOf(node, version ?? node.currentVersion).flatMap(signedIn),
    ]);

const settled = ({ metadata, version }: NodeIntegrity) =>
    metadata !== 'unchecked' && version !== 'unchecked';
/*
 * What a look says where no answer came, of all there is to it: which of that lacks only an answer is the row's to
 * say (`withLook`), and its own check may not be in yet.
 */
const silence = (node: LookedAt, version?: VersionRow): NodeIntegrity => ({
    metadata: 'unchecked',
    version: (version ?? node.currentVersion) ? 'unchecked' : null,
    waits: { metadata: true, version: true, asked: true },
});

/*
 * What a row says of an item, with what a look found of the records that only lack what the server keeps beside them.
 * Whatever the row knows by itself stands, a record that is wrong first of all.
 */
export function withLook<T extends NodeIntegrity | Pending | null>(
    integrity: T,
    found: NodeIntegrity | null | undefined,
): T | NodeIntegrity {
    if (!found || !integrity) return integrity;
    if (integrity === PENDING) return found;
    const { waits, ...row } = integrity as NodeIntegrity;
    if (!waits || waits.asked) return integrity;
    const from = {
        metadata: waits.metadata ? found : row,
        version: waits.version ? found : row,
    };
    const still = {
        metadata: waits.metadata && found.waits?.metadata === true,
        version: waits.version && found.waits?.version === true,
    };
    const rekeyed = {
        metadata: from.metadata.rekeyed?.metadata ?? null,
        version: from.version.rekeyed?.version ?? null,
    };
    return {
        metadata: from.metadata.metadata,
        version: from.version.version,
        ...(row.via || found.via
            ? {
                  via: {
                      metadata: from.metadata.via?.metadata ?? null,
                      version: from.version.via?.version ?? null,
                  },
              }
            : {}),
        ...(rekeyed.metadata || rekeyed.version ? { rekeyed } : {}),
        ...(still.metadata || still.version ? { waits: { ...still, asked: true } } : {}),
    };
}

/* What there is to say of one version of a file, as `versions` lists it, and by what a look at that one found. */
export function versionIssues(version: VersionRow, found?: NodeIntegrity | null): IntegrityIssue[] {
    if (!version.integrity) return [];
    const own: NodeIntegrity = {
        // The file's name is said beside the file.
        metadata: 'verified',
        version: version.integrity,
        // A re-keyed version names its writer, or for a re-key of its own the re-keyer.
        ...(version.rekeyed ? { rekeyed: { metadata: null, version: version.rekeyed } } : {}),
        ...(version.waits ? { waits: { metadata: false, version: true } } : {}),
    };
    return integrityIssues({
        metadataSigner: null,
        currentVersion: version,
        integrity: withLook(own, found),
    });
}

/* `clear` ends it with the session. */
export function createLookedAt(lookAt: DriveClient['lookAt']) {
    const entries = new Map<string, Entry>();
    const listeners = new Set<() => void>();
    const say = () => {
        for (const listener of listeners) listener();
    };

    function become(entry: Entry, look: Look) {
        entry.look = look;
        say();
    }
    function ask(entry: Entry) {
        entry.asking?.abort();
        const asking = new AbortController();
        entry.asking = asking;
        const { node, version } = entry;
        const none = silence(node, version);
        const timer = setTimeout(
            () => become(entry, { is: 'late', found: entry.look.found ?? none }),
            SHOWN_AFTER_MS,
        );
        asking.signal.addEventListener('abort', () => clearTimeout(timer));
        become(entry, { is: 'asked', found: entry.look.found });
        const answer = (found: NodeIntegrity | null) => {
            if (entry.asking !== asking) return;
            clearTimeout(timer);
            entry.asking = null;
            const before = entry.look.found;
            // One known to be wrong stays that until an answer says otherwise.
            const stays = before && settled(before) && !(found && settled(found));
            become(entry, { is: 'answered', found: stays ? before : (found ?? before ?? none) });
        };
        lookAt(node, version, asking.signal).then(answer, () => answer(null));
    }
    function letGo(key: string) {
        const entry = entries.get(key);
        entry?.asking?.abort();
        if (entry) Object.assign(entry, { asking: null, look: { is: 'over', found: null } });
        entries.delete(key);
    }

    return {
        subscribe: (listener: () => void) => {
            listeners.add(listener);
            return () => void listeners.delete(listener);
        },
        keyOf,
        look: (node: LookedAt, version?: VersionRow) =>
            entries.size ? entries.get(keyOf(node, version))?.look : undefined,
        /* It is shown from here on, until what this returns is called: asked about unless it has an answer. */
        show(node: DriveNode, version?: VersionRow): () => void {
            const key = keyOf(node, version);
            const entry = entries.get(key) ?? {
                look: { is: 'over', found: null },
                node,
                version,
                shownBy: 0,
                asking: null,
            };
            entries.set(key, entry);
            entry.shownBy++;
            if (entry.look.is === 'over') ask(entry);
            let shown = true;
            return () => {
                if (!shown) return;
                shown = false;
                if (--entry.shownBy || entries.get(key) !== entry) return;
                entry.asking?.abort();
                entry.asking = null;
                const { is, found } = entry.look;
                if (!found) letGo(key);
                else if (is !== 'answered' || !settled(found)) entry.look = { is: 'over', found };
                say();
            };
        },
        /*
         * Try again was pressed on what a look found: once more. Where nobody shows the item, a row said it, and it
         * is asked about for as long as the viewer would wait.
         */
        again(node: LookedAt, version?: VersionRow) {
            const entry = entries.get(keyOf(node, version));
            if (!entry || entry.look.is === 'asked') return;
            if (entry.shownBy) return ask(entry);
            entry.look = { ...entry.look, is: 'over' };
            const over = () => {
                if (entry.look.is === 'asked') return;
                listeners.delete(over);
                done();
            };
            const done = this.show(entry.node, version);
            listeners.add(over);
            over();
        },
        /*
         * This person trusts others than before: what was good for them is judged anew, what is marked stays so till
         * then. A row that says somebody's name is wrong is asked about here, since nobody may open it again.
         */
        judgeAgain() {
            for (const [key, entry] of entries) {
                const { found } = entry.look;
                const marked = found && !integrityHolds(found);
                if (!entry.shownBy && !marked) {
                    letGo(key);
                    continue;
                }
                entry.look = { is: 'over', found: marked ? found : null };
                if (entry.shownBy) ask(entry);
                else if (found && settled(found)) this.again(entry.node, entry.version);
            }
            say();
        },
        /* A drive is let go of; without one, the session is over. */
        clear(workspaceId?: string) {
            for (const [key, entry] of entries)
                if (workspaceId === undefined || entry.node.workspaceId === workspaceId) letGo(key);
            say();
        },
    };
}
const HOLDS = ['verified', 'seen', 'saved-from-link', null];
const integrityHolds = ({ metadata, version }: NodeIntegrity) =>
    HOLDS.includes(metadata) && HOLDS.includes(version);
