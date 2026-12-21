/*
 * Straight quotes and apostrophes in an MDX document's text come out curly, as the site's own
 * components write them, so posts can be typed on any keyboard. Code is left alone, and so are
 * frontmatter and JSX attributes: those are strings, and say what they are written as. Runs after
 * rehype-slug, so a heading keeps the id it was linked by.
 */

type Node = { type: string; tagName?: string; value?: string; children?: Node[] };

/* Text runs on through these; anything else starts afresh. */
const inline = new Set(['a', 'strong', 'em', 'del', 'sup', 'sub', 'mdxJsxTextElement']);
/* What a quote opens after: nothing, a space, a bracket, a dash or another opening quote. */
const before = /^$|[\s([{/–—“‘]/;

/* `text` with its quotes curled, given the character it follows. */
export function curled(text: string, previous = '') {
    let last = previous;
    let out = '';
    for (const character of text) {
        const opens = before.test(last);
        if (character === '"') last = opens ? '“' : '”';
        else if (character === "'") last = opens ? '‘' : '’';
        else last = character;
        out += last;
    }
    return out;
}

export function rehypeQuotes() {
    return (tree: Node) => {
        let last = '';
        const walk = (node: Node) => {
            if (node.type === 'text') {
                node.value = curled(node.value ?? '', last);
                last = node.value.at(-1) ?? last;
                return;
            }
            // Something is there, though its characters aren't ours to read: a quote after it closes.
            if (node.tagName === 'code' || node.type === 'mdxTextExpression') {
                last = 'x';
                return;
            }
            const block = !inline.has(node.tagName ?? node.type);
            if (block) last = '';
            node.children?.forEach(walk);
            if (block) last = '';
        };
        walk(tree);
    };
}
