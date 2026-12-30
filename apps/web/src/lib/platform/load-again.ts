import { buttonVariants } from '@/components/ui/button';

/*
 * While an update goes live the old and the new server both answer for some seconds, and neither has
 * the other's files. A page opened then misses some of its own: without its start script it never
 * comes to life, without its route's file it has nothing to show, and without its stylesheet it is bare. So a page that hasn't been drawn
 * by its script loads itself again, a few times, and then says so. One that has been drawn never does:
 * it may hold an open vault or an upload. Its error page has a Reload button (isMissingFile).
 *
 * The first part is an inline script in the head, since the page's own may be what is missing. It
 * keeps to what every browser that runs modules has, and if it throws the page is as without it.
 * Nothing about the page is stored or sent but the number of tries, and the address stays as it is,
 * a link's key with it. The mark of the app's own reloads (own-reload.ts) isn't set: nothing has read
 * the one before, so it still says who opened the page.
 */

/* One trouble's tries, and the pause before each: longer in all than an update has both servers answer. */
const PAUSES_MS = [1_000, 2_000, 4_000, 8_000, 15_000];
/* Tries older than this were another trouble's. */
const FORGET_MS = 10 * 60_000;
/* How long the server has to say it is there: a reload without it would swap this page for the browser's own error. */
const ANSWER_MS = 4_000;

export const DIDNT_LOAD = {
    title: 'This page didn’t load.',
    description: 'HushOS was updated, or the connection dropped. Reload to open it.',
    action: 'Reload',
};

type FirstPage = {
    /* One of the files the first page needs is missing. */
    missing: () => void;
    /* A try is on its way, or all are used up: the page is no longer the app's to draw. */
    trying: () => boolean;
    drawn: () => void;
};
declare global {
    interface Window {
        hushosFirstPage?: FirstPage;
    }
}

/* The words as the root's error page has them (StatusPage), and readable without the stylesheet, which may be missing too. */
const words = [
    ['h1', 'text-2xl font-bold tracking-tight text-balance', DIDNT_LOAD.title],
    ['p', 'mt-3 text-sm leading-relaxed text-muted-foreground', DIDNT_LOAD.description],
    ['button', `${buttonVariants({ variant: 'outline' })} mt-6`, DIDNT_LOAD.action],
];

export const loadAgainScript = `(function () {
    var pauses = ${JSON.stringify(PAUSES_MS)}, key = "hushos.load-again";
    var drawn = false, trying = false, typed = false;
    function used() {
        var kept = /^(\\d+) (\\d+)$/.exec(sessionStorage.getItem(key) || "");
        return kept && Date.now() - kept[2] < ${FORGET_MS} ? Number(kept[1]) : 0;
    }
    /* The only place that counts. A count that can't be kept allows no try. */
    function next() {
        if (drawn) return;
        var tries = pauses.length;
        try {
            var before = used();
            if (before < pauses.length) {
                sessionStorage.setItem(key, before + 1 + " " + Date.now());
                if (used() === before + 1) tries = before;
            }
        } catch (refused) {}
        if (tries < pauses.length) setTimeout(ask, pauses[tries]);
        else say();
    }
    function ask() {
        var request = new XMLHttpRequest();
        request.open("HEAD", "/api/ready");
        request.timeout = ${ANSWER_MS};
        request.onloadend = function () {
            if (request.status === 200) again();
            else next();
        };
        request.send();
    }
    /* The only place that reloads. Not once somebody typed or chose something: they get the words. */
    function again() {
        if (drawn) return;
        if (typed) say();
        else location.reload();
    }
    /* In place of the page, or in front of it when it holds what somebody typed, to read or copy. */
    function say() {
        if (drawn) return;
        if (document.readyState === "loading") return document.addEventListener("DOMContentLoaded", say);
        var root = document.documentElement, page = document.createElement(typed ? "div" : "main");
        var dark = root.classList.contains("dark"), light = root.classList.contains("light");
        root.style.colorScheme = dark ? "dark" : light ? "light" : "light dark";
        page.className = "mx-auto w-full max-w-md " + (typed ? "sticky top-0 z-50 p-4" : "flex min-h-svh flex-col justify-center px-4 py-16");
        var panel = page.appendChild(document.createElement("div"));
        panel.className = "rounded-2xl border border-rule bg-popover px-6 py-8 shadow-sm sm:px-8";
        panel.setAttribute("role", "alert");
        ${JSON.stringify(words)}.forEach(function (part) {
            var element = panel.appendChild(document.createElement(part[0]));
            element.className = part[1];
            element.textContent = part[2];
            if (part[0] === "button") element.onclick = function () { location.reload(); };
        });
        if (!typed) document.body.textContent = "";
        document.body.insertBefore(page, document.body.firstChild);
    }
    function missing() {
        if (drawn || trying) return;
        trying = true;
        next();
    }
    function own(url) { return url.indexOf(location.origin + "/assets/") === 0; }
    /* The page's start script or a file it imports (the browser then runs none of it), or its stylesheet. */
    document.addEventListener("error", function (event) {
        var from = event.target;
        if (from.tagName === "SCRIPT" ? from.type === "module" && own(from.src) : from.tagName === "LINK" && from.rel === "stylesheet" && own(from.href)) missing();
    }, true);
    ["beforeinput", "input", "change"].forEach(function (kind) {
        document.addEventListener(kind, function () { typed = true; }, true);
    });
    window.hushosFirstPage = {
        missing: missing,
        trying: function () { return trying; },
        drawn: function () {
            drawn = true;
            trying = false;
            try { sessionStorage.removeItem(key); } catch (refused) {}
        }
    };
    /*
     * React puts the stylesheet ahead of this script, which waits for it: one that failed has said so
     * already. Its sheet is then there with no rules in it, or can't be read.
     */
    [].forEach.call(document.querySelectorAll("link[rel=stylesheet]"), function (link) {
        var failed = false;
        try { failed = link.sheet && !link.sheet.cssRules.length; } catch (unread) { failed = true; }
        if (failed && own(link.href)) missing();
    });
})()`;

/* One of the page's own files didn't load, where the browser's own error doesn't come through. */
export class MissingFile extends Error {}

/*
 * One of the page's own files didn't load: an update took it away, or the connection failed. Browsers
 * say so only in words of their own (Chromium, Firefox, Safari), and Vite in its own for a stylesheet.
 */
export function isMissingFile(error: unknown) {
    return (
        error instanceof MissingFile ||
        (error instanceof Error &&
            /^(Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|Unable to preload CSS)/.test(
                error.message,
            ))
    );
}

/* Before the router fetches the first page's files: Vite's build says when one of them fails. */
export function watchFirstPage() {
    window.addEventListener('vite:preloadError', (event) => {
        if (isMissingFile(event.payload)) window.hushosFirstPage?.missing();
    });
}

/*
 * Whether the page must stay as the server drew it: a file of its first screen is missing, and it is
 * about to load again. Drawing it would show an error page in between.
 */
export const loadingAgain = () =>
    typeof window !== 'undefined' && (window.hushosFirstPage?.trying() ?? false);

/* The page's script has drawn it, with an error page or not: from here on nothing reloads it by itself but what did before. */
export const firstPageDrawn = () => window.hushosFirstPage?.drawn();
