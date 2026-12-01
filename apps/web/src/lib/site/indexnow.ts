/*
 * The IndexNow key file, at /<key>.txt as IndexNow asks, so only the operator and the search
 * engines know where it is: anyone who could read the key could announce this site's pages in
 * its name. Only the exact name answers; every other name, and every name while no key is set,
 * is the same 404 as any missing page. Never cached, so a rotated or removed key stops
 * verifying at once. The path is kept out of the logs (packages/logging, secretPaths).
 */
export function indexnowKeyFile(name: string, key: string | undefined): Response {
    if (!key || name !== key) return new Response('Not found', { status: 404 });
    return new Response(key, {
        headers: {
            'Content-Type': 'text/plain; charset=utf-8',
            'X-Content-Type-Options': 'nosniff',
            'Cache-Control': 'no-store',
        },
    });
}
