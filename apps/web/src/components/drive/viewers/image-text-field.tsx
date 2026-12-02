import { useLayoutEffect, useRef } from 'react';
import { textFont } from '@/lib/images/edit-draw';
import { mapScale, type MarkMap } from '@/lib/images/edit-marks';
import { characterCount, colourHex, LINE_HEIGHT, type EditOp } from '@/lib/images/edit-ops';
import { measureText, textWidth } from '@/lib/images/edit-screen';

/*
 * A text typed where it is on the picture (docs/editing-design.md, "As built: marks that stay objects").
 * The field holds the caret, the selection and whatever an input method composes; its own letters are
 * clear, since the picture under it draws the text as it is typed, in the font, size, colour and place
 * the save gives it. So it lies exactly over the text, turned or mirrored as the text and the picture are.
 */

/* The smallest size the field is laid out at: iOS zooms the page into a field with smaller letters. */
const LAID_OUT = 16;

export function ImageTextField({
    op,
    all,
    fit,
    label,
    onText,
    onFinish,
    onComposing,
}: {
    /* The text as typed so far, and the way from its upright pixels to the finished picture. */
    op: Extract<EditOp, { op: 'text' }>;
    all: MarkMap;
    /* Screen pixels in one of the picture's. */
    fit: number;
    label: string;
    onText: (text: string) => void;
    /* Ctrl or Command with Enter, or the focus going elsewhere. */
    onFinish: () => void;
    onComposing: (composing: boolean) => void;
}) {
    const field = useRef<HTMLTextAreaElement>(null);
    useLayoutEffect(() => {
        const input = field.current!;
        input.focus({ preventScroll: true });
        input.setSelectionRange(input.value.length, input.value.length);
    }, []);

    /* Where the caret was from the end of what was typed: where it stays when not all of that is taken. */
    const typed = useRef<{ text: string; fromEnd: number } | null>(null);
    useLayoutEffect(() => {
        const was = typed.current;
        typed.current = null;
        if (!was || was.text === op.text) return;
        const at = Math.max(0, op.text.length - was.fromEnd);
        field.current!.setSelectionRange(at, at);
    });

    const onScreen = op.size * mapScale(all) * fit;
    const laidOut = Math.max(LAID_OUT, onScreen);
    // The text's own pixels in one of the field's.
    const own = op.size / laidOut;
    const lines = op.text.split('\n');
    const drawn = op.text ? textWidth(op) / own : 0;
    // The system's font spaces its letters by their size: spread to the width the picture draws, so the
    // caret stands where the letters end.
    const widest = lines
        .map((line) => ({ line, width: measureText(line, laidOut).width }))
        .reduce((a, b) => (b.width > a.width ? b : a));
    const letters = characterCount(widest.line);
    const spacing = letters ? (drawn - widest.width) / letters : 0;
    const box = measureText('x', laidOut);
    const step = laidOut * LINE_HEIGHT;
    // Where a line of the field starts its letters, above where the picture starts them.
    const above =
        box.fontBoundingBoxAscent +
        (step - box.fontBoundingBoxAscent - box.fontBoundingBoxDescent) / 2;
    const [x, y] = [op.x, op.y - above * own];
    const matrix = [
        all.a * own * fit,
        all.b * own * fit,
        all.c * own * fit,
        all.d * own * fit,
        (all.a * x + all.c * y + all.e) * fit,
        (all.b * x + all.d * y + all.f) * fit,
    ];

    return (
        <textarea
            ref={field}
            aria-label={label}
            data-image-text
            value={op.text}
            rows={lines.length}
            wrap="off"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="sentences"
            spellCheck={false}
            onChange={({ target }) => {
                typed.current = {
                    text: target.value,
                    fromEnd: target.value.length - target.selectionEnd,
                };
                onText(target.value);
            }}
            onCompositionStart={() => onComposing(true)}
            onCompositionEnd={(event) => {
                onComposing(false);
                onText(event.currentTarget.value);
            }}
            onKeyDown={(event) => {
                if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
                if (!event.metaKey && !event.ctrlKey) return;
                event.preventDefault();
                onFinish();
            }}
            onBlur={() => {
                // Another window in front, not another thing pressed: the caret is here when it comes back.
                if (document.hasFocus()) onFinish();
            }}
            className="absolute top-0 left-0 m-0 origin-top-left resize-none overflow-hidden rounded-none border-0 bg-transparent p-0 whitespace-pre text-transparent outline-none"
            style={{
                font: textFont(laidOut),
                letterSpacing: spacing,
                lineHeight: `${step}px`,
                height: step * lines.length,
                // Room for the next letter, so the field never scrolls what is in it.
                width: drawn + laidOut * 2,
                caretColor: colourHex(op.colour),
                transform: `matrix(${matrix.join(',')})`,
            }}
        />
    );
}
