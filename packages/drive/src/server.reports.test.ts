import { randomBytes } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import { db } from '@hushos/db';
import { driveReportKeys } from '@hushos/db/schema';
import {
    closeDatabase,
    createTestAccount,
    createTestIdentity,
    onVersion3,
    resetDatabase,
    setTestAdmin,
} from '../../db/test/helpers';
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
