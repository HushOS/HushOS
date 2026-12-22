import { defaultStringifySearch } from '@tanstack/react-router';
import { expect, test } from 'vitest';
import { inviteCodeIn } from './invite-code';

test.each([
    ['  K7M2P4QZ\n', 'K7M2P4QZ'],
    ['https://hushos.com/r/k7m2p4qz', 'k7m2p4qz'],
    ['hushos.com/go/jo-reed/', 'jo-reed'],
    ['http://drive.example:8443/r/k7m2p4qz?utm_source=mail#top', 'k7m2p4qz'],
    ['https://hushos.com/register?plan=pro&ref=JO25&currency=eur', 'JO25'],
    ['Join me on HushOS: https://hushos.com/r/k7m2p4qz.', 'k7m2p4qz'],
    ['Join me (hushos.com/r/k7m2p4qz), it is free', 'k7m2p4qz'],
    // A creator's code of digits alone, in the link their page makes.
    [`https://hushos.com/register${defaultStringifySearch({ ref: '2026' })}`, '2026'],
    [`hushos.com/register${defaultStringifySearch({ plan: 'pro', ref: '2026' })}.`, '2026'],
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
    'https://hushos.com/r/%E0%A4%A',
    'https://hushos.com/register?ref=%22%22',
    `/r/${'a'.repeat(65)}`,
])('%j holds none', (text) => {
    expect(inviteCodeIn(text)).toBeNull();
});
