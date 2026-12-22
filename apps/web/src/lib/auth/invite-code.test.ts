import { expect, test } from 'vitest';
import { inviteCodeIn } from './invite-code';

test.each([
    ['  K7M2P4QZ\n', 'K7M2P4QZ'],
    ['https://hushos.com/r/k7m2p4qz', 'k7m2p4qz'],
    ['hushos.com/go/jo-reed/', 'jo-reed'],
    ['http://drive.example:8443/r/k7m2p4qz?utm_source=mail#top', 'k7m2p4qz'],
    ['https://hushos.com/register?plan=pro&ref=JO25&currency=eur', 'JO25'],
    ['Join me on HushOS: https://hushos.com/r/k7m2p4qz.', 'k7m2p4qz'],
])('%j holds %s', (text, code) => {
    expect(inviteCodeIn(text)).toBe(code);
});

/* A code cut to fit would be somebody else's, or nobody's: none is found instead. */
test.each([
    '',
    '   ',
    'two words',
    'https://hushos.com/pricing',
    'https://hushos.com/r/',
    `/r/${'a'.repeat(65)}`,
])('%j holds none', (text) => {
    expect(inviteCodeIn(text)).toBeNull();
});
