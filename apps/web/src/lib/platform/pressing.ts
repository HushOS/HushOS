/*
 * Changes that move what is on the page wait for a press to end: the pointer goes down on one thing
 * and would come up on another, and neither gets the click.
 */
const pressed = new Set<number>();
const waiting = new Set<() => void>();

function released({ pointerId }: PointerEvent) {
    pressed.delete(pointerId);
    // The click follows the release, and lands first.
    if (waiting.size)
        window.setTimeout(() => {
            if (pressed.size) return;
            const due = [...waiting];
            waiting.clear();
            for (const act of due) act();
        });
}
if (typeof window !== 'undefined') {
    window.addEventListener('pointerdown', ({ pointerId }) => pressed.add(pointerId), true);
    window.addEventListener('pointerup', released, true);
    window.addEventListener('pointercancel', released, true);
}

/* Runs `act` now, or once no pointer is pressed any more. Hands back how to take it back. */
export function whenReleased(act: () => void) {
    if (!pressed.size) {
        act();
        return () => {};
    }
    waiting.add(act);
    return () => void waiting.delete(act);
}
