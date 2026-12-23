import type { DriveNode } from '@hushos/drive/client';
import { shownName } from '@/lib/trust/shown-name';

/*
 * A file somebody sent through a link that lets people add files (docs/editable-links-design.md 4), and
 * the name they typed, which proves nothing: it never shows without its "by link". Kept beside the
 * file's name (SENT_LINK_ATTRIBUTE, SENT_NAME_ATTRIBUTE in @hushos/crypto), through every later change.
 */
export type Sent = { name: string | null };
export function sentOf(node: Partial<Pick<DriveNode, 'metadata'>>): Sent | null {
    const attributes = node.metadata?.attributes;
    if (!attributes?.['sent-link']) return null;
    // Whoever may change the file could have written anything here.
    return { name: shownName(attributes['sent-name'] ?? '') };
}
/*
 * Whose drive it is in may report one, while what it holds is what was sent: a version a person saved
 * since is theirs, and the server refuses a report of it.
 */
export const mayReport = (nodes: readonly DriveNode[]) =>
    nodes.length === 1 && sentOf(nodes[0]!) !== null;
export const sentWords = ({ name }: Sent) => (name ? `${name}, by link` : 'Someone with the link');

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
/* Those among `nodes`, and in their folders as `inside` lists them, that a stranger sent and that can run. */
export function sentToRun(
    nodes: readonly DriveNode[],
    inside: (folder: DriveNode) => readonly DriveNode[],
): DriveNode[] {
    return nodes.flatMap((node) =>
        node.kind === 'folder'
            ? sentToRun(inside(node), inside)
            : sentOf(node) && canRun(node.name)
              ? [node]
              : [],
    );
}
