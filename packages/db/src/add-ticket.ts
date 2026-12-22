import { serverSeal } from './server-seal';

/*
 * What a sender is given once they have shown that they hold an "add files" link and its password
 * (docs/editable-links-design.md 17): the link, the generation of its password, this visit, and
 * when it ends. Sealed, so it can't be made up, moved to another link or lengthened, and it tells
 * whoever holds it nothing.
 *
 * It is proof of what was so when it was made. Whoever is shown one asks the link again: stopped,
 * past its end date or with another password by then, it lets nobody in.
 */
const INFO = 'hushos/drive/add-ticket/v1';
const ID_BYTES = 16;
const BODY_BYTES = ID_BYTES + 4 + ID_BYTES + 8;
export const ADD_TICKET_MS = 30 * 60_000;
/* 72 bytes in Base64url. */
export const ADD_TICKET_LENGTH = 96;

export type AddTicket = {
    linkId: string;
    generation: number;
    /* Tells one visit's uploads from another's. It names nobody, and is kept nowhere but there. */
    visitId: string;
    endsAt: Date;
};

const tickets = serverSeal(INFO, BODY_BYTES);
const ABOUT = Buffer.from(INFO, 'utf8');
const idBytes = (id: string) => Buffer.from(id.replaceAll('-', ''), 'hex');
const idText = (bytes: Buffer) =>
    bytes.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');

export function sealAddTicket(ticket: AddTicket) {
    const body = Buffer.alloc(BODY_BYTES);
    idBytes(ticket.linkId).copy(body, 0);
    body.writeUInt32BE(ticket.generation, ID_BYTES);
    idBytes(ticket.visitId).copy(body, ID_BYTES + 4);
    body.writeBigUInt64BE(BigInt(ticket.endsAt.getTime()), 2 * ID_BYTES + 4);
    return tickets.seal(body, ABOUT);
}

/* What a ticket says, or null for one this server didn't make or whose time is up. */
export function openAddTicket(sealed: string, now = new Date()): AddTicket | null {
    const ticket = read(sealed);
    return ticket && ticket.endsAt > now ? ticket : null;
}

/*
 * The visit an earlier ticket of the same link was for, its time up or not: somebody who sends for
 * longer than one ticket lasts, and shows the pass again, goes on with the uploads they began.
 */
export function visitOfTicket(sealed: string, linkId: string) {
    const ticket = read(sealed);
    return ticket?.linkId === linkId ? ticket.visitId : null;
}

function read(sealed: string): AddTicket | null {
    const body = tickets.open(sealed, ABOUT);
    if (!body) return null;
    return {
        linkId: idText(body.subarray(0, ID_BYTES)),
        generation: body.readUInt32BE(ID_BYTES),
        visitId: idText(body.subarray(ID_BYTES + 4, 2 * ID_BYTES + 4)),
        endsAt: new Date(Number(body.readBigUInt64BE(2 * ID_BYTES + 4))),
    };
}
