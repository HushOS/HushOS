/*
 * HEIF files built box by box, for the tests (heif.test.ts) and the differential against the core
 * (differential.ts): the walk's cases without a camera.
 */

export const box = (type: string, ...parts: Uint8Array[]) => {
    const body = Buffer.concat(parts);
    const head = Buffer.alloc(8);
    head.writeUInt32BE(8 + body.length);
    head.write(type, 4, 'latin1');
    return Buffer.concat([head, body]);
};
export const full = (version: number, ...parts: Uint8Array[]) =>
    Buffer.concat([Buffer.from([version, 0, 0, 0]), ...parts]);
export const u16 = (n: number) => Buffer.from([n >> 8, n & 255]);
export const u32 = (n: number) => Buffer.from([n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255]);
export const tiff = (text: string) =>
    Buffer.concat([u32(0), Buffer.from(`MM\0*\0\0\0\x08${text}`, 'latin1')]);

/*
 * A HEIF whose primary item is 1, with Exif items each described (`cdsc`) as another item's,
 * stored in the file after the boxes. `extra` lengthens the last item's extent past its bytes.
 */
export function heifWith(items: { id: number; describes: number; text: string }[], extra = 0) {
    const payloads = items.map((item) => tiff(item.text));
    const build = (at: number) => {
        let offset = at;
        const locations = items.map((item, i) => {
            const here = offset;
            offset += payloads[i]!.length;
            const length = payloads[i]!.length + (i === items.length - 1 ? extra : 0);
            return Buffer.concat([u16(item.id), u16(0), u16(0), u16(1), u32(here), u32(length)]);
        });
        const meta = box(
            'meta',
            full(0),
            box('pitm', full(0, u16(1))),
            box(
                'iinf',
                full(0, u16(items.length)),
                ...items.map((item) =>
                    box('infe', full(2, u16(item.id), u16(0), Buffer.from('Exif'))),
                ),
            ),
            box(
                'iref',
                full(0),
                ...items.map((item) => box('cdsc', u16(item.id), u16(1), u16(item.describes))),
            ),
            box('iloc', full(1, Buffer.from([0x44, 0x00]), u16(items.length), ...locations)),
        );
        return Buffer.concat([box('ftyp', Buffer.from('heic\0\0\0\0heic')), meta]);
    };
    const head = build(0).length;
    return new Uint8Array(Buffer.concat([build(head), ...payloads]));
}
