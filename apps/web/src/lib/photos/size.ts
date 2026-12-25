import { useSyncExternalStore } from 'react';
import { SIZES, type PhotoSize } from '@/lib/photos/layout';

/* How large the photos are, everybody's alike: kept in this browser until the account signs out (lib/account/device-data.ts). */
const KEY = 'hushos.photo-size';
const listeners = new Set<() => void>();
/* What storage refused to keep, for as long as the page is open. */
let unkept: PhotoSize | null = null;

export function photoSize(): PhotoSize {
    if (unkept) return unkept;
    try {
        const kept = Number(localStorage.getItem(KEY));
        return SIZES.find((size) => size === kept) ?? 3;
    } catch {
        return 3;
    }
}
export function setPhotoSize(size: PhotoSize) {
    try {
        localStorage.setItem(KEY, String(size));
        unkept = null;
    } catch {
        unkept = size;
    }
    for (const listener of listeners) listener();
}
function subscribe(listener: () => void) {
    listeners.add(listener);
    window.addEventListener('storage', listener);
    return () => {
        listeners.delete(listener);
        window.removeEventListener('storage', listener);
    };
}
export const usePhotoSize = () => useSyncExternalStore(subscribe, photoSize, () => 3 as const);
