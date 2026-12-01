import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
    CONVERT_MAX_BYTES,
    CONVERT_MAX_IMAGES,
    convertedName,
    convertSize,
    parseLongest,
    pixelStage,
    selectionStage,
    type ConvertFormat,
} from './limits';

/*
 * The rules every client converts by, held to e2e/fixtures/images/convert/convert.json, which
 * make.py works out on its own (the core's twin is held to the same table): a size that drifts by
 * a pixel or a name that differs between the web and a phone fails here.
 */

type Table = {
    sizes: {
        width: number;
        height: number;
        longest: number | null;
        out: { width: number; height: number; resized: boolean };
    }[];
    names: { source: string; format: ConvertFormat; resized: boolean; out: string }[];
};
const table = JSON.parse(
    readFileSync(
        join(__dirname, '../../../../../e2e/fixtures/images/convert/convert.json'),
        'utf8',
    ),
) as Table;

describe('conversion rules', () => {
    it.each(table.sizes)('sizes $width x $height to longest $longest', (row) => {
        expect(convertSize(row.width, row.height, row.longest)).toEqual(row.out);
    });

    it('never enlarges, and brings the longest side to what was asked', () => {
        for (const [width, height] of [
            [5, 7],
            [4032, 3024],
            [1, 65_000],
        ] as const)
            for (const longest of [1, 2, 3, 100, 4096, 70_000]) {
                const out = convertSize(width, height, longest);
                expect(out.width).toBeLessThanOrEqual(width);
                expect(out.height).toBeLessThanOrEqual(height);
                expect(Math.max(out.width, out.height)).toBe(
                    Math.min(longest, Math.max(width, height)),
                );
                expect(Math.min(out.width, out.height)).toBeGreaterThanOrEqual(1);
            }
    });

    it.each(table.names)('names $source as $format (resized $resized)', (row) => {
        expect(convertedName(row.source, row.format, row.resized)).toBe(row.out);
    });

    it('refuses a selection past 200 images or with an image past 64 MiB, before reading', () => {
        expect(selectionStage(Array(CONVERT_MAX_IMAGES).fill(1))).toBe('fine');
        expect(selectionStage(Array(CONVERT_MAX_IMAGES + 1).fill(1))).toBe('ceiling');
        expect(selectionStage([CONVERT_MAX_BYTES])).toBe('fine');
        expect(selectionStage([10, CONVERT_MAX_BYTES + 1])).toBe('ceiling');
    });

    it('asks first past 24 megapixels and refuses past 100, by the headers read', () => {
        expect(pixelStage([{ width: 6000, height: 4000 }, null])).toBe('fine');
        expect(pixelStage([{ width: 6000, height: 4001 }])).toBe('offer');
        expect(pixelStage([{ width: 10_000, height: 10_000 }])).toBe('offer');
        expect(
            pixelStage([
                { width: 10_000, height: 10_001 },
                { width: 1, height: 1 },
            ]),
        ).toBe('ceiling');
    });

    it('takes a custom side only as whole pixels within bounds', () => {
        expect(parseLongest('1600')).toBe(1600);
        expect(parseLongest(' 16 ')).toBe(16);
        for (const bad of ['15', '65501', '1e3', '12.5', '-20', '', 'abc', '0x40'])
            expect(parseLongest(bad)).toBeNull();
    });
});
