import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { expect, test } from 'vitest';
import { CustomColour } from './tag-colour';

/* The picker under a row of presets, as the image editor's marks have it. */
function Picker() {
    const [value, setValue] = useState('#e53935');
    return (
        <>
            <button type="button" onClick={() => setValue('#000000')}>
                Black
            </button>
            <button type="button" onClick={() => setValue('#e53935')}>
                Red
            </button>
            <CustomColour value={value} disabled={false} onChoose={(hex) => setValue(hex)} />
        </>
    );
}

test('a preset picked is what the code and the sliders show, the one last typed as a code too', () => {
    render(<Picker />);
    const code = screen.getByRole('textbox') as HTMLInputElement;
    const area = () =>
        screen
            .getByRole('slider', { name: 'Saturation and brightness' })
            .getAttribute('aria-valuetext');
    fireEvent.change(code, { target: { value: '#000000' } });
    fireEvent.keyDown(code, { key: 'Enter' });
    fireEvent.blur(code);
    expect(area()).toContain('0% brightness');
    fireEvent.click(screen.getByRole('button', { name: 'Red' }));
    expect(code.value.toLowerCase()).toBe('#e53935');
    fireEvent.click(screen.getByRole('button', { name: 'Black' }));
    expect(code.value).toBe('#000000');
    expect(area()).toContain(' 0% brightness');
});
