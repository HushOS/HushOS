import {
    signedNodeOf,
    type DriveClient,
    type DriveNode,
    type SignedRow,
} from '@hushos/drive/client';
import { signsLonger } from '@hushos/drive/named-records';
import {
    PENDING,
    recordIssues,
    type IntegrityIssue,
    type NodeIntegrity,
    type Pending,
    type RekeyNote,
} from '@hushos/drive/trust';

/*
 * The items somebody looked at, each asked about alone: a file in the viewer, an earlier version opened from its list,
 * the item Info shows (DriveClient's `lookAt`). A list never asks, and says by this what is known: rows, viewer and
 * Info say the same of an item, and a late answer reaches them all.
 *
 * Kept is what came for an item, the worker's last whole check by it and since when it is asked about. What is said of
 * it, and whether whoever opens it waits, `shownAs` works out of those each time and nobody keeps. A check is always the
 * whole one by whom this person trusts then, in the place of the one before: with others trusted, or a family that
 * changed, everything is judged again and the server hears nothing. It is asked as somebody opens an item of which
 * something is missing, or presses Try again, and by nothing a check says: that would tell it whom this person trusts.
 *
 * An item goes by all that a check goes by, so what is said is never of a record the server words differently since,
 * under the same signature too, and it belongs to one unlocked session of one drive. One in version 1 never comes here.
 */
export type VersionRow = Awaited<ReturnType<DriveClient['versions']>>[number];
export type LookedAt = SignedRow & Pick<DriveNode, 'workspaceId' | 'currentVersion' | 'integrity'>;
/*
 * `asked`: since when whoever shows it waits for a check, null once that is over. `answer`: the last check of it, and
 * whether nothing was missing for that very one.
 */
export type Look = {
    asked: number | null;
    answer: Awaited<ReturnType<ReturnType<DriveClient['lookAt']>['judge']>> | null;
};
type Entry = {
    look: Look;
    node: DriveNode;
    evidence: ReturnType<DriveClient['lookAt']>;
    shownBy: number;
    asking: AbortController | null;
    /* Ends the wait of whoever shows it. Runs for as long as `asked` says there is one. */
    timer: ReturnType<typeof setTimeout> | undefined;
    /* The last time it was judged: what an earlier one says after it is of others trusted, or of less that came. */
    turn: number;
};

/* How long whoever shows an item waits with showing it. What comes later still counts. */
const SHOWN_AFTER_MS = 10_000;

/* What is signed of it, as it is checked: with that version, or the present one. */
function signedOf(node: LookedAt, version?: VersionRow | null) {
    const row = version ? { ...node, keyEpoch: version.keyEpoch } : node;
    const one = version ?? node.currentVersion;
    return signedNodeOf(row, one ? [one] : []);
}
/* Whether there is anything to ask about it. */
export const isLookedAt = (node: LookedAt, version?: VersionRow | null) =>
    node.integrity !== null && signsLonger(signedOf(node, version));
const keyOf = (node: LookedAt, version?: VersionRow) =>
    JSON.stringify([node.workspaceId, signedOf(node, version)]);

/* Whether a check by itself still lacks something the server may bring. */
export const waitsStill = (checks: LookedAt['integrity']) =>
    checks === PENDING ||
    [
        checks?.waits?.metadata,
        checks?.waits?.version,
        checks?.rekeyed?.metadata?.waits,
        checks?.rekeyed?.version?.waits,
    ].some(Boolean);

/*
 * What an item says now, and whether whoever opens it still waits to show it: from its row as listed, what a look at it
 * has, and the time. Kept by nobody.
 *
 * - The check of the row and that of the look are of the same signed records. Of two that lack nothing the one made at
 *   the later trust counts, for the better or the worse; at the same, the row's.
 * - A check that lacks something never takes the place of one that doesn't. Where the row's lacks something, the look's
 *   counts whatever it found.
 * - Waiting is only what was asked about, less than ten seconds ago, and isn't whole.
 * - Nobody waits any more and there is no check: it is unchecked for want of an answer.
 */
export function shownAs<T extends LookedAt['integrity']>(
    { integrity: own, currentVersion }: { integrity: T; currentVersion: unknown },
    look: Look | undefined,
    now: number,
): { checks: T | NodeIntegrity; waiting: boolean } {
    if (!look || own === null) return { checks: own, waiting: false };
    const { asked, answer } = look;
    if (!waitsStill(own)) {
        const later = answer?.whole && trustOf(answer.checks) > trustOf(own as NodeIntegrity);
        return { checks: later ? answer.checks : own, waiting: false };
    }
    const waiting = asked !== null && now - asked < SHOWN_AFTER_MS && !answer?.whole;
    if (answer) return { checks: answer.checks, waiting };
    return {
        checks: waiting ? own : unanswered(own as NodeIntegrity | Pending, !!currentVersion),
        waiting,
    };
}
const trustOf = (checks: NodeIntegrity) => checks.trust ?? 0;
/*
 * An item with what is said of it now in the place of its row's check. That is the last word: what somebody made of it
 * since (a draft of another text is unchecked, lib/editor/editor-marks.ts) no look may take back, so it goes to
 * `JudgedMark`, and `UnverifiedMark`, which looks for itself, doesn't take it.
 */
declare const SAID: unique symbol;
export type Judged<T> = T & { readonly [SAID]: true };
export type Listed = { readonly [SAID]?: never };
export const withLook = <T extends LookedAt>(node: T, look: Look | undefined) =>
    ({ ...node, integrity: shownAs(node, look, Date.now()).checks }) as Judged<T>;
/* The same check, with no answer to what it still waits for. */
function unanswered(own: NodeIntegrity | Pending, hasVersion: boolean): NodeIntegrity {
    const none = (waits: unknown) => (waits ? 'unanswered' : null);
    if (own === PENDING)
        return {
            metadata: 'unchecked',
            version: hasVersion ? 'unchecked' : null,
            waits: { metadata: 'unanswered', version: none(hasVersion) },
        };
    const { waits, rekeyed } = own;
    const note = (of: RekeyNote | null) =>
        of && (of.waits ? { ...of, waits: 'unanswered' as const } : of);
    return {
        ...own,
        ...(waits && { waits: { metadata: none(waits.metadata), version: none(waits.version) } }),
        ...(rekeyed && {
            rekeyed: { metadata: note(rekeyed.metadata), version: note(rekeyed.version) },
        }),
    };
}
/* One version's own check, as `versions` lists it, in the form of an item's: the file's name is said beside the file. */
export const versionChecks = (version: VersionRow): NodeIntegrity | null =>
    version.integrity && {
        metadata: 'verified',
        version: version.integrity,
        ...(version.rekeyed ? { rekeyed: { metadata: null, version: version.rekeyed } } : {}),
        ...(version.waits ? { waits: { metadata: null, version: 'unasked' } } : {}),
        ...(version.trust === undefined ? {} : { trust: version.trust }),
    };
/*
 * The file as of one version, for the viewer and a download: its bytes, and its own check, never the one of the row
 * in the folder. Not checked yet until that is in.
 */
export function fileAsOf(
    node: DriveNode,
    version: NonNullable<DriveNode['currentVersion']> & Pick<VersionRow, 'keyEpoch' | 'content'>,
    check: Pick<VersionRow, 'integrity' | 'rekeyed' | 'waits' | 'trust'> | undefined,
): DriveNode {
    const { integrity } = node;
    return {
        ...node,
        // The one that opened it, which a key change since the row was listed left behind.
        keyEpoch: version.keyEpoch,
        currentVersion: version,
        content: version.content,
        integrity: !integrity
            ? null
            : integrity === PENDING || !check
              ? PENDING
              : {
                    metadata: integrity.metadata,
                    version: check.integrity,
                    rekeyed: {
                        metadata: integrity.rekeyed?.metadata ?? null,
                        version: check.rekeyed,
                    },
                    waits: {
                        metadata: integrity.waits?.metadata ?? null,
                        version: check.waits ? 'unasked' : null,
                    },
                    trust: Math.min(integrity.trust ?? 0, check.trust ?? 0),
                },
    };
}
/* Who a check of one version names, with what a look at that one found. */
export function versionVerdict(version: VersionRow, look?: Look) {
    const own = { integrity: versionChecks(version), currentVersion: version };
    const { checks } = shownAs(own, look, Date.now());
    return {
        integrity: checks?.version ?? null,
        // A re-keyed version names its writer, or for a re-key of its own the re-keyer.
        rekeyed: checks?.rekeyed?.version ?? null,
        waits: checks?.waits?.version ?? null,
    };
}
/* What there is to say of one version of a file: never what was found of the file's name with it. */
export function versionIssues(version: VersionRow, look?: Look): IntegrityIssue[] {
    const { integrity, rekeyed, waits } = versionVerdict(version, look);
    return integrity
        ? recordIssues('version', integrity, version.signer ?? null, rekeyed, waits)
        : [];
}

/* `clear` ends it with the session. */
export function createLookedAt(lookAt: DriveClient['lookAt']) {
    const entries = new Map<string, Entry>();
    const listeners = new Set<() => void>();
    /* How often whom this person trusts has changed: every check says at which it began (DriveClientOptions.trustAt). */
    let trust = 0;
    function become(entry: Entry, look: Look) {
        entry.look = look;
        for (const listener of listeners) listener();
    }

    function judge(entry: Entry) {
        const turn = ++entry.turn;
        entry.evidence.judge().then(
            (answer) => {
                if (turn !== entry.turn) return;
                // Nothing more comes for it: whoever shows it waits no longer.
                if (!entry.asking) clearTimeout(entry.timer);
                const asked = entry.asking ? entry.look.asked : null;
                become(entry, { asked, answer });
            },
            () => {},
        );
    }
    /* Whoever shows it waits from now on. After ten seconds it is judged by what came, unless nothing is asked any more. */
    function begin(entry: Entry) {
        stop(entry);
        entry.timer = setTimeout(() => {
            become(entry, { ...entry.look, asked: null });
            if (entry.asking) judge(entry);
        }, SHOWN_AFTER_MS);
        become(entry, { ...entry.look, asked: Date.now() });
    }
    function ask(entry: Entry) {
        begin(entry);
        const asking = new AbortController();
        entry.asking = asking;
        void entry.evidence.ask(asking.signal).then(() => {
            if (entry.asking !== asking) return;
            entry.asking = null;
            judge(entry);
        });
    }
    function stop(entry: Entry) {
        clearTimeout(entry.timer);
        entry.asking?.abort();
        entry.asking = null;
    }
    function letGo(key: string, entry: Entry) {
        stop(entry);
        entry.turn++;
        entries.delete(key);
        become(entry, { asked: null, answer: null });
    }
    /* It is shown from here on, until what this returns is called. */
    function hold(key: string, entry: Entry) {
        entries.set(key, entry);
        entry.shownBy++;
        let shown = true;
        return () => {
            if (!shown) return;
            shown = false;
            if (--entry.shownBy || entries.get(key) !== entry) return;
            // Nothing of a quick look stays. What had no answer is asked about again the next time.
            if (!entry.look.answer) return letGo(key, entry);
            stop(entry);
            become(entry, { ...entry.look, asked: null });
        };
    }

    return {
        trustAt: () => trust,
        subscribe: (listener: () => void) => {
            listeners.add(listener);
            return () => void listeners.delete(listener);
        },
        keyOf,
        look: (node: LookedAt, version?: VersionRow) =>
            entries.size ? entries.get(keyOf(node, version))?.look : undefined,
        /* Shows it, and asks for what is missing of it unless somebody else has it open. */
        show(node: DriveNode, version?: VersionRow): () => void {
            const key = keyOf(node, version);
            const entry = entries.get(key) ?? {
                look: { asked: null, answer: null },
                node,
                evidence: lookAt(node, version),
                shownBy: 0,
                asking: null,
                timer: undefined,
                turn: 0,
            };
            const done = hold(key, entry);
            if (entry.shownBy > 1) return done;
            if (!entry.evidence.whole()) ask(entry);
            else if (!entry.look.answer?.whole) {
                // All is here, and its last check hadn't all of that or couldn't be made.
                begin(entry);
                judge(entry);
            }
            return done;
        },
        /* Try again was pressed on what a look found, also on a row: once more, for as long as the viewer would wait. */
        again(node: LookedAt, version?: VersionRow) {
            const key = keyOf(node, version);
            const entry = entries.get(key);
            if (!entry || (entry.asking && entry.look.asked !== null)) return;
            const done = hold(key, entry);
            ask(entry);
            const over = () => {
                if (entry.look.asked !== null && entries.get(key) === entry) return;
                listeners.delete(over);
                done();
            };
            listeners.add(over);
        },
        /*
         * This person trusts others than before, or in this drive the family changed. Asks for nothing. What is still
         * asked about for the first time is judged as it comes.
         */
        judgeAgain(workspaceId?: string) {
            trust++;
            for (const entry of entries.values())
                if (entry.turn && [undefined, entry.node.workspaceId].includes(workspaceId))
                    judge(entry);
        },
        /* A drive is let go of; without one, the session is over. */
        clear(workspaceId?: string) {
            for (const [key, entry] of entries)
                if ([undefined, entry.node.workspaceId].includes(workspaceId)) letGo(key, entry);
        },
    };
}
