import { randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { db } from '../src/client';
import type { EntryChange, ParsedRoster } from '../src/groups';
import { groups as groupsTable } from '../src/schema';

/* The roster that admits `userId`, built on the group's head as stored (statements are opaque here). */
export async function admission(groupId: string, admin: string, userId: string) {
    const [head] = await db.select().from(groupsTable).where(eq(groupsTable.id, groupId));
    return {
        groupId,
        uploaderUserId: admin,
        expectedRevision: head!.chainRevision,
        route: { kind: 'admit' as const, userId, seatLimitDefault: 20 },
        roster: {
            statement: randomBytes(64),
            ed25519Signature: randomBytes(64),
            mlDsaSignature: randomBytes(3309),
            signerSignature: randomBytes(3373),
            version: head!.rosterVersion + 1,
            previousDigest: head!.rosterDigest,
            groupKeyVersion: head!.groupKeyVersion,
            signerUserId: admin,
            signerMlDsaPublicKey: randomBytes(1952),
            changes: [{ userId, status: 'active', roles: [] }] as EntryChange[],
            dropsHolder: false,
        } as ParsedRoster,
        grants: [],
        seals: [],
        cache: { through: head!.rosterVersion + 1 },
    };
}
