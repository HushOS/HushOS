import { verifyUpgradeLink, type UpgradeLink } from '../account/identity-v3';
import { digestHex } from '../primitives/fingerprint';
import { decode } from '../primitives/keys';
import { digest } from '../primitives/signatures';
import { entryCommitment, keyCommitment, type PinKeys } from '../trust/pins';
import { parseRoster, rosterEntry } from './groups';
import { admittedKeys } from './outbox';

/*
 * Letting somebody in who upgrades meanwhile (docs/identity-v3-design.md 3,
 * "What was there before the upgrade"). An admission is held back once the
 * admin's pin of the person has other keys than it was made with
 * (readOutboxEntry). A pin that moved by an upgrade link alone is no reason: the
 * person is the same, and their old keys open what the admission grants.
 *
 * So this gives the key commitment to pass readOutboxEntry as the pin's: the one
 * the admission was staged over, if the member list in its body lets in exactly
 * the keys `link` replaced, and the link leads to exactly the keys the pin holds
 * now. Null for anything else, and the pin's own commitment then decides.
 */
export async function commitmentBeforeUpgrade(
    entry: { admits: unknown; body: unknown },
    pin: { userId: string } & Omit<PinKeys, 'fingerprint'>,
    link: UpgradeLink,
): Promise<string | null> {
    try {
        const staged = admittedKeys(entry.admits);
        const body: unknown = typeof entry.body === 'string' ? JSON.parse(entry.body) : entry.body;
        const { statement } = (body as { roster: { statement: string } }).roster;
        const admitted = rosterEntry(parseRoster(decode(statement)), pin.userId);
        if (
            !staged ||
            !admitted ||
            (await entryCommitment(admitted)) !== staged ||
            admitted.encryptionPublicKey !== link.oldEncryptionPublicKey ||
            admitted.signingPublicKey !== link.signingPublicKey ||
            admitted.mlDsaPublicKeyDigest !== (await digest(decode(link.oldMlDsaPublicKey)))
        )
            return null;
        const upgraded = await keyCommitment({
            keyVersion: link.newKeyVersion,
            encryptionPublicKey: link.newEncryptionPublicKey,
            signingPublicKey: link.signingPublicKey,
            mlDsaPublicKeyHash: digestHex(await digest(decode(link.newMlDsaPublicKey))),
            kemPublicKeyHash: digestHex(await digest(decode(link.newKemPublicKey))),
        });
        if (upgraded === null || upgraded !== (await keyCommitment(pin))) return null;
        const old = {
            signingPublicKey: link.signingPublicKey,
            mlDsaPublicKey: link.oldMlDsaPublicKey,
        };
        return (await verifyUpgradeLink(pin.userId, link, old)) ? staged : null;
    } catch {
        return null;
    }
}
