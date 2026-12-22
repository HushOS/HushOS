import { expect, test } from 'vitest';
import { clientNetwork } from './client-network';

test('every address of one IPv6 /64 counts as one client, and its neighbour’s does not', () => {
    const one = clientNetwork('2001:db8:1:2::1');
    for (const same of [
        '2001:db8:1:2:ffff:ffff:ffff:ffff',
        '2001:0DB8:0001:0002:0:0:0:9',
        '[2001:db8:1:2::5]',
        '2001:db8:1:2::1%eth0',
    ])
        expect(clientNetwork(same), same).toBe(one);
    expect(clientNetwork('2001:db8:1:3::1')).not.toBe(one);
    // Zeros in the network half, shortened or not.
    expect(clientNetwork('2001:db8::1')).toBe(clientNetwork('2001:db8:0:0:1::'));
    expect(clientNetwork('2001:db8::1')).not.toBe(clientNetwork('2001:db8:0:1::1'));
    expect(clientNetwork('::1')).toBe(clientNetwork('0:0:0:0:0:0:0:1'));
});

test('an IPv4 address is itself, however it is written', () => {
    expect(clientNetwork('203.0.113.7')).toBe('203.0.113.7');
    expect(clientNetwork('::ffff:203.0.113.7')).toBe('203.0.113.7');
    expect(clientNetwork('::FFFF:cb00:7107')).toBe('203.0.113.7');
    expect(clientNetwork('::ffff:203.0.113.8')).not.toBe(clientNetwork('203.0.113.7'));
    expect(clientNetwork('unknown')).toBe('unknown');
});
