import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { openAddTicket, sealAddTicket } from './add-ticket';
import {
    askEditChallenge,
    EDIT_CHALLENGE_LENGTH,
    EDIT_CHALLENGE_MS,
    openEditChallenge,
    openEditTicket,
    sealEditTicket,
    visitOfEditTicket,
} from './edit-ticket';

const link = () => ({ id: randomUUID(), generation: 7 });

test('a question is about one link and one generation, for two minutes', () => {
    const about = link();
    const now = new Date();
    const { random, sealed } = askEditChallenge(about, now);
    expect(sealed).toHaveLength(EDIT_CHALLENGE_LENGTH);
    const endsAt = new Date(now.getTime() + EDIT_CHALLENGE_MS);
    const asked = { linkId: about.id, generation: about.generation, random, endsAt };
    expect(openEditChallenge(sealed, new Date(endsAt.getTime() - 1))).toEqual(asked);
    expect(openEditChallenge(sealed, endsAt)).toBeNull();
    expect(askEditChallenge(about, now).random).not.toEqual(random);
});

test('a question is refused once any of it is changed', () => {
    const bytes = Buffer.from(askEditChallenge(link()).sealed, 'base64url');
    for (let i = 0; i < bytes.length; i++) {
        const changed = Buffer.from(bytes);
        changed[i]! ^= 1;
        expect(openEditChallenge(changed.toString('base64url')), `byte ${i}`).toBeNull();
    }
});

test('a ticket to edit and one to send files are not each other, and neither goes on with the other’s visit', () => {
    const ticket = {
        linkId: randomUUID(),
        generation: 2,
        visitId: randomUUID(),
        endsAt: new Date(Date.now() + 60_000),
    };
    const edit = sealEditTicket(ticket);
    expect(openEditTicket(edit)).toEqual(ticket);
    expect(openAddTicket(edit)).toBeNull();
    const add = sealAddTicket(ticket);
    expect(openEditTicket(add)).toBeNull();
    expect(visitOfEditTicket(add, ticket.linkId)).toBeNull();
});

test('a visit goes on after its ticket’s time, at the same link alone', () => {
    const ticket = {
        linkId: randomUUID(),
        generation: 2,
        visitId: randomUUID(),
        endsAt: new Date(Date.now() - 1),
    };
    const sealed = sealEditTicket(ticket);
    expect(openEditTicket(sealed)).toBeNull();
    expect(visitOfEditTicket(sealed, ticket.linkId)).toBe(ticket.visitId);
    expect(visitOfEditTicket(sealed, randomUUID())).toBeNull();
});
