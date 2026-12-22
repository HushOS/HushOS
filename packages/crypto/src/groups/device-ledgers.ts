import { CryptoError } from '../primitives/errors';
import type { AreaLedger } from './area-ledger';

export const DEVICE_CLOSED = 'This family isn’t open from this device.';

/*
 * The device ledgers (docs/family-fast-open-design.md, section 3): one per family, opened from what
 * this device kept (groupOpenDevice in session-groups.ts) so its folders can be read before the server
 * is asked. Each is an area ledger apart from the session's, reached by groupReadDevice alone, which
 * opens items and does nothing else: no key, lineage or root seen crosses either way, and no write
 * finds one of these.
 */
export function createDeviceLedgers() {
    const held = new Map<string, AreaLedger>();
    function close(groupId: string, workspaceId?: string) {
        const device = held.get(groupId);
        if (!device) return;
        if (workspaceId !== undefined) return device.dropWorkspace(workspaceId);
        // Taken back before its keys go: what is being opened now finds no family, and hands nothing out.
        device.uncommit(groupId);
        device.clear();
        held.delete(groupId);
    }
    return {
        /* The family's, in place of any it had. */
        hold(groupId: string, device: AreaLedger) {
            close(groupId);
            held.set(groupId, device);
        },
        of(groupId: string) {
            const device = held.get(groupId);
            if (!device) throw new CryptoError(DEVICE_CLOSED);
            return device;
        },
        close,
        closeAll() {
            for (const groupId of held.keys()) close(groupId);
        },
    };
}
