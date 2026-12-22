import type { DriveNode } from '@hushos/drive/client';
import { FileMark } from '@/components/drive/file-mark';
import { previewKind } from '@/lib/viewers/previews';
import { useThumbnail } from '@/lib/viewers/thumbnails';

/* A tile's face: a photo or a video frame fills it; everything else is its mark, centred. */
export function NodeFace({ node }: { node: DriveNode }) {
    const url = useThumbnail(node);
    const kind = previewKind(node);
    if (url && (kind === 'image' || kind === 'video'))
        return (
            <>
                <img src={url} alt="" draggable={false} className="size-full object-cover" />
                {kind === 'video' && (
                    <span className="absolute flex size-10 items-center justify-center rounded-full bg-black/45">
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="white">
                            <path d="M8 5.5v13l11-6.5z" />
                        </svg>
                    </span>
                )}
            </>
        );
    return <FileMark node={node} size="large" />;
}
