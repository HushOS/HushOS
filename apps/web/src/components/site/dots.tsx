import { cn } from 'cn';

/*
 * Locked dots, for a picture of what our side holds where there is no real envelope to draw
 * (locked-name.tsx has one). The same `seed` always deals the same dots, so the server and the
 * browser agree. Decoration: the words beside it say what it stands for.
 */

/* The lit dots of a field, 10 units a cell, to stroke with a round cap. */
export function dotsPath(seed: number, cols: number, rows: number) {
    let state = seed;
    let lit = '';
    for (let index = 0; index < cols * rows; index++) {
        // A small linear congruential generator: evenly mixed is all this needs to be.
        state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
        if (state / 2_147_483_648 < 0.5)
            lit += `M${(index % cols) * 10 + 5} ${Math.floor(index / cols) * 10 + 5}h.01`;
    }
    return lit;
}

export function Dots({
    seed,
    cols,
    rows,
    className,
}: {
    seed: number;
    cols: number;
    rows: number;
    className?: string;
}) {
    return (
        <svg
            aria-hidden="true"
            viewBox={`0 0 ${cols * 10} ${rows * 10}`}
            preserveAspectRatio="xMidYMid slice"
            className={cn('block', className)}
        >
            <path
                d={dotsPath(seed, cols, rows)}
                stroke="currentColor"
                strokeWidth={6.2}
                strokeLinecap="round"
            />
        </svg>
    );
}
