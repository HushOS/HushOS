import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createRef } from 'react';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { createChoices } from '@/lib/drive/add-page/choices';
import { SenderName } from './sender-name';

/* The one thing this page may leave on the device, and when; and what is said of a name as it is typed. */

beforeEach(() => localStorage.clear());
afterEach(cleanup);
function open() {
    let sent: string | null = null;
    let wrong = false;
    render(
        <SenderName
            field={createRef()}
            onName={(name, bad) => {
                sent = name;
                wrong = bad;
            }}
        />,
    );
    return {
        now: () => ({ sent, wrong }),
        name: screen.getByLabelText<HTMLInputElement>('Your name (optional)'),
        remember: screen.getByRole('checkbox', { name: 'Remember my name' }),
    };
}
const kept = () =>
    Array.from({ length: localStorage.length }, (_, at) =>
        localStorage.getItem(localStorage.key(at)!),
    );

test('a name stays on the device only with the box ticked, and goes when it is unticked', async () => {
    const user = userEvent.setup();
    const { name, remember, now } = open();
    await user.type(name, ' Erik ');
    await user.tab();
    expect(now().sent).toBe('Erik');
    expect(kept()).toEqual([]);
    await user.click(remember);
    expect(kept()).toEqual(['Erik']);
    await user.type(name, 'sson');
    await user.tab();
    await user.click(remember);
    expect(kept()).toEqual([]);
});

test('a remembered name is there next time and goes with what is sent; cleared, it is forgotten', async () => {
    const user = userEvent.setup();
    const first = open();
    await user.type(first.name, 'Erik');
    await user.click(first.remember);
    cleanup();
    // What the files chosen now go with, before anything is typed.
    expect(createChoices().from()).toBe('Erik');
    const { name, remember } = open();
    expect(name.value).toBe('Erik');
    expect(remember.getAttribute('aria-checked')).toBe('true');
    await user.clear(name);
    await user.tab();
    expect(kept()).toEqual([]);
});

test('a name that can’t be sent is said as it is typed, and neither goes nor stays', async () => {
    const user = userEvent.setup();
    const { name, remember, now } = open();
    await user.click(remember);
    await user.click(name);
    await user.paste('Erik\u202Egpj');
    expect(screen.getByRole('alert').textContent).toMatch(/can’t be sent/);
    expect(now()).toEqual({ sent: null, wrong: true });
    await user.tab();
    expect(kept()).toEqual([]);
    await user.clear(name);
    expect(screen.queryByRole('alert')).toBeNull();
    await user.paste('x'.repeat(61));
    expect(screen.getByRole('alert').textContent).toMatch(/60 characters/);
});
