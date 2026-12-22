import { cn } from 'cn';
import { AnimatePresence, m, useIsPresent, useReducedMotion } from 'motion/react';
import {
    createContext,
    type ReactNode,
    type Ref,
    useContext,
    useEffect,
    useLayoutEffect,
    useRef,
    useState,
} from 'react';
import { swap } from '@/components/shared/motion';

/*
 * The steps of signing up, of signing in with a second step, and of turning it on: one leaves the
 * way the person came from and the next comes from ahead; Back reverses it. The one arriving is
 * CSS, so it is on screen whether or not the animation engine ever loads (its own chunk); only the
 * leaving one needs Motion, and without it that one simply goes. The two overlap and never share
 * the layout. With reduced motion the step changes, and nothing moves.
 */

/* Coming from ahead, or from behind. */
export const arriving = (way: number) =>
    way === 0
        ? ''
        : cn(
              'animate-in fade-in duration-300 ease-out-expo motion-reduce:animate-none',
              way > 0 ? 'slide-in-from-right-6' : 'slide-in-from-left-6',
          );

/* False inside a step that is on its way out, whichever of the steps around it is leaving. */
const Here = createContext(true);
export const useStepHere = () => useContext(Here);

export function Steps({
    step,
    at,
    children,
}: {
    /* Which step this is: another name is another step. */
    step: string;
    /* How far along it is: a smaller number than the last one comes from behind. */
    at: number;
    children: ReactNode;
}) {
    const [seen, setSeen] = useState({ step, at, way: 0 });
    if (seen.step !== step) setSeen({ step, at, way: at < seen.at ? -1 : 1 });
    return (
        <div className="relative min-w-0">
            <AnimatePresence mode="popLayout" initial={false} custom={seen.way}>
                <Pane key={step} way={seen.way}>
                    {children}
                </Pane>
            </AnimatePresence>
        </div>
    );
}

const leaving = { gone: (way: number) => ({ opacity: 0, x: way * -24 }) };

function Pane({
    ref,
    way,
    children,
}: {
    ref?: Ref<HTMLDivElement>;
    way: number;
    children: ReactNode;
}) {
    const present = useIsPresent();
    const here = useStepHere() && present;
    const still = useReducedMotion();
    const inside = useRef<HTMLDivElement>(null);
    // The way it came is its own: the next step changes which way this one leaves, not how it arrived.
    const [came] = useState(way);
    // The control that was pressed left with its step: the cursor goes to a password asked for
    // first, or else to the title, which is then read out. A field that takes the cursor itself has it.
    useEffect(() => {
        const pane = inside.current;
        if (came === 0 || !pane || pane.contains(document.activeElement)) return;
        const field = pane.querySelector<HTMLElement>(
            '[role=radio], input:not([aria-hidden=true]), textarea',
        );
        const start = field?.matches('[type=password]')
            ? field
            : pane.querySelector<HTMLElement>('[data-step-title]');
        start?.focus({ preventScroll: true });
    }, [came]);
    /*
     * What was typed is gone with the state that held it, and must not outlast it in a step that is
     * still fading: a page left at that moment is kept as it was, and Back would show a password or
     * a recovery phrase again (login/route.tsx, unlock-device.tsx clear them on pagehide and lock).
     */
    useLayoutEffect(() => {
        if (here) return;
        for (const field of inside.current?.querySelectorAll<
            HTMLInputElement | HTMLTextAreaElement
        >('input:not([type=email], [type=checkbox], [type=radio]), textarea') ?? []) {
            field.defaultValue = '';
            field.value = '';
        }
    }, [here]);
    return (
        <Here.Provider value={here}>
            <m.div
                ref={ref}
                inert={!present}
                aria-hidden={present ? undefined : true}
                variants={leaving}
                custom={way}
                exit="gone"
                transition={still ? { duration: 0 } : { ...swap, duration: 0.18 }}
                className={arriving(came)}
            >
                <div ref={inside}>{children}</div>
            </m.div>
        </Here.Provider>
    );
}

/*
 * Sign-up's steps are pages of their own, so the last one is gone before the next is drawn. Which
 * way the next one comes is kept here for the moment between them.
 */
let last: number | null = null;
export function usePageStep(step: number | undefined) {
    const [way] = useState(() => (step && last ? Math.sign(step - last) : 0));
    useEffect(() => {
        last = step ?? null;
        return () => {
            last = null;
        };
    }, [step]);
    return way;
}
