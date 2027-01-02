import type { DropDetails, DriveNodeEnvelopes, OpenedSentFile, PhotoDetails } from '@hushos/crypto';
import { ADD_LINKS_DOCUMENT } from '@hushos/crypto/add-links-document';
import { newId } from '@hushos/crypto/ids';
import {
    DriveApiError,
    servedDocument,
    type PartUrls,
    type AddLinksView,
    type AddLinkView,
    type AddPageApi,
    type AddressView,
    type AudienceDigest,
    type DriveApi,
    type OpenAddLinkView,
    type ReportCategory,
    type SendFileInput,
    type SentFileBox,
    type TakeInInput,
    type WaitingFilesView,
    type TakenInView,
    type Unanswered,
    type WaitingFileView,
} from './api';
import type { DriveNode, Rpc } from './client';
import { addressOf } from './file-address';
import { CONTENT_SUITE, DRIVE_ENVELOPE_SUITE } from './protocol';
import { SignedTooLongAgo } from './signed-writes';
import { holdFolder } from './walk-holds';
import { grantRefused } from './write-gate';

/*
 * Links that let people add files (docs/editable-links-design.md 3), as a client uses them: making and
 * managing them and taking in what came (part of the Drive client), and the visitor's page, which has
 * no account. Every key stays in the worker (@hushos/crypto, session-add-links.ts).
 */

/* What a link's maker chooses. */
export type AddLinkChoices = {
    /* Shown to whoever opens it; '' for none. */
    title: string;
    password: string | null;
    /* Bytes; null for no limit of its own. */
    spaceLimit: bigint | null;
    expiresAt: string;
};
/* A file that waits, with what its sender says of it: `error` for one that can't be added. */
export type WaitingFile = { file: WaitingFileView; workspaceId: string } & (
    | { opened: OpenedSentFile; error?: undefined }
    /*
     * `link`: the link's record doesn't open on this device, which says nothing of the file. Nor does
     * `later`: only a later version of HushOS can open it.
     */
    | { opened?: undefined; error: 'link' | 'file' | 'later' }
    /* Only the link's record opens it, and the settings key for that isn't open now: for another time. */
    | { opened?: undefined; error: 'wait' }
);

/*
 * What became of one, or `here`: its object is a file's in that drive already, and stays that one's.
 * `unsealed`: this device couldn't make a file of it, where it could of others beside it.
 */
export type TakenIn =
    /* `name`: of one that this very request made, what it was called. */
    | (TakenInView & { name?: string })
    | Unanswered
    | { id: string; status: 'here'; nodeId: string }
    | { id: string; status: 'unsealed' };

/*
 * A file that was made of one that waited, to be read back: `name` where this device made it. `same`: it is
 * what was sent, and what was sent has gone. `wrong`: it isn't, or doesn't open. `unknown`: no answer.
 */
export type ReadBackFile = {
    file: Pick<WaitingFileView, 'id' | 'linkId' | 'objectId'>;
    nodeId: string;
    versionId: string;
    takenSeq: number;
    name?: string;
};
export type ReadBack = 'same' | 'wrong' | 'unknown';

/* Where a file goes that is sealed anew, as the person knows who can open it there, and what it is called. */
export type MendAt = {
    folder: Pick<DriveNode, 'id' | 'workspaceId' | 'keyEpoch'>;
    audience: AudienceDigest;
    name: string;
    photo: Omit<PhotoDetails, 'fingerprint'>;
};

/* The highest version of each family folder's list of links that this device has read, kept for the next time. */
export type LinksSeen = {
    read(workspaceId: string): number;
    raise(workspaceId: string, version: number): void;
};

/* A file's row as the server has it, with the form it is sealed in. */
type ServedRow = DriveNodeEnvelopes & { envelopeSuite: number };
/* A batch's requests, by object: null for one that couldn't be sealed. */
type Sealed = Map<string, TakeInInput | null>;
/* One of them. None: whoever sealed them saw it in the drive, which has changed again. */
function requestOf(sealed: Sealed, objectId: string) {
    const request = sealed.get(objectId);
    if (request === undefined) throw new Error('This changed meanwhile. Try again.');
    return request;
}

const isOf = ({ node, versionSignature }: TakeInInput, { signatures }: SignedTooLongAgo) =>
    [node.metadataSignature, versionSignature].some((signature) => signatures.includes(signature));

/*
 * What of a link only the folder's list opens: a manager's of somebody else's, or its maker's own that a
 * manager gave another password since. Null where this account's own record does, or nothing.
 */
const byList = ({ maker, manage }: AddLinkView) =>
    maker ? (maker.recordGeneration === undefined ? null : maker) : (manage ?? null);
/* What the server compares before another link takes its place. */
const asShown = (link: AddLinkView) => {
    const { generation, title } = (link.maker ?? link.manage)!;
    const { id, spaceLimit, expiresAt, choice } = link;
    return { id, generation, title, spaceLimit, expiresAt, since: choice?.since ?? null };
};
const makers = (workspaceId: string, link: AddLinkView) => {
    if (!link.maker) throw new Error('Only whoever made this link can change it.');
    const { generation, record, title } = link.maker;
    return {
        at: { workspaceId, nodeId: link.nodeId, linkId: link.id, generation, record },
        title,
    };
};
/* What a list that a later version of HushOS wrote says to whoever needs it. */
const LINKS_LATER = 'Update HushOS to use this folder’s links.';
/* How often a change is made on the list as it is, before it is somebody's to ask for again. */
const LIST_TRIES = 3;
const decimal = (bytes: bigint | null) => bytes?.toString() ?? null;

/* The maker's half, for `createDriveClient`, which lends it the ways it asks and writes. */
export function createMakersLinks(drive: {
    worker: Rpc;
    rpc: Rpc;
    /* Reads, and writes that name what they seal for: both confirm the drive first (`ready`). */
    api: DriveApi;
    /* One write of the gated api (`sendAdmitted`). */
    send<T>(
        workspaceId: string,
        send: (server: DriveApi) => Promise<T>,
        check?: () => void,
    ): Promise<T>;
    /* The account here, once its settings key is open in the worker. `create`: a first one may be made. */
    keyholder(create: boolean): Promise<string>;
    epochs(workspaceId: string, count: number): Promise<number>;
    ready(workspaceId: string): Promise<void>;
    /*
     * The item each object in the drive is the current version of, moved ones and the Trash included,
     * from the device's own copy of the drive. Throws while that isn't whole.
     */
    filed(workspaceId: string): Promise<Map<string, string>>;
    /*
     * This device's copy of the drive brought up to the server's, then a file's row in it as it was served,
     * wherever it is by now, with that version of it: null for one that isn't there, or not yet.
     */
    rows(workspaceId: string): Promise<
        (
            nodeId: string,
            versionId: string,
        ) => Promise<{
            changeSeq: number;
            row: ServedRow;
        } | null>
    >;
    /*
     * The same row asked of the server at this moment, past any copy this device keeps, with its current
     * version: null unless it is still as it was at `changeSeq`.
     */
    rowNow(
        workspaceId: string,
        nodeId: string,
        changeSeq: number,
    ): Promise<{ parentId: string | null; row: ServedRow } | null>;
    /* The account here, without its settings key. */
    account(): string;
    /* This account's own drive, where no list of links is kept. */
    own(): string | undefined;
    seen: LinksSeen | undefined;
}) {
    const { rpc, api } = drive;
    /*
     * What the server was asked to take in, by object, until it said what became of it or the drive
     * shows it. Sent again as it was: under new ids the server couldn't tell that it had done it. Held
     * from the first moment, the sealing still to come, so that two batches at once ask for a file in
     * one way, a batch's in one entry. `lost`: those sent of which it isn't known what came.
     */
    type Asked = {
        folderId: string;
        sealed: Promise<Sealed>;
        /* What each is called in there. */
        names: ReadonlyMap<string, string>;
        lost: Set<string>;
    };
    let asked = new Map<string, Asked>();
    /* Files sealed anew here, by object: once each, or two devices that differ would do it in turns for ever. */
    const mended = new Set<string>();

    async function createAddLink(
        folder: DriveNode,
        choices: AddLinkChoices,
        /* Throws to send nothing: asked again where the request leaves. */
        beforeSend?: () => void,
    ) {
        const { workspaceId } = folder;
        if (workspaceId === drive.own()) return makeAddLink(folder, choices, beforeSend);
        return overAgain(async () => {
            // The list before the links: one made in between is then on the newer list, and this is refused.
            const list = await linksOf(workspaceId);
            const over = list.at ? await overIn(workspaceId, list) : [];
            return makeAddLink(folder, choices, beforeSend, { list, over });
        });
    }
    /*
     * A new address for a link of a family's folder: another link on that folder, with the space and end date of
     * the old one, which ends in the same call. Its files that still wait stay the old one's. What password and
     * title it has is said by whoever asks, since of one with a password nobody here knows either.
     */
    const renewAddLink = (
        workspaceId: string,
        link: AddLinkView,
        { password, title }: Pick<AddLinkChoices, 'password' | 'title'>,
        beforeSend?: () => void,
    ) =>
        overAgain(async () => {
            const list = await linksOf(workspaceId);
            const over = list.at ? await overIn(workspaceId, list) : [];
            const spaceLimit = link.spaceLimit === null ? null : BigInt(link.spaceLimit);
            return makeAddLink(
                { id: link.nodeId, workspaceId },
                { password, title, spaceLimit, expiresAt: link.expiresAt },
                beforeSend,
                { list, over, replaces: link },
            );
        });
    /*
     * A change to a family's folder's list, made again on the newer one where another device was first:
     * never what was made of the older list, nor the two put together.
     */
    async function overAgain<T>(change: () => Promise<T>) {
        for (let tries = 1; ; tries++)
            try {
                return await change();
            } catch (error) {
                const first = error instanceof DriveApiError && error.code === 'stale';
                if (!first || tries === LIST_TRIES) throw error;
            }
    }
    /* Those on the list that need it no more: the server names every link that does. */
    async function overIn(workspaceId: string, { links }: FolderLinks) {
        if (!links.length) return [];
        const now = await api.driveAddLinks(workspaceId);
        const needed = new Set([...now.links, ...now.ended].map(({ id }) => id));
        return links.map(({ linkId }) => linkId).filter((linkId) => !needed.has(linkId));
    }
    async function makeAddLink(
        folder: Pick<DriveNode, 'id' | 'workspaceId'>,
        choices: AddLinkChoices,
        beforeSend?: () => void,
        {
            list,
            over,
            replaces,
        }: { list?: FolderLinks; over?: string[]; replaces?: AddLinkView } = {},
    ) {
        if (list && !list.at) throw new Error(LINKS_LATER);
        const userId = await drive.keyholder(true);
        const { workspaceId } = folder;
        const { id: linkId, seed: linkIdSeed } = await newId('link', workspaceId);
        const {
            token,
            secret,
            links: document,
            ...seal
        } = await rpc('driveAddLinkMake', {
            userId,
            workspaceId,
            nodeId: folder.id,
            linkId,
            password: choices.password,
            title: choices.title,
            ...(list?.at
                ? { links: { ...list.at, over, ...(replaces ? { newAddress: true } : {}) } }
                : {}),
        });
        let link: AddLinkView;
        try {
            ({ link } = await drive.send(
                workspaceId,
                (server) =>
                    server.createAddLink(workspaceId, folder.id, {
                        ...seal,
                        linkId,
                        linkIdSeed,
                        token,
                        spaceLimit: decimal(choices.spaceLimit),
                        expiresAt: choices.expiresAt,
                        ...(document ? { document } : {}),
                        ...(replaces ? { replaces: asShown(replaces) } : {}),
                    }),
                beforeSend,
            ));
        } catch (error) {
            // Without an answer it may be made all the same: the old address is over then, and this is the new one.
            if (!replaces || grantRefused(error)) throw error;
            const now = await api.driveAddLinks(workspaceId).catch(() => null);
            const made = now?.links.find(({ id }) => id === linkId);
            if (!made) throw error;
            link = made;
        }
        if (document) drive.seen?.raise(workspaceId, document.over + 1);
        return { link, token, secret };
    }
    /* A folder's live links, and what each it has or had could undo. */
    const addLinks = (folder: Pick<DriveNode, 'id' | 'workspaceId'>) =>
        api.addLinks(folder.workspaceId, folder.id);
    /* Every live link of a drive, whatever folder it is on. */
    const driveLinks = async (workspaceId: string) => (await api.driveAddLinks(workspaceId)).links;
    /*
     * The titles of links, in their order: '' for none, null for one that isn't this person's to see, has a
     * password somebody else gave it, or doesn't open here. One's own open by their records, the others in
     * a family's folder by its list, which fails for its links alone.
     */
    async function addLinkTitles(links: { workspaceId: string; link: AddLinkView }[]) {
        const titles = links.map((): string | null => null);
        const own = links.flatMap(({ link }, at) => (link.maker && !byList(link) ? [at] : []));
        if (own.length) {
            const userId = await drive.keyholder(false);
            const opened = await rpc('driveAddLinkTitles', {
                userId,
                links: own.map((at) => {
                    const { at: mine, title } = makers(links[at]!.workspaceId, links[at]!.link);
                    return { ...mine, title };
                }),
            });
            for (const [index, at] of own.entries()) titles[at] = opened.titles[index] ?? null;
        }
        const listed = links.flatMap(({ workspaceId, link }, at) => {
            const now = link.hasPassword ? null : byList(link);
            return now ? [{ workspaceId, link, at, now }] : [];
        });
        for (const workspaceId of new Set(listed.map((one) => one.workspaceId))) {
            const some = listed.filter((one) => one.workspaceId === workspaceId);
            const opened = await listedTitles(workspaceId, some).catch(() => null);
            for (const [index, { at }] of some.entries()) titles[at] = opened?.[index] ?? null;
        }
        return titles;
    }
    async function listedTitles(
        workspaceId: string,
        links: { link: AddLinkView; now: NonNullable<ReturnType<typeof byList>> }[],
    ) {
        const { at } = await linksOf(workspaceId);
        if (!at) return null;
        const { titles } = await rpc('driveAddLinkTitlesByList', {
            ...at,
            links: links.map(({ link, now: { generation, salt, title } }) => ({
                linkId: link.id,
                nodeId: link.nodeId,
                generation,
                salt,
                title,
            })),
        });
        return titles;
    }
    /*
     * The whole address of one's own link; in a family's folder of anybody's, by the folder's list, and of one's
     * own that a manager gave another password.
     */
    async function addLinkUrl(workspaceId: string, link: AddLinkView, origin: string) {
        const inFamily = workspaceId !== drive.own();
        if (inFamily && (!link.maker || byList(link))) {
            const { at } = await linksOf(workspaceId);
            if (!at) throw new Error(LINKS_LATER);
            const { token, secret } = await rpc('driveAddLinkAddress', {
                ...at,
                linkId: link.id,
                nodeId: link.nodeId,
            });
            return addPageUrl(origin, token, secret);
        }
        const userId = await drive.keyholder(false);
        const { at } = makers(workspaceId, link);
        const { token, secret } = await rpc('driveAddLinkSecret', { userId, ...at });
        return addPageUrl(origin, token, secret);
    }
    /* What was left out stays. A new password ends every page that is open; the address stays. */
    async function updateAddLink(
        workspaceId: string,
        link: AddLinkView,
        change: Partial<AddLinkChoices>,
    ) {
        try {
            return await sendChange(workspaceId, link, change);
        } catch (error) {
            // A new password seals the title again: another device's newer one is read first.
            if (!(error instanceof DriveApiError) || error.code !== 'stale') throw error;
            const { links } = await addLinks({ id: link.nodeId, workspaceId });
            const now = links.find(({ id }) => id === link.id);
            const [before, after] = [link.maker ?? link.manage, now?.maker ?? now?.manage];
            const titleAlone =
                after?.generation === before?.generation && after?.title !== before?.title;
            if (!now || !titleAlone) throw error;
            return sendChange(workspaceId, now, change);
        }
    }
    async function sendChange(
        workspaceId: string,
        link: AddLinkView,
        change: Partial<AddLinkChoices>,
    ) {
        const { password, title, spaceLimit, expiresAt } = change;
        const now = byList(link) ?? makers(workspaceId, link).at;
        const sealed =
            password === undefined && title === undefined
                ? {}
                : await sealChange(workspaceId, link, { password, title });
        const sealedTitle = (link.maker ?? link.manage)!.title;
        const { link: changed } = await drive.send(workspaceId, (server) =>
            server.updateAddLink(workspaceId, link.id, {
                generation: now.generation,
                ...sealed,
                ...('seal' in sealed && title === undefined ? { titleWas: sealedTitle } : {}),
                ...(spaceLimit === undefined ? {} : { spaceLimit: decimal(spaceLimit) }),
                ...(expiresAt === undefined ? {} : { expiresAt }),
            }),
        );
        return changed;
    }
    async function sealChange(
        workspaceId: string,
        link: AddLinkView,
        change: Pick<Partial<AddLinkChoices>, 'password' | 'title'>,
    ) {
        const now = byList(link);
        if (!now) {
            const { at, title: sealedTitle } = makers(workspaceId, link);
            const userId = await drive.keyholder(false);
            return rpc('driveAddLinkChange', { userId, ...at, ...change, sealedTitle });
        }
        const { at } = await linksOf(workspaceId);
        if (!at) throw new Error(LINKS_LATER);
        return rpc('driveAddLinkChangeByList', {
            ...at,
            linkId: link.id,
            nodeId: link.nodeId,
            generation: now.generation,
            salt: now.salt,
            sealedTitle: now.title,
            ...change,
            // Its maker sends a record of their own with a new password.
            ...(link.maker ? { userId: await drive.keyholder(false) } : {}),
        });
    }
    /* A manager's: the link goes on as it is, by the choice they were shown. `stale` where that is another by now. */
    async function keepAddLink(
        workspaceId: string,
        link: Pick<AddLinkView, 'id' | 'choice'>,
        beforeSend?: () => void,
    ) {
        const since = link.choice!.since;
        const { link: kept } = await drive.send(
            workspaceId,
            (server) => server.keepAddLink(workspaceId, link.id, since),
            beforeSend,
        );
        return kept;
    }
    /* The link as it was shown, never its id alone: `stale` where it waits for another choice by now, or for none. */
    const stopAddLink = (workspaceId: string, link: AddLinkView) =>
        drive.send(workspaceId, (server) =>
            server.stopAddLink(workspaceId, link.id, link.choice?.since ?? null),
        );
    /*
     * Turns it off, deletes what waits and moves what is still the link's alone to the Trash. The link as it was
     * shown too, or what its row said of one that is over.
     */
    const undoAddLink = (
        workspaceId: string,
        shown: AddLinkView | AddLinksView['undo'][number],
        waitingUntil: string | null,
    ) => {
        const [linkId, since] =
            'linkId' in shown
                ? [shown.linkId, shown.since]
                : [shown.id, shown.choice?.since ?? null];
        return drive.send(workspaceId, (server) =>
            server.undoAddLink(workspaceId, linkId, waitingUntil, since),
        );
    };

    /*
     * A page of what waits in every drive, opened in the worker, which holds it until it is let go.
     * `family` says which family folders stand open here: with it, what came through anybody's links to
     * those is there too, opened by the folder's list. What is for another folder is left out, as is
     * what is for one whose list this device is behind on: nothing can be said of it here.
     */
    async function waitingFiles(after?: string, family?: (workspaceId: string) => boolean) {
        if (!family) {
            const page = await api.waitingFiles(after);
            return { files: await openWaiting(page), links: page.links, after: page.after };
        }
        const page = await api.waitingFiles(after, true);
        const own = drive.own();
        const theirs = new Set(
            page.links.flatMap(({ workspaceId }) => (workspaceId === own ? [] : [workspaceId])),
        );
        const lists = new Map<string, FolderLinks>();
        for (const workspaceId of theirs)
            if (family(workspaceId)) {
                const list = await linksOf(workspaceId).catch(() => null);
                if (list) lists.set(workspaceId, list);
            }
        const links = page.links.filter(
            ({ workspaceId }) => workspaceId === own || lists.has(workspaceId),
        );
        const here = new Set(links.map(({ id }) => id));
        const files = page.files.filter(({ linkId }) => here.has(linkId));
        const opened = await openWaiting({ ...page, links, files }, lists);
        return { files: opened, links, after: page.after };
    }
    /* A family's folder's list of links as the server has it now, as the worker takes it, and what it is. */
    async function linksOf(workspaceId: string) {
        const served = servedDocument(await api.document(workspaceId, ADD_LINKS_DOCUMENT));
        // Sealed in a way that only a later version knows.
        if (served && served.envelopeSuite !== DRIVE_ENVELOPE_SUITE)
            return { at: null, state: 'later' as const, links: [] };
        if (served && served.workspaceKeyVersion === undefined)
            throw new Error('The server’s answer was incomplete. Try again.');
        const at = {
            workspaceId,
            row: served && {
                version: served.version,
                workspaceKeyVersion: served.workspaceKeyVersion!,
                envelope: served.envelope,
            },
            seen: drive.seen?.read(workspaceId) ?? 0,
        };
        const read = await rpc('driveAddLinksRead', at);
        drive.seen?.raise(workspaceId, read.seen);
        return { at, state: read.state, links: read.links };
    }
    type FolderLinks = Awaited<ReturnType<typeof linksOf>>;
    /*
     * Keeps a family's folder's list: takes out the links that need it no more, and puts back what this account's own
     * records say of links that are missing or aren't what they were. Then a live link that isn't on it takes
     * nothing any more, where whoever made it is gone: nobody could open what it brings. That is for a manager's
     * device alone (`gone`, who is in the family no more by its member list asked for now), and only by a list it
     * read whole.
     */
    async function tidyAddLinks(
        workspaceId: string,
        {
            gone,
            beforeSend,
        }: { gone?: () => Promise<(userId: string) => boolean>; beforeSend?: () => void },
    ) {
        await overAgain(async () => {
            // Once more after a write, on the list as it is then: what is left to do waits for no other time.
            for (let tries = 1; tries <= LIST_TRIES; tries++) {
                const list = await linksOf(workspaceId);
                if (!list.at) return;
                const now = await api.driveAddLinks(workspaceId);
                const needed = new Set([...now.links, ...now.ended].map(({ id }) => id));
                const own = now.links.flatMap((link) => {
                    if (!link.maker) return [];
                    const { at } = makers(workspaceId, link);
                    return [{ ...at, generation: link.maker.recordGeneration ?? at.generation }];
                });
                // Without the settings key the rest is done all the same.
                const userId = own.length ? await drive.keyholder(false).catch(() => null) : null;
                const { write } = await rpc('driveAddLinksWrite', {
                    ...list.at,
                    over: list.links.map(({ linkId }) => linkId).filter((id) => !needed.has(id)),
                    ...(userId ? { own: { userId, links: own } } : {}),
                });
                if (write) {
                    const { over: version, envelope, workspaceKeyVersion: keyVersion } = write;
                    const input = { version, envelope, keyVersion };
                    await drive.send(
                        workspaceId,
                        (server) => server.putDocument(workspaceId, ADD_LINKS_DOCUMENT, input),
                        beforeSend,
                    );
                    drive.seen?.raise(workspaceId, version + 1);
                    continue;
                }
                if (!gone || list.state !== 'here') return;
                const { version } = list.at.row!;
                const listed = new Set(list.links.map(({ linkId }) => linkId));
                const missing = now.links.filter(
                    (link) => !listed.has(link.id) && !link.maker && link.choice?.after !== 'lost',
                );
                if (!missing.length) return;
                const isGone = await gone();
                for (const link of missing)
                    if (isGone(link.madeById))
                        await drive.send(
                            workspaceId,
                            (server) => server.loseAddLink(workspaceId, link.id, version),
                            beforeSend,
                        );
                return;
            }
        });
    }
    /*
     * How many wait by link, everybody's, where this account may delete: for what is said
     * before something goes that takes them with it. `trash` as DriveApi's.
     */
    const waitingCounts = async (trash?: { workspaceId: string; upTo?: string }) =>
        (await api.waitingCounts(trash)).links;
    async function openWaiting(
        { links, files }: WaitingFilesView,
        lists: ReadonlyMap<string, FolderLinks> = new Map(),
    ): Promise<WaitingFile[]> {
        if (!files.length) return [];
        // The settings key is for the records of one's own links alone: without it, what a folder's list opens
        // is opened all the same, and the worker says what has to wait.
        if (links.some(({ record }) => record !== undefined))
            await drive.keyholder(false).catch(() => {});
        const { files: opened } = await rpc('driveSentOpen', {
            userId: drive.account(),
            links: links.map(({ id, workspaceId, nodeId, generation, record }) => ({
                linkId: id,
                workspaceId,
                nodeId,
                // Only its maker is given these.
                ...(generation === undefined || record === undefined ? {} : { generation, record }),
            })),
            families: [...lists.values()].flatMap(({ at }) => at ?? []),
            files,
        });
        const drives = new Map(links.map(({ id, workspaceId }) => [id, workspaceId]));
        return files.flatMap((file, at): WaitingFile[] => {
            const workspaceId = drives.get(file.linkId);
            const said = opened[at];
            if (!workspaceId || !said) return [];
            if (!('error' in said)) return [{ file, workspaceId, opened: said }];
            // A list that a later version wrote: what opens this is in there, for that version.
            const later = said.error === 'link' && lists.get(workspaceId)?.state === 'later';
            const error = later ? 'later' : said.error;
            return [error === 'wait' ? { file, workspaceId, error } : { file, workspaceId, error }];
        });
    }
    /*
     * Reads the last chunk of a file that waits, which proves its sizes: without it the file isn't
     * taken in. False for one that is damaged; it throws where it couldn't be told. Once proven, it isn't
     * read again for as long as the worker holds it as it was.
     */
    async function proveWaiting(file: Pick<WaitingFileView, 'objectId'> & AddressView) {
        const reader = `sent:${crypto.randomUUID()}`;
        const { chunkCount, proven } = await rpc('driveSentRead', {
            reader,
            objectId: file.objectId,
        });
        try {
            if (proven) return true;
            const read = await rpc(
                'driveDownloadChunk',
                { reader, index: chunkCount - 1, ...addressOf(file) },
                { idleTimeoutMs: 120_000 },
            );
            if (!read.ok && !read.damaged) throw new Error(read.message);
            return read.ok;
        } finally {
            await drive.worker('driveDownloadClose', { reader }).catch(() => {});
        }
    }
    /*
     * Makes files of `folder` out of proven ones, up to MAX_UPLOAD_BATCH, in the drive their link is in.
     * `name` is theirs, or another where that one is taken. `audience` says who can open the folder,
     * as the person knows it (AudienceDigest): where somebody else can, that file is refused with the list.
     * One whose object the drive has is left alone, whatever the server lists. One whose answer was
     * lost goes again as it was, whatever name is asked for now, unless another folder is: then it is asked
     * for anew once the drive shows that nothing came of it, and the server makes one file of the two.
     * Answers in the order given.
     */
    async function takeIn(
        folder: Pick<DriveNode, 'id' | 'workspaceId' | 'keyEpoch'>,
        files: {
            file: Pick<WaitingFileView, 'id' | 'linkId' | 'objectId'>;
            name: string;
            photo: Omit<PhotoDetails, 'fingerprint'>;
        }[],
        audience: AudienceDigest,
        /* Throws to send nothing: asked again where the request leaves. */
        beforeSend?: () => void,
        anew = false,
    ): Promise<TakenIn[]> {
        const { workspaceId } = folder;
        // A lock begins another one: what comes of these then is nobody's any more.
        const held = asked;
        const filing = drive.filed(workspaceId);
        const fresh = files.filter(({ file: { objectId } }) => {
            const before = held.get(objectId);
            return !before || (before.lost.has(objectId) && before.folderId !== folder.id);
        });
        const sealed = filing.then((filed) =>
            sealTakeIn(
                folder,
                fresh.filter(({ file }) => !filed.has(file.objectId)),
                audience,
            ),
        );
        // Heard below, unless something before it failed.
        sealed.catch(() => {});
        const mine: Asked = {
            folderId: folder.id,
            sealed,
            names: new Map(fresh.map(({ file, name }) => [file.objectId, name])),
            lost: new Set(),
        };
        for (const { file } of fresh) held.set(file.objectId, mine);
        const batch = files.map(({ file }) => ({ file, entry: held.get(file.objectId)! }));
        const forget = (some: typeof batch) => {
            for (const { file, entry } of some)
                if (held.get(file.objectId) === entry) held.delete(file.objectId);
        };
        /* No answer came for these: they go again as they were. */
        const mayHaveLanded = (some: typeof batch) => {
            for (const { file, entry } of some) {
                entry.lost.add(file.objectId);
                held.set(file.objectId, entry);
            }
        };

        let filed: Map<string, string>;
        let requests: Sealed;
        try {
            filed = await filing;
            for (const objectId of held.keys()) if (filed.has(objectId)) held.delete(objectId);
            requests = new Map(
                await Promise.all(
                    batch
                        .filter(({ file }) => !filed.has(file.objectId))
                        .map(async ({ file: { objectId }, entry }) => {
                            return [objectId, requestOf(await entry.sealed, objectId)] as const;
                        }),
                ),
            );
        } catch (error) {
            forget(batch.filter(({ entry }) => entry === mine));
            throw error;
        }
        const unsealed = batch.filter(({ file }) => requests.get(file.objectId) === null);
        forget(unsealed);
        const coming = batch.filter(({ file }) => requests.get(file.objectId));
        const sending = coming.map(({ file }) => requests.get(file.objectId)!);
        let answers: (TakenInView | Unanswered)[] = [];
        let left = false;
        if (coming.length)
            try {
                const send = (server: DriveApi) => {
                    left = true;
                    return server.takeIn(workspaceId, workspaceId !== drive.own(), sending);
                };
                answers = (await drive.send(workspaceId, send, beforeSend)).results;
            } catch (error) {
                // What is too old to go as it was is sealed anew, and the others with it go as they were. That one of
                // them landed long ago is no matter: its ids are the same again, and the server says that it is there.
                if (!anew && error instanceof SignedTooLongAgo) {
                    forget(coming.filter(({ file }) => isOf(requests.get(file.objectId)!, error)));
                    return takeIn(folder, files, audience, beforeSend, true);
                }
                if (!left || grantRefused(error))
                    // Nothing came of these, but of one sent before it may have.
                    forget(
                        coming.filter(
                            ({ file, entry }) => entry === mine && !entry.lost.has(file.objectId),
                        ),
                    );
                else mayHaveLanded(coming);
                throw error;
            }
        const said = new Map(coming.map(({ file }, at) => [file.objectId, answers[at]!]));
        // As it was sealed, which for one that went again is the name of the first time.
        const names = new Map<string, string>();
        for (const { file, entry } of coming) {
            const name = entry.names.get(file.objectId);
            if (name !== undefined) names.set(file.objectId, name);
        }
        const saidOf = ({ file }: (typeof batch)[number]) => said.get(file.objectId)?.status;
        forget(coming.filter((one) => saidOf(one) === 'refused'));
        mayHaveLanded(coming.filter((one) => saidOf(one) === 'unanswered'));
        await forgetWaiting(
            files.filter(({ file: { objectId } }) => {
                const answer = said.get(objectId);
                return (
                    filed.has(objectId) ||
                    answer?.status === 'gone' ||
                    // What is to be read back is held against what was sent first (`readBack`).
                    (answer?.status === 'taken' && answer.takenSeq === undefined)
                );
            }),
        );
        return files.map(({ file }) => {
            const nodeId = filed.get(file.objectId);
            if (nodeId) return { id: file.id, status: 'here', nodeId };
            const answer = said.get(file.objectId);
            if (!answer) return { id: file.id, status: 'unsealed' };
            const sent = requests.get(file.objectId);
            const ours =
                answer.status === 'taken' && answer.node.keyEnvelope === sent?.node.keyEnvelope;
            return ours ? { ...answer, name: names.get(file.objectId)! } : answer;
        });
    }
    /*
     * Reads files back that were made of what was sent, as every device gets them, and holds each against what was
     * sent. What was sent goes only for one that opens as the same: without an answer, or where this
     * device can't tell, nothing does, and somebody's device looks at it again later.
     *
     * One that isn't what was sent, asked of the server once more, is sealed anew in its place, once, where
     * `mendAt` says how, and read back again. One that this fails for holds up none of the others: it stays, for
     * the next time it is listed, and the error is thrown once all have been looked at.
     */
    async function readBack<F extends ReadBackFile>(
        workspaceId: string,
        files: F[],
        beforeSend?: () => void,
        mendAt?: (file: F, folderId: string) => Promise<MendAt | null>,
    ): Promise<ReadBack[]> {
        if (!files.length) return [];
        try {
            const first = await compare(workspaceId, files);
            await close(
                workspaceId,
                files.filter((_, index) => first[index] === 'same'),
                beforeSend,
            );
            const failed: unknown[] = [];
            for (const [index, file] of files.entries()) {
                if (first[index] !== 'wrong' || !mendAt) continue;
                try {
                    const again = await mend(workspaceId, file, beforeSend, mendAt);
                    if (!again) continue;
                    const [now] = await compare(workspaceId, [again]);
                    if (now === 'same') await close(workspaceId, [again], beforeSend);
                    first[index] = now!;
                } catch (error) {
                    failed.push(error);
                }
            }
            if (failed.length) throw failed[0];
            return first;
        } finally {
            await forgetWaiting(files);
        }
    }
    /* Each against what was sent, by the row this device's feed brings. */
    async function compare(workspaceId: string, files: readonly ReadBackFile[]) {
        const rowOf = await drive.rows(workspaceId);
        const out: ReadBack[] = [];
        for (const one of files) {
            const found = await rowOf(one.nodeId, one.versionId);
            // From before it was sealed as this names it.
            const known = found && found.changeSeq >= one.takenSeq;
            out.push(known ? await isWhatWasSent(workspaceId, one, found.row) : 'unknown');
        }
        return out;
    }
    async function isWhatWasSent(
        workspaceId: string,
        { file, name }: ReadBackFile,
        node: ServedRow,
    ): Promise<ReadBack> {
        const { is } = await rpc('driveSentCheck', {
            workspaceId,
            objectId: file.objectId,
            node,
            ...(name !== undefined && node.metadataVersion === 1 ? { name } : {}),
        });
        return is === 'same' || is === 'unknown' ? is : 'wrong';
    }
    async function close(
        workspaceId: string,
        files: readonly ReadBackFile[],
        beforeSend?: () => void,
    ) {
        if (!files.length) return;
        const closing = files.map(({ file: { id, linkId, objectId }, takenSeq }) => ({
            id,
            linkId,
            objectId,
            takenSeq,
        }));
        await drive.send(
            workspaceId,
            (server) => server.closeTaken(workspaceId, closing),
            beforeSend,
        );
    }
    /*
     * Seals one anew under the same ids, in its place. Null where it is left: done here before, changed by
     * anybody since (the server asks that too), or it opens after all from the server's own answer. Refused,
     * it wasn't done, and may be at another time.
     */
    async function mend<F extends ReadBackFile>(
        workspaceId: string,
        file: F,
        beforeSend: (() => void) | undefined,
        mendAt: (file: F, folderId: string) => Promise<MendAt | null>,
    ): Promise<ReadBackFile | null> {
        const { objectId } = file.file;
        if (mended.has(objectId)) return null;
        const now = await drive.rowNow(workspaceId, file.nodeId, file.takenSeq);
        if (!now?.parentId || (await isWhatWasSent(workspaceId, file, now.row)) !== 'wrong')
            return null;
        const at = await mendAt(file, now.parentId);
        if (!at) return null;
        const { folder, audience, name, photo } = at;
        const sealed = await sealTakeIn(folder, [{ file: file.file, name, photo }], audience);
        const request = { ...sealed.get(objectId)!, mends: now.row.keyEnvelope };
        const { results } = await drive
            .send(
                workspaceId,
                (server) => {
                    mended.add(objectId);
                    return server.takeIn(workspaceId, true, [request]);
                },
                beforeSend,
            )
            .catch((error: unknown) => {
                if (grantRefused(error) || error instanceof SignedTooLongAgo)
                    mended.delete(objectId);
                throw error;
            });
        const [answer] = results;
        if (answer?.status === 'refused') mended.delete(objectId);
        if (answer?.status !== 'taken' || answer.takenSeq === undefined) return null;
        // Another device's, maybe, which had another name for it.
        const ours = answer.node.keyEnvelope === request.node.keyEnvelope;
        const { file: sent, nodeId, versionId } = file;
        const { takenSeq } = answer;
        return { file: sent, nodeId, versionId, takenSeq, ...(ours ? { name } : {}) };
    }
    async function sealTakeIn(
        folder: Parameters<typeof takeIn>[0],
        files: Parameters<typeof takeIn>[1],
        audience: AudienceDigest,
    ): Promise<Sealed> {
        if (!files.length) return new Map();
        const { workspaceId } = folder;
        const from = await drive.epochs(workspaceId, files.length);
        // Confirmed before the hold is taken: nothing waits on the server holding a key change up.
        await drive.ready(workspaceId);
        return holdFolder(drive.worker, workspaceId, folder, async () => {
            const out: Sealed = new Map();
            const failed: unknown[] = [];
            const seal = async (at: number) => {
                const { file, name, photo } = files[at]!;
                const place = {
                    parentId: folder.id,
                    parentKeyEpoch: folder.keyEpoch,
                    keyEpoch: from + at,
                };
                // Its ids are the worker's to say: the same on every device that takes this file in.
                const { node, version, contentKeyEnvelope, versionSignature, keyId, ...envelopes } =
                    await rpc('driveSentTakeIn', {
                        workspaceId,
                        objectId: file.objectId,
                        node: place,
                        name,
                        photo,
                    });
                out.set(file.objectId, {
                    linkId: file.linkId,
                    id: file.id,
                    audience,
                    node: { ...place, id: node.id, idSeed: node.seed, ...envelopes },
                    versionId: version.id,
                    versionIdSeed: version.seed,
                    contentKeyEnvelope,
                    keyId,
                    versionSignature,
                });
            };
            // One that can't be sealed doesn't hold up the others. None can: that is no file's doing.
            for (const [at, { file }] of files.entries())
                await seal(at).catch((error: unknown) => {
                    failed.push(error);
                    out.set(file.objectId, null);
                });
            if (failed.length === files.length) throw failed[0];
            return out;
        });
    }
    async function forgetWaiting(files: { file: Pick<WaitingFileView, 'objectId'> }[]) {
        const objectIds = files.map(({ file }) => file.objectId);
        if (objectIds.length) await drive.worker('driveSentForget', { objectIds }).catch(() => {});
    }
    /* Deletes one that waits, for good. */
    async function deleteWaiting(
        { file, workspaceId }: Pick<WaitingFile, 'file' | 'workspaceId'>,
        /* Throws to send nothing: asked again where the request leaves. */
        beforeSend?: () => void,
    ) {
        await drive.send(
            workspaceId,
            (server) => server.deleteWaiting(workspaceId, file.linkId, file.id),
            beforeSend,
        );
        await forgetWaiting([{ file }]);
    }

    return {
        createAddLink,
        renewAddLink,
        addLinks,
        driveLinks,
        addLinkTitles,
        keepAddLink,
        addLinkUrl,
        updateAddLink,
        stopAddLink,
        undoAddLink,
        waitingFiles,
        waitingCounts,
        proveWaiting,
        takeIn,
        readBack,
        tidyAddLinks,
        deleteWaiting,
        forgetWaiting,
        /* A lock: what was asked for is another session's. */
        forgetAsked: () => {
            asked = new Map();
            mended.clear();
        },
    };
}

/* Not `/s/`: released apps open every address there themselves, and don't know this kind. */
export function addPageUrl(origin: string, token: string, secret: string) {
    return `${origin}/add/${token}#${secret}`;
}

export type AddPage = Awaited<ReturnType<typeof openAddPage>>;
/*
 * A visitor's page, once the address and the password have opened it: refused before anything but the
 * token was sent when the password is wrong or the keys aren't the ones the address names. `served` is
 * what the server just said of the link, to save asking it twice.
 */
export async function openAddPage(
    rpc: Rpc,
    api: AddPageApi,
    { token, secret, password }: { token: string; secret: string; password: string | null },
    served?: OpenAddLinkView,
) {
    const { link } = served ?? (await api.open(token));
    const { id: linkId, workspaceId } = link;
    const { title, pass } = await rpc('driveAddPageOpen', {
        workspaceId,
        linkId,
        secret,
        password,
        salt: link.salt,
        box: link.box,
        title: link.title,
    });

    let { ticket } = await api.visit(token, { pass });
    let asking: Promise<void> | undefined;
    /*
     * One request of the visit. Its ticket ends after half an hour, which the server says and not this
     * device's clock: then the page shows the pass again, once for all that wait, and the visit and its
     * uploads go on. With a password changed since, that is refused and says so.
     */
    async function visiting<T>(ask: (ticket: string) => Promise<T>): Promise<T> {
        const shown = ticket;
        try {
            return await ask(shown);
        } catch (error) {
            const over =
                error instanceof DriveApiError &&
                error.status === 403 &&
                error.code === 'forbidden';
            if (!over) throw error;
            // Another request may have a new one by now.
            if (ticket === shown) {
                asking ??= api
                    .visit(token, { pass, ticket: shown })
                    .then((next) => {
                        ticket = next.ticket;
                    })
                    .finally(() => {
                        asking = undefined;
                    });
                await asking;
            }
            return ask(ticket);
        }
    }

    /*
     * Seals one file's key and details for the link's maker: its box, for `complete`. Between that and
     * `begin` its chunks are encrypted and sent as any upload's (driveUploadEncrypt, driveUploadSend, by
     * `objectId`).
     */
    async function prepare(
        plaintextSize: number,
        details: DropDetails,
        thumbnail?: Uint8Array | null,
    ): Promise<{ file: Omit<SendFileInput, 'ticket'>; box: SentFileBox }> {
        const { id: objectId, seed: objectIdSeed } = await newId('object', workspaceId);
        const id = crypto.randomUUID();
        const { keyEnvelope, body, ...sealed } = await rpc('driveSentPrepare', {
            workspaceId,
            linkId,
            dropId: id,
            objectId,
            plaintextSize,
            thumbnail,
            details,
        });
        return {
            file: {
                id,
                objectId,
                objectIdSeed,
                contentSuite: CONTENT_SUITE,
                ...sealed,
                ciphertextSize: String(sealed.ciphertextSize),
            },
            box: { keyEnvelope, body },
        };
    }
    /*
     * Reports this page to whoever runs the server, with its title's key sealed to them and nothing
     * else: no file and nothing of the folder, which the page doesn't know.
     */
    async function report(input: {
        category: ReportCategory;
        reason: string;
        reporterEmail: string | null;
        operators: Awaited<ReturnType<DriveApi['reportOperators']>>['operators'];
    }) {
        const { operators, ...said } = input;
        if (!operators.length) throw new Error('Nobody here can take reports yet.');
        const { id, seed } = await newId('report', workspaceId);
        const { envelopes } = await rpc('driveSealPageReport', {
            workspaceId,
            linkId,
            reportId: id,
            operators,
        });
        const keys = envelopes.map((e) => ({
            operatorUserId: e.userId,
            keyEnvelope: e.keyEnvelope,
        }));
        return visiting((ticket) =>
            api.report(token, {
                id,
                reportIdSeed: seed,
                ...said,
                ticket,
                title: link.title,
                keys,
            }),
        );
    }

    return {
        title,
        prepare,
        /* Begins its upload. Asked again because the answer was lost, it goes on with the one that began. */
        begin: (file: Omit<SendFileInput, 'ticket'>): Promise<PartUrls> =>
            visiting((ticket) => api.begin(token, { ...file, ticket })),
        partUrls: (id: string, from: number, count: number) =>
            visiting((ticket) => api.partUrls(token, id, { ticket, from, count })),
        /* Asked again it must be with the same box: another is refused. */
        complete: (
            { id, objectId }: { id: string; objectId: string },
            box: SentFileBox,
            parts: { partNumber: number; etag: string }[],
        ) => visiting((ticket) => api.complete(token, id, { ticket, objectId, ...box, parts })),
        cancel: (id: string) => visiting((ticket) => api.cancel(token, id, { ticket })),
        report,
    };
}
