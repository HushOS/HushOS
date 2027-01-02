import type { DriveNode } from '@hushos/drive/client';
import { shownIntegrity } from '@hushos/drive/trust';
import { unlockedNow } from '@/lib/auth/auth-view';
import { familySpaceOf } from '@/lib/drive/drive';
import { pinsById } from '@/lib/families/family-pin';
import { groupsApi } from '@/lib/groups/api';
import { contactPins } from '@/lib/trust/contacts';
import { nameSigner, plainNamed, verdictSigner } from '@/lib/trust/integrity-lines';

/*
 * Who saved the version of a file a node names, for the words about one that isn't as they left it: "you", or as
 * they are named beside a mark. Only where the version's signature checked, and after a key change the writer it
 * kept: nobody is blamed on the server's word.
 */
export async function savedBy(node: DriveNode): Promise<string | null> {
    const integrity = shownIntegrity(node.integrity);
    if (!integrity || !['verified', 'seen'].includes(integrity.version ?? '')) return null;
    const signer = verdictSigner(node.currentVersion?.signer ?? null, integrity.rekeyed?.version);
    const userId = unlockedNow();
    if (!signer || !userId) return null;
    if (signer.id.toLowerCase() === userId.toLowerCase()) return 'you';
    const pin = pinsById(await contactPins(userId)).get(signer.id.toLowerCase());
    const id = signer.id.toLowerCase();
    if (pin) {
        const vouched = pin.trustedVia
            ? { [id]: { name: pin.name, email: pin.email, family: '' } }
            : {};
        return plainNamed(nameSigner(signer, { userId, checked: { [id]: pin.name }, vouched }));
    }
    const groupId = familySpaceOf(node)?.groupId;
    if (!groupId) return null;
    const { members } = await groupsApi.group(groupId);
    const member = members.find((each) => each.userId.toLowerCase() === id);
    if (!member) return null;
    const family = { name: '', members: { [id]: { name: member.name, email: member.email } } };
    return plainNamed(nameSigner(signer, { userId, checked: {}, family }));
}
