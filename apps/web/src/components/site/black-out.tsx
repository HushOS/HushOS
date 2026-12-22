import { useId, useRef, useState } from 'react';
import { SiteSwitch } from '@/components/site/site';
import { Button } from '@/components/ui/button';

/*
 * The blacking-out post's hands-on piece: the same number hidden badly and properly, in a document
 * and in a picture. Nothing is acted out. In the document, the first number is real text under a
 * black box, so selecting the line picks it up, by hand or by the button; the second line has no
 * number in it. In the picture, the marker lets a little through, as a highlighter does, and the
 * browser's own brightness brings it back; the other is one solid colour, which is what HushOS's
 * Redact paints (lib/images/edit-render.ts). The number is made up, and nothing is put on the
 * clipboard.
 */

type Kind = 'document' | 'picture';

const NUMBER = '4417 0926';
const box = 'inline-block h-[1.35em] rounded-[2px] align-middle';

export function BlackOut() {
    const [kind, setKind] = useState<Kind>('document');
    const [copied, setCopied] = useState<string[] | null>(null);
    const [brightness, setBrightness] = useState(1);
    const lines = useRef<HTMLDivElement>(null);
    const sliderId = useId();
    const seen = brightness >= 8;

    function copy() {
        const area = lines.current;
        const selection = window.getSelection();
        if (!area || !selection) return;
        selection.selectAllChildren(area);
        setCopied(
            [...area.querySelectorAll('[data-line]')].map((line) => {
                const range = document.createRange();
                range.selectNodeContents(line);
                return range.toString().trim();
            }),
        );
    }

    const line =
        kind === 'document'
            ? copied
                ? 'The first number came along. It had been under the box the whole time.'
                : 'They look the same. Select both lines yourself, or let the button do it.'
            : seen
              ? 'There it is. The marker only made the number dark. The solid one has nothing under it to find.'
              : 'Two dark patches. Now do what anyone could with a phone, and turn the brightness up.';

    return (
        <section
            aria-labelledby="black-out-title"
            className="mt-6 grid gap-5 rounded-xl bg-muted/70 p-5 sm:p-6"
        >
            <div className="flex flex-wrap items-center justify-between gap-4">
                <p id="black-out-title" className="text-lg font-bold">
                    Find the number
                </p>
                <SiteSwitch
                    label="Where it’s blacked out"
                    options={[
                        { value: 'document', label: 'In a document' },
                        { value: 'picture', label: 'In a picture' },
                    ]}
                    value={kind}
                    onChange={setKind}
                    className="w-full sm:w-auto"
                />
            </div>
            {/* Paper is paper in the dark too: the brightness has to have something to lift. */}
            {kind === 'document' ? (
                <div
                    ref={lines}
                    className="grid gap-3 font-mono text-[15px] text-[#26231d] sm:grid-cols-2"
                >
                    <p data-line="" className="m-0 rounded-md bg-[#f4f1ea] px-4 py-6 text-center">
                        Customer{' '}
                        <span className="rounded-[2px] bg-black px-1 py-0.5 text-black selection:bg-[#ffd84d] selection:text-black">
                            {NUMBER}
                        </span>
                    </p>
                    <p data-line="" className="m-0 rounded-md bg-[#f4f1ea] px-4 py-6 text-center">
                        Customer{' '}
                        <svg
                            role="img"
                            aria-label="blacked out"
                            className={`${box} w-[calc(9ch+0.5rem)] bg-black`}
                        />
                    </p>
                </div>
            ) : (
                <div
                    className="grid gap-3 font-mono text-[15px] text-[#26231d] select-none sm:grid-cols-2"
                    style={{ filter: `brightness(${brightness})` }}
                >
                    <p className="m-0 rounded-md bg-[#f4f1ea] px-4 py-6 text-center">
                        Customer{' '}
                        <span className="relative inline-block px-1">
                            {NUMBER}
                            <span className="absolute inset-0 rounded-[2px] bg-black/[0.975]" />
                        </span>
                    </p>
                    <p className="m-0 rounded-md bg-[#f4f1ea] px-4 py-6 text-center">
                        Customer{' '}
                        <svg
                            role="img"
                            aria-label="blacked out"
                            className={`${box} w-[calc(9ch+0.5rem)] bg-black`}
                        />
                    </p>
                </div>
            )}
            <div className="min-h-[6.75rem] sm:min-h-[4.5rem]">
                {kind === 'document' ? (
                    <div className="grid gap-4 sm:grid-cols-[auto_1fr] sm:items-center sm:gap-6">
                        <Button type="button" className="justify-self-start" onClick={copy}>
                            Select and copy
                        </Button>
                        <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-[15px]">
                            {['From the first', 'From the second'].map((label, index) => (
                                <div key={label} className="contents">
                                    <dt className="text-muted-foreground">{label}</dt>
                                    <dd className="m-0 font-mono font-bold">
                                        {copied ? copied[index] : 'Nothing yet'}
                                    </dd>
                                </div>
                            ))}
                        </dl>
                    </div>
                ) : (
                    <div className="grid gap-1">
                        <label htmlFor={sliderId} className="text-sm text-muted-foreground">
                            Brightness
                        </label>
                        <input
                            id={sliderId}
                            type="range"
                            min={1}
                            max={20}
                            step={1}
                            value={brightness}
                            onChange={(event) => setBrightness(Number(event.target.value))}
                            className="h-11 w-full cursor-pointer accent-primary"
                        />
                    </div>
                )}
            </div>
            <p
                aria-live="polite"
                className="m-0 min-h-[5.25rem] text-[17px] leading-relaxed text-pretty sm:min-h-[3.75rem]"
            >
                {line}
            </p>
        </section>
    );
}
