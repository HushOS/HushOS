/*
 * The switch of the larger keys (docs/identity-v3-design.md 8), as this server answers it: accounts may take
 * version 3 keys (ML-KEM-1024 and ML-DSA-87), new ones from the start, the others by an upgrade. What such an
 * account writes is signed with them, in version 2 of the statements. Off again, it only stops further accounts:
 * one that has them keeps them.
 *
 * It is off, and nothing sets it. An app from before version 3 takes the larger keys for a changed account, so it
 * can only ever come on together with the lowest app versions it needs. That part isn't built. Until it is, a
 * setting here would raise a false alarm at every contact.
 */
export const identityV3: {
    readonly identity: boolean;
    /*
     * Uploads in content suite 4, whose stored bytes are signed (section 5), are taken and said in `contentSuites`. On
     * before `identity` or with it, and it stays on when that goes off again: an account that has version 3 keys
     * writes nothing else. Off, no such upload begins, and one that has begun goes on to its end.
     */
    readonly files: boolean;
} = { identity: false, files: false };
