/*
 * The two switches of the larger keys (docs/identity-v3-design.md 8), as this server answers them.
 *
 * - identity: accounts may take version 3 keys (ML-KEM-1024 and ML-DSA-87): new ones from the start,
 *   the others by an upgrade. Off again, it only stops further accounts: one that has them keeps them.
 * - files: apps write files and folders in the new signed form.
 *
 * Both are off, and nothing sets them. An app from before version 3 takes the larger keys for a changed
 * account, so `identity` can only ever come on together with the lowest app versions it needs, as one
 * switch. That part isn't built. Until it is, a setting here would raise a false alarm at every contact.
 */
export const identityV3: { readonly identity: boolean; readonly files: boolean } = {
    identity: false,
    files: false,
};
