/*
 * What a security change may send. A master-key rotation carries the current
 * identity and every earlier one, re-wrapped; each version 3 envelope is about
 * 12.5 KB of JSON, since it holds ML-DSA and ML-KEM public keys and a 4691-byte
 * keys statement (version 2 takes about 9.6 KB). Everything else in the body (envelope, recovery, settings
 * key, up to 200 workspace keys) comes to under 75 KB.
 */
export const SECURITY_CHANGE_IDENTITY_BYTES = 16 * 1024;
export const SECURITY_CHANGE_REST_BYTES = 256 * 1024;
