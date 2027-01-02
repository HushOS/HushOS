import { uploadAudienceDigest } from '@hushos/crypto/backup-record';
import { checkName } from '@hushos/crypto/drive';
import type { ReadBack, ReadBackFile, TakenIn, WaitingFile } from '@hushos/drive/add-links-client';
import { DriveApiError, type WaitingFilesView } from '@hushos/drive/api';
import type { DriveNode } from '@hushos/drive/client';
import { audienceSaid, openerEntry, type Opener } from '@hushos/drive/openers';

/*
 * Taking in what came through links that let people add files: this person's own, and anybody's to a
 * family's folder (docs/editable-links-design.md 3 and 19). Looked for in rounds, each file put into the
 * folder its link is on, or set aside with why it can't be. Kept free of the app's Drive client (lib/drive/arrivals.ts
 * gives it what it asks through), so what is asked of whom is tested without one.
 */

export type FolderAt = { workspaceId: string; folderId: string };
/* A file's: its object's id is unique among all the drives. */
type Aside = FolderAt & {
    file: Exclude<WaitingFile, { error: 'wait' }>;
    /* `linkFolderId`: the folder its link is on, whatever other one was chosen since. */
    linkFolderId: string;
    /* This person says what becomes of it: they made the link, or manage the family. Others aren't told of it. */
    decides: boolean;
};
export type AsideFile = Aside &
    (
        | {
              /*
               * `unopened`: the link's keys don't open on this device, which says nothing of the file.
               * `later`: nor does it that only a later version of HushOS can open it. `damaged`: the file
               * itself. `folder`: it is fine, and the folder can't take it.
               */
              why: 'unopened' | 'later' | 'damaged' | 'folder';
          }
        /* Somebody can open the folder whom none of this account's devices noted: asked about first. */
        | { why: 'seen'; by: Opener[] }
    );
export type Arrivals = {
    /* How many files are being added, by folder. */
    adding: ReadonlyMap<string, number>;
    aside: readonly AsideFile[];
};
export const NO_ARRIVALS: Arrivals = { adding: new Map(), aside: [] };

type Opened = Extract<WaitingFile, { error?: undefined }>;
type Page = { files: WaitingFile[]; links: WaitingFilesView['links']; after: string | null };
/* A file made of one that waited, with what was sent, which it may have to be made of again. */
export type Made = ReadBackFile & { sent: Opened };
type Into = Pick<DriveNode, 'id' | 'workspaceId' | 'keyEpoch' | 'frozen'>;
export type TakingInParts = {
    /* The session the round began in is still the one here. */
    stands: () => boolean;
    waiting: (after?: string) => Promise<Page>;
    /* Whether this device may add to that drive now. While it may not, what is for it waits unsaid. */
    writable: (workspaceId: string) => boolean;
    /* The folder as the server has it now, whether it and all above it open here, and the names in it. */
    folder: (at: FolderAt) => Promise<{ folder: Into; opens: boolean; names: Set<string> }>;
    openers: (folder: Into) => Promise<Opener[]>;
    groupOf: (workspaceId: string) => string | null;
    /* Whether this person made that link, or manages the family whose folder it is on. */
    decides: (link: WaitingFilesView['links'][number]) => boolean;
    /* Reads the last piece of it: false for a damaged one, and it throws where that couldn't be told. */
    prove: (file: Opened) => Promise<boolean>;
    takeIn: (
        folder: Into,
        files: { file: Opened; name: string }[],
        audience: string,
        /* Throws where nothing may be sent any more: asked as the request leaves. */
        beforeSend: () => void,
    ) => Promise<TakenIn[]>;
    /*
     * Reads files back that were made of what was sent, and lets go of what was sent for those that are the same.
     * One that isn't is made again in its place, as `again` says: null to leave it.
     */
    readBack: (
        workspaceId: string,
        files: Made[],
        beforeSend: () => void,
        again: (
            file: Made,
            folderId: string,
        ) => Promise<{ folder: Into; audience: string; name: string } | null>,
    ) => Promise<ReadBack[]>;
    freeName: (name: string, taken: Set<string>) => string;
    /* Files landed in it. */
    landed: (folder: Into) => void;
};

/* What a file is called whose sender's page gave it no name an item may have. */
export const NAMELESS = 'Unnamed file';
/* Read at once, each up to 8 MB. */
const PROVEN_AT_ONCE = 3;

/* What the folder can't take, now or later; the rest is worth another try by itself. */
const NOT_THERE = new Set(['not-found', 'frozen', 'too-deep', 'policy']);

/* Why one that wasn't opened is set aside. */
const WHY = { link: 'unopened', file: 'damaged', later: 'later' } as const;

/* What is left for the next round is said to nobody but whoever works on this: it may be a fault of ours. */
export function unheard(error: unknown) {
    if (import.meta.env.DEV) console.warn('Left for the next round of taking in.', error);
}

const objectOf = ({ file }: Pick<Aside, 'file'>) => file.file.objectId;
/*
 * Those that are answered together: one folder's, for one reason, and where it is who can open it, for
 * the very same people. `key` names all of that, whichever files there are.
 */
export function asideGroups(aside: readonly AsideFile[]) {
    const groups = new Map<string, AsideFile[]>();
    for (const one of aside) {
        const by = one.why === 'seen' ? one.by.map(openerEntry).sort() : [];
        const key = [one.why, one.decides, one.folderId, ...by].join(' ');
        groups.set(key, [...(groups.get(key) ?? []), one]);
    }
    return [...groups].map(([key, files]) => ({ key, files }));
}
/* Whether these are the same files, in whatever order. */
export const sameFiles = (one: readonly AsideFile[], other: readonly AsideFile[]) =>
    one.length === other.length &&
    one.every((file) => other.some((also) => objectOf(also) === objectOf(file)));

/*
 * Deletes these for good, one after another. `refused` is asked before each and again as its request
 * leaves: what it answers is why nothing more goes. Nothing goes, nor is said, once the session is over.
 */
export async function deleteEach(
    files: readonly AsideFile[],
    parts: {
        stands: () => boolean;
        refused: (workspaceId: string) => string | null;
        remove: (file: AsideFile, beforeSend: () => void) => Promise<void>;
        gone: (file: AsideFile) => void;
    },
) {
    for (const one of files) {
        const check = () => {
            const refused = parts.refused(one.workspaceId);
            if (!parts.stands() || refused) throw new Error(refused ?? 'This session is over.');
        };
        try {
            check();
            await parts.remove(one, check);
        } catch (error) {
            if (!parts.stands()) return;
            throw error;
        }
        if (!parts.stands()) return;
        parts.gone(one);
    }
}

/*
 * Of a folder: those for it, and those its links brought. Who can open it is asked of whoever has it open;
 * what couldn't be added is said to who decides about it.
 */
export const asideIn = ({ aside }: Arrivals, folderId: string) =>
    aside.filter(
        (one) =>
            (one.linkFolderId === folderId || one.folderId === folderId) &&
            (one.decides || one.why === 'seen'),
    );
/* On Home: never that question of a family's folder, which another member's device may be able to answer. */
export const asideAnywhere = (
    { aside }: Arrivals,
    inFamily: (workspaceId: string) => boolean = () => false,
) => aside.filter((one) => one.decides && (one.why !== 'seen' || !inFamily(one.workspaceId)));

export function createTakingIn(changed: (now: Arrivals) => void) {
    let now = NO_ARRIVALS;
    /* What the person said, for as long as the page is open: where a file goes instead, by object, */
    const instead = new Map<string, FolderAt>();
    /* and who may see what comes into a folder. */
    const agreed = new Map<string, Set<string>>();

    function show(next: Partial<Arrivals>) {
        now = { ...now, ...next };
        changed(now);
    }
    function setAside(files: AsideFile[]) {
        const ids = new Set(files.map(objectOf));
        show({ aside: [...now.aside.filter((one) => !ids.has(objectOf(one))), ...files] });
    }
    const settled = (ids: ReadonlySet<string>) => {
        if (now.aside.some((one) => ids.has(objectOf(one))))
            show({ aside: now.aside.filter((one) => !ids.has(objectOf(one))) });
    };
    function adding(folderId: string, by: number) {
        const count = (now.adding.get(folderId) ?? 0) + by;
        const next = new Map(now.adding);
        if (count > 0) next.set(folderId, count);
        else next.delete(folderId);
        show({ adding: next });
    }

    /* Looks through all that waits, once. */
    async function round(parts: TakingInParts) {
        const listed = new Set<string>();
        let after: string | undefined;
        do {
            const page = await parts.waiting(after);
            if (!parts.stands()) return;
            const links = new Map(page.links.map((link) => [link.id, link]));
            const places = new Map<string, { at: FolderAt; files: Aside[] }>();
            const made = new Map<string, Made[]>();
            for (const file of page.files) {
                const link = links.get(file.file.linkId);
                // A file of the folder already, which whoever made it never read back.
                if (link && file.file.taken) {
                    if (file.error === undefined)
                        made.set(file.workspaceId, [
                            ...(made.get(file.workspaceId) ?? []),
                            { file: file.file, ...file.file.taken, sent: file },
                        ]);
                    continue;
                }
                // For a folder in the Trash it waits unsaid: until the folder is back, or is deleted
                // for good, which deletes both.
                if (!link || link.trashed.length) continue;
                const linkFolderId = link.nodeId;
                listed.add(file.file.objectId);
                // Nothing can be said of it now: what was asked of it still stands, and answered, it waits for this.
                if (file.error === 'wait') continue;
                const at = instead.get(file.file.objectId) ?? {
                    workspaceId: file.workspaceId,
                    folderId: linkFolderId,
                };
                const place = places.get(at.folderId) ?? { at, files: [] };
                place.files.push({ ...at, file, linkFolderId, decides: parts.decides(link) });
                places.set(at.folderId, place);
            }
            for (const { at, files } of places.values()) {
                await into(parts, at, files);
                if (!parts.stands()) return;
            }
            for (const [workspaceId, files] of made) {
                await back(parts, workspaceId, files);
                if (!parts.stands()) return;
            }
            after = page.after ?? undefined;
        } while (after);
        // Taken in or deleted by another device or tab.
        settled(new Set(now.aside.map(objectOf).filter((id) => !listed.has(id))));
    }

    /* Reads these back. One that isn't what was sent, and one without an answer, is for another time. */
    async function back(parts: TakingInParts, workspaceId: string, files: Made[]) {
        if (!files.length || !parts.writable(workspaceId)) return;
        const check = () => {
            if (!parts.stands() || !parts.writable(workspaceId))
                throw new Error('This changed meanwhile.');
        };
        await parts
            .readBack(workspaceId, files, check, async (file, folderId) => {
                const { folder, opens, names } = await parts.folder({ workspaceId, folderId });
                if (folder.frozen || !opens) return null;
                const openers = await parts.openers(folder);
                // Asked about where files wait for that folder, never here.
                if (unasked(folder, openers).length || !(await parts.prove(file.sent))) return null;
                check();
                return {
                    folder,
                    audience: audienceOf(parts, folder, openers),
                    name: file.name ?? parts.freeName(file.sent.opened.name ?? NAMELESS, names),
                };
            })
            .catch(unheard);
    }
    /* Who can open the folder whom none of this account's devices noted, and whom the person said nothing of. */
    const unasked = (folder: Into, openers: Opener[]) =>
        openers.filter(
            (opener) =>
                opener.served && !opener.noted && !agreed.get(folder.id)?.has(openerEntry(opener)),
        );
    const audienceOf = (parts: TakingInParts, folder: Into, openers: Opener[]) =>
        uploadAudienceDigest(audienceSaid(openers, parts.groupOf(folder.workspaceId)));
    /* One folder's share of a page. */
    async function into(parts: TakingInParts, at: FolderAt, files: Aside[]) {
        // Not to be changed from here now: nothing is done with them, nor asked about them.
        if (!parts.writable(at.workspaceId)) return settled(new Set(files.map(objectOf)));
        const before = new Map(now.aside.map((one) => [objectOf(one), one.why]));
        const broken = files.filter(({ file }) => file.error !== undefined);
        if (broken.length)
            setAside(
                broken.map((one) => ({
                    ...one,
                    why: WHY[one.file.error!],
                })),
            );
        const sound = files.filter(
            (one) => one.file.error === undefined && before.get(objectOf(one)) !== 'damaged',
        );
        if (!sound.length) return;
        // What was set aside before is tried again without a word.
        const fresh = sound.filter((one) => !before.has(objectOf(one))).length;
        if (fresh) adding(at.folderId, fresh);
        try {
            await take(parts, at, sound);
        } catch (error) {
            // No answer, or not now: at the next round.
            unheard(error);
        } finally {
            if (fresh) adding(at.folderId, -fresh);
        }
    }
    async function take(parts: TakingInParts, at: FolderAt, files: Aside[]) {
        // Not one the person sent elsewhere since: the round they asked for takes it there.
        const stillHere = (one: Aside) =>
            (instead.get(objectOf(one)) ?? one).folderId === at.folderId;
        const cantHold = () =>
            setAside(files.filter(stillHere).map((one) => ({ ...one, why: 'folder' as const })));
        let there;
        try {
            there = await parts.folder(at);
        } catch (error) {
            if (error instanceof DriveApiError && error.status === 404 && parts.stands())
                cantHold();
            throw error;
        }
        const { folder, opens, names } = there;
        if (!parts.stands()) return;
        if (folder.frozen || !opens) return cantHold();

        const openers = await parts.openers(folder);
        if (!parts.stands()) return;
        const by = unasked(folder, openers);
        if (by.length)
            return setAside(files.filter(stillHere).map((one) => ({ ...one, why: 'seen', by })));

        const whole: (Aside & { file: Opened; name: string })[] = [];
        const nameless: AsideFile[] = [];
        for (const one of await proven(parts, files)) {
            const name = parts.freeName(one.file.opened.name ?? NAMELESS, names);
            try {
                names.add(checkName(name));
                whole.push({ ...one, name });
            } catch {
                nameless.push({ ...one, why: 'folder' });
            }
        }
        if (nameless.length) setAside(nameless);
        if (!whole.length || !parts.stands()) return;
        const answers = await parts.takeIn(
            folder,
            whole.map(({ file, name }) => ({ file, name })),
            audienceOf(parts, folder, openers),
            () => {
                if (!parts.stands() || !parts.writable(at.workspaceId) || !whole.every(stillHere))
                    throw new Error('This changed meanwhile.');
            },
        );
        if (!parts.stands()) return;
        const done = new Set<string>();
        const refused: AsideFile[] = [];
        for (const [index, answer] of answers.entries()) {
            const one = whole[index]!;
            if (answer.status === 'unsealed') refused.push({ ...one, why: 'folder' });
            // It goes again at the next round, as it was.
            else if (answer.status === 'unanswered') continue;
            else if (answer.status !== 'refused') done.add(objectOf(one));
            else if (NOT_THERE.has(answer.code)) refused.push({ ...one, why: 'folder' });
            else if (answer.code === 'invalid') refused.push({ ...one, why: 'damaged' });
        }
        settled(done);
        if (refused.length) setAside(refused);
        const taken = answers.flatMap((answer, index): Made[] => {
            if (answer.status !== 'taken' || answer.takenSeq === undefined) return [];
            const { node, takenSeq, name } = answer;
            const { file: sent } = whole[index]!;
            const versionId = node.currentVersion?.id;
            return versionId
                ? [{ file: sent.file, nodeId: node.id, versionId, takenSeq, name, sent }]
                : [];
        });
        if (answers.some(({ status }) => status === 'taken')) parts.landed(folder);
        await back(parts, at.workspaceId, taken);
    }
    /* Those whose sizes hold; a damaged one is set aside, and one that couldn't be read waits. */
    async function proven(parts: TakingInParts, files: Aside[]) {
        const verdicts: (boolean | null)[] = [];
        let next = 0;
        await Promise.all(
            Array.from({ length: PROVEN_AT_ONCE }, async () => {
                while (next < files.length && parts.stands()) {
                    const index = next++;
                    verdicts[index] = await parts
                        .prove(files[index]!.file as Opened)
                        .catch(() => null);
                }
            }),
        );
        if (!parts.stands()) return [];
        const damaged = files.filter((_, index) => verdicts[index] === false);
        if (damaged.length) setAside(damaged.map((one) => ({ ...one, why: 'damaged' })));
        return files
            .filter((_, index) => verdicts[index] === true)
            .map((one) => ({ ...one, file: one.file as Opened }));
    }

    return {
        round,
        /* Where these go at the next round. A folder of the drive they were sent to. */
        choose(files: readonly AsideFile[], at: FolderAt) {
            for (const one of files)
                if (one.workspaceId === at.workspaceId) instead.set(objectOf(one), at);
        },
        /* Whoever these were set aside for may see what comes into the folder they are shown for. */
        agree(files: readonly AsideFile[]) {
            for (const one of files) {
                instead.set(objectOf(one), {
                    workspaceId: one.workspaceId,
                    folderId: one.folderId,
                });
                if (one.why === 'seen')
                    agreed.set(
                        one.folderId,
                        new Set([...(agreed.get(one.folderId) ?? []), ...one.by.map(openerEntry)]),
                    );
            }
        },
        /* Deleted for good. */
        gone: (files: readonly AsideFile[]) => settled(new Set(files.map(objectOf))),
        /* A family folder this device let go of: what was for it is nobody's to answer here. */
        left: (workspaceId: string) =>
            settled(
                new Set(now.aside.filter((one) => one.workspaceId === workspaceId).map(objectOf)),
            ),
        /* A lock or a sign-out. */
        forget() {
            instead.clear();
            agreed.clear();
            now = NO_ARRIVALS;
            changed(now);
        },
    };
}
