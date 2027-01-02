import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { SIZES } from '@hushos/crypto/sizes';
import {
    ADD_TICKET_MS,
    addLinksRepository,
    reportsRepository,
    sealAddTicket,
    sentFilesRepository,
    undoLinkRepository,
    visitOfTicket,
} from '@hushos/db';
import type {
    AddLinkChange,
    AddLinkInput,
    AddLinkSealInput,
    AddLinksView,
    AddLinkView,
    DriveAddLinksView,
    OpenAddLinkView,
} from './api';
import {
    b64,
    badRecord,
    decodeEnvelope,
    DOCUMENT_LIMITS,
    documentEnvelope,
    documentRefused,
    documentView,
    DriveError,
    familySharing,
    folderOwedKeys,
    frozen,
    hashToken,
    limitLink,
    limitReports,
    linkEndDate,
    linkGone,
    linkSpace,
    nodeView,
    notFound,
    notYours,
    reportFiled,
    reportFiling,
    type Reporter,
    type ReportInput,
    requireMadeFor,
    requireMember,
    stale,
    TOKEN_PATTERN,
    type Unproven,
    tooDeep,
    trashed,
} from './server';
import type { MAX_WAITING_LINKS } from './protocol';
import { linkChanged, linkHeld, requireOpen, visiting } from './sent-files';

/*
 * Links that let whoever has them add files to a folder and see nothing of it
 * (docs/editable-links-design.md 3, 7 and 17). The maker's half first, then the visitor's.
 *
 * Not offered yet: nothing here can be reached unless DRIVE_ADD_LINKS_ENABLED is on (the web app's
 * api/add-links.server.ts), and it stays off until every app takes in what any member's link brought.
 */

const sealed = (input: Omit<AddLinkSealInput, 'makerRecord'>) => ({
    salt: decodeEnvelope(input.salt, 16),
    box: decodeEnvelope(input.box, SIZES.addFiles.box),
    title: decodeEnvelope(input.title, SIZES.addFiles.title),
    passHash: decodeEnvelope(input.passHash, 32),
    hasPassword: input.hasPassword,
});
const recorded = (record: string) => decodeEnvelope(record, SIZES.addFiles.makerRecord);

/* As many as a delete of the whole drive may name with files that wait, and never more. */
const PER_DRIVE: typeof MAX_WAITING_LINKS = addLinksRepository.MAX_ADD_LINKS_PER_DRIVE;

type Row = Awaited<ReturnType<typeof addLinksRepository.listAddLinks>>[number];
/* Whoever made it, or the link itself: an id that names no person, and no other link's (AddLinkView). */
const madeBy = (makerUserId: string | null, linkId: string) => makerUserId ?? linkId;
function addLinkView(row: Row): AddLinkView {
    const counted = (of: NonNullable<Row['manage']>) => ({
        generation: of.generation,
        salt: b64(of.salt),
        title: b64(of.title),
        waiting: of.waiting,
        files: of.files,
        bytes: of.bytes,
    });
    return {
        id: row.id,
        nodeId: row.nodeId,
        madeById: madeBy(row.makerUserId, row.id),
        ...(row.choice && row.choiceSince
            ? { choice: { after: row.choice, since: row.choiceSince.toISOString() } }
            : {}),
        hasPassword: row.hasPassword,
        spaceLimit: row.spaceLimit?.toString() ?? null,
        expiresAt: row.expiresAt.toISOString(),
        useCount: row.useCount,
        lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
        createdAt: row.createdAt.toISOString(),
        maker: row.maker && {
            ...counted(row.maker),
            record: b64(row.maker.makerRecord),
            ...(row.maker.recordGeneration === null
                ? {}
                : { recordGeneration: row.maker.recordGeneration }),
        },
        ...(row.manage ? { manage: counted(row.manage) } : {}),
    };
}

const ownLink = () => new DriveError('invalid', 'You cannot report your own link.', 409);
const linkEnded = () => new DriveError('not-found', 'This link no longer exists.', 404);

export async function createAddLink(
    userId: string,
    workspaceId: string,
    nodeId: string,
    input: Unproven<AddLinkInput, 'linkIdSeed'>,
) {
    requireMadeFor(workspaceId, [{ kind: 'link', id: input.linkId, seed: input.linkIdSeed }]);
    await requireMember(userId, workspaceId);
    if (!TOKEN_PATTERN.test(input.token)) throw new DriveError('invalid', 'Invalid link token.');
    const { document } = input;
    const result = await addLinksRepository.createAddLink({
        ...sealed(input),
        makerRecord: recorded(input.makerRecord),
        id: input.linkId,
        workspaceId,
        nodeId,
        makerUserId: userId,
        tokenHash: hashToken(input.token),
        spaceLimit: linkSpace(input.spaceLimit),
        expiresAt: linkEndDate(input.expiresAt),
        document: document && {
            version: document.over,
            envelope: documentEnvelope(document.envelope),
            keyVersion: document.workspaceKeyVersion,
            limits: DOCUMENT_LIMITS,
        },
        replaces: input.replaces && {
            id: input.replaces.id,
            generation: input.replaces.generation,
            title: decodeEnvelope(input.replaces.title, SIZES.addFiles.title),
            spaceLimit: linkSpace(input.replaces.spaceLimit),
            expiresAt: new Date(input.replaces.expiresAt),
            since: input.replaces.since === null ? null : new Date(input.replaces.since),
        },
    });
    switch (result.status) {
        case 'not-found':
            throw notFound();
        case 'not-folder':
            throw new DriveError('invalid', 'Files can only be added to a folder.');
        case 'trashed':
            throw trashed();
        case 'frozen':
            throw frozen();
        case 'too-deep':
            throw tooDeep();
        case 'family-sharing':
            throw familySharing();
        case 'too-many-links':
            throw new DriveError(
                'too-many-links',
                'This has as many links as it can have. Turn one off first.',
                409,
            );
        case 'too-many-in-drive':
            throw new DriveError(
                'too-many-links',
                `This drive has ${PER_DRIVE} links. Turn one off and add or delete its waiting files.`,
                409,
            );
        case 'conflict':
            throw new DriveError('conflict', 'A link with this id already exists.', 409);
        // An app from before they were any member's to take in says nothing of the document.
        case 'document':
            throw document
                ? badRecord()
                : new DriveError('unsupported', 'Update HushOS to make this link.', 409);
        case 'refused-document':
            throw documentRefused(result.put);
        case 'folder-owed-keys':
            throw folderOwedKeys();
        case 'replaced-gone':
            throw linkEnded();
        // A code of its own: nothing that is made again by itself may pass over it.
        case 'replaced-changed':
            throw new DriveError('link-changed', 'This link was changed meanwhile.', 409);
        case 'forbidden':
            throw notYours();
        case 'ok':
            return {
                link: addLinkView(result.link),
                ...(result.document ? { document: documentView(result.document) } : {}),
            };
    }
}

/* A drive's links, of any folder, for keeping its document and for whoever manages the family. */
export async function listDriveAddLinks(
    userId: string,
    workspaceId: string,
): Promise<DriveAddLinksView> {
    await requireMember(userId, workspaceId);
    const { links, ended } = await addLinksRepository.listDriveAddLinks(workspaceId, userId);
    return { links: links.map(addLinkView), ended };
}

export async function listAddLinks(
    userId: string,
    workspaceId: string,
    nodeId: string,
): Promise<AddLinksView> {
    await requireMember(userId, workspaceId);
    const links = await addLinksRepository.listAddLinks(workspaceId, nodeId, userId);
    const undo = await undoLinkRepository.listUndo(workspaceId, nodeId, userId);
    return {
        links: links.map(addLinkView),
        undo: undo.map(({ makerUserId, endedAt, since, waitingUntil, ...counts }) => ({
            ...counts,
            madeById: madeBy(makerUserId, counts.linkId),
            endedAt: endedAt?.toISOString() ?? null,
            since: since?.toISOString() ?? null,
            waitingUntil: waitingUntil?.toISOString() ?? null,
        })),
    };
}

/* Every live link the caller made, with its folder, for the Shared page's "by me" view. */
export async function listMyAddLinks(userId: string) {
    const rows = await addLinksRepository.listAddLinksByMaker(userId);
    return { links: rows.map((row) => ({ ...addLinkView(row), node: nodeView(row.node) })) };
}

export async function updateAddLink(
    userId: string,
    workspaceId: string,
    linkId: string,
    input: AddLinkChange,
) {
    await requireMember(userId, workspaceId);
    const changes = [input.seal, input.title, input.expiresAt, input.spaceLimit];
    if (changes.every((change) => change === undefined))
        throw new DriveError('invalid', 'Nothing to change.');
    // The title goes with the seal: beside one, it would have been sealed under the old password.
    if (input.seal && input.title !== undefined)
        throw new DriveError('invalid', 'Send the title with the new password.');
    const result = await addLinksRepository.updateAddLink({
        userId,
        workspaceId,
        linkId,
        generation: input.generation,
        seal: input.seal && {
            ...sealed(input.seal),
            makerRecord:
                input.seal.makerRecord === undefined ? null : recorded(input.seal.makerRecord),
        },
        title:
            input.title === undefined
                ? undefined
                : decodeEnvelope(input.title, SIZES.addFiles.title),
        titleWas:
            input.titleWas === undefined
                ? undefined
                : decodeEnvelope(input.titleWas, SIZES.addFiles.title),
        expiresAt: input.expiresAt === undefined ? undefined : linkEndDate(input.expiresAt),
        spaceLimit: input.spaceLimit === undefined ? undefined : linkSpace(input.spaceLimit),
    });
    switch (result.status) {
        case 'not-found':
            throw linkEnded();
        case 'forbidden':
            throw new DriveError(
                'forbidden',
                'Only whoever made this link, or a family manager, can change it.',
                403,
            );
        case 'stale':
            throw stale();
        case 'family-sharing':
            throw familySharing();
        case 'folder-owed-keys':
            throw folderOwedKeys();
        case 'record':
            throw badRecord();
        case 'ok':
            return { link: addLinkView(result.link) };
    }
}

/* A manager keeps the link as it is, after whoever made it went. `since`: the choice they were shown. */
export async function keepAddLink(
    userId: string,
    workspaceId: string,
    linkId: string,
    since: string,
) {
    await requireMember(userId, workspaceId);
    return chosen(
        await addLinksRepository.keepAddLink({
            workspaceId,
            linkId,
            userId,
            since: new Date(since),
        }),
    );
}
/* A manager's device found the link missing from the folder's document, which it read at this version. */
export async function loseAddLink(
    userId: string,
    workspaceId: string,
    linkId: string,
    documentVersion: number,
) {
    await requireMember(userId, workspaceId);
    return chosen(
        await addLinksRepository.loseAddLink({ workspaceId, linkId, userId, documentVersion }),
    );
}
type Chosen =
    | Awaited<ReturnType<typeof addLinksRepository.keepAddLink>>
    | Awaited<ReturnType<typeof addLinksRepository.loseAddLink>>;
function chosen(result: Chosen) {
    switch (result.status) {
        case 'not-found':
            throw linkEnded();
        case 'forbidden':
            throw notYours();
        // Its maker is there, and their device puts it back.
        case 'makers':
        case 'stale':
            throw stale();
        case 'lost':
            throw new DriveError(
                'choice-owed',
                'Give this link a new address, or turn it off.',
                409,
            );
        case 'ok':
            return { link: addLinkView(result.link) };
    }
}

export async function stopAddLink(
    userId: string,
    workspaceId: string,
    linkId: string,
    since: string | null,
) {
    await requireMember(userId, workspaceId);
    const at = since === null ? null : new Date(since);
    switch (await addLinksRepository.stopAddLink(workspaceId, linkId, userId, at)) {
        case 'stale':
            throw stale();
        case 'not-found':
            throw linkEnded();
        case 'forbidden':
            throw notYours();
        case 'ended':
            throw new DriveError('ended', 'This link no longer exists.', 404);
        case 'ok':
            return { revoked: true };
    }
}

/*
 * Turns a link off, or takes one that is off already, and undoes what it did, in batches. If this is
 * cut off, the link is off and asking again goes on. Of what waits, only what came by `waitingUntil` is
 * deleted, which is what the list told the person of.
 */
export async function undoAddLink(
    userId: string,
    workspaceId: string,
    linkId: string,
    waitingUntil: string | null,
    since: string | null,
) {
    await requireMember(userId, workspaceId);
    const at = since === null ? null : new Date(since);
    const until = waitingUntil === null ? null : new Date(waitingUntil);
    const done = { trashed: 0, deleted: 0 };
    for (;;) {
        const batch = await undoLinkRepository.undoLink(workspaceId, linkId, userId, until, at);
        if (batch.status === 'not-found') throw linkEnded();
        if (batch.status === 'forbidden') throw notYours();
        if (batch.status === 'stale') throw stale();
        done.trashed += batch.trashed;
        done.deleted += batch.deleted;
        if (!batch.more) return done;
    }
}

/* ------------------------------------------------------------------------- */
/* Whoever has the link                                                       */
/* ------------------------------------------------------------------------- */

/*
 * The first of the two things a stranger can ask: what a token names. Limited per address, then per
 * link, by the counts view links have (limitLink). A token that never was, one of a link that ended,
 * one past its date and one of a suspended account get one answer.
 *
 * All of it is sealed or says nothing: the token alone, from a proxy's log say, shows only that a
 * link is there and has a password.
 */
export async function openAddLink(token: string, address: string): Promise<OpenAddLinkView> {
    await limitLink(token, address);
    const found = await addLinksRepository.resolveAddLink(hashToken(token));
    requireOpen(found.status);
    if (found.status !== 'ok') throw linkGone();
    const { link } = found;
    void addLinksRepository.touchAddLink(link.id).catch(() => {});
    return {
        link: {
            id: link.id,
            workspaceId: link.workspaceId,
            hasPassword: link.hasPassword,
            salt: b64(link.salt),
            box: b64(link.box),
            title: b64(link.title),
        },
    };
}

/* Compared with when there is no link, so that finding none costs what finding one does. */
const NO_PASS = randomBytes(32);

/*
 * The second: a ticket for one visit, for whoever has the whole address and the password, since the
 * pass comes from both (@hushos/crypto, addFilesPass). `earlier` is the last ticket of a page that
 * has been open longer than one lasts: the new one is for the same visit, whose uploads go on.
 */
export async function startAddVisit(
    token: string,
    address: string,
    pass: string,
    earlier?: string,
) {
    await limitLink(token, address);
    const given = hashToken(decodeEnvelope(pass, 32));
    const found = await addLinksRepository.resolveAddLink(hashToken(token));
    const link = found.status === 'ok' ? found.link : null;
    const right = timingSafeEqual(given, link?.passHash ?? NO_PASS);
    requireOpen(found.status);
    if (!link) throw linkGone();
    // The page knows a wrong password before it asks (the box doesn't open), so this is one that
    // was changed since the page was opened. That the link is there, its token already showed.
    if (!right) throw linkChanged();
    const endsAt = new Date(Date.now() + ADD_TICKET_MS);
    return {
        ticket: sealAddTicket({
            linkId: link.id,
            generation: link.generation,
            visitId: (earlier && visitOfTicket(earlier, link.id)) || randomUUID(),
            endsAt,
        }),
        endsAt: endsAt.toISOString(),
    };
}

/*
 * The third: a report of the page itself, by whoever has a ticket, so of a page they opened. It names
 * no folder and no file: the evidence is the title, sealed as the server keeps it (`title` is what
 * their page showed, and has to be the same), and its key sealed to the operators.
 */
export async function reportAddPage(
    token: string,
    actor: Reporter,
    input: ReportInput & { ticket: string; title: string },
) {
    const visit = await visiting(token, actor.network, input.ticket);
    const found = await sentFilesRepository.visitedLink(visit);
    requireOpen(found.status);
    if (found.status !== 'ok') throw linkGone();
    const { workspaceId, titleBy } = found.link;
    requireMadeFor(workspaceId, [{ kind: 'report', id: input.id, seed: input.reportIdSeed }]);
    await limitReports(actor);
    // Said before it counts as a report; createPageReport asks again.
    if (actor.userId !== null && actor.userId === titleBy) throw ownLink();
    const result = await reportsRepository.createPageReport(visit, {
        ...reportFiling(actor, input),
        title: decodeEnvelope(input.title, SIZES.addFiles.title),
    });
    if (result.status === 'gone') throw linkGone();
    if (result.status === 'held') throw linkHeld();
    if (result.status === 'changed') throw linkChanged();
    if (result.status === 'own') throw ownLink();
    return reportFiled(result);
}
