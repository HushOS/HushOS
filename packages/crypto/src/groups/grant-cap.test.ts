import { describe, expect, test, vi } from 'vitest';
import { person } from './group-testkit';
import { parseRoster, sealAreaGrant } from './groups';
import type * as Groups from './groups';
import { decode } from '../primitives/keys';
import { family, session } from './roster-calls-testkit';

// Every grant the worker seals passes through here, so a test can count them.
vi.mock('./groups', async (importOriginal) => {
    const actual = await importOriginal<typeof Groups>();
    return { ...actual, sealAreaGrant: vi.fn(actual.sealAreaGrant) };
});

/*
 * Route 22's cap of 256 grants holds for a roster call too (docs/groups-server.md, grants owed).
 * A new folder owes its key to every active member: in a family of 256 the call carries all 256,
 * in a family of 257 a full 256, the first as built (the roster's order), and the last member's
 * grant is left for route 22. Only the grants carried are sealed: the one left out is sealed when
 * route 22 sends it, never twice. The twin of the core's
 * `a_call_owing_more_than_256_grants_carries_a_full_256_the_first_as_built`.
 *
 * The family's history is a module singleton, so each case adds its roster after the last one
 * (the cases run in order, in this file's own module).
 */
// Everyone past the testkit's five, up to 257: their keys are made once for the three cases.
let made: Promise<Awaited<ReturnType<typeof person>>[]> | undefined;
const others = () => (made ??= Promise.all(Array.from({ length: 252 }, (_, i) => person(i + 6))));

describe('a roster call owing more than 256 grants', () => {
    test.each([256, 257])('a new folder in a family of %i', { timeout: 120_000 }, async (size) => {
        const f = await family();
        const extra = (await others()).slice(0, size - 5);
        const members = [
            f.p[0]!.entry(['billing', 'members']),
            f.p[1]!.entry([]),
            f.p[2]!.entry(['members']),
            f.p[3]!.entry([]),
            f.p[4]!.entry([]),
            ...extra.map((p) => p.entry([])),
        ];
        await f.h.roster(f.p[0]!, members, 1, []);
        const call = await session(1, { seed: true, area: true });
        const kems = Object.fromEntries(
            [...f.p, ...extra].map((p) => [p.userId, p.served.kemPublicKey]),
        );
        vi.mocked(sealAreaGrant).mockClear();
        const staged = await call('groupStage', {
            groupId: f.groupId,
            expectedRevision: f.h.rosters.length,
            op: { kind: 'area', name: 'Trips' },
            kems,
        } as never);
        if (staged.outboxId === null) throw new Error('nothing staged');
        const active = parseRoster(decode(staged.body.roster.statement)).members.filter(
            (member) => member.status === 'active',
        );
        expect(active).toHaveLength(size);
        const to = (staged.body.grants ?? []).map((grant) => grant.granteeUserId);
        expect(to).toEqual(active.slice(0, 256).map((member) => member.userId));
        expect(sealAreaGrant).toHaveBeenCalledTimes(256);
    });

    /*
     * The member a full call leaves for route 22 still has their key checked against the roster before anything is sent:
     * route 22 fills a grant only to the key the roster lists, so a call that landed owing one to a changed identity
     * would leave that member without the folder for good. A roster of 257 of its own; its last member's KEM key is
     * someone else's.
     */
    test(
        'a full call refuses a left-out member whose key isn’t the listed one',
        { timeout: 120_000 },
        async () => {
            const f = await family();
            const extra = await others();
            await f.h.roster(
                f.p[0]!,
                [
                    f.p[0]!.entry(['billing', 'members']),
                    f.p[1]!.entry([]),
                    f.p[2]!.entry(['members']),
                    f.p[3]!.entry([]),
                    f.p[4]!.entry([]),
                    ...extra.map((p) => p.entry([])),
                ],
                1,
                [],
            );
            const kems = Object.fromEntries(
                [...f.p, ...extra].map((p) => [p.userId, p.served.kemPublicKey]),
            );
            kems[extra.at(-1)!.userId] = f.p[1]!.served.kemPublicKey;
            const call = await session(1, { seed: true, area: true });
            await expect(
                call('groupStage', {
                    groupId: f.groupId,
                    expectedRevision: f.h.rosters.length,
                    op: { kind: 'area', name: 'Trips' },
                    kems,
                } as never),
            ).rejects.toThrow('This person’s keys are not the ones on the group’s member list.');
        },
    );
});
