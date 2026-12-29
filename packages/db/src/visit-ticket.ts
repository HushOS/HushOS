import { serverSeal } from './server-seal';

/*
 * What a link's visitor is given once they have shown that they may write through it: the link, the
 * generation of its keys or password, this visit, and when it ends. Sealed, so it can't be made up,
 * moved to another link or lengthened, and it tells whoever holds it nothing. Each kind of link has its
 * own `label`, so a ticket for one is none for another.
 *
 * It is proof of what was so when it was made. Whoever is shown one asks the link again: stopped, past
 * its end date or at another generation by then, it lets nobody in.
 */
const ID_BYTES = 16;
const BODY_BYTES = ID_BYTES + 4 + ID_BYTES + 8;
export const VISIT_TICKET_MS = 30 * 60_000;
/* 72 bytes in Base64url. */
export const VISIT_TICKET_LENGTH = 96;

export type VisitTicket = {
    linkId: string;
    generation: number;
    /* Tells one visit's uploads from another's. It names nobody, and is kept nowhere but there. */
    visitId: string;
    endsAt: Date;
};

export const idBytes = (id: string) => Buffer.from(id.replaceAll('-', ''), 'hex');
export const idText = (bytes: Buffer) =>
    bytes.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');

export function visitTickets(label: string) {
    const tickets = serverSeal(label, BODY_BYTES);
    const about = Buffer.from(label, 'utf8');
    function read(sealed: string): VisitTicket | null {
        const body = tickets.open(sealed, about);
        if (!body) return null;
        return {
            linkId: idText(body.subarray(0, ID_BYTES)),
            generation: body.readUInt32BE(ID_BYTES),
            visitId: idText(body.subarray(ID_BYTES + 4, 2 * ID_BYTES + 4)),
            endsAt: new Date(Number(body.readBigUInt64BE(2 * ID_BYTES + 4))),
        };
    }
    return {
        seal: (ticket: VisitTicket) => {
            const body = Buffer.alloc(BODY_BYTES);
            idBytes(ticket.linkId).copy(body, 0);
            body.writeUInt32BE(ticket.generation, ID_BYTES);
            idBytes(ticket.visitId).copy(body, ID_BYTES + 4);
            body.writeBigUInt64BE(BigInt(ticket.endsAt.getTime()), 2 * ID_BYTES + 4);
            return tickets.seal(body, about);
        },
        /* What a ticket says, or null for one this server didn't make or whose time is up. */
        open: (sealed: string, now = new Date()) => {
            const ticket = read(sealed);
            return ticket && ticket.endsAt > now ? ticket : null;
        },
        /*
         * The visit an earlier ticket of the same link was for, its time up or not: somebody who sends
         * for longer than one ticket lasts, and shows again that they may, goes on with the uploads
         * they began.
         */
        visitOf: (sealed: string, linkId: string) => {
            const ticket = read(sealed);
            return ticket?.linkId === linkId ? ticket.visitId : null;
        },
    };
}
