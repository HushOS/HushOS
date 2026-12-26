import { expect, test, vi } from 'vitest';
import { deviceSession } from '@/lib/account/device-session';
import { photoSize, setPhotoSize } from './size';

/* Fails if the next person to sign in here finds the size the one before had chosen. */
test('a size storage wouldn’t keep lasts until the sign-out, and no longer', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new Error('Full.');
    });
    setPhotoSize(8);
    expect(photoSize()).toBe(8);
    deviceSession.signedOut();
    expect(photoSize()).toBe(3);
});
