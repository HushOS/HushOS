import { expect, test } from '@playwright/test';

/*
 * The Content Security Policy is only as good as the code's respect for it: a
 * library probing `eval` shows up as a violation the console reports and
 * Lighthouse counts, even when the probe is caught. The pages that build and
 * run the most client-side validation are watched for any report at all.
 */
test('no page reports a Content Security Policy violation', async ({ page }) => {
    await page.addInitScript(() => {
        const seen: string[] = [];
        (window as unknown as { cspViolations: string[] }).cspViolations = seen;
        document.addEventListener('securitypolicyviolation', (event) =>
            seen.push(`${event.violatedDirective} ${event.sourceFile}:${event.lineNumber}`),
        );
    });
    await page.goto('/register', { waitUntil: 'networkidle' });
    // A rejected value runs the form's schema, the first Zod parse of the session.
    await page.getByRole('textbox', { name: /email/i }).fill('not-an-email');
    await page.locator('form button[type=submit]').click();
    await expect(page.getByText(/valid email|email address/i).first()).toBeVisible();
    await page.goto('/pricing', { waitUntil: 'networkidle' });
    await page.goto('/blog', { waitUntil: 'networkidle' });
    await page.goto('/roadmap', { waitUntil: 'networkidle' });
    const violations = await page.evaluate(
        () => (window as unknown as { cspViolations: string[] }).cspViolations,
    );
    expect(violations).toEqual([]);
});

/*
 * The server draws the sign-in form, and a person can fill it in before the page's script is there
 * to take it. The browser must not send it then: HushOS's server never sees a password. The page's
 * first inline script stops the submission before it starts, and the policy stops one that starts
 * anyway: each is proven here without the other. Without both (a proxy or an extension can drop
 * the policy) the address at least never carries what was typed, which would leave it in the
 * history and in a server's log.
 */
for (const { name, guard, policy } of [
    { name: 'the page’s first script lets no form go', guard: true, policy: false },
    { name: 'and past it, the policy lets nothing be sent', guard: false, policy: true },
    { name: 'and with neither, nothing typed is in the address', guard: false, policy: false },
])
    test(`an Enter before the page’s script has loaded: ${name}`, async ({ page }) => {
        const email = 'typed-early@hushos.local';
        const password = 'typed-before-the-script-7';
        const typed = (text: string) =>
            [email, password].some((value) => decodeURIComponent(text).includes(value));
        await page.route('**/*', (route) =>
            // Held, never answered: the script is on its way for as long as this test looks.
            route.request().resourceType() === 'script' ? undefined : route.fallback(),
        );
        if (!policy)
            await page.route('**/login', async (route) => {
                if (route.request().method() !== 'GET') return route.fallback();
                const response = await route.fetch();
                const headers = response.headers();
                delete headers['content-security-policy'];
                await route.fulfill({ response, headers });
            });
        const blocked: string[] = [];
        await page.exposeFunction('blockedByPolicy', (what: string) => blocked.push(what));
        const submits: string[] = [];
        await page.exposeFunction('submitted', (what: string) => submits.push(what));
        await page.addInitScript((guard) => {
            const tell = window as unknown as Record<
                'blockedByPolicy' | 'submitted',
                (what: string) => void
            >;
            document.addEventListener('securitypolicyviolation', (event) =>
                tell.blockedByPolicy(event.effectiveDirective),
            );
            // The window hears of a submission before the page's own listener on the document does.
            if (!guard)
                window.addEventListener(
                    'submit',
                    (event) => event.stopImmediatePropagation(),
                    true,
                );
            window.addEventListener('submit', (event) =>
                tell.submitted(event.defaultPrevented ? 'prevented' : 'let go'),
            );
        }, guard);
        // Not `load`: that waits for the script.
        await page.goto('/login', { waitUntil: 'commit' });
        const address = page.url();
        await page.locator('input[name=email]').fill(email);
        await page.locator('input[name=password]').fill(password);
        const asked: { page: boolean; url: string; body: string }[] = [];
        page.on('request', (request) =>
            asked.push({
                page: request.isNavigationRequest(),
                url: request.url(),
                body: request.postData() ?? '',
            }),
        );
        // Playwright would wait for the page a submitted form leads to, and a blocked one leads nowhere.
        await page.locator('input[name=password]').press('Enter', { noWaitAfter: true });
        if (guard) await expect.poll(() => submits).toEqual(['prevented']);
        // The browser did try to send the form, and was either stopped or asked for the next page.
        else
            await expect.poll(() => blocked.length > 0 || asked.some((ask) => ask.page)).toBe(true);
        const carried = asked.filter(
            ({ page, url, body }) => typed(url) || (guard && page) || (policy && typed(body)),
        );
        expect(carried).toEqual([]);
        expect(page.url()).toBe(address);
    });
