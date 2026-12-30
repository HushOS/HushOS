import type { NodeIntegrity, RecordIntegrity, RekeyNote, Waits } from './trust';

/*
 * An item's checks, verdict by verdict: of its name and of its content each, who wrote it, and who changed its keys
 * since. What two checks of the same signatures found is joined by each alone (`joined`), wherever it is said.
 */
type Verdict = { integrity: RecordIntegrity; via: string | null; waits: Waits | null };
type OfRecord = { writer: Verdict; rekey: { facts: RekeyNote; by: Verdict } | null };
const RECORDS = ['metadata', 'version'] as const;
const verdict = (
    integrity: RecordIntegrity,
    via: string | null = null,
    waits: Waits | null = null,
): Verdict => ({ integrity, via, waits });

function recordOf(checks: NodeIntegrity, record: (typeof RECORDS)[number]): OfRecord | null {
    const integrity = checks[record];
    if (integrity === null) return null;
    const facts = checks.rekeyed?.[record];
    return {
        writer: verdict(integrity, checks.via?.[record], checks.waits?.[record]),
        rekey: facts ? { facts, by: verdict(facts.integrity, facts.via, facts.waits) } : null,
    };
}
function checksOf([metadata, version]: (OfRecord | null)[], inFamily: boolean): NodeIntegrity {
    const each = <T>(what: (record: OfRecord) => T) => ({
        metadata: metadata ? what(metadata) : null,
        version: version ? what(version) : null,
    });
    const waits = each(({ writer }) => writer.waits);
    const rekeyed = each(({ rekey }) => {
        if (!rekey) return null;
        const { waits: _, ...facts } = rekey.facts;
        const { integrity, via, waits } = rekey.by;
        return { ...facts, integrity, via, ...(waits ? { waits } : {}) };
    });
    return {
        metadata: metadata?.writer.integrity ?? 'unchecked',
        version: version?.writer.integrity ?? null,
        ...(inFamily ? { via: each(({ writer }) => writer.via) } : {}),
        ...(waits.metadata || waits.version ? { waits } : {}),
        ...(rekeyed.metadata || rekeyed.version ? { rekeyed } : {}),
    };
}

/* Each verdict as `change` has it. */
export function eachVerdict(
    checks: NodeIntegrity,
    change: (
        verdict: Verdict,
        of: { record: 'metadata' | 'version'; who: 'writer' | 'rekeyer' },
    ) => Verdict,
): NodeIntegrity {
    const records = RECORDS.map((record) => {
        const now = recordOf(checks, record);
        return (
            now && {
                writer: change(now.writer, { record, who: 'writer' }),
                rekey: now.rekey && {
                    ...now.rekey,
                    by: change(now.rekey.by, { record, who: 'rekeyer' }),
                },
            }
        );
    });
    return checksOf(records, checks.via !== undefined);
}
export function someVerdict(checks: NodeIntegrity, is: (verdict: Verdict) => boolean) {
    return RECORDS.some((record) => {
        const now = recordOf(checks, record);
        return now !== null && (is(now.writer) || (now.rekey !== null && is(now.rekey.by)));
    });
}

/*
 * What is known after a check of what was known before it. A definite answer always counts; what is known, a failure
 * first of all, stays until there is one about that very thing. Where neither has one, the later says why, unless
 * nobody asked for it.
 */
const later = (before: Verdict, after: Verdict) =>
    after.integrity === 'unchecked' &&
    (before.integrity !== 'unchecked' || after.waits === 'unasked')
        ? before
        : after;
export function joined(before: NodeIntegrity, after: NodeIntegrity): NodeIntegrity {
    const records = RECORDS.map((record) => {
        const [one, two] = [recordOf(before, record), recordOf(after, record)];
        if (!one || !two) return one ?? two;
        const writer = later(one.writer, two.writer);
        const [first, second] = [one.rekey, two.rekey];
        if (!first || !second) return { writer, rekey: first ?? second };
        // Whether what was locked again is what was written goes with what is said of the writer.
        const { facts } = writer === one.writer ? first : second;
        return { writer, rekey: { facts, by: later(first.by, second.by) } };
    });
    return checksOf(records, before.via !== undefined || after.via !== undefined);
}
