import { describe, expect, test } from 'vitest';
import { person } from './group-testkit';
import { parseRoster } from './groups';
import { decode } from '../primitives/keys';
import { family, session } from './roster-calls-testkit';

/*
 * Route 22's cap of 256 grants holds for a roster call too (docs/groups-server.md, grants owed).
 * A new folder owes its key to every active member: in a family of 256 the call carries all 256,
 * in a family of 257 a full 256, the first as built (the roster's order), and the last member's
 * grant is left for route 22. The twin of the core's
 * `a_call_owing_more_than_256_grants_carries_a_full_256_the_first_as_built`.
 *
 * The family's history is a module singleton, so each case adds its roster after the last one
 * (the cases run in order, in this file's own module).
 */
describe('a roster call owing more than 256 grants', () => {
    test.each([256, 257])('a new folder in a family of %i', { timeout: 120_000 }, async (size) => {
        const f = await family();
        const extra = await Promise.all(Array.from({ length: size - 5 }, (_, i) => person(i + 6)));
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
    });
});
