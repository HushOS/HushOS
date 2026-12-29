import { describe, expect, it } from 'vitest';
import shared from '../../../../crates/hushos-core/fixtures/group-policies.json';
import {
    GROUP_POLICIES,
    changedPolicies,
    checkPolicyChange,
    maySharePolicy,
    nextPolicies,
    UNKNOWN_POLICY,
} from './policies';
import { person } from './group-testkit';
import type { Roster } from './groups';

/*
 * The policy registry (docs/family-sharing-design.md 1) is one list on every
 * twin: the Rust core and this one each check theirs against the shared file.
 */
describe('group policies', () => {
    it('is the registry the Rust core and the server hold', () => {
        expect(JSON.parse(JSON.stringify(GROUP_POLICIES))).toEqual(shared);
    });

    it('lets each sharing setting allow exactly whom it names', async () => {
        const manager = (await person(1)).entry(['members']);
        const member = (await person(2)).entry([]);
        const left = (await person(3)).entry(['members'], 1, 'left');
        const at = (value: string) => ({ policies: [{ name: 'sharing', value }] });
        const allowed = (value: string, active: boolean) =>
            [manager, member, left].map((entry) => maySharePolicy(at(value), entry, { active }));
        expect(allowed('off', true)).toEqual([false, false, false]);
        expect(allowed('managers', true)).toEqual([true, false, false]);
        expect(allowed('everyone', true)).toEqual([true, true, false]);
        // A former member is judged by the roles their entry kept, when asked to be.
        expect(allowed('managers', false)).toEqual([true, false, true]);
        expect(maySharePolicy({}, manager, { active: true })).toBe(false);
        expect(maySharePolicy(at('everyone'), undefined, { active: false })).toBe(false);
    });

    it('lets nobody without `members` change who the stand-in is', async () => {
        const [manager, member] = [
            (await person(1)).entry(['members']),
            (await person(2)).entry([]),
        ];
        const before = {
            members: [manager, member],
            policies: [{ name: 'standIn', value: member.userId }],
        } as unknown as Roster;
        const cleared = (signerUserId: string) => () =>
            checkPolicyChange(before, { ...before, signerUserId, policies: [] });
        expect(cleared(manager.userId)).not.toThrow();
        expect(cleared(member.userId)).toThrow('can’t be changed by the person who signed');
    });

    it('changes only known policies, and nothing while one is unknown', () => {
        expect(nextPolicies({}, { sharing: 'everyone' })).toEqual([
            { name: 'sharing', value: 'everyone' },
        ]);
        expect(() => nextPolicies({}, { downloads: 'off' })).toThrow(UNKNOWN_POLICY);
        const newer = { policies: [{ name: 'downloads', value: 'off' }] };
        expect(nextPolicies(newer, undefined)).toEqual(newer.policies);
        expect(() => nextPolicies(newer, { sharing: 'off' })).toThrow(UNKNOWN_POLICY);
        // An explicit default is no change; dropping an unknown one is.
        expect(changedPolicies({}, { policies: [{ name: 'sharing', value: 'off' }] })).toEqual([]);
        expect(changedPolicies(newer, { policies: [] })).toEqual(['downloads']);
    });
});
