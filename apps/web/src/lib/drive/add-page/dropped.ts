import { collectDroppedFiles } from '@/lib/drive/transfers/dropped-files';
import type { Choices } from './choices';
import type { Sender } from './sender';

/*
 * What was let go over the page. A folder's files too: they arrive side by side, since a link takes files
 * alone. A large folder takes a while to read, so all of it goes by the location choice as it was dropped.
 */
export async function addDropped(
    items: DataTransferItem[],
    { sender, choices }: { sender: Pick<Sender, 'add' | 'getState'>; choices: Choices },
) {
    const keepLocation = choices.keepLocation();
    const { files } = await collectDroppedFiles(items);
    // The link may have ended meanwhile.
    if (!files.length || sender.getState().pause?.why === 'gone') return;
    sender.add(
        files.map(({ file }) => file),
        { keepLocation },
    );
}
