import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { url } from './screenshot';

/*
 * A name that does not resolve throws while the page renders, and the page shows "Something went
 * wrong" in place of itself: the home page, /teams, /about and the posts were down that way after
 * the reorg moved this component and its lookup kept the old path. So every picture the site names
 * is checked here, in each version and scale `Shot` asks for.
 */
const src = join(import.meta.dirname, '../..');

function files(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) return files(path);
        return /\.(tsx|mdx)$/.test(entry.name) && !entry.name.endsWith('.test.tsx') ? [path] : [];
    });
}

/* Every <Shot name>, and every <PhoneShot screen> or <Phones screen> as both phones' captures. */
type Use = { where: string; tag: string; name: string | null };

const uses: Use[] = files(src).flatMap((path): Use[] => {
    if (path.endsWith('screenshot.tsx')) return [];
    const where = relative(src, path);
    return [
        ...readFileSync(path, 'utf8').matchAll(/<(Shot|PhoneShot|Phones)\b([\s\S]*?)\/?>/g),
    ].flatMap(([, tag = '', attributes = '']): Use[] => {
        const name = /\b(?:name|screen)=(?:"([^"]*)"|(\{))/.exec(attributes);
        if (!name) return [{ where, tag, name: null }];
        if (name[2]) return [{ where, tag, name: '{expression}' }];
        return tag === 'Shot'
            ? [{ where, tag, name: name[1]! }]
            : ['ios', 'android'].map((platform) => ({
                  where,
                  tag,
                  name: `${platform}-${name[1]}`,
              }));
    });
});

describe('screenshots', () => {
    it('finds the pictures the site names', () => {
        // The pages with pictures today: a scan that finds none checks nothing.
        expect(uses.map((use) => use.where)).toEqual(
            expect.arrayContaining([
                'routes/index.tsx',
                'routes/teams/route.tsx',
                'content/about.mdx',
            ]),
        );
    });

    it.each(uses)('$where: $tag $name resolves in light and dark, at every scale', ({ name }) => {
        // A computed name cannot be checked here; name the picture as a literal.
        expect(name).toMatch(/^[a-z0-9-]+$/);
        for (const version of [name!, `${name}-dark`])
            for (const scale of ['', '@1.5x', '@1x'])
                expect(() => url(`${version}${scale}`), `${version}${scale}`).not.toThrow();
    });

    it('refuses a name with no file', () => {
        expect(() => url('no-such-screen')).toThrow('No screenshot named no-such-screen.');
    });
});
