import { cleanKind } from '@/lib/images/clean-plan';
import { hasLocation } from '@/lib/images/location';
import { CONVERT_MAX_BYTES } from '@/lib/images/limits';
import { kindOf } from '@/lib/images/photo-value';
import { extensionOf } from '@/lib/viewers/previews';

/*
 * What "Leave out location" does with a file, before any of it is sent. A picture is read here for
 * a location: one without is sent as it is, one with is written again without it where the image
 * module can (`cleanForSharing` uses the same kinds). The rest is never sent quietly: a location
 * that stays, or a video or RAW that may have one nobody read, waits for the person.
 */
export type LocationWork = 'as-it-is' | 'clean' | 'ask';

/* Pictures whose bytes say whether they have one: what `hasLocation` reads. */
const READ = /^(?:png|jpe?g|jpe|jfif|gif|webp|avif|bmp|svg|ico|heic|heif)$/;
const isRead = ({ name, type }: { name: string; type: string }) =>
    cleanKind(name, type) !== null ||
    READ.test(extensionOf(name)) ||
    /^image\/(?:gif|avif|bmp|svg)/i.test(type);

export async function locationWork(
    file: { name: string; type: string; size: number },
    read: () => Promise<Uint8Array>,
): Promise<LocationWork> {
    const kind = kindOf(file.name, file.type);
    if (kind !== 'picture' && kind !== 'video') return 'as-it-is';
    const film = /^video\//i.test(file.type);
    if (film || !isRead(file) || file.size > CONVERT_MAX_BYTES) return 'ask';
    if (!hasLocation(await read())) return 'as-it-is';
    return cleanKind(file.name, file.type) ? 'clean' : 'ask';
}
