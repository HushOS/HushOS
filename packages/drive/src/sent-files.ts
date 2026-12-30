import { authRepository, driveRepository, openAddTicket, sentFilesRepository } from '@hushos/db';
import { SIZES } from '@hushos/crypto/sizes';
import type { PartUrls, SendFileInput, SentFileBegun } from './api';
import { CHUNK_SIZE, CONTENT_SUITE, MAX_PART_URLS_PER_REQUEST, UPLOAD_TTL_HOURS } from './protocol';
import {
    addressLimit,
    closeUpload,
    decodeEnvelope,
    DriveError,
    hashToken,
    limited,
    linkGone,
    noteUpload,
    parseCiphertextSize,
    partUrls,
    requireMadeFor,
    TOKEN_PATTERN,
    type Unproven,
} from './server';
import { objectKey, primaryStore } from './storage';

/*
 * Sending files through a link that lets people add them (docs/editable-links-design.md 3, 5 and
 * 7). Whoever sends has no account. They show the link's token and the ticket of their visit
 * (add-links.ts), and both are asked again in the transaction that acts (@hushos/db, sent-files.ts).
 *
 * What is sent makes no item in the drive: it waits, sealed, until a device of whoever holds the drive
 * takes it in (take-in.ts).
 */

const HOUR = 60 * 60_000;
/*
 * Files begun in an hour. The visit's keeps one page from using up the link's by accident; whoever
 * has the pass can start another visit. The link's is what holds.
 */
export const SENDS_PER_VISIT = 300;
export const SENDS_PER_LINK = 600;
/* Tries that began nothing, from one address in a minute. A minute, so that nobody beside them waits long. */
export const FAILED_PER_ADDRESS = 120;

export const linkChanged = () =>
    new DriveError('forbidden', 'This link’s password has changed. Open the link again.', 403);
/* A status of its own: a page takes 403 for another password, and begins anew on 409. */
export const linkHeld = () =>
    new DriveError('held', 'This link isn’t taking files right now.', 423);
const noRoom = () => new DriveError('over-quota', 'There’s no more room here.', 402);
const idTaken = () => new DriveError('conflict', 'An upload with this id already exists.', 409);
const noUpload = () => new DriveError('not-found', 'This upload no longer exists.', 404);

/*
 * Who asks, before anything is looked up. Counted for the address, then for the visit, never for the
 * link as a whole: one who sends a lot must not use up everybody else's requests. A ticket that is no
 * ticket counts for the address alone.
 */
export async function visiting(token: string, address: string, ticket: string) {
    if (!TOKEN_PATTERN.test(token)) throw linkGone();
    await addressLimit(address);
    const visit = openAddTicket(ticket);
    // The page shows the pass again and goes on with a new one for the same visit.
    if (!visit) throw new DriveError('forbidden', 'Open the link again.', 403);
    await limited(`add:visit:${visit.visitId}`, 120, 60_000);
    return { ...visit, tokenHash: hashToken(token) };
}

/* Too many in this window: when it ends, for the page to say and to go on then. */
async function sendLater(bucket: Buffer) {
    const until = (await authRepository.rateLimitEndsAt(bucket))?.getTime() ?? 0;
    const retryInSeconds = Math.max(1, Math.ceil((until - Date.now()) / 1000));
    const minutes = Math.ceil(retryInSeconds / 60);
    return new DriveError(
        'conflict',
        `You can send more in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}.`,
        429,
        { retryInSeconds },
    );
}

/*
 * Counts one more file begun, for the visit and for the link, or says when there is room again. Answers
 * with what gives it back: a try that began nothing must not use up everybody's hour.
 */
async function countStart({ visitId, linkId }: { visitId: string; linkId: string }) {
    const taken: { bucket: Buffer; window: Date }[] = [];
    const giveBack = async () => {
        for (const { bucket, window } of taken)
            await authRepository.releaseRateLimit(bucket, window);
    };
    for (const [what, most] of [
        [`add:sends:visit:${visitId}`, SENDS_PER_VISIT],
        [`add:sends:link:${linkId}`, SENDS_PER_LINK],
    ] as const) {
        const bucket = hashToken(what);
        const window = await authRepository.reserveRateLimit(bucket, most, HOUR);
        if (!window) {
            await giveBack();
            throw await sendLater(bucket);
        }
        taken.push({ bucket, window });
    }
    return giveBack;
}

/* What stops a visit, whatever it asks. */
export function requireOpen(status: string) {
    if (status === 'gone') throw linkGone();
    if (status === 'held') throw linkHeld();
    if (status === 'changed') throw linkChanged();
}

/*
 * One the visit began already, asked for again because the answer was lost: it goes on with that, whatever
 * room or tries are left, since it is counted. Another file under the same id is refused, and so is
 * the same one sealed another way, which its nonce says: its parts wouldn't be of one file. And so is one whose link
 * was shut meanwhile, which can't land any more: the page starts that file over.
 */
async function goOn(
    row: sentFilesRepository.SentFileRow,
    asked: Pick<sentFilesRepository.BeginSentFile, 'id' | 'object'>,
) {
    const { multipartId, expiresAt, status, shutAt } = row;
    const { object } = asked;
    if (
        row.objectId !== object.id ||
        row.chunkCount !== object.chunkCount ||
        row.ciphertextSize !== object.ciphertextSize ||
        !row.contentNonce.equals(object.contentNonce) ||
        status !== 'open' ||
        shutAt ||
        !multipartId ||
        !expiresAt
    )
        throw idTaken();
    if (expiresAt.getTime() <= Date.now()) throw noUpload();
    return {
        id: asked.id,
        expiresAt: expiresAt.toISOString(),
        ...(await partUrls({ ...row, multipartId }, 1, MAX_PART_URLS_PER_REQUEST)),
    };
}

export async function beginSentFile(
    token: string,
    address: string,
    input: Unproven<SendFileInput, 'objectIdSeed'>,
): Promise<SentFileBegun> {
    const visit = await visiting(token, address, input.ticket);
    const found = await sentFilesRepository.visitedLink(visit);
    requireOpen(found.status);
    if (found.status !== 'ok') throw linkGone();
    const { workspaceId } = found.link;
    requireMadeFor(workspaceId, [{ kind: 'object', id: input.objectId, seed: input.objectIdSeed }]);
    if (input.contentSuite !== CONTENT_SUITE)
        throw new DriveError('unsupported', 'Open the link again.', 409);
    const object = {
        id: input.objectId,
        objectKey: objectKey(workspaceId, input.objectId),
        contentSuite: CONTENT_SUITE,
        chunkSize: CHUNK_SIZE,
        chunkCount: input.chunkCount,
        contentNonce: decodeEnvelope(input.contentNonce, 16),
        ciphertextSize: parseCiphertextSize(input.ciphertextSize, input.chunkCount),
    };
    const asked = { id: input.id, object };
    const before = await sentFilesRepository.getSentFile(visit, input.id);
    requireOpen(before.status);
    if (before.status === 'ok') return goOn(before.row, asked);
    // Nothing is opened at the store for an address whose tries keep coming to nothing.
    const failed = hashToken(`add:failed:${address}`);
    if (!(await authRepository.rateLimitHasRoom(failed, FAILED_PER_ADDRESS)))
        throw await sendLater(failed);
    const giveBack = await countStart(visit);
    const expiresAt = new Date(Date.now() + UPLOAD_TTL_HOURS * HOUR);
    const { objectKey: key } = object;
    let multipartId: string;
    type Result = Awaited<ReturnType<typeof sentFilesRepository.beginSentFile>>;
    let result: Result;
    const begins = ({ status }: Result) => status === 'ok';
    try {
        multipartId = await primaryStore().createMultipart(key);
        result = await noteUpload(
            { objectKey: key, multipartId },
            () => sentFilesRepository.beginSentFile({ visit, ...asked, multipartId, expiresAt }),
            begins,
        );
    } catch (error) {
        // One that may have begun counts: asked again, it goes on without being counted anew.
        if (!driveRepository.mayHaveCommitted(error, begins)) await giveBack();
        throw error;
    }
    if (!begins(result)) await giveBack();
    // Both tries were on their way at once, and the other was first.
    if (result.status === 'begun') return goOn(result.row, asked);
    const { status } = result;
    if (status === 'ok')
        return {
            id: input.id,
            expiresAt: expiresAt.toISOString(),
            ...(await partUrls({ ...object, multipartId }, 1, MAX_PART_URLS_PER_REQUEST)),
        };
    await authRepository.consumeRateLimit(failed, FAILED_PER_ADDRESS, 60_000);
    requireOpen(status);
    switch (status) {
        case 'full':
            throw noRoom();
        case 'busy':
            throw new DriveError(
                'conflict',
                'Too many files are being sent. Please try again shortly.',
                429,
            );
        default:
            throw idTaken();
    }
}

/* A drop's second part comes in steps, so that its length doesn't give a name's away. */
function dropBody(value: string) {
    const body = decodeEnvelope(value, undefined, DROP_BODY.max);
    if (body.length < DROP_BODY.min || (body.length - DROP_BODY.min) % DROP_BODY.step)
        throw new DriveError('invalid', 'Invalid envelope: its contents must be padded.');
    return body;
}
/* As add-files.ts in @hushos/crypto lays it out. The table checks the shortest and the longest. */
export const DROP_BODY = { min: 296, max: 4392, step: 256 };

/* More addresses for its parts, which run out after an hour. */
export async function sentFilePartUrls(
    token: string,
    address: string,
    input: { ticket: string; id: string; from: number; count: number },
): Promise<PartUrls> {
    const visit = await visiting(token, address, input.ticket);
    const found = await sentFilesRepository.getSentFile(visit, input.id);
    requireOpen(found.status);
    if (found.status !== 'ok') throw noUpload();
    const { multipartId, status, expiresAt, shutAt, ...row } = found.row;
    if (status !== 'open' || shutAt || !multipartId || expiresAt!.getTime() <= Date.now())
        throw noUpload();
    if (input.from < 1 || input.from > row.chunkCount)
        throw new DriveError('invalid', 'Invalid part range.');
    return partUrls(
        { ...row, multipartId },
        input.from,
        Math.min(Math.max(1, input.count), MAX_PART_URLS_PER_REQUEST),
    );
}

/*
 * All its parts are there, and with this comes its box: the store puts them together, and it waits to be
 * taken in. The link is asked before that and after, so nothing lands through one that stopped meanwhile.
 */
export async function completeSentFile(
    token: string,
    address: string,
    input: {
        ticket: string;
        id: string;
        objectId: string;
        keyEnvelope: string;
        body: string;
        parts: { partNumber: number; etag: string }[];
    },
) {
    const visit = await visiting(token, address, input.ticket);
    const box = {
        keyEnvelope: decodeEnvelope(input.keyEnvelope, SIZES.addFiles.dropKey),
        body: dropBody(input.body),
    };
    const started = await sentFilesRepository.startReceiving(visit, input.id, input.objectId, box);
    requireOpen(started.status);
    if (started.status === 'another') throw idTaken();
    // Asked again, the answer lost, after a device took it in: received, or it is sent twice.
    if (
        started.status === 'not-found' &&
        (await sentFilesRepository.wasTakenIn(visit, input.objectId))
    )
        return { received: true };
    if (started.status !== 'ok') throw noUpload();
    const { row } = started;
    if (row.status === 'waiting' || row.status === 'taken') return { received: true };
    if (
        input.parts.length !== row.chunkCount ||
        new Set(input.parts.map((part) => part.partNumber)).size !== row.chunkCount
    )
        throw new DriveError('invalid', 'Every part must be listed exactly once.');
    const upload = { objectKey: row.objectKey, multipartId: row.multipartId! };
    const stored = await primaryStore().completeMultipart(
        upload.objectKey,
        upload.multipartId,
        [...input.parts].sort((a, b) => a.partNumber - b.partNumber),
    );
    const finished = await sentFilesRepository.finishReceiving(
        row,
        stored ? BigInt(stored.size) : null,
    );
    requireOpen(finished.status);
    switch (finished.status) {
        case 'received':
            return { received: true };
        case 'size-mismatch':
            await closeUpload(upload);
            throw new DriveError('invalid', 'This didn’t upload whole. Upload it again.', 409);
        case 'full':
            throw noRoom();
        default:
            throw noUpload();
    }
}

export async function cancelSentFile(
    token: string,
    address: string,
    input: { ticket: string; id: string },
) {
    const visit = await visiting(token, address, input.ticket);
    const result = await sentFilesRepository.cancelSentFile(visit, input.id);
    requireOpen(result.status);
    if (result.status === 'too-late')
        throw new DriveError('conflict', 'This file was sent already.', 409);
    if (result.status !== 'ok') throw noUpload();
    await closeUpload({
        objectKey: result.row.objectKey,
        multipartId: result.row.multipartId!,
    });
    return { cancelled: true };
}
