import type { DriveNode } from '@hushos/drive/client';
import type { EditTarget } from '@/lib/editor/text-save';
import type { EditHistory } from './edit-history';
import type { Edit, Known } from './edit-save';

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
    bytes: Uint8Array;
    /* The photo's name, and its id only while it is the very file being written. */
    photo: { id: string | null; name: string };
    target: EditTarget;
    history: EditHistory;
    removeDetails: boolean;
    saved: Edit;
    saveCount: number;
    known: Known;
    /* Whether the session it was edited in is still this one, unlocked: asked here and as it is taken up. */
    stands: () => boolean;
};

/* What may be handed over: a file of the person's own, signed as one, in a session that stands. */
export const mayHandOver = ({ target, stands }: Pick<KeptEdit, 'target' | 'stands'>, own: string) =>
    target.file.workspaceId === own && target.source.workspaceId === own && stands();

/* The photo as handed over: its row stays behind. */
export const photoOf = (photo: KeptEdit['photo'], file: DriveNode): KeptEdit['photo'] => ({
    id: photo.id === file.id ? photo.id : null,
    name: photo.name,
});

let taker: ((kept: KeptEdit) => void) | null = null;

/* The shell's place for it, for as long as the shell is there: not while locked, not after a sign-out. */
export function takeEdits(take: (kept: KeptEdit) => void) {
    taker = take;
    return () => {
        if (taker === take) taker = null;
    };
}

export function handOver(kept: KeptEdit, own: string) {
    if (mayHandOver(kept, own)) taker?.(kept);
}
