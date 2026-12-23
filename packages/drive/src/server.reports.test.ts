import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import { db, reportsRepository } from '@hushos/db';
import { driveReportKeys } from '@hushos/db/schema';
import {
    closeDatabase,
    createTestAccount,
    createTestIdentity,
    onVersion3,
    resetDatabase,
    sentFileInput,
    setTestAdmin,
} from '../../db/test/helpers';
import { driveWithInbox } from '../../db/test/taking';
import { folder, member, report, root, share, type Account } from '../test/fixtures';
import * as server from './server';

/*
 * A report hands an item's key to the operators. New ones are taken under X25519 and ML-KEM-768
 * together (1224 bytes); a copy sealed under X25519 alone (112) is an outdated client's, told to
 * update. What was stored before stays readable by the operator it was sealed to.
 */

const b64 = (bytes: Buffer) => bytes.toString('base64url');

let owner: Account;
let reporter: Account;
let operator: Account;
let project: Awaited<ReturnType<typeof folder>>;

async function admin() {
    const account = await createTestAccount();
    await createTestIdentity(account.userId);
    await setTestAdmin(account.userId);
    return account;
}
function file(length: number) {
    const body = report(owner, project, operator, {
        reason: 'Not theirs to share.',
        via: { share: true },
        keyBytes: length,
    });
    const filed = server.fileReport(
        { userId: reporter.userId, address: '198.51.100.7', network: '198.51.100.7' },
        body,
    );
    return { id: body.id, filed };
}
async function refusal(promise: Promise<unknown>) {
    const error = await promise.then(
        () => null,
        (caught: unknown) => caught,
    );
    if (!(error instanceof server.DriveError)) throw new Error('expected a DriveError');
    return { status: error.status, code: error.code };
}
const stored = async () =>
    (await db.select().from(driveReportKeys))
        .map((key) => key.keyEnvelope.length)
        .sort((a, b) => a - b);

beforeEach(async () => {
    await resetDatabase();
    owner = await member();
    reporter = await createTestAccount();
    await createTestIdentity(reporter.userId);
    operator = await admin();
    project = await folder(owner, await root(owner));
    await share(owner, project, reporter, 'viewer');
});
afterAll(closeDatabase);

describe('the suite of a report key', () => {
    test('a new report under X25519 alone is told to update, and nothing is stored', async () => {
        expect(await refusal(file(112).filed)).toEqual({ status: 409, code: 'unsupported' });
        for (const length of [111, 1223])
            expect(await refusal(file(length).filed)).toEqual({ status: 400, code: 'invalid' });
        expect(await stored()).toEqual([]);
        await file(1224).filed;
        expect(await stored()).toEqual([1224]);
    });

    test('to an operator on version 3 keys it is sealed to those, or told to try again', async () => {
        await onVersion3(operator.userId);
        expect(await refusal(file(1224).filed)).toEqual({ status: 409, code: 'stale' });
        expect(await refusal(file(1703).filed)).toEqual({ status: 400, code: 'invalid' });
        const { id, filed } = file(1704);
        await filed;
        expect(await stored()).toEqual([1704]);
        const later = await admin();
        const copy = (length: number) =>
            server.resealReport(operator.userId, id, [
                { operatorUserId: later.userId, keyEnvelope: b64(randomBytes(length)) },
            ]);
        expect(await refusal(copy(1704))).toEqual({ status: 409, code: 'stale' });
        await copy(1224);
        expect(await stored()).toEqual([1224, 1704]);
    });

    test('an old report still opens for its operator, whose copy for another must be the new suite', async () => {
        const { id, filed } = file(1224);
        await filed;
        const old = randomBytes(112);
        await db.update(driveReportKeys).set({ keyEnvelope: old });
        const later = await admin();
        const reseal = (length: number) =>
            server.resealReport(operator.userId, id, [
                { operatorUserId: later.userId, keyEnvelope: b64(randomBytes(length)) },
            ]);
        expect(await refusal(reseal(112))).toEqual({ status: 409, code: 'unsupported' });
        expect(await stored()).toEqual([112]);
        await reseal(1224);
        expect(await stored()).toEqual([112, 1224]);
        expect((await server.openReport(operator.userId, id)).keyEnvelope).toBe(b64(old));
    });
});

/* A stranger can add to somebody's folder, so what is in it isn't always theirs. */
describe('what came through a link', () => {
    let d: Awaited<ReturnType<typeof driveWithInbox>>;
    let sent: { id: string; keyEpoch: number };
    beforeEach(async () => {
        d = await driveWithInbox();
        sent = await d.takenIn(await d.waiting(await d.link()));
    });
    async function byOwner(node: { id: string; keyEpoch: number }) {
        const body = report(d.owner, node, operator, { reason: 'Not mine.', via: { share: true } });
        const from = { userId: d.owner.userId, address: '198.51.100.9', network: '198.51.100.9' };
        await server.fileReport(from, body);
        return body.id;
    }

    test('is reported by whose Drive it is in, which says so; what they put there is not', async () => {
        const own = await d.folder(d.inbox);
        for (const node of [own, d.inbox])
            expect(await refusal(byOwner(node))).toEqual({ status: 409, code: 'invalid' });
        const id = await byOwner(sent);
        const found = await server.getReport(id);
        expect(found.report).toMatchObject({ via: 'drive', uploader: { userId: d.owner.userId } });
        expect(found.items).toEqual([
            { nodeId: sent.id, fromLink: true, changedSince: false, removed: false },
        ]);

        // Nobody is told of a Drive or a share that a release has forgotten.
        await server.resolveReport(operator.userId, id, { status: 'dismissed', hold: false });
        expect((await server.getReport(id)).report.via).toBeNull();
    });

    test('is removed by itself; the folder only by who was told what people put there', async () => {
        await d.folder(d.inbox);
        await share(d.owner, d.inbox, reporter, 'viewer');
        const body = report(d.owner, d.inbox, operator, { reason: 'Look.', via: { share: true } });
        const from = { userId: reporter.userId, address: '198.51.100.7', network: '198.51.100.7' };
        await server.fileReport(from, body);
        const { unseen, ...told } = await server.reportRemoval(body.id, [d.inbox.id]);
        expect([told.peoples, unseen]).toEqual([1, 0]);
        await d.folder(d.inbox);
        const removing = (nodeIds: string[]) =>
            server.resolveReport(operator.userId, body.id, {
                status: 'removed',
                hold: true,
                nodeIds,
                ...told,
            });
        expect(await refusal(removing([d.inbox.id]))).toEqual({ status: 409, code: 'stale' });
        expect(await refusal(removing([d.top.id]))).toEqual({ status: 404, code: 'not-found' });
        expect((await removing([sent.id])).report.status).toBe('removed');
        expect((await server.getReport(body.id)).items).toEqual([
            // Its folder was shared since.
            { nodeId: sent.id, fromLink: true, changedSince: true, removed: true },
        ]);
    });
});

/* The page of a link that lets people add files: its title, and no file or folder. */
test('the report of a page opens as its title, has no copy to fetch, and only its link can end', async () => {
    const d = await driveWithInbox();
    const on = await d.link();
    const id = randomUUID();
    const { status } = await reportsRepository.createPageReport(sentFileInput(on).visit, {
        id,
        title: on.title,
        category: 'malware',
        reason: 'It asks for passports.',
        reporterUserId: null,
        reporterEmail: null,
        reporterAddressHash: randomBytes(32),
        keys: [{ operatorUserId: operator.userId, keyEnvelope: randomBytes(1224) }],
    });
    expect(status).toBe('ok');
    const opened = await server.openReport(operator.userId, id);
    expect(opened).toMatchObject({
        report: { nodeKind: 'page', nodeId: null, uploader: { userId: d.owner.userId } },
        node: null,
        page: { linkId: on.id, title: b64(on.title) },
    });
    const refused = { status: 409, code: 'conflict' };
    expect(await refusal(server.requestEvidence(operator.userId, id))).toEqual(refused);
    const whole = { nodeIds: [d.inbox.id], peoples: 9, latest: 1e9 };
    const removing = { status: 'removed', hold: true, ...whole } as const;
    expect(await refusal(server.resolveReport(operator.userId, id, removing))).toMatchObject({
        status: 400,
    });
    const ending = { status: 'link-ended', hold: false } as const;
    expect((await server.resolveReport(operator.userId, id, ending)).report.status).toBe('removed');
    // Released: the title went with it.
    expect(await refusal(server.openReport(operator.userId, id))).toMatchObject({ status: 410 });
});
