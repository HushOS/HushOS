import { sql } from 'drizzle-orm';
import { db } from '../src/client';

/*
 * A database and a process whose time the test sets: how long versions stay is a matter of months and years. The two
 * clocks the rule is worked out with, `now()` and `clock_timestamp()`, are looked up in a schema that comes before
 * Postgres' own. A trigger with a search path of its own still has the real time, so a test keeps to the past.
 *
 * The test file sets the search path in PGOPTIONS before it imports anything that connects.
 */
const Real = Date;
let behind = 0;
class Shifted extends Real {
    constructor(...given: unknown[]) {
        if (given.length) super(...(given as [number]));
        else super(Real.now() - behind);
    }
    static override now() {
        return Real.now() - behind;
    }
    static [Symbol.hasInstance](value: unknown) {
        return Object.prototype.toString.call(value) === '[object Date]';
    }
}

export async function startClock() {
    await stopClock();
    await db.execute(sql`create schema clock`);
    await db.execute(sql`create table clock.behind (by interval not null)`);
    await db.execute(sql`insert into clock.behind values ('0')`);
    for (const name of ['now', 'clock_timestamp'])
        await db.execute(
            sql.raw(`create function clock.${name}() returns timestamptz language sql stable as
                'select pg_catalog.${name}() - (select by from clock.behind)'`),
        );
    // A column's default is the real time: a grant would begin after it ends.
    await db.execute(
        sql.raw(`create function clock.starts() returns trigger language plpgsql as
            'begin new.starts_at := least(new.starts_at, clock.now()); return new; end'`),
    );
    await db.execute(sql`create trigger clock_starts before insert on storage_entitlements
        for each row execute function clock.starts()`);
    globalThis.Date = Shifted as unknown as DateConstructor;
}
/* It is this moment now, and time goes on from there. */
export async function setClock(at: Date) {
    behind = Real.now() - at.getTime();
    if (behind < 0) throw new Error('Only in the past.');
    await db.execute(sql`update clock.behind set by = make_interval(secs => ${behind / 1000})`);
}
export async function stopClock() {
    behind = 0;
    globalThis.Date = Real;
    await db.execute(sql`drop schema if exists clock cascade`);
}
