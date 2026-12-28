import {
    VISIT_TICKET_LENGTH,
    VISIT_TICKET_MS,
    visitTickets,
    type VisitTicket,
} from './visit-ticket';

/* A sender's ticket for one visit to an "add files" link (visit-ticket.ts, docs/editable-links-design.md 17). */
export type AddTicket = VisitTicket;
export const ADD_TICKET_MS = VISIT_TICKET_MS;
export const ADD_TICKET_LENGTH = VISIT_TICKET_LENGTH;
export const {
    seal: sealAddTicket,
    open: openAddTicket,
    visitOf: visitOfTicket,
} = visitTickets('hushos/drive/add-ticket/v1');
