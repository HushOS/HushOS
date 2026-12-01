import vipsWasmUrl from 'wasm-vips/vips.wasm?url';
import { compileWasm } from '@/lib/tools/wasm';

/*
 * libvips's WebAssembly for the image worker, compiled on the page (the worker may fetch nothing):
 * fetched from this origin the first time an image is converted, never in a preload (this module
 * is imported only by the conversion run), and the compiled Module kept for the tab's next run. A
 * Module is code, no image: keeping it holds nothing of anyone's files.
 */

let compiled: Promise<WebAssembly.Module> | null = null;

export function vipsModule() {
    compiled ??= compileWasm(vipsWasmUrl).catch((error: unknown) => {
        compiled = null;
        throw error;
    });
    return compiled;
}
