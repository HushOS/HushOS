/*
 * What an account's address may be, and its one spelling: whoever has to match an account by the
 * address somebody typed reads it with this.
 */
export const EMAIL_ADDRESS_PATTERN =
    /^(?=.{1,64}@)[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

/* Null for what no account can have. */
export function readEmail(raw: string) {
    const email = raw.trim().toLowerCase();
    return email.length <= 254 && EMAIL_ADDRESS_PATTERN.test(email) ? email : null;
}
