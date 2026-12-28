import { describe, expect, it } from 'vitest';
import cases from '../../../../crates/hushos-core/fixtures/add-links-document-cases.json';
import tidyCases from '../../../../crates/hushos-core/fixtures/add-links-tidy-cases.json';
import { encode } from '../primitives/keys';
import {
    ADD_LINKS_MAX,
    ADD_LINKS_MAX_BYTES,
    addLink,
    pruneLinks,
    putLinkBack,
    readAddLinks,
    tidyLinks,
    writeAddLinks,
    type AddLinks,
} from './add-links-document';

const id = (n: number) => `0190a8c0-0000-4000-8000-${String(n).padStart(12, '0')}`;
const key = (n: number) => encode(new Uint8Array(32).fill(n));
const entry = (n: number) => ({
    nodeId: id(n),
    seed: key(1),
    blind: key(2),
    token: key(3),
    pin: key(4),
});
const full = (count: number) =>
    new Map(Array.from({ length: count }, (_, n) => [id(n), entry(n)] as const));
const textOf = (links: AddLinks) => JSON.stringify(writeAddLinks(links));

/* Stated by hand, and the Rust core is held to the same. */
it.each(cases)('is read as the core reads it: $why', ({ text, links, later, written }) => {
    const read = readAddLinks(text);
    if (!links) return expect(read).toBe(later ? 'later' : null);
    expect([...(read as AddLinks)].map(([linkId, held]) => ({ linkId, ...held }))).toEqual(
        expect.arrayContaining(links),
    );
    expect((read as AddLinks).size).toBe(links.length);
    if (written) expect(textOf(read as AddLinks)).toBe(text);
});

/* Links by number, stated by hand, and the Rust core is held to the same. */
it.each(tidyCases)('is tidied as the core tidies it: $why', (one) => {
    const held = full(one.held);
    const links = tidyLinks(
        held,
        one.over.map(id),
        one.back.map((n) => [id(n), entry(n)] as const),
    );
    expect(links.size).toBe(one.size);
    expect(one.in.filter((n) => !links.has(id(n)))).toEqual([]);
    expect(one.out.filter((n) => links.has(id(n)))).toEqual([]);
    // Another map than was given is a write.
    expect(links === held).toBe(one.same ?? false);
});

describe('a change to the folder’s list', () => {
    const links = full(3);

    it('puts a link in once, and never another one in its place', () => {
        const next = addLink(links, id(9), entry(9));
        expect([...next.keys()]).toEqual([id(0), id(1), id(2), id(9)]);
        expect(addLink(next, id(9), entry(9))).toBe(next);
        // Another seed under a link's id would open nothing of what was sent through it.
        for (const change of ['seed', 'blind', 'token', 'pin', 'nodeId'])
            expect(() => addLink(next, id(9), { ...entry(9), [change]: key(7) }), change).toThrow(
                'already in the family',
            );
        expect(links.size).toBe(3);
    });

    it('is written the same whichever link went in first', () => {
        const one = addLink(addLink(new Map(), id(1), entry(1)), id(2), entry(2));
        const other = addLink(addLink(new Map(), id(2), entry(2)), id(1), entry(1));
        expect(JSON.stringify(writeAddLinks(one))).toBe(JSON.stringify(writeAddLinks(other)));
    });

    it('takes links out, those that aren’t there too, and says so when nothing changed', () => {
        expect([...pruneLinks(links, [id(1), id(7)]).keys()]).toEqual([id(0), id(2)]);
        expect(pruneLinks(links, [id(7)])).toBe(links);
    });

    it('puts back a link its maker’s record tells of, missing or changed', () => {
        expect(putLinkBack(links, id(1), entry(1))).toBe(links);
        const wrong = new Map(links).set(id(1), { ...entry(1), seed: key(7) });
        expect(putLinkBack(wrong, id(1), entry(1))).toEqual(links);
        expect(putLinkBack(pruneLinks(links, [id(1)]), id(1), entry(1))).toEqual(links);
    });
});

describe('a full list', () => {
    it('takes no new link, but another address for one, and every removal', () => {
        const links = full(ADD_LINKS_MAX);
        expect(() => addLink(links, id(5000), entry(1))).toThrow('Turn off a link first.');
        expect(addLink(links, id(5000), entry(1), true).size).toBe(ADD_LINKS_MAX + 1);
        expect(pruneLinks(links, [id(3)]).size).toBe(ADD_LINKS_MAX - 1);
        expect(addLink(pruneLinks(links, [id(3)]), id(5000), entry(1)).size).toBe(ADD_LINKS_MAX);
    });

    it('takes no other address once there is no room, and is never longer than there is', () => {
        const brim = Math.floor(
            (ADD_LINKS_MAX_BYTES - textOf(new Map()).length + 1) /
                (textOf(full(2)).length - textOf(full(1)).length),
        );
        const links = full(brim);
        expect(textOf(links).length).toBeLessThanOrEqual(ADD_LINKS_MAX_BYTES);
        expect(() => addLink(links, id(5000), entry(1), true)).toThrow('Add the waiting files');
        // The maker's own repair stays out until there is room, rather than failing what it goes with.
        expect(putLinkBack(links, id(5000), entry(1))).toBe(links);
        // One that is in may still be mended, and any may go.
        const wrong = new Map(links).set(id(1), { ...entry(1), seed: key(7) });
        expect(putLinkBack(wrong, id(1), entry(1)).get(id(1))).toEqual(entry(1));
        expect(pruneLinks(links, [id(1)]).size).toBe(brim - 1);
    });
});
