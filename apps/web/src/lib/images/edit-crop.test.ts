// @vitest-environment node
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
    dragCrop,
    grabCrop,
    pickCrop,
    releaseCrop,
    shiftCrop,
    startCrop,
    swapCrop,
    typeCrop,
    type CropPick,
} from './edit-crop';
import type { MarkHandle } from './edit-marks';

/*
 * The crop box while it is chosen: a ratio picked, typed or held by Shift, and what a drag makes of it.
 * e2e/fixtures/images/edit/crop.json, its outcomes stated by hand in crop.py, holds this and the core's
 * image_crop.rs, which the phones call, to one table.
 */

type Box = [left: number, top: number, width: number, height: number];
type Step = { box: Box | null; fields?: [string, string]; wrong?: [boolean, boolean] } & (
    | { do: 'pick'; pick: CropPick }
    | { do: 'type' | 'swap' | 'release' }
    | { do: 'shift'; down: boolean }
    | { do: 'grab'; handle: MarkHandle; at: [number, number] }
    | { do: 'drag'; to: [number, number] }
);
const table = JSON.parse(
    readFileSync(join(process.cwd(), '../../e2e/fixtures/images/edit/crop.json'), 'utf8'),
) as {
    numbers: { text: string; out: number | null }[];
    drags: {
        name: string;
        width: number;
        height: number;
        box: Box;
        shape: [number, number] | null;
        handle: MarkHandle;
        by: [number, number];
        out: Box;
    }[];
    runs: { name: string; width: number; height: number; steps: Step[] }[];
};
const rect = ([left, top, width, height]: Box) => ({ left, top, width, height });

describe('the crop box (the core holds the same: image_crop.rs)', () => {
    it('takes a number in a ratio’s field as the table says, and marks the rest', () => {
        const size = { width: 40_000, height: 40_000 };
        for (const { text, out } of table.numbers) {
            const crop = typeCrop(size, pickCrop(size, startCrop(size), 'custom'), text, '7');
            expect(crop.asked?.across ?? null, text).toBe(out);
            expect([crop.acrossWrong, crop.downWrong], text).toEqual([out === null, false]);
        }
    });

    describe('after a drag', () => {
        for (const row of table.drags)
            it(row.name, () => {
                const size = { width: row.width, height: row.height };
                const shape = row.shape && { across: row.shape[0], down: row.shape[1] };
                const from = { x: 10.25, y: 20.5 };
                const held = grabCrop(
                    { ...startCrop(size), box: rect(row.box), shape },
                    row.handle,
                    from,
                );
                const to = { x: from.x + row.by[0], y: from.y + row.by[1] };
                expect(dragCrop(size, held, to).box).toEqual(rect(row.out));
            });
    });

    describe('step by step', () => {
        for (const row of table.runs)
            it(row.name, () => {
                const size = { width: row.width, height: row.height };
                let crop = startCrop(size);
                for (const step of row.steps) {
                    if (step.do === 'pick') crop = pickCrop(size, crop, step.pick);
                    if (step.do === 'type') crop = typeCrop(size, crop, ...step.fields!);
                    if (step.do === 'swap') crop = swapCrop(size, crop);
                    if (step.do === 'shift') crop = shiftCrop(size, crop, step.down);
                    if (step.do === 'grab')
                        crop = grabCrop(crop, step.handle, { x: step.at[0], y: step.at[1] });
                    if (step.do === 'drag')
                        crop = dragCrop(size, crop, { x: step.to[0], y: step.to[1] });
                    if (step.do === 'release') crop = releaseCrop(crop);
                    const at = JSON.stringify(step);
                    if (step.box) expect(crop.box, at).toEqual(rect(step.box));
                    if (step.fields) expect([crop.across, crop.down], at).toEqual(step.fields);
                    if (!['grab', 'drag', 'release'].includes(step.do))
                        expect([crop.acrossWrong, crop.downWrong], at).toEqual(
                            step.wrong ?? [false, false],
                        );
                }
            });
    });
});
