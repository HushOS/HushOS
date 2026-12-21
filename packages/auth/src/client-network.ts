import { isIPv4, isIPv6 } from 'node:net';

/*
 * What a client address counts as in a limit that someone could dodge by changing address.
 * One IPv6 host is given a whole /64 and can take any address in it, so its /64 is what is
 * counted. An IPv4 address written as IPv6 (`::ffff:203.0.113.7`, as a dual-stack socket gives
 * it) is the IPv4 address. Anything else is counted as it is written.
 */
export function clientNetwork(address: string) {
    const bare = address
        .trim()
        .replace(/^\[|\]$/g, '')
        .replace(/%.*$/, '')
        .toLowerCase();
    if (isIPv4(bare) || !isIPv6(bare)) return bare || address;
    const groups = expand(bare);
    if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff)
        return [groups[6]! >> 8, groups[6]! & 255, groups[7]! >> 8, groups[7]! & 255].join('.');
    return `${groups
        .slice(0, 4)
        .map((group) => group.toString(16))
        .join(':')}::/64`;
}

/*
 * An address as some proxies write it, with the connection's port (`203.0.113.7:52341`,
 * `[2001:db8::1]:52341`), without that port and its brackets: a client gets another port with
 * every connection. An IPv6 address outside brackets has no port that could be told apart.
 */
export function withoutPort(address: string) {
    const [, host] =
        /^\[(.+)\](?::\d{1,5})?$/.exec(address) ?? /^([^:]+):\d{1,5}$/.exec(address) ?? [];
    return host && (isIPv4(host) || isIPv6(host)) ? host : address;
}

/* The eight groups of a valid IPv6 address, however it is shortened. */
function expand(address: string) {
    const read = (part: string) =>
        (part ? part.split(':') : []).flatMap((group) => {
            if (!group.includes('.')) return [parseInt(group, 16)];
            const [a, b, c, d] = group.split('.').map(Number) as [number, number, number, number];
            return [(a << 8) | b, (c << 8) | d];
        });
    const [head, tail] = address.split('::') as [string, string | undefined];
    const start = read(head);
    if (tail === undefined) return start;
    const end = read(tail);
    return [...start, ...Array<number>(8 - start.length - end.length).fill(0), ...end];
}
