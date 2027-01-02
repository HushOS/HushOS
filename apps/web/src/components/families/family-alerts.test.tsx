import { LATER_KIND } from '@hushos/crypto/protocol';
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { FamilyRefusedError } from '@/lib/groups/refused';
import { CheckAgain } from './family-alerts';

/* A family this page is too old to check never opens by trying again: only the page reloaded can be newer. */
test('a list signed by a later kind of key offers the page again, any other refusal another try', () => {
    const again = vi.fn();
    const { rerender } = render(
        <CheckAgain error={new FamilyRefusedError(new Error(LATER_KIND))} again={again} />,
    );
    expect(screen.getByRole('button', { name: 'Reload' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    rerender(<CheckAgain error={new FamilyRefusedError(new Error('Not signed.'))} again={again} />);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(again).toHaveBeenCalledOnce();
});
