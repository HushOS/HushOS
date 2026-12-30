/* A commission in words, and as somebody types it. */

/* In words, from basis points. */
export function describeCommission(bps: number) {
    return `${(bps / 100).toLocaleString('en-GB', { maximumFractionDigits: 2 })}%`;
}

/* Basis points as a percentage in a field: 2000 is "20", 1250 is "12.5". */
export function percentText(bps: number) {
    const whole = Math.trunc(bps / 100);
    const cents = String(bps % 100)
        .padStart(2, '0')
        .replace(/0+$/, '');
    return cents ? `${whole}.${cents}` : String(whole);
}

/*
 * A percentage with up to two decimals, as basis points, worked out on the
 * digits so 0.29 is 29 exactly. A comma is a decimal point too.
 */
export function basisPoints(text: string) {
    const trimmed = text.trim();
    const match = /^(\d{1,3})?(?:[.,](\d{0,2}))?$/.exec(trimmed);
    if (!match || !/\d/.test(trimmed)) return null;
    const bps = Number(match[1] ?? 0) * 100 + Number((match[2] ?? '').padEnd(2, '0'));
    return bps <= 10_000 ? bps : null;
}
