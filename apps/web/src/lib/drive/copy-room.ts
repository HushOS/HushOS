import { createCopyRoom } from '@hushos/drive/copy-room';
import { transfers } from '@/lib/drive/transfers/transfers';

export const { roomForCopy } = createCopyRoom(transfers);
