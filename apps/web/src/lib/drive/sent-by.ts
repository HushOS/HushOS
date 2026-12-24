import type { DriveNode } from '@hushos/drive/client';
import { shownName } from '@/lib/trust/shown-name';

/*
 * A file somebody sent through a link that lets people add files (docs/editable-links-design.md 4), and
 * the name they typed, which proves nothing: it never shows without its "by link". Kept beside the
 * file's name (SENT_LINK_ATTRIBUTE, SENT_NAME_ATTRIBUTE in @hushos/crypto), through every later change.
 * `made`: nobody sent this one, a tool made it from one somebody sent.
 */
export type Sent = { name: string | null; made?: boolean };
export function sentOf(node: Partial<Pick<DriveNode, 'metadata'>>): Sent | null {
    const attributes = node.metadata?.attributes;
    if (!attributes?.['sent-link']) return null;
    // Whoever may change the file could have written anything here.
    return {
        name: shownName(attributes['sent-name'] ?? ''),
        made: attributes['sent-made'] !== undefined,
    };
}
/* Whose drive it is in may report one while what it holds is what was sent, as the server has it. */
export const mayReport = (nodes: readonly DriveNode[]) =>
    nodes.length === 1 && nodes[0]!.currentVersion?.byLink === true;
/* Whom Info names: who added it, or where what it was made from is from. */
export const sentWords = ({ name, made }: Sent) =>
    name ? `${name}, by link` : made ? 'A link' : 'Someone with the link';

/* What a computer runs when it is opened, or a phone installs; and documents that carry macros. */
const RUNS = new Set(
    (
        'exe msi msix appx bat cmd com scr pif cpl ps1 psm1 vbs vbe js jse wsf wsh hta jar jnlp reg ' +
        'lnk url scf inf gadget app dmg pkg mpkg command workflow scpt terminal sh bash zsh run bin ' +
        'deb rpm appimage desktop apk aab iso img vhd vhdx docm dotm xlsm xltm xlam pptm potm ppam ppsm'
    ).split(' '),
);
export function canRun(name: string) {
    // Windows leaves the dots and spaces at the end of a name out.
    const dot = name.replace(/[. ]+$/, '').lastIndexOf('.');
    return (
        dot >= 0 &&
        RUNS.has(
            name
                .slice(dot + 1)
                .replace(/[. ]+$/, '')
                .toLowerCase(),
        )
    );
}
/* Those of these files that a stranger sent and that can run. */
export const sentToRun = (files: readonly DriveNode[]) =>
    files.filter((file) => sentOf(file) && canRun(file.name));
