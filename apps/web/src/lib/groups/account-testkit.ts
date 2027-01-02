import { account } from './worker-testkit';

/*
 * An account with its first keys, made once a test file: making keys is most of what setting a
 * family up costs, and no test that uses this is about them being new. What a test changes of it
 * (its settings, its keys replaced) begins afresh each time it is asked for, so one test asks once.
 */
const made = new Map<string, Awaited<ReturnType<typeof account>>>();
export async function firstAccount(userId: string) {
    const who = made.get(userId) ?? (await account(userId));
    made.set(userId, who);
    Object.assign(who.now, { identity: who.identity, history: [] });
    Object.assign(who.stored, { key: null, version: 0, envelope: null });
    return who;
}
