// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
    TAR_DIR,
    TAR_FIXTURES,
    writeTarFixture,
} from '../../../../../e2e/fixtures/archives/make-tar';

/*
 * Each tar fixture is what it claims, read by something other than HushOS: Python's tarfile, gzip
 * and zlib (run isolated, -I). A fixture that stopped being malicious, or stopped being what the
 * tests think it is, fails here rather than passing quietly everywhere else. The committed
 * fixtures are also checked to be exactly what make-tar.ts writes.
 */

const PY = String.raw`
import gzip, io, json, sys, tarfile, zlib
path = sys.argv[1]
data = open(path, 'rb').read()
out = {}
if data[:2] == b'\x1f\x8b':
    out['flags'] = data[3]
    members, rest, plain = 0, data, b''
    try:
        while rest:
            d = zlib.decompressobj(31)
            plain += d.decompress(rest)
            members += 1
            rest = d.unused_data
            if not d.eof:
                raise EOFError('cut short')
        out['members'] = members
    except Exception as e:
        out['zlib'] = type(e).__name__
    try:
        out['gunzipped'] = len(gzip.decompress(data))
    except Exception as e:
        out['gzip'] = type(e).__name__ + ': ' + str(e)
    tar_bytes = plain
    out['first_type'] = chr(plain[156]) if len(plain) >= 512 else None
    out['first_size'] = int(plain[124:136].strip(b'\0 ') or b'0', 8) if len(plain) >= 512 and plain[124] < 0x80 else None
else:
    tar_bytes = data
try:
    with tarfile.open(fileobj=io.BytesIO(tar_bytes)) as t:
        items = []
        for m in t.getmembers():
            item = {'name': m.name, 'type': m.type.decode('latin1'), 'size': m.size, 'sparse': m.issparse()}
            if m.isfile():
                try:
                    t.extractfile(m).read()
                    item['read'] = 'ok'
                except Exception as e:
                    item['read'] = type(e).__name__
            items.append(item)
        out['members_list'] = items
except Exception as e:
    out['tarfile'] = type(e).__name__ + ': ' + str(e)
print(json.dumps(out))
`;

type Py = {
    flags?: number;
    members?: number;
    zlib?: string;
    gunzipped?: number;
    gzip?: string;
    first_type?: string;
    first_size?: number;
    members_list?: { name: string; type: string; size: number; sparse: boolean; read?: string }[];
    tarfile?: string;
};

const large = mkdtempSync(join(tmpdir(), 'hushos-tar-py-'));
afterAll(() => rmSync(large, { recursive: true, force: true }));

function python(name: string): Py {
    const fixture = TAR_FIXTURES.find((item) => item.name === name)!;
    const path = fixture.large ? writeTarFixture(name, large) : join(TAR_DIR, name);
    return JSON.parse(
        execFileSync('python3', ['-I', '-c', PY, path], {
            encoding: 'utf8',
            maxBuffer: 64 * 1024 * 1024,
        }),
    ) as Py;
}
const names = (py: Py) => (py.members_list ?? []).map((item) => item.name);
const typeOf = (py: Py, name: string) => py.members_list!.find((item) => item.name === name)?.type;

describe('the tar fixtures, through Python', () => {
    it('are what make-tar.ts writes today (the gzipped bytes may differ between zlib builds)', () => {
        for (const fixture of TAR_FIXTURES.filter((item) => !item.large)) {
            const committed = new Uint8Array(readFileSync(join(TAR_DIR, fixture.name)));
            const fresh = fixture.build();
            if (fixture.name.endsWith('.gz')) continue;
            expect(Buffer.compare(committed, fresh), fixture.name).toBe(0);
        }
    });

    it('paths.tar climbs out, roots itself and names drives, by ustar, pax and GNU names', () => {
        const all = names(python('paths.tar'));
        for (const name of [
            '../evil.txt',
            '/etc/passwd',
            'C:\\Windows\\win.ini',
            '../pax-escape.txt',
            'long/../../escape-long.txt',
        ])
            expect(all).toContain(name);
    });

    it('links.tar holds a symbolic and a hard link, character and block devices and a FIFO', () => {
        const py = python('links.tar');
        expect(
            ['link', 'hard', 'chardev', 'blockdev', 'fifo'].map((name) => typeOf(py, name)),
        ).toEqual(['2', '1', '3', '4', '6']);
        expect(names(py)).toContain('link/evil.txt');
    });

    it('pax.tar’s sizes and names are pax’s, and its sparse file is sparse', () => {
        const py = python('pax.tar');
        const sized = py.members_list!.find((item) => item.name === 'sized.bin')!;
        expect(sized.size).toBe(1234);
        expect(names(py)).toContain(`pax/${'long-'.repeat(40)}name.txt`);
        expect(names(py)).toContain('unicode/日本語.txt');
        expect(py.members_list!.find((item) => item.name === 'sparse-pax.bin')!.sparse).toBe(true);
        // Python applies the global record's path to what follows; HushOS, as the design says, ignores it.
        expect(names(py)).toContain('global-should-not-apply.txt');
    });

    it('gnu.tar has a GNU long name, a base-256 size, and sparse.tar a GNU sparse entry', () => {
        const gnu = python('gnu.tar');
        expect(names(gnu)).toContain(`gnu/${'long'.repeat(50)}.txt`);
        expect(gnu.members_list!.find((item) => item.name === 'b256.txt')!.size).toBe(45);
        const sparse = python('sparse.tar');
        expect(sparse.members_list![0]).toMatchObject({
            name: 'sparse.bin',
            type: 'S',
            sparse: true,
        });
        expect(typeOf(python('multivolume.tar'), 'continued.bin')).toBe('M');
    });

    it('link-size.tar hides an entry that a reader ignoring the link’s size sees', () => {
        expect(names(python('link-size.tar'))).toContain('smuggled.txt');
    });

    it('the damaged tars are damaged', () => {
        expect(names(python('checksum.tar'))).not.toContain('b.txt');
        const truncated = python('truncated.tar');
        expect(
            truncated.tarfile ??
                truncated.members_list!.find((item) => item.name === 'cut.bin')!.read,
        ).not.toBe('ok');
    });

    it('multi.tar.gz is three gzip members; headers.tar.gz sets every optional header field', () => {
        expect(python('multi.tar.gz').members).toBe(3);
        expect(python('headers.tar.gz').flags).toBe(0x1f);
    });

    it('the damaged gzips are damaged, and the records past 1 MiB are what they say', () => {
        expect(python('bad-crc.tar.gz').gzip).toMatch(/CRC/i);
        expect(python('bad-size.tar.gz').gzip).toMatch(/length/i);
        // Refused for the deflate data itself: the bytes, the CRC and the size are right (make-tar.ts).
        expect(python('member-stored.tar.gz').gzip).toMatch(/invalid stored block lengths/);
        expect(python('member-tables.tar.gz').gzip).toMatch(/invalid distances set/);
        expect(python('trailing.tar.gz').gzip).toBeTruthy();
        expect(python('truncated.tar.gz').gzip).toMatch(/EOF|ended/i);
        // Python's gzip passes zeros after the last member over; HushOS refuses them, as anything after it.
        expect(python('zero-padded.tar.gz').gzip).toBeUndefined();
        for (const [name, type] of [
            ['pax-huge.tar.gz', 'x'],
            ['longname-huge.tar.gz', 'L'],
        ] as const) {
            const py = python(name);
            expect(py.first_type, name).toBe(type);
            expect(py.first_size, name).toBeGreaterThan(1024 * 1024);
        }
    });

    it('zeros.tar.gz is past 200:1', () => {
        const py = python('zeros.tar.gz');
        const size = readFileSync(join(TAR_DIR, 'zeros.tar.gz')).length;
        expect(py.gunzipped! / size).toBeGreaterThan(200);
    });
});
