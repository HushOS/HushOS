import { randomUUID } from 'node:crypto';
import { verifyLinkTicket } from '@hushos/crypto/link-writer';
import { SIZES } from '@hushos/crypto/sizes';
import {
    askEditChallenge,
    authRepository,
    EDIT_CHALLENGE_MS,
    editLinksRepository,
    openEditChallenge,
    sealEditTicket,
    visitOfEditTicket,
    VISIT_TICKET_MS,
} from '@hushos/db';
import type { LinkChoice } from '@hushos/db/schema';
import type {
    EditLinkChange,
    EditLinkInput,
    FamilyLinkInput,
    LinkGenerationInput,
    LinkSealInput,
    LinkWritersInput,
    LinkWriterView,
    ViewLinkChange,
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
    forbidden,
    frozen,
    hashToken,
    limitLink,
    linkEndDate,
    linkGone,
    linkSecretEnvelope,
    linkSpace,
    linkView,
    noEndDate,
    notFound,
    notYours,
    recordInput,
    requireAccess,
    requireMadeFor,
    requireMember,
    resealedInput,
    stale,
    storedRecord,
    TOKEN_PATTERN,
    trashed,
    type Unproven,
} from './server';
import { linkChanged } from './sent-files';

/*
 * Links that let whoever has them edit what they are on (docs/editable-links-design.md 4 to 6, 11 and
 * 18): whoever manages one first, then who reads what it wrote, then who has it.
 *
 * Not offered yet: nothing here can be reached unless DRIVE_EDIT_LINKS_ENABLED is on (the web app's
 * api/edit-links.server.ts), and it stays off until a link's visitors can save.
 */

function token(value: string) {
    if (!TOKEN_PATTERN.test(value)) throw new DriveError('invalid', 'Invalid link token.');
    return hashToken(value);
}
/* The record and the list that go with a family's link, or null in My files. */
function familyPart(input: FamilyLinkInput | undefined) {
    const record = recordInput(input?.record);
    if (!input || !record) return null;
    return {
        record,
        list: {
            kind: 'family-shares',
            version: input.list.version,
            envelope: documentEnvelope(input.list.envelope),
            limits: DOCUMENT_LIMITS,
        },
        keyVersion: input.keyVersion,
    };
}
function generationInput(input: LinkGenerationInput) {
    const family = familyPart(input.family);
    // One or the other says whose the keys are, and which it has to be the drive says.
    if ((family === null) === (input.word === undefined)) throw badRecord();
    return {
        keys: {
            signingPublicKey: decodeEnvelope(input.signingPublicKey, SIZES.ed25519.publicKey),
            mlDsaPublicKey: decodeEnvelope(input.mlDsaPublicKey, SIZES.mlDsa[87].publicKey),
        },
        voucher: family
            ? { by: 'family' as const, ...family }
            : { by: 'maker' as const, word: decodeEnvelope(input.word!, SIZES.linkWriter.word) },
        writerRecord: decodeEnvelope(input.writerRecord, SIZES.linkWriter.record),
        linkEnvelope: decodeEnvelope(input.linkEnvelope, SIZES.keyEnvelope),
        linkSalt: decodeEnvelope(input.linkSalt, 16),
        hasPassword: input.hasPassword,
    };
}

type Made = Awaited<ReturnType<typeof editLinksRepository.createEditLink>>;
type Changed = Awaited<ReturnType<typeof editLinksRepository.changeEditLink>>;
type Shown = Awaited<ReturnType<typeof editLinksRepository.makeViewLink>>;
type Sealed = Awaited<ReturnType<typeof editLinksRepository.sealEditLink>>;
const choiceOwed = ({ choice, since }: { choice: LinkChoice; since: Date }) =>
    new DriveError(
        'choice-owed',
        choice === 'old'
            ? 'To let people edit, give this link a new address.'
            : 'Someone who left knows this link. Give it a new address, or keep it.',
        409,
        { choice: { after: choice, since: since.toISOString() } },
    );
/* The link as it is now, with the family's list it went in with; or why none of it happened. */
function outcome(result: Made | Changed | Shown | Sealed, userId: string) {
    switch (result.status) {
        case 'ok':
            return {
                link: linkView(result.link, userId),
                changeSeq: result.changeSeq,
                ...(result.document ? { document: documentView(result.document) } : {}),
            };
        case 'not-found':
            throw notFound();
        case 'forbidden':
            throw notYours();
        case 'family-sharing':
            throw familySharing();
        case 'invalid':
            throw badRecord();
        case 'top-folder':
            throw new DriveError(
                'top-folder',
                'Only something inside a family folder can have this link.',
                409,
            );
        case 'folder-owed-keys':
            throw new DriveError(
                'folder-owed-keys',
                'This folder is being updated. Try again in a moment.',
                409,
            );
        case 'choice-owed':
            throw choiceOwed(result);
        case 'no-end':
            throw noEndDate();
        case 'trashed':
            throw trashed();
        case 'frozen':
            throw frozen();
        case 'stale':
            throw stale();
        case 'version-moved':
            throw stale({ currentVersionId: result.currentVersionId, versionMoved: true });
        case 'list':
            throw documentRefused(result.put);
        case 'conflict':
            throw new DriveError('conflict', 'A link with this id already exists.', 409);
        case 'too-many-links':
            throw new DriveError(
                'too-many-links',
                'This has as many links as it can have. Turn one off first.',
                409,
            );
    }
}

export async function createEditLink(
    userId: string,
    workspaceId: string,
    nodeId: string,
    input: Unproven<EditLinkInput, 'linkIdSeed'>,
) {
    requireMadeFor(workspaceId, [{ kind: 'link', id: input.linkId, seed: input.linkIdSeed }]);
    await requireMember(userId, workspaceId);
    const result = await editLinksRepository.createEditLink({
        ...generationInput(input),
        id: input.linkId,
        workspaceId,
        nodeId,
        granterUserId: userId,
        tokenHash: token(input.token),
        keyEpoch: input.keyEpoch,
        changeSeq: input.changeSeq,
        expectedVersionId: input.expectedVersionId ?? null,
        expiresAt: linkEndDate(input.expiresAt),
        spaceLimit: linkSpace(input.spaceLimit),
    });
    return outcome(result, userId);
}

/* Another password or address, or a view link from which people may edit from now on. */
export async function changeEditLink(
    userId: string,
    workspaceId: string,
    linkId: string,
    input: EditLinkChange,
) {
    await requireMember(userId, workspaceId);
    const result = await editLinksRepository.changeEditLink({
        ...generationInput(input),
        workspaceId,
        linkId,
        userId,
        from: input.from,
        generation: input.generation,
        keyEpoch: input.keyEpoch,
        tokenHash: input.token === undefined ? null : token(input.token),
        expiresAt: input.expiresAt === undefined ? undefined : linkEndDate(input.expiresAt),
        spaceLimit: input.spaceLimit === undefined ? undefined : linkSpace(input.spaceLimit),
    });
    return outcome(result, userId);
}

/* A link that only shows from now on. */
export async function makeViewLink(
    userId: string,
    workspaceId: string,
    linkId: string,
    input: ViewLinkChange,
) {
    await requireMember(userId, workspaceId);
    const result = await editLinksRepository.makeViewLink({
        workspaceId,
        linkId,
        userId,
        generation: input.generation,
        keyEpoch: input.keyEpoch,
        secretEnvelope: linkSecretEnvelope(input.secretEnvelope),
        family: familyPart(input.family),
    });
    return outcome(result, userId);
}

/* A manager keeps the link as it is, after somebody who knew its address went. */
export async function keepLink(userId: string, workspaceId: string, linkId: string, since: string) {
    await requireMember(userId, workspaceId);
    const result = await editLinksRepository.keepLink({
        workspaceId,
        linkId,
        userId,
        since: new Date(since),
    });
    if (result.status === 'not-found') throw notFound();
    if (result.status === 'forbidden') throw notYours();
    if (result.status === 'stale') throw stale();
    if (result.status === 'choice-owed') throw choiceOwed(result);
    // Nothing of the item, or of what is sealed for it, changed.
    return { link: linkView(result.link, userId), changeSeq: null };
}

/* An edit link sealed again outside a key change, or the maker's word for it said again. */
export async function sealEditLink(
    userId: string,
    workspaceId: string,
    linkId: string,
    input: LinkSealInput,
) {
    await requireMember(userId, workspaceId);
    const result = await editLinksRepository.sealEditLink({
        ...resealedInput(input),
        workspaceId,
        linkId,
        userId,
        generation: input.generation,
        keyEpoch: input.keyEpoch,
    });
    return outcome(result, userId);
}

/* ------------------------------------------------------------------------- */
/* Whoever reads what a link wrote                                            */
/* ------------------------------------------------------------------------- */

/*
 * The keys some generations write with, and who vouches for them: for whoever can open `nodeId`, an item
 * of the drive those links are in. The server says whose word it is and never that it is right.
 */
export async function linkWriters(
    userId: string,
    { workspaceId, nodeId, writers }: LinkWritersInput,
): Promise<{ writers: LinkWriterView[] }> {
    await requireAccess(userId, workspaceId, nodeId, 'viewer');
    const rows = await editLinksRepository.linkKeysFor(workspaceId, writers);
    return {
        writers: rows.map((row) => ({
            linkId: row.linkId,
            generation: row.generation,
            nodeId: row.nodeId,
            signingPublicKey: b64(row.signingPublicKey),
            mlDsaPublicKey: b64(row.mlDsaPublicKey),
            word:
                row.word && row.granterUserId
                    ? {
                          keyEpoch: row.wordKeyEpoch!,
                          granterUserId: row.granterUserId,
                          granterKeyVersion: row.wordKeyVersion!,
                          signature: b64(row.word),
                      }
                    : null,
            record: storedRecord(row),
            lastKeyEpoch: row.lastKeyEpoch,
        })),
    };
}

/* ------------------------------------------------------------------------- */
/* Whoever has the link                                                       */
/* ------------------------------------------------------------------------- */

/* The link while it lets people edit. One that only shows for now is still there to read. */
async function opened(link: string) {
    const tokenHash = hashToken(link);
    const open = await editLinksRepository.resolveEditLink({ tokenHash });
    if (open) return open;
    if ((await editLinksRepository.editsNow({ tokenHash })) === false)
        throw new DriveError('held', 'You can’t change anything here right now.', 403);
    throw linkGone();
}

/*
 * What a page signs to show that it has the whole address, and the password: 32 random bytes, for the
 * link's present keys. Counted per address, then per link, as every request of a visitor.
 */
export async function askEditor(link: string, address: string) {
    await limitLink(link, address);
    const open = await opened(link);
    const { random, sealed } = askEditChallenge(open);
    return { challenge: b64(random), generation: open.generation, sealed };
}

const asked = () => new DriveError('expired', 'This took too long. Try again.', 409);

/*
 * A ticket for one visit, for a page that signed what it was asked. `earlier` is the last ticket of one
 * that has been open longer than a ticket lasts: the new one is for the same visit, whose uploads go on.
 * One question is worth one ticket: it is used up only by a right answer, so nobody else can spend it.
 */
export async function startEditVisit(
    link: string,
    address: string,
    { sealed, signature, earlier }: { sealed: string; signature: string; earlier?: string },
) {
    await limitLink(link, address);
    const question = openEditChallenge(sealed);
    const open = await opened(link);
    if (question?.linkId !== open.id) throw asked();
    if (question.generation !== open.generation) throw linkChanged();
    const right = await verifyLinkTicket(
        {
            signingPublicKey: new Uint8Array(open.signingPublicKey),
            mlDsaPublicKey: new Uint8Array(open.mlDsaPublicKey),
        },
        { workspaceId: open.workspaceId, linkId: open.id, generation: open.generation },
        new Uint8Array(question.random),
        new Uint8Array(decodeEnvelope(signature, SIZES.linkWriter.ticket)),
    );
    if (!right) throw forbidden();
    const once = hashToken(`link:challenge:${b64(question.random)}`);
    if (!(await authRepository.consumeRateLimit(once, 1, EDIT_CHALLENGE_MS))) throw asked();
    const endsAt = new Date(Date.now() + VISIT_TICKET_MS);
    return {
        ticket: sealEditTicket({
            linkId: open.id,
            generation: open.generation,
            visitId: (earlier && visitOfEditTicket(earlier, open.id)) || randomUUID(),
            endsAt,
        }),
        endsAt: endsAt.toISOString(),
    };
}
