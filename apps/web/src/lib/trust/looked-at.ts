import {
    signedNodeOf,
    type DriveClient,
    type DriveNode,
    type SignedRow,
} from '@hushos/drive/client';
import { isLongerRecord } from '@hushos/drive/named-records';
import {
    integrityIssues,
    PENDING,
    type IntegrityIssue,
    type NodeIntegrity,
    type Pending,
    type RecordIntegrity,
} from '@hushos/drive/trust';
import { eachVerdict, joined, someVerdict } from '@hushos/drive/verdicts';

/*
 * What this page found of the items somebody looked at, each asked about alone: a file in the viewer, an earlier
 * version opened from its list, the item Info shows (DriveClient's `lookAt`). A list never asks, and says by this what
 * is known: rows, viewer and Info say the same of an item, and a late answer reaches them all.
 *
 * It goes by all that a check goes by, so what it says is never of a record the server words differently since, under
 * the same signature too, and it belongs to one unlocked session of one drive. An item in version 1 never comes here.
 *
 * A look is over once nobody shows the item: what is on its way then is called off, and what had no answer is asked
 * about again the next time. Only that asks, and a press on a mark. With others trusted than before, everything found
 * is judged again by what came for it then, and nothing is asked: the server would learn whose names this person had
 * found wrong.
 */
export type VersionRow = Awaited<ReturnType<DriveClient['versions']>>[number];
export type LookedAt = SignedRow & Pick<DriveNode, 'workspaceId' | 'currentVersion' | 'integrity'>;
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
    /* What `look.found` was found by, to judge it again. */
    judge: Looked['judge'] | null;
};
type Looked = Awaited<ReturnType<DriveClient['lookAt']>>;

/* How long whoever shows an item waits with showing it. */
const SHOWN_AFTER_MS = 10_000;

const recordsOf = (node: LookedAt, version = node.currentVersion) => [
    { signature: node.metadataSignature, rekey: node.metadataRekey },
    ...(version ? [{ signature: version.signature, rekey: version.rekey }] : []),
];
/* Whether there is anything to ask about it. */
export const isLookedAt = (node: LookedAt, version?: VersionRow) =>
    node.integrity !== null && recordsOf(node, version ?? node.currentVersion).some(isLongerRecord);
function keyOf(node: LookedAt, version?: VersionRow) {
    const row = version ? { ...node, keyEpoch: version.keyEpoch } : node;
    const one = version ?? node.currentVersion;
    return JSON.stringify([node.workspaceId, signedNodeOf(row, one ? [one] : [])]);
}

/* Whether a check by itself still lacks something the server may bring. */
export const waitsStill = (integrity: LookedAt['integrity']) =>
    integrity === PENDING ||
    (integrity !== null && someVerdict(integrity, ({ waits }) => waits !== null));
const settled = (found: NodeIntegrity) =>
    !someVerdict(found, ({ integrity }) => integrity === 'unchecked');
/*
 * What a look says where no answer came, of all there is to it: which of that lacks only an answer is the row's to
 * say (`withLook`), and its own check may not be in yet.
 */
const silence = (node: LookedAt, version = node.currentVersion): NodeIntegrity => ({
    metadata: 'unchecked',
    version: version ? 'unchecked' : null,
    waits: { metadata: 'unanswered', version: version ? 'unanswered' : null },
});
const GOOD: RecordIntegrity[] = ['verified', 'seen', 'saved-from-link'];
/* These checks, with every verdict that is `which` as if nobody had looked: what is said of it is the row's again. */
const without = (found: NodeIntegrity, which: RecordIntegrity[]) =>
    eachVerdict(found, (verdict) =>
        which.includes(verdict.integrity)
            ? { integrity: 'unchecked', via: null, waits: 'unasked' }
            : verdict,
    );

/* What a row says of an item, with what a look found of what the row's own check couldn't tell. */
export const withLook = <T extends NodeIntegrity | Pending | null>(
    integrity: T,
    found: NodeIntegrity | null | undefined,
): T | NodeIntegrity =>
    !found || !integrity
        ? integrity
        : integrity === PENDING
          ? found
          : joined(found, integrity as NodeIntegrity);
/* The same of one version, as `versions` lists it: the file's name is said beside the file. */
export const versionChecks = (version: VersionRow): NodeIntegrity | null =>
    version.integrity && {
        metadata: 'verified',
        version: version.integrity,
        // A re-keyed version names its writer, or for a re-key of its own the re-keyer.
        ...(version.rekeyed ? { rekeyed: { metadata: null, version: version.rekeyed } } : {}),
        ...(version.waits ? { waits: { metadata: null, version: 'unasked' } } : {}),
    };

/* Who a check of one version names, with what a look at that one found. */
export function versionVerdict(version: VersionRow, found?: NodeIntegrity | null) {
    const now = withLook(versionChecks(version), found);
    return { integrity: now?.version ?? null, rekeyed: now?.rekeyed?.version ?? null };
}
/* What there is to say of one version of a file, as `versions` lists it, and by what a look at that one found. */
export function versionIssues(version: VersionRow, found?: NodeIntegrity | null): IntegrityIssue[] {
    return integrityIssues({
        metadataSigner: null,
        currentVersion: version,
        integrity: withLook(versionChecks(version), found),
    });
}

/* `clear` ends it with the session. */
export function createLookedAt(lookAt: DriveClient['lookAt']) {
    const entries = new Map<string, Entry>();
    /* How often the people this person trusts changed. */
    let trusts = 0;
    const listeners = new Set<() => void>();
    const say = () => {
        for (const listener of listeners) listener();
    };

    function become(entry: Entry, look: Look) {
        entry.look = look;
        say();
    }
    const add = (entry: Entry, found: NodeIntegrity) =>
        entry.look.found ? joined(entry.look.found, found) : found;
    function ask(entry: Entry) {
        entry.asking?.abort();
        const asking = new AbortController();
        entry.asking = asking;
        const { node, version } = entry;
        const none = silence(node, version);
        const timer = setTimeout(
            () => become(entry, { is: 'late', found: add(entry, none) }),
            SHOWN_AFTER_MS,
        );
        asking.signal.addEventListener('abort', () => clearTimeout(timer));
        become(entry, { is: 'asked', found: entry.look.found });
        const answer = (looked: Looked | null) => {
            if (entry.asking !== asking) return;
            clearTimeout(timer);
            entry.asking = null;
            const before = entry.look.found;
            // What came before has all there is to judge by, where less came now.
            if (looked && (settled(looked.integrity) || !before || !settled(before)))
                entry.judge = looked.judge;
            become(entry, { is: 'answered', found: add(entry, looked?.integrity ?? none) });
        };
        lookAt(node, version, asking.signal)
            .then(newest(trusts))
            .then(answer, () => answer(null));
    }
    /* What was found once this person's trust had changed `by` times, judged by those trusted now. */
    const newest = (by: number) => async (looked: Looked) => {
        let { integrity } = looked;
        while (by !== trusts) {
            by = trusts;
            integrity = await looked.judge();
        }
        return { ...looked, integrity };
    };
    function letGo(key: string) {
        const entry = entries.get(key);
        entry?.asking?.abort();
        if (entry)
            Object.assign(entry, { asking: null, judge: null, look: { is: 'over', found: null } });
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
                judge: null,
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
         * This person trusts others than before: nothing is good any more, and what is marked stays so, until each is
         * judged by what came for it. What can't be is asked about as the item is next opened.
         */
        judgeAgain() {
            const by = ++trusts;
            for (const entry of entries.values()) {
                const { judge } = entry;
                const { found } = entry.look;
                if (!found) continue;
                const says = (now: NodeIntegrity) => {
                    const over = !entry.shownBy && !settled(now);
                    entry.look = { is: over ? 'over' : entry.look.is, found: now };
                };
                says(without(found, GOOD));
                judge?.().then(
                    (now) => {
                        if (by !== trusts || entry.judge !== judge) return;
                        says(add(entry, without(now, ['unchecked'])));
                        say();
                    },
                    () => {},
                );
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
