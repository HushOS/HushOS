import { randomBytes } from 'node:crypto';
import { serverSeal } from './server-seal';
import { idBytes, idText, visitTickets } from './visit-ticket';

/*
 * How whoever has a link that lets people edit shows that they have all of it, and its password
 * (docs/editable-links-design.md 5 and 18): the server asks with 32 random bytes, and the page signs
 * them with the keys of the link's present generation. For that it gets a ticket for one visit.
 *
 * The question is handed out sealed with the link and the generation it is about, and kept nowhere. It
 * is answered within two minutes and once: whoever takes an answer counts `random` as used
 * (consumeRateLimit), for as long as it could be answered.
 */
const INFO = 'hushos/drive/edit-challenge/v1';
const ABOUT = Buffer.from(INFO, 'utf8');
const RANDOM_BYTES = 32;
const BODY_BYTES = 16 + 4 + 8 + RANDOM_BYTES;
export const EDIT_CHALLENGE_MS = 2 * 60_000;
/* 88 bytes in Base64url. */
export const EDIT_CHALLENGE_LENGTH = 118;

export type EditChallenge = {
    linkId: string;
    generation: number;
    random: Buffer;
    endsAt: Date;
};

const challenges = serverSeal(INFO, BODY_BYTES);

export function askEditChallenge(link: { id: string; generation: number }, now = new Date()) {
    const random = randomBytes(RANDOM_BYTES);
    const body = Buffer.alloc(BODY_BYTES);
    idBytes(link.id).copy(body, 0);
    body.writeUInt32BE(link.generation, 16);
    body.writeBigUInt64BE(BigInt(now.getTime() + EDIT_CHALLENGE_MS), 20);
    random.copy(body, 28);
    return { random, sealed: challenges.seal(body, ABOUT) };
}
/* What was asked, or null for a question this server didn't ask or whose time is up. */
export function openEditChallenge(sealed: string, now = new Date()): EditChallenge | null {
    const body = challenges.open(sealed, ABOUT);
    if (!body) return null;
    const endsAt = new Date(Number(body.readBigUInt64BE(20)));
    if (endsAt <= now) return null;
    return {
        linkId: idText(body.subarray(0, 16)),
        generation: body.readUInt32BE(16),
        random: body.subarray(28),
        endsAt,
    };
}

export const {
    seal: sealEditTicket,
    open: openEditTicket,
    visitOf: visitOfEditTicket,
} = visitTickets('hushos/drive/edit-ticket/v1');
