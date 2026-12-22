import { cn } from 'cn';
import { useEffect, useId, useRef, useState, type CSSProperties } from 'react';
import { dropNameLock, guessKeys, lockName, readyNameLock } from '@/components/site/name-lock';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

/*
 * The security page's opening: a file name on the left, and on the right what our server would
 * hold of it, one dot a bit. The lock is the app's own (name-lock.worker.ts), fetched when someone
 * reaches for the field; until then the dots are a sample it made of the name already there.
 */

const NAME = 'Letter from the hospital.pdf';
/* That name, locked by lockName under a key nobody kept. */
const SAMPLE =
    '8W0eZ2XqoA9QMatD/KzFL5AtD8fy7jn0G2L6f0cqErhoF5htwV+2LumdSybE8OyNIE8A+O30COgiMzu8CkyFwZGqTOGeAzngCYLGBYij3pijAU78VxDN3NCQEH5DHDtZinM8Vdl1R8hT08pnfvPFBcnlCo85uCouEMizdMW9HyyXrij0pW+1iudp5iejY/EHd6tbqRQElZBjwr2hegnmQZ9JYURKB8OkKzMfDy8+d95DkrvA5DaLjV+Lw44NJXWWnlFK8U3Sk1qPXWPJVI5a47NnzYUwQkVcuhb1x9/IFE78ihVtLweWhDaiTxYKZRyZN6o3dFw9I+N+i6fRnuLKV53KcyeOfDBwlxhUJrjI2EnELDPaEHfVgql3EpKT2/pXs4TpVk9sBUc=';
const sample = Uint8Array.from(atob(SAMPLE), (character) => character.charCodeAt(0));

const COLS = 64;
const STRIP = 4;
const bitAt = (bytes: Uint8Array, index: number) =>
    ((bytes[index >> 3] ?? 0) >> (7 - (index % 8))) & 1;

/*
 * The envelope as a field of dots, in strips so a new one can be dealt from the top. `blank` keeps
 * the field's room and shows nothing in it.
 */
function LockedBits({
    envelope,
    dealt,
    blank,
}: {
    envelope: Uint8Array;
    dealt: boolean;
    blank: boolean;
}) {
    const grid = useId();
    const rows = Math.ceil((envelope.length * 8) / COLS);
    return (
        <div aria-hidden="true" className="overflow-hidden text-[#dfe5fa] hc:text-foreground">
            {Array.from({ length: Math.ceil(rows / STRIP) }, (_, strip) => {
                const first = strip * STRIP;
                const height = Math.min(STRIP, rows - first);
                let lit = '';
                for (let y = 0; y < height; y++)
                    for (let x = 0; x < COLS; x++)
                        if (bitAt(envelope, (first + y) * COLS + x))
                            lit += `M${x * 10 + 5} ${y * 10 + 5}h.01`;
                return (
                    <svg
                        key={first}
                        viewBox={`0 0 ${COLS * 10} ${height * 10}`}
                        className={dealt ? 'dealt block w-full' : 'block w-full'}
                        style={{ '--i': strip } as CSSProperties}
                    >
                        {strip === 0 && (
                            <defs>
                                <pattern
                                    id={grid}
                                    width={10}
                                    height={10}
                                    patternUnits="userSpaceOnUse"
                                >
                                    <circle
                                        cx={5}
                                        cy={5}
                                        r={0.9}
                                        fill="currentColor"
                                        opacity={0.45}
                                    />
                                </pattern>
                            </defs>
                        )}
                        <rect width="100%" height="100%" fill={`url(#${grid})`} />
                        {!blank && (
                            <path
                                d={lit}
                                stroke="currentColor"
                                strokeWidth={6.2}
                                strokeLinecap="round"
                            />
                        )}
                    </svg>
                );
            })}
        </div>
    );
}

/* How many digits the years it would take to try every 256-bit key has, at this speed. */
const yearsDigits = (perSecond: number) =>
    Math.floor(256 * Math.log10(2) - Math.log10(perSecond * 31_557_600)) + 1;

type Attempt =
    | { state: 'idle' | 'failed' }
    | { state: 'guessing'; tried: number }
    | { state: 'done'; tried: number; seconds: number };

/* Where the name in the field stands. Only a locked one has a result to show, or to guess at. */
type Name = { state: 'locked' | 'locking' | 'failed' } | { state: 'refused'; why: string };

export function LockedName() {
    const input = useRef<HTMLInputElement>(null);
    const [locked, setLocked] = useState<{ envelope: Uint8Array; bytes: number; deal: number }>({
        envelope: sample,
        bytes: NAME.length,
        deal: 0,
    });
    const [name, setName] = useState<Name>({ state: 'locked' });
    const [attempt, setAttempt] = useState<Attempt>({ state: 'idle' });
    /* The newest letter typed wins, whatever order the locks finish in. */
    const typed = useRef(0);
    const guessing = useRef<AbortController>(undefined);
    const inputId = useId();
    const helpId = useId();

    async function lock() {
        const text = input.current?.value ?? '';
        const mine = ++typed.current;
        guessing.current?.abort();
        setAttempt({ state: 'idle' });
        setName({ state: 'locking' });
        try {
            const answer = await lockName(text);
            if (mine !== typed.current) return;
            if ('refused' in answer) return setName({ state: 'refused', why: answer.refused });
            setLocked((before) => ({
                envelope: answer.envelope,
                bytes: new TextEncoder().encode(text).length,
                deal: before.deal + 1,
            }));
            setName({ state: 'locked' });
        } catch {
            if (mine === typed.current) setName({ state: 'failed' });
        }
    }

    /* Something typed before the page came to life is locked as soon as it does. */
    useEffect(() => {
        if (input.current && input.current.value !== NAME) void lock();
        return () => {
            guessing.current?.abort();
            dropNameLock();
        };
    }, []);

    async function guess() {
        const controller = new AbortController();
        guessing.current?.abort();
        guessing.current = controller;
        setAttempt({ state: 'guessing', tried: 0 });
        try {
            const { tried, seconds } = await guessKeys(locked.envelope, {
                signal: controller.signal,
                onCount: (count) =>
                    !controller.signal.aborted && setAttempt({ state: 'guessing', tried: count }),
            });
            if (!controller.signal.aborted) setAttempt({ state: 'done', tried, seconds });
        } catch {
            if (!controller.signal.aborted) setAttempt({ state: 'failed' });
        }
    }

    const count = (value: number) => value.toLocaleString('en-US');
    return (
        <>
            <div className="mt-9 grid overflow-hidden rounded-[20px] shadow-overlay md:grid-cols-2">
                <div className="bg-[var(--id-raised,var(--card))] px-4.5 py-5 sm:px-7.5 sm:pt-7 sm:pb-7.5">
                    <label htmlFor={inputId} className="mb-3.5 block text-[17px] font-bold">
                        You
                    </label>
                    <Input
                        ref={input}
                        id={inputId}
                        defaultValue={NAME}
                        maxLength={60}
                        autoComplete="off"
                        spellCheck={false}
                        aria-describedby={helpId}
                        aria-invalid={name.state === 'refused' || undefined}
                        onFocus={() => readyNameLock()}
                        onChange={() => void lock()}
                        className="h-[58px] bg-background px-4 text-xl font-semibold md:text-xl"
                    />
                    <p id={helpId} className="mt-4 text-base text-pretty text-muted-foreground">
                        {name.state === 'refused'
                            ? name.why
                            : 'Change a letter and every dot is dealt again. Make it longer and the block stays the same size: names are padded in steps, and only one that crosses a step takes a bigger block.'}
                    </p>
                </div>
                <div className="id-navy px-4.5 py-5 sm:px-7.5 sm:pt-7 sm:pb-7.5">
                    <p className="mb-3.5 text-[17px] font-bold">Us</p>
                    <LockedBits
                        key={locked.deal}
                        envelope={locked.envelope}
                        dealt={locked.deal > 0}
                        blank={name.state !== 'locked'}
                    />
                    {/* Hidden, not gone, while there is no result, so nothing below moves. */}
                    <p
                        className={cn(
                            'mt-3.5 text-[15px] text-muted-foreground tabular-nums',
                            name.state !== 'locked' && 'invisible',
                        )}
                    >
                        {locked.envelope.length} locked bytes, one dot a bit. {locked.bytes} went
                        in.
                    </p>
                </div>
            </div>
            <div className="mt-5 flex flex-wrap items-center gap-x-6 gap-y-3 text-lg leading-normal sm:flex-nowrap sm:items-start">
                <Button
                    size="lg"
                    onClick={() => void (name.state === 'failed' ? lock() : guess())}
                    disabled={
                        attempt.state === 'guessing' ||
                        name.state === 'locking' ||
                        name.state === 'refused'
                    }
                    // A lock takes a few milliseconds: dimmed for each letter typed, the button would flicker.
                    className={cn(
                        'min-w-48 shrink-0',
                        name.state === 'locking' && 'disabled:opacity-100',
                    )}
                >
                    {name.state === 'failed'
                        ? 'Try again'
                        : attempt.state === 'guessing'
                          ? 'Guessing'
                          : attempt.state === 'done'
                            ? 'Let us try again'
                            : 'Let us try to open it'}
                </Button>
                {/* Room for the longest answer, so nothing below moves when it comes. */}
                <div className="min-h-[10.5em] text-pretty tabular-nums sm:min-h-[3.4em] sm:pt-2 lg:min-h-[3em]">
                    <p aria-hidden={attempt.state === 'guessing' || undefined}>
                        {attempt.state === 'idle' &&
                            (name.state === 'locked' || name.state === 'locking') &&
                            'We don’t have the key. We can guess, though. Press and watch.'}
                        {name.state === 'failed' && 'That didn’t load.'}
                        {attempt.state === 'failed' && 'That didn’t load. Try again.'}
                        {attempt.state === 'guessing' &&
                            `Tried ${count(attempt.tried)} keys. None of them fit.`}
                    </p>
                    {/* Read out once, when it ends; the running count is for the eye. */}
                    <output className="block">
                        {attempt.state === 'done' && (
                            <>
                                <strong>
                                    {count(attempt.tried)} real guesses in{' '}
                                    {Math.round(attempt.seconds)} seconds, and none fit.
                                </strong>{' '}
                                At this speed, trying every key would take a number of years{' '}
                                {yearsDigits(attempt.tried / attempt.seconds)} digits long. A faster
                                computer takes a few digits off.
                            </>
                        )}
                    </output>
                </div>
            </div>
        </>
    );
}
