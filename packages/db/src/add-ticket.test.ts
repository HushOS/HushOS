import { randomUUID } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import { ADD_TICKET_LENGTH, openAddTicket, sealAddTicket, type AddTicket } from './add-ticket';
import { serverSeal } from './server-seal';

/* What a sender holds instead of the pass: theirs alone to use, for one link, one password, one visit. */
const ticket = (): AddTicket => ({
    linkId: randomUUID(),
    generation: 7,
    visitId: randomUUID(),
    endsAt: new Date(Date.now() + 60_000),
});

describe('a ticket', () => {
    test('says what it was made with until its time is up', () => {
        const made = ticket();
        const sealed = sealAddTicket(made);
        expect(sealed).toHaveLength(ADD_TICKET_LENGTH);
        expect(openAddTicket(sealed)).toEqual(made);
        expect(openAddTicket(sealed, new Date(made.endsAt.getTime() - 1))).toEqual(made);
        expect(openAddTicket(sealed, made.endsAt)).toBeNull();
    });

    test('is refused once any of it is changed', () => {
        const bytes = Buffer.from(sealAddTicket(ticket()), 'base64url');
        for (let i = 0; i < bytes.length; i++) {
            const changed = Buffer.from(bytes);
            changed[i]! ^= 1;
            expect(openAddTicket(changed.toString('base64url')), `byte ${i}`).toBeNull();
        }
        for (const other of ['', 'x', bytes.subarray(1).toString('base64url'), 'A'.repeat(96)])
            expect(openAddTicket(other)).toBeNull();
    });

    test('is not something the server sealed for another use', () => {
        const body = Buffer.alloc(44, 0xff);
        const other = serverSeal('hushos/drive/another/v1', body.length);
        expect(
            openAddTicket(other.seal(body, Buffer.from('hushos/drive/add-ticket/v1'))),
        ).toBeNull();
    });
});
