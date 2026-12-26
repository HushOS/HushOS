import { createFileRoute } from '@tanstack/react-router';
import { getCatalogueServerFn, readFamiliesSold } from '@/lib/billing/billing';
import { comparisons } from '@/lib/site/compare';
import { posts } from '@/lib/site/content';
import { familyPrice } from '@/lib/billing/plans';
import { formatMoney, formatQuota } from '@/lib/billing/queries';
import { publicOrigin } from '@/lib/site/social';

/*
 * Guidance for AI systems, per the TanStack Start GEO guide and llmstxt.org:
 * an H1, a summary, then sections of Markdown links, one per line.
 */
export const Route = createFileRoute('/llms.txt')({
    server: {
        handlers: {
            GET: async () => {
                const origin = publicOrigin();
                // The family comparison exists only where family plans are sold.
                const familyPage = (await readFamiliesSold())
                    ? `- [Private cloud storage for a family](${origin}/family-cloud-storage): family plan prices compared, and which companies can read the files`
                    : '';
                const catalogue = await getCatalogueServerFn();
                // "from $96 a year for four people", from the smallest yearly family plan.
                const family = catalogue.enabled
                    ? catalogue.families.find((plan) => plan.interval === 'year')
                    : undefined;
                const familyFrom = family && familyPrice(family, 'usd');
                const families = !family
                    ? 'Family plans, on servers that offer them, including hushos.com: up to 20 people'
                    : `Family plans: up to ${family.maxMembers} people, from ${familyFrom ? `${formatMoney(familyFrom.base, familyFrom.currency)} a year for ${family.includedMembers} people and ` : ''}${formatQuota(family.quotaBytes)}. They`;
                const plans = catalogue.enabled
                    ? [
                          `- Free: ${formatQuota(catalogue.freeQuotaBytes)} of encrypted storage.`,
                          ...catalogue.plans.map(
                              (plan) =>
                                  `- ${plan.name}: ${formatQuota(plan.quotaBytes)} per ${plan.interval}, ${Object.entries(
                                      plan.prices,
                                  )
                                      .map(
                                          ([currency, amount]) =>
                                              `${(amount / 100).toFixed(2)} ${currency.toUpperCase()}`,
                                      )
                                      .join(' / ')}.`,
                          ),
                          ...catalogue.families.map(
                              (plan) =>
                                  `- ${plan.name}: ${formatQuota(plan.quotaBytes)} shared by a family, billed ${plan.interval === 'year' ? 'yearly' : 'monthly'}, ${plan.includedMembers} people included, up to ${plan.maxMembers}, ${Object.entries(
                                      plan.prices,
                                  )
                                      .map(
                                          ([currency, price]) =>
                                              `${(price.base / 100).toFixed(2)} ${currency.toUpperCase()} plus ${(price.perMember / 100).toFixed(2)} for each extra person`,
                                      )
                                      .join(' / ')}.`,
                          ),
                          `- [Full details](${origin}/pricing)`,
                      ].join('\n')
                    : '- This instance is self-hosted and has no paid plans.';
                const body = `# HushOS

> Private file storage for people and families. Files are locked on the person's own device, so the service can't open them. Open source, and you can run it yourself.

## Key facts

- HushOS Drive: folders, resumable uploads, previews (images, PDF, video, audio, Markdown, code, Word, spreadsheets, CSV), versions, trash, a grid with thumbnails, folder colours, tags, and search that runs on the device.
- ${families} share one plan's storage, which covers everyone's own files and the family's folders. Everyone's own files stay private to them.
- Apps: the web, and native iPhone (App Store, iOS 26 and later) and Android (Google Play) apps with the same folders, sharing, links, family folders, editing and file tools as the web (a family is created and its plan chosen on the web), plus offline files, HushOS in the phone's Files app, saving from the share menu, and Scan document. No desktop apps yet, and no automatic photo backup.
- Editing and file tools, all on the device: edit text, code, Markdown and CSV tables; crop, resize, mark up and redact images; rotate, reorder, remove, split and merge PDF pages; make one PDF from photos; convert images; browse and extract zip and tar archives, and make zip files.
- Two-step sign-in: after the password, a passkey or security key, an authenticator code, an approval on another signed-in device, one of ten backup codes, or the recovery phrase.
- Notifications for new sign-ins, removed devices, shares and family invitations, in the browser and on phones. A push carries no event details or file names: a random event ID, encrypted to the browser on the web and sent with a registration tag on phones; the device fetches the event itself and writes the words.
- Sharing: a folder or file can be shared with another HushOS account as viewer or editor, or by a link that needs no account, with an optional password and expiry. Shares between accounts are sealed with X25519 and ML-KEM-768 together and signed with Ed25519 and ML-DSA-65. Stopping a share, or a link to view, rotates the keys beneath it.
- Links that add files: on the web, a link to a folder can let anyone send files into it, with no account and no sight of what is there. Each file is sealed on the sender's device to keys (X25519 and ML-KEM-1024) only the person who made the link can use. Such a link always has an end date, and can have a space limit and a password.
- Anyone who can see shared content can report it; operators triage reports, remove content, and can file with authorities. Privacy is not a shield for abuse.
- Sign-in uses OPAQUE, a password-authenticated key exchange. The server never receives the password, not even a hash of it. Sign-in is not post-quantum yet; sharing between accounts is.
- Each account key is generated on the device and wrapped by the password and by a 24-word recovery phrase. Resetting the password keeps the same key.
- File and folder keys are made on the device and wrapped under the workspace key; content is padded (Padmé) and encrypted in 8 MiB chunks with XChaCha20-Poly1305 before it leaves. The server sees ciphertext, the tree's shape and padded sizes, never names or contents: below 256 bytes everything is 256, otherwise at most 6.25% is added, so a file's size is known only to within roughly 2 KiB around 50 KB, 32 KiB around 1 MB, 2 MiB around 100 MB and 32 MiB around 1 GB.
- Every change is signed by the account that wrote it. Devices check signatures against their own keys, their contacts' pinned keys (remembered when first seen, and confirmed by comparing twelve words) and, in a family folder, the family's signed member list, and mark anything else Unverified, or Couldn't check when the check cannot run. The server stores the writer as an account id alone; link visitors get no signatures or writers.
- Reports are sealed to operator keys the server provides, so whoever runs a server can open what is reported to it.
- Every account has an invite link; someone who joins through it earns both people extra storage. Creators can be enrolled as affiliates with a coupon code and a page showing the plans with their discount.
- Mission: make the private choice the easy choice. Drive is the first part of a productivity suite built the same way.
- Licence: GNU AGPL-3.0. Source: [github.com/HushOS](https://github.com/HushOS)
- Runs with Docker Compose; see the self-hosting guide in the repository.
- The hosted service starts free with 2 GB; inviting a friend earns both people more storage; paid plans add storage and are billed by Polar as merchant of record. Self-hosted instances set their own allowance and have no billing.

## Pricing (hosted service)

${plans}

## Pages

- [HushOS](${origin}/): product overview
- [About](${origin}/about): what HushOS is, why it exists, what it promises
${comparisons.map((entry) => `- [HushOS vs ${entry.name}](${origin}/vs/${entry.slug}): ${entry.description}`).join('\n')}${familyPage ? `\n${familyPage}` : ''}
- [Security](${origin}/security): what the server can and can't see, in plain words
- [Security, the exact terms](${origin}/security/exact): security model (sign-in, keys, Drive, sharing, reports)
- [Roadmap](${origin}/roadmap): what has shipped, what is being built now, and what is planned
${catalogue.enabled ? `- [Pricing](${origin}/pricing): plans and prices\n- [For teams](${origin}/teams): what a small team can do with HushOS today\n` : ''}- [Support](${origin}/support): how to get help, and who runs this service
- [Design guidelines](${origin}/design.md): DESIGN.md format
- [Terms of Service](${origin}/terms)
- [Privacy Policy](${origin}/privacy)
- [Create an account](${origin}/register)

## Blog

${posts.map((post) => `- [${post.meta.title}](${origin}/blog/${post.slug}): ${post.meta.description}`).join('\n')}
`;
                return new Response(body, {
                    headers: {
                        'Content-Type': 'text/plain; charset=utf-8',
                        'Cache-Control': 'public, max-age=3600',
                    },
                });
            },
        },
    },
});
