import type { AddLinksView, AddLinkView } from '@hushos/drive/api';
import { formatDay, formatTime, formatWhen } from '@/lib/drive/drive';
import { formatSpace } from '@/lib/platform/format';

/*
 * What is said of a link that lets people add files (docs/editable-links-design.md 7 and 8), and what
 * tells one from another where several are alike.
 */

/*
 * A link with its title as this device opens it: '' for none, null for one that isn't this person's to see or
 * doesn't open.
 */
export type TitledAddLink = { link: AddLinkView; title: string | null };
/* Shut until a manager has chosen: whoever made it was removed, or nobody can open what it would bring. */
export const takesNothing = ({ choice }: Pick<AddLinkView, 'choice'>) =>
    choice !== undefined && choice.after !== 'left';
/* What its row is headed. One without a title that takes nothing isn't said to take files. */
export const headingOf = ({ link, title }: TitledAddLink) =>
    title || (takesNothing(link) ? 'Link for adding files' : 'Anyone with the link can add files');
/* Its title opens only with a password this device doesn't know: somebody else gave it that one. */
export const titleUnknown = ({ link, title }: TitledAddLink) =>
    title === null &&
    link.hasPassword &&
    (link.manage !== undefined || link.maker?.recordGeneration !== undefined);
export type AddLinkUndo = AddLinksView['undo'][number];

/* Between the facts of a row. It stays at the end of a line, and the next begins with a word. */
const DOT = '\u00a0· ';

export const files = (count: number) => (count === 1 ? '1 file' : `${count} files`);
export const capital = (text: string) => text.replace(/^./, (first) => first.toUpperCase());

/* "today, 14:08", "yesterday, 14:08" or "3 Dec, 14:08": what happened on one day is told apart. */
function exactly(iso: string) {
    const day = formatWhen(iso, { lower: true });
    const time = formatTime(iso);
    return day.endsWith(time) ? day : `${day}, ${time}`;
}

/* "made today, 14:08 by Sam": either is left out where it isn't needed. */
const madeWords = (made: string | null | undefined, by: string | null | undefined) =>
    made || by ? ['made', made, by && `by ${by}`].filter(Boolean).join(' ') : null;

/*
 * What tells a live link from another in the folder by the same maker with the same title or, like it,
 * none: when each was made, and a number where that reads the same too, the first made first.
 */
export type Apart = { made: string | null; number: number | null };
export function tellApart({ link, title }: TitledAddLink, among: readonly TitledAddLink[]): Apart {
    const alike = among
        .filter(
            (other) =>
                other.link.madeById === link.madeById && (other.title || '') === (title || ''),
        )
        .map((other) => other.link);
    if (alike.length < 2) return { made: null, number: null };
    const made = exactly(link.createdAt);
    const together = alike
        .filter((other) => exactly(other.createdAt) === made)
        .sort(
            (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || (a.id < b.id ? -1 : 1),
        );
    const number =
        together.length > 1 ? together.findIndex((other) => other.id === link.id) + 1 : null;
    return { made, number };
}

/*
 * "Can add files · 12 files, 340 MB · used today, 14:08 · ends 22 Jan · password", after "Link 2" where
 * another reads the same. The kind is left out
 * where the row's own heading says it, and how much there is where the link is another member's (`by`).
 * One that is shut says so in the kind's place. `decides`: whether this person may choose what becomes of it.
 */
export function describeAddLink(
    link: AddLinkView,
    titled: boolean,
    {
        by,
        made,
        number,
        decides = true,
    }: { by?: string | null; decides?: boolean } & Partial<Apart> = {},
) {
    const { maker } = link;
    const shut = takesNothing(link) && (decides ? 'not taking files' : 'waiting for a manager');
    return capital(
        [
            number ? `link ${number}` : null,
            shut || (titled ? 'can add files' : null),
            madeWords(made, by),
            // A no-break space, so that a narrow row never ends between the number and its unit.
            maker?.files
                ? `${files(maker.files)}, ${formatSpace(maker.bytes).replace(' ', '\u00a0')}`
                : null,
            link.lastUsedAt
                ? `used ${formatWhen(link.lastUsedAt, { lower: true })}`
                : 'not used yet',
            `ends ${formatDay(link.expiresAt)}`,
            link.hasPassword ? 'password' : null,
        ]
            .filter(Boolean)
            .join(DOT),
    );
}

/* Which one a question is about, after "with": "“Photos”", "the link made today, 14:08", "link 2, made today, 14:08," or "it" where that is plain. */
export function whichLink(
    title: string | null,
    { by, made, number }: { by?: string | null } & Partial<Apart>,
) {
    const words = madeWords(made, by);
    if (!title && !number) return words ? `the link ${words}` : 'it';
    const facts = [title && `“${title}”`, number && `link ${number}`, words].filter(Boolean);
    return facts.length > 1 ? `${facts.join(', ')},` : facts[0]!;
}

/* What undoing does, from what the server counted just now. It names only what it knows of: a tag counts for nothing there. */
export function describeUndo({ files: trashed, changed, waiting }: AddLinkUndo) {
    const does = [
        trashed ? `moves ${files(trashed)} it brought to the Trash for 30 days` : null,
        waiting ? `deletes ${files(waiting)} not added yet` : null,
    ].filter(Boolean);
    const stays = !changed
        ? ''
        : changed === 1
          ? ' 1 file stays, because it was renamed, moved, shared or saved since.'
          : ` ${changed} files stay, because they were renamed, moved, shared or saved since.`;
    return `Undo ${does.join(' and ')}.${stays}`;
}

/* The links that are over and have something to undo, in the server's order. One past its date is over before the server has ended it. */
export const endedOf = ({ links, undo }: { links: TitledAddLink[]; undo: AddLinkUndo[] }) =>
    undo.filter(({ linkId }) => !links.some(({ link }) => link.id === linkId));

/* "ended today, 14:08 · made by Sam": what is left of one that is over. The server deletes its title and when it was made. */
export const endedWhen = (undo: AddLinkUndo, by: string | null) =>
    [undo.endedAt && `ended ${exactly(undo.endedAt)}`, madeWords(null, by)]
        .filter(Boolean)
        .join(DOT);

/*
 * A row for each that is over. Those that read the same, as two that a family's setting ends at once
 * can, are numbered. `nameOf` gives its maker's name in a family, null outside one.
 */
export function endedRows(
    ended: readonly AddLinkUndo[],
    nameOf: (makerId: string) => string | null,
) {
    const lines = ended.map((undo) =>
        capital(
            [
                undo.endedAt && exactly(undo.endedAt),
                madeWords(null, nameOf(undo.madeById)),
                undo.files ? `brought ${files(undo.files)}` : null,
                undo.waiting ? `${files(undo.waiting)} not added yet` : null,
            ]
                .filter(Boolean)
                .join(DOT),
        ),
    );
    let last = 0;
    return ended.map((undo, at) => {
        const line = lines[at]!;
        const alike = lines.filter((other) => other === line).length > 1;
        const number = alike ? ++last : null;
        return { undo, line, number, name: number ? `Link ${number} ended` : 'Link ended' };
    });
}
