import { useEffect, useRef } from 'react';

/*
 * The family's page shows a stand-in's take-over as the family's own answer has it (route 3), while the list
 * of families (route 2) is read more often. Where the two differ, the family is asked again: whenever either
 * arrives, so a late answer or one that failed doesn't leave the old state standing, and once for each new
 * list, so two that go on differing are no loop.
 */
export function useTakeoverTold({
    list,
    family,
    ask,
}: {
    list: { at: number; readyAt?: string };
    /* `at` is 0 until it first answered: there is nothing to compare, and it is on its way. */
    family: { at: number; readyAt?: string };
    ask: () => unknown;
}) {
    const askedFor = useRef(0);
    useEffect(() => {
        if (!family.at || list.readyAt === family.readyAt || askedFor.current === list.at) return;
        askedFor.current = list.at;
        ask();
    }, [list.at, list.readyAt, family.at, family.readyAt, ask]);
}
