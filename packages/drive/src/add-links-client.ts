import type { DropDetails, OpenedSentFile, PhotoDetails } from '@hushos/crypto';
import { newId } from '@hushos/crypto/ids';
import {
    DriveApiError,
    type PartUrls,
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
import { CONTENT_SUITE } from './protocol';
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
);

/*
 * What became of one, or `here`: its object is a file's in that drive already, and stays that one's.
 * `unsealed`: this device couldn't make a file of it, where it could of others beside it.
 */
export type TakenIn =
    | TakenInView
    | Unanswered
    | { id: string; status: 'here'; nodeId: string }
    | { id: string; status: 'unsealed' };

/* Answers after which it waits no more. */
const LANDED: ReadonlySet<string | undefined> = new Set(['taken', 'gone']);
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

const makers = (workspaceId: string, link: AddLinkView) => {
    if (!link.maker) throw new Error('Only whoever made this link can change it.');
    const { generation, record, title } = link.maker;
    return {
        at: { workspaceId, nodeId: link.nodeId, linkId: link.id, generation, record },
        title,
    };
};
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
}) {
    const { rpc, api } = drive;
    /*
     * What the server was asked to take in, by object, until it said what became of it or the drive
     * shows it. Sent again as it was: under new ids the server couldn't tell that it had done it. Held
     * from the first moment, the sealing still to come, so that two batches at once ask for a file in
     * one way, a batch's in one entry. `lost`: those sent of which it isn't known what came.
     */
    type Asked = { folderId: string; sealed: Promise<Sealed>; lost: Set<string> };
    let asked = new Map<string, Asked>();

    async function createAddLink(
        folder: DriveNode,
        choices: AddLinkChoices,
        /* Throws to send nothing: asked again where the request leaves. */
        beforeSend?: () => void,
    ) {
        const userId = await drive.keyholder(true);
        const { workspaceId } = folder;
        const { id: linkId, seed: linkIdSeed } = await newId('link', workspaceId);
        const { token, secret, ...seal } = await rpc('driveAddLinkMake', {
            userId,
            workspaceId,
            nodeId: folder.id,
            linkId,
            password: choices.password,
            title: choices.title,
        });
        const { link } = await drive.send(
            workspaceId,
            (server) =>
                server.createAddLink(workspaceId, folder.id, {
                    ...seal,
                    linkId,
                    linkIdSeed,
                    token,
                    spaceLimit: decimal(choices.spaceLimit),
                    expiresAt: choices.expiresAt,
                }),
            beforeSend,
        );
        return { link, token, secret };
    }
    /* A folder's live links, and what each it has or had could undo. */
    const addLinks = (folder: Pick<DriveNode, 'id' | 'workspaceId'>) =>
        api.addLinks(folder.workspaceId, folder.id);
    /* The titles of one's own links, in their order: '' for none, null for a link that doesn't open here. */
    async function addLinkTitles(links: { workspaceId: string; link: AddLinkView }[]) {
        if (!links.length) return [];
        const userId = await drive.keyholder(false);
        const { titles } = await rpc('driveAddLinkTitles', {
            userId,
            links: links.map(({ workspaceId, link }) => {
                const { at, title } = makers(workspaceId, link);
                return { ...at, title };
            }),
        });
        return titles;
    }
    /* The whole address of one's own link. */
    async function addLinkUrl(workspaceId: string, link: AddLinkView, origin: string) {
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
            const titleAlone =
                now?.maker?.generation === link.maker?.generation &&
                now?.maker?.title !== link.maker?.title;
            if (!now || !titleAlone) throw error;
            return sendChange(workspaceId, now, change);
        }
    }
    async function sendChange(
        workspaceId: string,
        link: AddLinkView,
        change: Partial<AddLinkChoices>,
    ) {
        const { at, title: sealedTitle } = makers(workspaceId, link);
        const { password, title, spaceLimit, expiresAt } = change;
        const sealed =
            password === undefined && title === undefined
                ? {}
                : await rpc('driveAddLinkChange', {
                      userId: await drive.keyholder(false),
                      ...at,
                      password,
                      title,
                      sealedTitle,
                  });
        const { link: changed } = await drive.send(workspaceId, (server) =>
            server.updateAddLink(workspaceId, link.id, {
                generation: at.generation,
                ...sealed,
                ...('seal' in sealed && title === undefined ? { titleWas: sealedTitle } : {}),
                ...(spaceLimit === undefined ? {} : { spaceLimit: decimal(spaceLimit) }),
                ...(expiresAt === undefined ? {} : { expiresAt }),
            }),
        );
        return changed;
    }
    const stopAddLink = (workspaceId: string, linkId: string) =>
        drive.send(workspaceId, (server) => server.stopAddLink(workspaceId, linkId));
    /* Turns it off, deletes what waits and moves what is still the link's alone to the Trash. */
    const undoAddLink = (workspaceId: string, linkId: string, waitingUntil: string | null) =>
        drive.send(workspaceId, (server) => server.undoAddLink(workspaceId, linkId, waitingUntil));

    /* A page of what waits in every drive, opened in the worker, which holds it until it is let go. */
    async function waitingFiles(after?: string) {
        const page = await api.waitingFiles(after);
        return { files: await openWaiting(page), links: page.links, after: page.after };
    }
    /*
     * How many wait by link, everybody's, where this account may delete: for what is said
     * before something goes that takes them with it. `trash` as DriveApi's.
     */
    const waitingCounts = async (trash?: { workspaceId: string; upTo?: string }) =>
        (await api.waitingCounts(trash)).links;
    async function openWaiting({ links, files }: WaitingFilesView): Promise<WaitingFile[]> {
        if (!files.length) return [];
        const userId = await drive.keyholder(false);
        const { files: opened } = await rpc('driveSentOpen', {
            userId,
            links: links.map(({ id, workspaceId, nodeId, generation, record }) => ({
                linkId: id,
                workspaceId,
                nodeId,
                generation,
                record,
            })),
            files,
        });
        const drives = new Map(links.map(({ id, workspaceId }) => [id, workspaceId]));
        return files.flatMap((file, at) => {
            const workspaceId = drives.get(file.linkId);
            const said = opened[at];
            if (!workspaceId || !said) return [];
            return [
                'error' in said
                    ? { file, workspaceId, ...said }
                    : { file, workspaceId, opened: said },
            ];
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
        const mine: Asked = { folderId: folder.id, sealed, lost: new Set() };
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
                    return server.takeIn(workspaceId, sending);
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
        const saidOf = ({ file }: (typeof batch)[number]) => said.get(file.objectId)?.status;
        forget(coming.filter((one) => saidOf(one) === 'refused'));
        mayHaveLanded(coming.filter((one) => saidOf(one) === 'unanswered'));
        await forgetWaiting(
            files.filter(
                ({ file }) =>
                    filed.has(file.objectId) || LANDED.has(said.get(file.objectId)?.status),
            ),
        );
        return files.map(({ file }) => {
            const nodeId = filed.get(file.objectId);
            if (nodeId) return { id: file.id, status: 'here', nodeId };
            return said.get(file.objectId) ?? { id: file.id, status: 'unsealed' };
        });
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
                const { node, version, contentKeyEnvelope, versionSignature, ...envelopes } =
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
        addLinks,
        addLinkTitles,
        addLinkUrl,
        updateAddLink,
        stopAddLink,
        undoAddLink,
        waitingFiles,
        waitingCounts,
        proveWaiting,
        takeIn,
        deleteWaiting,
        forgetWaiting,
        /* A lock: what was asked for is another session's. */
        forgetAsked: () => void (asked = new Map()),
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
