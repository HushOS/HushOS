import type { DriveNode } from '@hushos/drive/client';
import type { EditorRead } from '@/lib/editor/editor-marks';
import type { EditTarget } from '@/lib/editor/text-save';
import type { EditHistory } from './edit-history';
import type { Edit, Known, StaleAttempt } from './edit-save';

/*
 * What the photo editor hands over when its page goes from under it with changes unsaved in a file of
 * the person's own (docs/editing-design.md, "As built: saving to My files"): the folder the photo was
 * opened from closed, a family's as somebody leaves it. The shell opens the editor again over that file.
 * In this page's memory alone, and only from hand to hand: with nobody there to take it, it is gone.
 *
 * Nothing in it is of the drive the photo came from but the picture itself and its name: no row, no
 * client, no key.
 */
export type KeptEdit = {
    /* Emptied once the editor that took it up goes on from another picture. */
    bytes: Uint8Array;
    /* The photo's name, and its id only while it is the very file being written. */
    photo: { id: string | null; name: string };
    target: EditTarget;
    history: EditHistory;
    removeDetails: boolean;
    saved: Edit;
    saveCount: number;
    known: Known;
    /* The version the picture is, for the viewer's marks. */
    read: EditorRead;
    /*
     * A save still on its way, which goes on without the editor that started it: what came of it, once it
     * is settled. Nothing is saved or discarded over it until then, since it may land yet.
     */
    saving: Promise<{ landed: boolean; news: SaveNews }> | null;
    /* Whether the session it was edited in is still this one, unlocked: asked here and as it is taken up. */
    stands: () => boolean;
};

/* Someone else's version is current, or the file is gone: what was being saved, so the answer saves the same. */
export type Stale = { currentVersionId: string | null; attempt: StaleAttempt; edit: Edit };

/* What a save finds out as it goes, for the editor that started it and for one that takes it up. */
export type SaveNews = {
    target?: EditTarget;
    known?: Known;
    /* The file written from here on, when it is another one. */
    writes?: DriveNode;
    read?: { versionId: string | null; row: DriveNode };
    /* The edit that landed. */
    saved?: Edit;
    status?: string | null;
    failure?: string | null;
    stale?: Stale;
    purgeNote?: string;
};

/* What may be handed over: a file of the person's own, signed as one, in a session that stands. */
export const mayHandOver = ({ target, stands }: Pick<KeptEdit, 'target' | 'stands'>, own: string) =>
    target.file.workspaceId === own && target.source.workspaceId === own && stands();

/* As handed over: the photo's own row stays behind, and with it any mark that was that row's to give. */
const lettingGo = (kept: KeptEdit): KeptEdit => {
    const { file } = kept.target;
    const { id, name } = kept.photo;
    return {
        ...kept,
        // One Undo each for what came before and what comes next.
        history: { ...kept.history, joins: null },
        photo: { id: id === file.id ? id : null, name },
        read:
            kept.read.row.workspaceId === file.workspaceId
                ? kept.read
                : { row: file, versionId: kept.read.versionId, contentUnknown: true },
    };
};

let taker: ((kept: KeptEdit) => void) | null = null;

/* The shell's place for it, for as long as the shell is there: not while locked, not after a sign-out. */
export function takeEdits(take: (kept: KeptEdit) => void) {
    taker = take;
    return () => {
        if (taker === take) taker = null;
    };
}

/* Whether somebody took it. */
export function handOver(kept: KeptEdit, own: string) {
    if (!taker || !mayHandOver(kept, own)) return false;
    taker(lettingGo(kept));
    return true;
}
