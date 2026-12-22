import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, extname, join } from 'node:path';
import mdx from '@mdx-js/rollup';
import tailwindcss from '@tailwindcss/vite';
import { tanstackStart } from '@tanstack/react-start/plugin/vite';
import react from '@vitejs/plugin-react';
import { nitro } from 'nitro/vite';
import rehypeSlug from 'rehype-slug';
import { rehypeHeadings } from './mdx-headings';
import { rehypeQuotes } from './mdx-quotes';
import remarkFrontmatter from 'remark-frontmatter';
import remarkGfm from 'remark-gfm';
import remarkMdxFrontmatter from 'remark-mdx-frontmatter';
import { defineConfig, type Plugin } from 'vite';

/*
 * `foo.mdx?meta` is the document's frontmatter alone. A route's `head()` runs in
 * the shared bundle, so reading the title through the compiled document would
 * ship every page's body to every visitor; this keeps the body in the page's
 * own chunk. The build runs on Bun, so its YAML parser does the reading.
 */
function mdxMeta(): Plugin {
    const suffix = '.mdx?meta';
    const prefix = '\0mdx-meta:';
    return {
        name: 'hushos:mdx-meta',
        enforce: 'pre',
        async resolveId(source, importer) {
            if (!source.endsWith(suffix)) return null;
            const resolved = await this.resolve(source.slice(0, -5), importer, { skipSelf: true });
            // A virtual id, so the MDX compiler's own filter leaves the module alone.
            return resolved ? prefix + resolved.id : null;
        },
        async load(id) {
            if (!id.startsWith(prefix)) return null;
            const file = id.slice(prefix.length);
            this.addWatchFile(file);
            const text = await Bun.file(file).text();
            const block = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
            const frontmatter = block ? Bun.YAML.parse(block[1] ?? '') : {};
            return `export const frontmatter = ${JSON.stringify(frontmatter)};`;
        },
    };
}

/*
 * What pdf.js fetches by name while it reads a PDF: the wasm decoders for
 * JPEG 2000 and JBIG2 images and ICC colour, the standard fonts it draws when a
 * PDF names one without embedding it, and Adobe's CMaps for CJK text. Without
 * them those images are dropped and those fonts substituted. They are served
 * from this origin under the build's assets path, versioned by pdf.js's own so
 * they can be cached for good, and `__PDFJS_ASSETS__` lists them for the
 * viewer and the thumbnailer (lib/viewers/pdf-assets.ts). The scripting engine is left
 * out: scripts in a PDF never run.
 */
function pdfjsAssets(): Plugin {
    const root = dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
    const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
        version: string;
    };
    const base = `assets/pdfjs-${version}/`;
    const files = ['cmaps', 'iccs', 'standard_fonts', 'wasm'].flatMap((dir) =>
        readdirSync(join(root, dir))
            .filter((name) => !name.startsWith('quickjs'))
            .map((name) => `${dir}/${name}`),
    );
    const types: Record<string, string> = {
        '.wasm': 'application/wasm',
        '.js': 'text/javascript',
        '.ttf': 'font/ttf',
    };
    return {
        name: 'hushos:pdfjs-assets',
        config() {
            // What a device fetches ahead of its first PDF: everything but licences and fallbacks.
            const preload = files.filter((file) => /\.(bcmap|icc|pfb|ttf|wasm)$/.test(file));
            // A define rather than a virtual module, so worker bundles see it too.
            return { define: { __PDFJS_ASSETS__: JSON.stringify({ base: `/${base}`, preload }) } };
        },
        configureServer(server) {
            const known = new Set(files);
            server.middlewares.use(`/${base}`, (request, response, next) => {
                const file = (request.url ?? '').split('?')[0]?.slice(1) ?? '';
                if (!known.has(file)) return next();
                response.setHeader(
                    'content-type',
                    types[extname(file)] ?? 'application/octet-stream',
                );
                response.setHeader('cache-control', 'public, max-age=31536000, immutable');
                response.end(readFileSync(join(root, file)));
            });
        },
        generateBundle() {
            if (this.environment.name !== 'client') return;
            for (const file of files)
                this.emitFile({
                    type: 'asset',
                    fileName: base + file,
                    source: readFileSync(join(root, file)),
                });
        },
    };
}

/*
 * In CI, every dev-server connection carries one request. WebKit reuses idle
 * connections, and a POST on one the server is closing fails without a retry: at
 * Node's five-second timeout it was "The network connection was lost" (an unlock's
 * login/finish), and with a 65-second timeout sign-ups ten seconds after the page
 * loaded read as ECONNRESET. Without reuse there is no such moment. Locally the
 * defaults stay, and production sits behind a proxy that owns the browser's connections.
 */
function oneRequestPerConnectionInCI(): Plugin {
    return {
        name: 'hushos:one-request-per-connection',
        configureServer(server) {
            if (!process.env.CI) return;
            // Ahead of Vite's own listener, which may already have answered by the time a later one runs.
            server.httpServer?.prependListener('request', (_request, response) => {
                if (!response.headersSent) response.setHeader('connection', 'close');
            });
        },
    };
}

/*
 * The development playground (src/dev) never reaches a build. A build refuses to load any
 * module under src/dev or from DialKit, whatever imports it, and refuses to run at all
 * outside production mode, where import.meta.env.DEV would be true and the playground's
 * routes would be mounted (router.tsx). It also leaves src/dev out of Tailwind's scan, so
 * the utilities only the playground uses never reach production CSS; in development the
 * scan includes it. scripts/check-dev-only.ts then greps the output for what got through.
 */
function playgroundOutOfBuild(): Plugin {
    const playground = /[\\/]src[\\/]dev[\\/]|[\\/]dialkit[\\/]/;
    return {
        name: 'hushos:playground-out-of-build',
        apply: 'build',
        enforce: 'pre',
        configResolved(config) {
            if (!config.isProduction)
                throw new Error(
                    `A build must run in production mode (NODE_ENV=${process.env.NODE_ENV}); in development it would mount the playground.`,
                );
        },
        load(id) {
            if (playground.test(id))
                this.error(
                    `${id} is development-only (the playground or DialKit) and must not be built.`,
                );
            return null;
        },
        transform(code, id) {
            if (!/\/src\/styles\.css(\?|$)/.test(id)) return null;
            return code.replace(
                "@import 'tailwindcss';",
                "@import 'tailwindcss';\n@source not './dev';",
            );
        },
    };
}

/*
 * zip.js runs in the archive's tools worker, whose policy loads nothing at run time
 * (docs/file-tools-design.md, "Content Security Policy"); check-worker-code.ts fails the build if
 * the built worker has any import at all. zip.js has one, to load a codec module by URL for a
 * compression method registered with `registerCodec`. HushOS registers none, so that `import()`
 * is replaced by a refusal. The match is on the exact text: if an upgrade changes it, this plugin
 * stops the build, and if an upgrade adds an import elsewhere, check-worker-code.ts does.
 */
function zipJsWithoutCodecImport(): Plugin {
    const file = /@zip\.js[\\/]zip\.js[\\/]lib[\\/]core[\\/]codec-registry\.js$/;
    const call = 'await import(/* webpackIgnore: true */ /* @vite-ignore */ codecURI)';
    return {
        name: 'hushos:zip-js-without-codec-import',
        enforce: 'pre',
        transform(code, id) {
            if (!file.test(id.split('?')[0]!)) return null;
            if (!code.includes(call))
                this.error(
                    'zip.js no longer imports codec modules where expected: check codec-registry.js.',
                );
            return code.replace(
                call,
                'await Promise.reject(new Error("HushOS loads no codec modules."))',
            );
        },
    };
}

/*
 * pdf.js runs inside Save as images' tools worker (lib/pdf-tools/pdf-render.tool-worker.ts), whose
 * policy loads nothing at run time; check-worker-code.ts fails the build if the built worker has any
 * import at all. pdf.js has two: its fake worker importing `workerSrc` (never reached: the tools worker
 * hands pdf.js its worker code as `globalThis.pdfjsWorker`), and a decoder's JavaScript fallback for
 * when WebAssembly is off (never reached: the tools worker's policy allows WebAssembly). Only the copies
 * the tools worker imports, by `?tool-worker`, are changed; the viewer's and thumbnailer's pdf.js are
 * left as they are. The match is on the exact text: if an upgrade changes it, this plugin stops the build.
 */
function pdfjsWithoutImports(): Plugin {
    const rewrites: [RegExp, string, string][] = [
        [
            /pdfjs-dist[\\/]build[\\/]pdf\.mjs$/,
            'const worker = await import(\n      /*webpackIgnore: true*/\n      /*@vite-ignore*/\n      this.workerSrc);',
            'const worker = await Promise.reject(new Error("HushOS starts no pdf.js worker here."));',
        ],
        [
            /pdfjs-dist[\\/]build[\\/]pdf\.worker\.mjs$/,
            '} = await import(\n    /*webpackIgnore: true*/\n    /*@vite-ignore*/\n    `${WasmImage.#wasmUrl}${this._noWasmFilename}`);',
            '} = await Promise.reject(new Error("HushOS loads no decoder fallbacks here."));',
        ],
    ];
    return {
        name: 'hushos:pdfjs-without-imports',
        enforce: 'pre',
        transform(code, id) {
            const [file, query] = id.split('?');
            if (query !== 'tool-worker') return null;
            const rewrite = rewrites.find(([pattern]) => pattern.test(file!));
            if (!rewrite) return null;
            const [, from, to] = rewrite;
            if (!code.includes(from))
                this.error(`pdf.js no longer imports where expected: check ${file}.`);
            return code.replace(from, to);
        },
    };
}

/*
 * pdf-lib (@cantoo/pdf-lib) runs in the PDF tools worker, which no policy lets run dynamic code;
 * check-worker-code.ts fails the build on any use of `Function` as a value, called or not. pdf-lib
 * uses it only as a type tag in its argument checks (`[Function]`, and `type === Function` in
 * isType), never calling it. The tag becomes the string 'function', checked with typeof, which
 * accepts what `instanceof Function` did. The match is on the exact text: if an upgrade changes
 * the check, this plugin stops the build, and any other use still fails check-worker-code.ts.
 */
function pdfLibWithoutFunctionTag(): Plugin {
    const library = /@cantoo[\\/]pdf-lib[\\/]es[\\/]/;
    const validators = /@cantoo[\\/]pdf-lib[\\/]es[\\/]utils[\\/]validators\.js$/;
    const check = 'if (type === Function)\n        return value instanceof Function;';
    return {
        name: 'hushos:pdf-lib-without-function-tag',
        enforce: 'pre',
        transform(code, id) {
            const path = id.split('?')[0]!;
            if (!library.test(path)) return null;
            let out = code;
            if (validators.test(path)) {
                if (!out.includes(check))
                    this.error(
                        'pdf-lib no longer checks for functions where expected: check validators.js.',
                    );
                out = out.replace(
                    check,
                    "if (type === 'function')\n        return typeof value === 'function';",
                );
            }
            out = out.replaceAll('[Function]', "['function']");
            return out === code ? null : out;
        },
    };
}

/*
 * MDX compiles to React components at build time, so legal pages and posts server-render like any
 * other route and can embed components.
 */
function mdxDocuments() {
    const compiler = mdx({
        // Only .mdx: DESIGN.md is imported as raw text and must not be compiled.
        include: /\.mdx$/,
        remarkPlugins: [
            remarkGfm,
            remarkFrontmatter,
            [remarkMdxFrontmatter, { name: 'frontmatter' }],
        ],
        rehypePlugins: [rehypeSlug, rehypeQuotes, rehypeHeadings],
        providerImportSource: '@mdx-js/react',
    });
    return {
        ...compiler,
        enforce: 'pre' as const,
        // The compiler ignores what follows `?`, and `foo.mdx?assets` is a list of files, from Nitro.
        transform: (code: string, id: string) =>
            /\?assets\b/.test(id) ? undefined : compiler.transform(code, id),
    };
}

export default defineConfig({
    server: {
        host: '0.0.0.0',
        port: Number(process.env.PORT ?? 5173),
        // IP addresses are allowed by default; this adds Tailscale hostnames.
        allowedHosts: ['.ts.net'],
    },
    resolve: { tsconfigPaths: true },
    // Worker bundles take only these plugins in a build (the list below applies to them in dev).
    worker: {
        plugins: () => [
            zipJsWithoutCodecImport(),
            pdfLibWithoutFunctionTag(),
            pdfjsWithoutImports(),
        ],
    },
    // Loaded by the runtime from the output's node_modules, never bundled: their dependencies
    // need their own load order (nitro.config.ts, `traceDeps`).
    ssr: {
        external: [
            '@simplewebauthn/server',
            '@aws-sdk/client-s3',
            '@aws-sdk/client-sesv2',
            '@aws-sdk/s3-request-presigner',
        ],
    },
    optimizeDeps: {
        // Pre-bundle what the viewer loads lazily (highlighter, grammars, PDF,
        // video demuxing), so a cold dev server does not discover them on the
        // first preview and reload the page under the person.
        include: [
            'shiki/core',
            'shiki/engine/javascript',
            '@shikijs/themes/github-light-default',
            '@shikijs/themes/github-dark-default',
            '@shikijs/langs/*',
            'pdfjs-dist',
            'mediabunny',
            'mammoth',
            'xlsx',
            'fflate',
            'hast-util-from-html',
            'hast-util-sanitize',
        ],
    },
    plugins: [
        oneRequestPerConnectionInCI(),
        playgroundOutOfBuild(),
        zipJsWithoutCodecImport(),
        pdfLibWithoutFunctionTag(),
        pdfjsAssets(),
        mdxMeta(),
        mdxDocuments(),
        tailwindcss(),
        tanstackStart(),
        nitro(),
        react({ include: /\.(mdx|js|jsx|ts|tsx)$/ }),
    ],
});
