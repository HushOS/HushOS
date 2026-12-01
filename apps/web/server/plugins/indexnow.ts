import { appEnv } from '@hushos/env/app';
import { log } from '@hushos/logging';
import { definePlugin } from 'nitro';

/*
 * IndexNow: with INDEXNOW_KEY set, each start of the web server (a deploy, in practice)
 * tells Bing, Yandex and the other IndexNow engines that the sitemap's pages may have
 * changed, so a page that shipped is crawled within minutes rather than whenever a crawler
 * next comes by. The list is read from the site's own /sitemap.xml, so it cannot drift from
 * it. Unset, nothing is sent: a self-hosted server never announces itself to a search engine
 * unless its operator asks. Development servers never send.
 */

// Long enough for the server to be answering /sitemap.xml at its public origin.
const START_DELAY_MS = 60_000;
const TIMEOUT_MS = 10_000;
const ENDPOINT = 'https://api.indexnow.org/indexnow';

export default definePlugin(() => {
    const key = appEnv.INDEXNOW_KEY;
    if (!key || process.env.NODE_ENV !== 'production') return;
    // Unref'd, so a server stopping inside the delay is not held open by it.
    setTimeout(() => void submit(key), START_DELAY_MS).unref();
});

async function submit(key: string) {
    const origin = appEnv.APP_ORIGIN;
    try {
        const sitemap = await fetch(`${origin}/sitemap.xml`, {
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (!sitemap.ok) throw new Error(`sitemap answered ${sitemap.status}`);
        // Only this site's own pages: IndexNow refuses a list that names another host.
        const urlList = [...(await sitemap.text()).matchAll(/<loc>([^<]+)<\/loc>/g)]
            .map((match) => match[1]!.trim())
            .filter((url) => url === origin || url.startsWith(`${origin}/`));
        if (urlList.length === 0) return;
        const response = await fetch(ENDPOINT, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json; charset=utf-8' },
            body: JSON.stringify({
                host: new URL(origin).host,
                key,
                keyLocation: `${origin}/indexnow.txt`,
                urlList,
            }),
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        // 200 and 202 both mean received; anything else is worth a look, never a crash.
        if (response.status !== 200 && response.status !== 202)
            log.warn({ message: 'IndexNow refused the sitemap.', status: response.status });
        else log.info({ message: 'Sent the sitemap to IndexNow.', urls: urlList.length });
    } catch (error) {
        log.warn({
            message: 'Could not send the sitemap to IndexNow.',
            error: error instanceof Error ? error.message : String(error),
        });
    }
}
