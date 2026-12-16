/* How many items a tag comes off, said as provisional while the counts may still grow. */
export function removalCount(count: number, settling: boolean) {
    if (settling) return `every item that has it (${count} found so far)`;
    return `${count} ${count === 1 ? 'item' : 'items'}`;
}
