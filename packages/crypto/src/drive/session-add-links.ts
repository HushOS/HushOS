import { CryptoError, UnknownSuiteError, UnopenedError } from '../primitives/errors';
import type { NewId } from '../primitives/ids';
import { copyOf, decode, encode } from '../primitives/keys';
import {
    addFilesKeys,
    addFilesPass,
    addFilesPin,
    addFilesSecret,
    generateAddFilesSeed,
    openAddFilesBox,
    openDrop,
    openLinkTitle,
    openMakerRecord,
    openRecordsSeed,
    sealAddFilesBox,
    sealDrop,
    sealLinkTitle,
    sealMakerRecord,
    sentFileIds,
    sentSuiteKnown,
    type DropDetails,
    type FamilyKey,
    type MakerRecord,
    type OpenedDropDetails,
} from './add-files';
import {
    addLink,
    LINKS_LATER,
    pruneLinks,
    readAddLinks,
    tidyLinks,
    writeAddLinks,
    type AddLinkEntry,
    type AddLinks,
    type AddLinksDocument,
} from './add-links-document';
import {
    ciphertextSize,
    chunkCount,
    contentLength,
    CONTENT_SUITE,
    type VersionRecord,
} from './drive';
import {
    checkLinkPassword,
    generateLinkSalt,
    LINK_TOKEN_BYTES,
    linkKeyFrom,
    passwordKey,
} from './links';
import { sealPageReport, type ServedOperator } from './reports';

/*
 * Links that let people add files (docs/editable-links-design.md 3 and 17), in the worker: what their
 * maker's device seals and opens under the settings key, what a visitor's page opens with the address
 * and the password, and what was sent, held here until it is taken in or let go. The formats are
 * add-files.ts's; content keys and link keys stay on this side.
 *
 * In a family's folder what opens the files is the folder's too, in a sealed document that any
 * member's device reads (section 19, add-links-document.ts). It is opened and written here alone.
 */

/* A link as its maker has it from the server (AddLinkView, `maker`). */
export type MakersLink = {
    workspaceId: string;
    nodeId: string;
    linkId: string;
    generation: number;
    record: string;
};
/* One whose record isn't this account's, or isn't given: only a family's folder opens it. */
type OthersLink = Omit<MakersLink, 'generation' | 'record'>;

/*
 * A family's folder's list of links as the server has it: null for none. `seen`: the highest version
 * of it this device ever read, 0 before the first. The worker keeps what it reads itself too, and
 * refuses an older one: an entry taken out since would be there again.
 */
export type AddLinksAt = {
    workspaceId: string;
    row: { version: number; workspaceKeyVersion: number; envelope: string } | null;
    seen: number;
};
/*
 * The next one, to be stored over version `over` alone. Where another device was first the change is
 * asked for again on its list: what was made on an older one is never stored, nor put together with it.
 */
export type AddLinksWrite = { over: number; envelope: string; workspaceKeyVersion: number };

/* Everything a password goes into, as the server takes it. */
export type AddLinkSeal = {
    salt: string;
    box: string;
    title: string;
    makerRecord: string;
    passHash: string;
    hasPassword: boolean;
};
/* The same of a link that isn't this account's own: its maker's record is theirs alone to seal. */
export type AddLinkSealBy = Omit<AddLinkSeal, 'makerRecord'> & { makerRecord?: string };
/* A link of a family's folder as the server says it is: what opens it is the folder's list. */
type ListedLink = { linkId: string; nodeId: string; generation: number; salt: string };
/* A file that waits, as the server lists it (WaitingFileView). */
export type SentFile = {
    linkId: string;
    id: string;
    objectId: string;
    keyEnvelope: string;
    body: string;
    contentSuite: number;
    chunkCount: number;
    contentNonce: string;
    ciphertextSize: string;
};

export type AddLinkRequests = {
    /* The maker's half. The settings key must be open for `userId`. */
    driveAddLinkMake: {
        userId: string;
        workspaceId: string;
        nodeId: string;
        linkId: string;
        password: string | null;
        title: string;
        /*
         * In a family's folder: its list, to be stored with the link, without the links in `over`.
         * `newAddress`: this one takes the place of another, which counts towards no limit but the room.
         */
        links?: AddLinksAt & { over?: string[]; newAddress?: boolean };
    };
    driveAddLinkTitles: { userId: string; links: (MakersLink & { title: string })[] };
    driveAddLinkSecret: { userId: string } & MakersLink;
    /*
     * `sealedTitle` is the one it has. A new password seals everything again, for the next generation,
     * with `title` or the one it had; without one, `title` alone is sealed.
     */
    driveAddLinkChange: {
        userId: string;
        password?: string | null;
        title?: string;
        sealedTitle: string;
    } & MakersLink;
    /*
     * A family's folder's list: which links are in it, and on which folder each. `state`: `none` where
     * there is none yet, `unreadable` for one that opens nothing for anybody and that the next write
     * replaces, `later` for a newer app's, which this one leaves alone.
     */
    driveAddLinksRead: AddLinksAt;
    /*
     * Leaves out the links in `over`, and puts back what this account's records (`own`) say of links
     * that are missing or aren't what they were. A record that doesn't open here changes nothing.
     */
    driveAddLinksWrite: AddLinksAt & {
        over: string[];
        own?: { userId: string; links: MakersLink[] };
    };
    /*
     * The folders' lists of links that opened since the unlock, each at its highest version: one that a key
     * change opened too, though nothing came of that. What the app keeps of them it gives back as `seen`.
     */
    driveAddLinksSeen: object;
    /* The titles of links in it that have no password, whoever made them: nothing here knows another's. */
    driveAddLinkTitlesByList: AddLinksAt & { links: (ListedLink & { title: string })[] };
    /*
     * As driveAddLinkChange, for a link that only the list opens: somebody else's, or one's own that a
     * manager gave another password since, whose record is then made anew (`userId`, its maker here). Of a
     * link with a password neither that nor its title is known: the title alone is sealed only for one
     * without, and a new password goes with the title it is to have.
     */
    driveAddLinkChangeByList: AddLinksAt &
        ListedLink & {
            userId?: string;
            password?: string | null;
            title?: string;
            sealedTitle: string;
        };
    /* The address of any link in it, for whoever may give it out. */
    driveAddLinkAddress: AddLinksAt & { linkId: string; nodeId: string };
    /*
     * A visitor's page, with no account: refuses a wrong password and keys the address doesn't name,
     * then keeps the page's keys for what is sent and for a report. `pass` is what the server gives a
     * ticket for.
     */
    driveAddPageOpen: {
        workspaceId: string;
        linkId: string;
        secret: string;
        password: string | null;
        salt: string;
        box: string;
        title: string;
    };
    /* Prepares one file for sending: from here on it is an upload (driveUploadEncrypt, driveUploadSend). */
    driveSentPrepare: {
        workspaceId: string;
        linkId: string;
        dropId: string;
        objectId: string;
        plaintextSize: number;
        thumbnail?: Uint8Array | null;
        details: DropDetails;
    };
    driveSealPageReport: {
        workspaceId: string;
        linkId: string;
        reportId: string;
        operators: ServedOperator[];
    };
    /*
     * What waits, opened and held here by its object: the page learns what the sender says of it. Then
     * driveSentRead opens a reader on it, for its last chunk, which proves the sizes; only after that
     * is it taken in (driveSentTakeIn).
     *
     * A link opens by its maker's record where that is this account's, else by the list of the
     * family's folder it is in (`families`): only as a link on the folder the server says it is on.
     */
    driveSentOpen: {
        userId: string;
        links: (MakersLink | OthersLink)[];
        families?: AddLinksAt[];
        files: SentFile[];
    };
    driveSentRead: { reader: string; objectId: string };
    driveSentForget: { objectIds: string[] };
};
export type AddLinkResults = {
    driveAddLinkMake: { token: string; secret: string; links?: AddLinksWrite } & AddLinkSeal;
    /* '' for none; null for a link whose record doesn't open here. */
    driveAddLinkTitles: { titles: (string | null)[] };
    driveAddLinkSecret: { token: string; secret: string };
    driveAddLinkChange: { seal: AddLinkSeal } | { title: string };
    driveAddLinksRead: {
        state: 'none' | 'here' | 'unreadable' | 'later';
        /* The highest version read here, for this device to keep. */
        seen: number;
        links: { linkId: string; nodeId: string }[];
    };
    /* Null where nothing changes. */
    driveAddLinksWrite: { write: AddLinksWrite | null };
    /* '' for none; null for a link that has a password, or isn't in the list. */
    driveAddLinkTitlesByList: { titles: (string | null)[] };
    driveAddLinksSeen: { lists: { workspaceId: string; version: number }[] };
    driveAddLinkChangeByList: { seal: AddLinkSealBy } | { title: string };
    driveAddLinkAddress: { token: string; secret: string };
    driveAddPageOpen: { title: string; pass: string };
    driveSentPrepare: {
        keyEnvelope: string;
        body: string;
        contentNonce: string;
        chunkCount: number;
        ciphertextSize: number;
    };
    driveSealPageReport: { envelopes: { userId: string; keyEnvelope: string }[] };
    /* In the order given. `link`: nothing here opens its link, which says nothing of the file. */
    /* `later`: only a later version of HushOS can open it, which says nothing of the file. */
    /* `wait`: only its link's record opens it, for which the settings key has to be open. */
    driveSentOpen: { files: (OpenedSentFile | { error: 'link' | 'file' | 'later' | 'wait' })[] };
    /* `proven`: its last chunk opened already, and it was listed as it was since. */
    driveSentRead: { chunkCount: number; proven: boolean };
    driveSentForget: { forgotten: number };
};
export type OpenedSentFile = OpenedDropDetails & { size: number };

/* A sent file as the session holds it. */
export type HeldFile = {
    workspaceId: string;
    linkId: string;
    objectId: string;
    record: VersionRecord & { contentKey: Uint8Array<ArrayBuffer> };
    contentNonce: Uint8Array<ArrayBuffer>;
    details: OpenedDropDetails;
    /* The ids it has in the drive, whoever takes it in. */
    ids: { node: NewId; version: NewId };
    /* Its last chunk opened, so the sizes it gives are the object's. */
    proven: boolean;
    /* All it was opened from, to tell the same drop listed again from another under its object. */
    opened: string;
};

const NOT_OPEN = 'Open the link again.';
const OLDER_LINKS = 'The server answered with an older list of links. Try again.';
const NOT_IN_LIST = 'This link’s keys aren’t in the family’s folder.';
const NEEDS_PASSWORD = 'Type a password too.';

export function createAddLinksSession(session: {
    /* The settings key of the account unlocked here; throws where it isn't open for `userId`. */
    settingsKey(userId: string): Uint8Array;
    /* The family whose folder this is, by its checked chain; null for My files. Throws for one that isn't open. */
    familyOf(workspaceId: string): FamilyKey | null;
    /*
     * A family's folder's list, as text. Null for bytes that don't open under the folder's present key
     * though they are said to be under it; throws for one sealed under another, which this device or
     * the row is behind.
     */
    openLinks(workspaceId: string, row: NonNullable<AddLinksAt['row']>): Promise<string | null>;
    /* Sealed for `version`, where this device may write to the folder. */
    sealLinks(
        workspaceId: string,
        version: number,
        document: AddLinksDocument,
    ): Promise<{ envelope: string; workspaceKeyVersion: number }>;
}) {
    const pages = new Map<
        string,
        {
            workspaceId: string;
            linkKey: Uint8Array;
            publicKeys: Uint8Array<ArrayBuffer>;
        }
    >();
    const held = new Map<string, HeldFile>();
    /* The highest version of a folder's list read here, `read` with it. */
    const seenHere = new Map<string, number>();
    const linksSeen = (workspaceId: string, read = 0) => {
        const seen = Math.max(read, seenHere.get(workspaceId) ?? 0);
        seenHere.set(workspaceId, seen);
        return seen;
    };
    const forgetPage = (linkId: string) => {
        pages.get(linkId)?.linkKey.fill(0);
        pages.delete(linkId);
    };
    const forgetFile = (objectId: string) => {
        held.get(objectId)?.record.contentKey.fill(0);
        return held.delete(objectId);
    };

    /* ------------------------------------------------------------------------- */
    /* A family's folder's list of its links                                      */
    /* ------------------------------------------------------------------------- */

    async function readLinks({ workspaceId, row, seen }: AddLinksAt) {
        if (!session.familyOf(workspaceId))
            throw new CryptoError('Only a family’s folder keeps its links’ keys.');
        const version = row?.version ?? 0;
        // What the app kept from before this session counts here too, for a key change as well.
        if (version < linksSeen(workspaceId, seen)) throw new CryptoError(OLDER_LINKS);
        if (!row) return { state: 'none' as const, version, links: new Map() as AddLinks };
        const text = await session.openLinks(workspaceId, { ...row });
        // Only what a member sealed for that version says that there is one; another call may have
        // read a newer one meanwhile.
        if (version < linksSeen(workspaceId, text === null ? 0 : version))
            throw new CryptoError(OLDER_LINKS);
        const read = text === null ? null : readAddLinks(text);
        if (read === null || read === 'later') {
            const state = read === null ? ('unreadable' as const) : read;
            return { state, version, links: new Map() as AddLinks };
        }
        return { state: 'here' as const, version, links: read };
    }
    /* The list with a change made to it, sealed for the next version. Null where nothing changes. */
    async function writeLinks(
        at: AddLinksAt,
        change: (links: AddLinks) => AddLinks | Promise<AddLinks>,
    ): Promise<AddLinksWrite | null> {
        const { workspaceId } = at;
        const { state, version, links } = await readLinks(at);
        if (state === 'later') throw new CryptoError(LINKS_LATER);
        const next = await change(links);
        if (next === links) return null;
        const sealed = await session.sealLinks(workspaceId, version + 1, writeAddLinks(next));
        return { over: version, ...sealed };
    }
    const entryOf = (
        nodeId: string,
        { seed, blind, token, pin }: Omit<MakerRecord, 'fromPassword'>,
    ): AddLinkEntry => ({
        nodeId: nodeId.toLowerCase(),
        seed: encode(seed),
        blind: encode(blind),
        token: encode(token),
        pin: encode(pin),
    });
    /* The folder is the server's word until the entry says the same. */
    function entryAt(links: AddLinks, linkId: string, nodeId: string) {
        const entry = links.get(linkId.toLowerCase());
        if (entry?.nodeId !== nodeId.toLowerCase()) throw new CryptoError(NOT_IN_LIST);
        return entry;
    }

    async function listLinks(at: AddLinksAt) {
        const { state, links } = await readLinks(at);
        return {
            state,
            seen: linksSeen(at.workspaceId),
            links: [...links].map(([linkId, { nodeId }]) => ({ linkId, nodeId })),
        };
    }
    async function changeLinks({ over, own, ...at }: AddLinkRequests['driveAddLinksWrite']) {
        // Refused before anything is opened.
        if (own) session.settingsKey(own.userId);
        const gone = over.map((linkId) => linkId.toLowerCase());
        const write = await writeLinks(at, async (links) => {
            const back: [string, AddLinkEntry][] = [];
            for (const link of own?.links ?? []) {
                if (link.workspaceId.toLowerCase() !== at.workspaceId.toLowerCase()) continue;
                try {
                    const record = await recordsSeed(own!.userId, link);
                    back.push([link.linkId.toLowerCase(), entryOf(link.nodeId, record)]);
                    wipeAll(record);
                } catch (error) {
                    if (!(error instanceof CryptoError)) throw error;
                }
            }
            return tidyLinks(links, gone, back);
        });
        return { write };
    }
    /* A link by its entry in the list: what its maker's record would say of it, and its address. */
    async function withListed<T>(
        links: AddLinks,
        workspaceId: string,
        { linkId, nodeId }: Pick<ListedLink, 'linkId' | 'nodeId'>,
        work: (
            own: Omit<MakerRecord, 'fromPassword'>,
            secret: Uint8Array,
            publicKeys: Uint8Array,
        ) => Promise<T>,
    ) {
        const { seed, blind, token, pin } = entryAt(links, linkId, nodeId);
        const own = {
            seed: decode(seed),
            blind: decode(blind),
            token: decode(token),
            pin: decode(pin),
        };
        let secret: Uint8Array | undefined;
        try {
            // From before there were pins: its address is of a form that no page opens any more.
            if (own.pin.every((byte) => byte === 0)) throw new CryptoError(NOT_IN_LIST);
            const { publicKeys, ...keys } = await addFilesKeys(own.seed, linkId);
            wipeAll(keys);
            secret = await addFilesSecret(own, publicKeys, { workspaceId, linkId });
            return await work(own, secret, publicKeys);
        } finally {
            wipeAll(own);
            secret?.fill(0);
        }
    }
    async function addressOf({ linkId, nodeId, ...at }: AddLinkRequests['driveAddLinkAddress']) {
        const { links } = await readLinks(at);
        return withListed(links, at.workspaceId, { linkId, nodeId }, async ({ token }, secret) => ({
            token: encode(token),
            secret: encode(secret),
        }));
    }
    /* The key a link's title is under while it has no password. */
    async function openKey(secret: Uint8Array, salt: string) {
        const fromPassword = await passwordKey(null, decode(salt));
        try {
            return await linkKeyFrom(secret, fromPassword);
        } finally {
            fromPassword.fill(0);
        }
    }
    async function listedTitles({
        links: theirs,
        ...at
    }: AddLinkRequests['driveAddLinkTitlesByList']) {
        const asked = theirs.map((link) => ({ ...link }));
        const { links } = await readLinks(at);
        const titles: (string | null)[] = [];
        for (const { title, ...link } of asked)
            try {
                titles.push(
                    await withListed(links, at.workspaceId, link, async (_, secret) => {
                        const linkKey = await openKey(secret, link.salt);
                        try {
                            return await openLinkTitle(decode(title), linkKey, { ...at, ...link });
                        } finally {
                            linkKey.fill(0);
                        }
                    }),
                );
            } catch (error) {
                if (!(error instanceof CryptoError)) throw error;
                titles.push(null);
            }
        return { titles };
    }
    async function changeListed(input: AddLinkRequests['driveAddLinkChangeByList']) {
        const { userId, password, title, sealedTitle, linkId, nodeId, generation, salt, ...at } =
            input;
        // Refused before anything is opened.
        if (userId) session.settingsKey(userId);
        if (password === undefined && title === undefined)
            throw new CryptoError('Nothing was changed.');
        const link = { workspaceId: at.workspaceId, linkId, nodeId, generation };
        const { links } = await readLinks(at);
        return withListed(links, at.workspaceId, link, async (own, secret, publicKeys) => {
            const linkKey = await openKey(secret, salt);
            try {
                // Opened by no password: it has none, whatever the server says of it.
                const now =
                    password !== undefined && title !== undefined
                        ? title
                        : await openLinkTitle(decode(sealedTitle), linkKey, link).catch(
                              (error: unknown) => {
                                  if (error instanceof UnopenedError)
                                      throw new CryptoError(NEEDS_PASSWORD);
                                  throw error;
                              },
                          );
                if (password === undefined)
                    return { title: encode(await sealLinkTitle(title!, linkKey, link)) };
                const { seal } = await sealAll(
                    own,
                    publicKeys,
                    { ...link, userId, generation: generation + 1 },
                    password,
                    title ?? now,
                );
                return { seal };
            } finally {
                linkKey.fill(0);
            }
        });
    }

    /* ------------------------------------------------------------------------- */
    /* The maker's half                                                           */
    /* ------------------------------------------------------------------------- */

    const wipeAll = (keys: Record<string, Uint8Array>) => {
        for (const key of Object.values(keys)) key.fill(0);
    };
    /* What this account's record says of what was sent, also one from before there were pins. */
    const recordsSeed = (userId: string, link: MakersLink) =>
        openRecordsSeed(decode(link.record), session.settingsKey(userId), { ...link, userId });

    /* What a link's maker has of it. The caller zeroes `record`. */
    async function made(userId: string, link: MakersLink) {
        const record = await openMakerRecord(decode(link.record), session.settingsKey(userId), {
            ...link,
            userId,
        });
        const { publicKeys, privateKey, kemSecretKey } = await addFilesKeys(
            record.seed,
            link.linkId,
        );
        return { record, publicKeys, privateKey, kemSecretKey };
    }
    type Made = Awaited<ReturnType<typeof made>>;
    function wipe({ record, privateKey, kemSecretKey }: Made) {
        for (const key of [...Object.values(record), privateKey, kemSecretKey]) key.fill(0);
    }
    async function withMade<T>(
        userId: string,
        link: MakersLink,
        work: (link: Made, secret: Uint8Array) => Promise<T>,
    ) {
        const own = await made(userId, link);
        try {
            return await work(own, await addFilesSecret(own.record, own.publicKeys, link));
        } finally {
            wipe(own);
        }
    }

    /*
     * Seals a link's box and title under a password, for `generation`, and its maker's record where they
     * are here (`userId`): nobody else can make one.
     */
    type SealedAt = Omit<MakersLink, 'record'>;
    type Sealing<U, S> = (
        own: Omit<MakerRecord, 'fromPassword'>,
        publicKeys: Uint8Array,
        at: SealedAt & { userId: U },
        password: string | null,
        title: string,
    ) => Promise<{ secret: Uint8Array<ArrayBuffer>; seal: S }>;
    const sealAll = sealFor as Sealing<string, AddLinkSeal> &
        Sealing<string | undefined, AddLinkSealBy>;
    async function sealFor(
        own: Omit<MakerRecord, 'fromPassword'>,
        publicKeys: Uint8Array,
        { userId, ...at }: SealedAt & { userId?: string },
        password: string | null,
        title: string,
    ) {
        checkLinkPassword(password);
        const salt = generateLinkSalt();
        const secret = await addFilesSecret(own, publicKeys, at);
        const fromPassword = await passwordKey(password, salt);
        const linkKey = await linkKeyFrom(secret, fromPassword);
        const pass = await addFilesPass(linkKey, at.linkId);
        try {
            const seal: AddLinkSealBy = {
                salt: encode(salt),
                box: encode(await sealAddFilesBox(own, publicKeys, linkKey, at)),
                title: encode(await sealLinkTitle(title, linkKey, at)),
                ...(userId === undefined
                    ? {}
                    : {
                          makerRecord: encode(
                              await sealMakerRecord(
                                  { ...own, fromPassword },
                                  session.settingsKey(userId),
                                  { ...at, userId },
                              ),
                          ),
                      }),
                passHash: encode(new Uint8Array(await crypto.subtle.digest('SHA-256', pass))),
                hasPassword: password !== null,
            };
            return { secret, seal };
        } finally {
            for (const key of [fromPassword, linkKey, pass]) key.fill(0);
        }
    }

    async function make(input: AddLinkRequests['driveAddLinkMake']) {
        // Refused before anything is made.
        session.settingsKey(input.userId);
        const family = session.familyOf(input.workspaceId);
        const { links: list, ...at } = input;
        const own = {
            ...generateAddFilesSeed(),
            token: crypto.getRandomValues(new Uint8Array(LINK_TOKEN_BYTES)),
            pin: await addFilesPin(at.linkId, family),
        };
        const keys = await addFilesKeys(own.seed, at.linkId);
        try {
            const { secret, seal } = await sealAll(
                own,
                keys.publicKeys,
                { ...at, generation: 1 },
                at.password,
                at.title,
            );
            const made = { token: encode(own.token), secret: encode(secret), ...seal };
            if (!list) return made;
            const { over = [], newAddress, ...listAt } = list;
            if (listAt.workspaceId !== at.workspaceId)
                throw new CryptoError('This list belongs to another folder.');
            const gone = over.map((linkId) => linkId.toLowerCase());
            const links = await writeLinks(listAt, (now) =>
                addLink(
                    pruneLinks(now, gone),
                    at.linkId.toLowerCase(),
                    entryOf(at.nodeId, own),
                    newAddress,
                ),
            );
            return { ...made, links: links! };
        } finally {
            for (const key of [own.seed, own.blind, keys.privateKey, keys.kemSecretKey])
                key.fill(0);
        }
    }

    /* The title a link has: '' for none, and for one that doesn't open, since the link is there all the same. */
    async function titleOf({ record }: Made, secret: Uint8Array, sealed: string, at: MakersLink) {
        const linkKey = await linkKeyFrom(secret, record.fromPassword);
        try {
            return await openLinkTitle(decode(sealed), linkKey, at);
        } catch (error) {
            if (error instanceof CryptoError) return '';
            throw error;
        } finally {
            linkKey.fill(0);
        }
    }
    async function titles({ userId, links }: AddLinkRequests['driveAddLinkTitles']) {
        session.settingsKey(userId);
        const opened: (string | null)[] = [];
        for (const { title, ...link } of links)
            try {
                opened.push(
                    await withMade(userId, link, (own, secret) =>
                        titleOf(own, secret, title, link),
                    ),
                );
            } catch (error) {
                if (!(error instanceof CryptoError)) throw error;
                opened.push(null);
            }
        return { titles: opened };
    }

    const secretOf = ({ userId, ...link }: AddLinkRequests['driveAddLinkSecret']) =>
        withMade(userId, link, async ({ record }, secret) => ({
            token: encode(record.token),
            secret: encode(secret),
        }));

    async function change(input: AddLinkRequests['driveAddLinkChange']) {
        const { userId, password, title, sealedTitle, ...link } = input;
        return withMade(userId, link, async (own, secret) => {
            if (password !== undefined) {
                const { seal } = await sealAll(
                    own.record,
                    own.publicKeys,
                    { ...link, userId, generation: link.generation + 1 },
                    password,
                    title ?? (await titleOf(own, secret, sealedTitle, link)),
                );
                return { seal };
            }
            if (title === undefined) throw new CryptoError('Nothing was changed.');
            const linkKey = await linkKeyFrom(secret, own.record.fromPassword);
            try {
                return { title: encode(await sealLinkTitle(title, linkKey, link)) };
            } finally {
                linkKey.fill(0);
            }
        });
    }

    async function openPage(input: AddLinkRequests['driveAddPageOpen']) {
        const { workspaceId, linkId } = input;
        const secret = decode(input.secret);
        const fromPassword = await passwordKey(input.password, decode(input.salt));
        let linkKey: Uint8Array | undefined;
        try {
            linkKey = await linkKeyFrom(secret, fromPassword);
            const publicKeys = await openAddFilesBox(decode(input.box), secret, linkKey, input);
            // Its page opens without a title the server swapped or kept from before.
            const title = await openLinkTitle(decode(input.title), linkKey, input).catch(
                (error: unknown) => {
                    if (error instanceof UnopenedError) return '';
                    throw error;
                },
            );
            const pass = encode(await addFilesPass(linkKey, linkId));
            forgetPage(linkId);
            pages.set(linkId, { workspaceId, linkKey, publicKeys });
            linkKey = undefined;
            return { title, pass };
        } finally {
            linkKey?.fill(0);
            fromPassword.fill(0);
        }
    }
    function pageOf(at: { workspaceId: string; linkId: string }) {
        const page = pages.get(at.linkId);
        if (!page || page.workspaceId !== at.workspaceId) throw new CryptoError(NOT_OPEN);
        return page;
    }
    /* A file's key and details, for the link's maker alone. */
    async function sealSent(
        at: { workspaceId: string; linkId: string; dropId: string; objectId: string },
        record: VersionRecord,
        details: DropDetails,
    ) {
        const file = { suite: CONTENT_SUITE, record } as const;
        const drop = await sealDrop(file, details, pageOf(at).publicKeys, at);
        return { keyEnvelope: encode(drop.keyEnvelope), body: encode(drop.bodyEnvelope) };
    }
    async function report({ operators, ...at }: AddLinkRequests['driveSealPageReport']) {
        return { envelopes: await sealPageReport(pageOf(at).linkKey, operators, at) };
    }

    /* The sizes a drop gives must be the stored object's: they decide how it is read. */
    function sizesHold({ plaintextSize, thumbnailBytes }: VersionRecord, file: SentFile) {
        return (
            chunkCount(contentLength(CONTENT_SUITE, plaintextSize, thumbnailBytes)) ===
                file.chunkCount &&
            String(ciphertextSize(CONTENT_SUITE, plaintextSize, thumbnailBytes)) ===
                file.ciphertextSize
        );
    }
    async function openOne(
        file: SentFile,
        link: OthersLink,
        own: SeedKeys,
    ): Promise<OpenedSentFile> {
        const { workspaceId, linkId } = link;
        const at = { workspaceId, linkId, dropId: file.id, objectId: file.objectId };
        const opened = JSON.stringify([
            workspaceId,
            linkId,
            file.id,
            file.keyEnvelope,
            file.body,
            file.contentSuite,
            file.chunkCount,
            file.contentNonce,
            file.ciphertextSize,
        ]);
        // Listed again as it was: what is held stays, proven or being read just now.
        const same = held.get(file.objectId);
        if (same?.opened === opened) return { ...same.details, size: same.record.plaintextSize };
        sentSuiteKnown(file.contentSuite);
        const { file: sent, details } = await openDrop(
            { keyEnvelope: decode(file.keyEnvelope), bodyEnvelope: decode(file.body) },
            own,
            at,
            file.contentSuite,
        );
        // Suite 4 is taken in once its stored bytes are held to the root in the box.
        if (sent.suite !== CONTENT_SUITE) {
            sent.record.contentKey.fill(0);
            throw new UnknownSuiteError();
        }
        const { record } = sent;
        const contentKey = record.contentKey.slice() as Uint8Array<ArrayBuffer>;
        record.contentKey.fill(0);
        if (!sizesHold(record, file)) {
            contentKey.fill(0);
            throw new UnopenedError('This file could not be opened. It may be damaged.');
        }
        const ids = await sentFileIds(own.seed, at);
        forgetFile(file.objectId);
        held.set(file.objectId, {
            workspaceId,
            linkId,
            objectId: file.objectId,
            record: { ...record, contentKey },
            contentNonce: decode(file.contentNonce, 16) as Uint8Array<ArrayBuffer>,
            details,
            ids,
            proven: false,
            opened,
        });
        return { ...details, size: record.plaintextSize };
    }
    type SeedKeys = { seed: Uint8Array; privateKey: Uint8Array; kemSecretKey: Uint8Array };
    async function keysFrom(seed: Uint8Array, linkId: string): Promise<SeedKeys> {
        const { privateKey, kemSecretKey } = await addFilesKeys(seed, linkId);
        return { seed, privateKey, kemSecretKey };
    }
    /* A link's keys: by this account's own record, which names the folder, else by the family's list. */
    async function keysOf(
        userId: string,
        link: MakersLink | OthersLink,
        lists: Map<string, AddLinks>,
    ) {
        if ('record' in link)
            try {
                const { seed, ...rest } = await recordsSeed(userId, link);
                wipeAll(rest);
                return await keysFrom(seed, link.linkId);
            } catch (error) {
                if (!(error instanceof CryptoError)) throw error;
            }
        const list = lists.get(link.workspaceId);
        if (!list) throw new CryptoError(NOT_IN_LIST);
        return keysFrom(decode(entryAt(list, link.linkId, link.nodeId).seed), link.linkId);
    }
    async function openSent({
        userId,
        links,
        families = [],
        files,
    }: AddLinkRequests['driveSentOpen']) {
        const waits = new Set<string>();
        try {
            session.settingsKey(userId);
        } catch (error) {
            if (!(error instanceof CryptoError)) throw error;
            for (const link of links) if ('record' in link) waits.add(link.linkId);
        }
        const lists = new Map<string, AddLinks>();
        for (const at of families)
            try {
                lists.set(at.workspaceId, (await readLinks(at)).links);
            } catch (error) {
                // A folder this device is behind on: its files wait, and hold up none of the others.
                if (!(error instanceof CryptoError)) throw error;
            }
        const opened = new Map<string, { link: OthersLink; own: SeedKeys } | null>();
        try {
            for (const link of links)
                try {
                    opened.set(link.linkId, { link, own: await keysOf(userId, link, lists) });
                } catch (error) {
                    if (!(error instanceof CryptoError)) throw error;
                    opened.set(link.linkId, null);
                }
            const out: AddLinkResults['driveSentOpen']['files'] = [];
            for (const file of files) {
                const from = opened.get(file.linkId);
                if (!from) {
                    out.push({ error: waits.has(file.linkId) ? 'wait' : 'link' });
                    continue;
                }
                try {
                    out.push(await openOne(file, from.link, from.own));
                } catch (error) {
                    if (!(error instanceof CryptoError)) throw error;
                    out.push({ error: error instanceof UnknownSuiteError ? 'later' : 'file' });
                }
            }
            return { files: out };
        } finally {
            for (const link of opened.values()) if (link) wipeAll(link.own);
        }
    }
    function heldFile(objectId: string) {
        const file = held.get(objectId);
        if (!file) throw new CryptoError('This file isn’t open here. Try again.');
        return file;
    }
    /* What was sent, and the ids it has in the drive, its key a copy for the caller to wipe. Null where it isn't held. */
    function sentRecord(workspaceId: string, objectId: string) {
        const file = held.get(objectId);
        if (!file || file.workspaceId !== workspaceId) return null;
        const { record, ids } = file;
        return {
            ...record,
            contentKey: copyOf(record.contentKey),
            suite: CONTENT_SUITE,
            nodeId: ids.node.id,
            versionId: ids.version.id,
        };
    }
    /* Whether its last chunk opened, for the very record that was read, if that is still held. */
    function proved(file: HeldFile, opened: boolean) {
        if (heldFile(file.objectId) !== file)
            throw new CryptoError('This file isn’t open here. Try again.');
        file.proven = opened;
    }

    return {
        make,
        titles,
        secretOf,
        change,
        listLinks,
        changeLinks,
        addressOf,
        listedTitles,
        changeListed,
        openPage,
        pageOf,
        sealSent,
        report,
        openSent,
        linksSeen,
        listsSeen: () => ({
            lists: [...seenHere].map(([workspaceId, version]) => ({ workspaceId, version })),
        }),
        heldFile,
        sentRecord,
        proved,
        forgetSent: ({ objectIds }: AddLinkRequests['driveSentForget']) => ({
            forgotten: objectIds.filter(forgetFile).length,
        }),
        forget() {
            for (const linkId of pages.keys()) forgetPage(linkId);
            for (const objectId of held.keys()) forgetFile(objectId);
            seenHere.clear();
        },
    };
}
