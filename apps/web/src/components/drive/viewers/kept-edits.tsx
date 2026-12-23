import type { DriveNode } from '@hushos/drive/client';
import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import { downloadNodes } from '@/lib/drive/transfers/downloads';
import { type KeptEdit, takeEdits } from '@/lib/images/edit-hand-over';

const Preview = lazy(() =>
    import('@/components/drive/viewers/preview').then((m) => ({ default: m.Preview })),
);

/*
 * The photo editor again, over a file of the person's own, after the page it was on went from under it
 * (lib/images/edit-hand-over.ts). It stands with the shell, so a lock or a sign-out takes it along.
 */
export function KeptEdits() {
    const [kept, setKept] = useState<KeptEdit | null>(null);
    useEffect(() => takeEdits(setKept), []);
    const change = useCallback((node: DriveNode | null) => {
        if (!node) setKept(null);
    }, []);
    if (!kept?.stands()) return null;
    const { file } = kept.target;
    return (
        <Suspense fallback={null}>
            <Preview
                key={file.id}
                files={[file]}
                current={file}
                resume={kept}
                onChange={change}
                onDownload={(node) => downloadNodes([node])}
            />
        </Suspense>
    );
}
