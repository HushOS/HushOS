import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { storedPieces, type PieceRange, type PlainPart, type StoredPiece } from './stored-pieces';

type Ask =
    | { chunk: number; is: PieceRange | null }
    | { thumbnail: true; is: PieceRange }
    | { offset: number; length: number; is: PlainPart | null };
type Case = {
    name: string;
    suite: number;
    plaintextSize: number;
    thumbnailBytes: number;
    pieces: StoredPiece[];
    /* None: the pieces are refused. */
    asks: Ask[] | null;
};
/* The same cases the core's twin reads (fixtures/make_stored_pieces_cases.py). */
const { cases } = JSON.parse(
    readFileSync(
        new URL(
            '../../../../crates/hushos-core/fixtures/stored-pieces-cases.json',
            import.meta.url,
        ),
        'utf8',
    ),
) as { cases: Case[] };

test.each(cases)('$name', ({ pieces, asks, ...file }) => {
    if (!asks) {
        expect(() => storedPieces(file, pieces)).toThrow('can’t read');
        return;
    }
    const stored = storedPieces(file, pieces);
    for (const ask of asks) {
        const found = () =>
            'chunk' in ask
                ? stored.chunk(ask.chunk)
                : 'thumbnail' in ask
                  ? stored.thumbnail()
                  : stored.plain(ask.offset, ask.length);
        if (ask.is) expect(found(), JSON.stringify(ask)).toEqual(ask.is);
        else expect(found, JSON.stringify(ask)).toThrow();
    }
});
