/*
 * A link or a code to copy: one click selects the whole of it, for a browser that refuses to. A
 * link's https:// takes no room but is there to be selected, since a pasted address without it
 * may not open (one with a port never does).
 */
export function LinkText({ children }: { children: string }) {
    const secure = children.startsWith('https://');
    const shown = secure ? children.slice('https://'.length) : children;
    // Where there is no room for all of it, its last part goes to the next line whole.
    const last = shown.lastIndexOf('/') + 1;
    return (
        <span className="font-mono text-sm wrap-anywhere select-all">
            {secure && <span className="text-[0px]">https://</span>}
            {shown.slice(0, last)}
            {last > 0 && <wbr />}
            {shown.slice(last)}
        </span>
    );
}
