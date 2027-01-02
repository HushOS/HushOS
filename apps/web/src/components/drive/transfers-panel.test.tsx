import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { act } from 'react';
import { afterEach, expect, test, vi } from 'vitest';

/* What the header's cross cancels: what it asked about, whatever comes or goes while the question is open. */

const none = vi.hoisted(() => ({ uploads: [], downloads: [], bytesPerSecond: 0, active: 0 }));
vi.mock('@/lib/auth/auth-client', () => ({ authClient: { store: { subscribe: () => {} } } }));
vi.mock('@/lib/account/device-data', () => ({ onSignedOutElsewhere: () => {} }));
vi.mock('@/components/drive/file-mark', () => ({ FileMark: () => null }));
vi.mock('@/components/drive/dialogs/storage-full-dialog', () => ({ openStorageFull: () => {} }));
vi.mock('@/lib/drive/drive', () => ({ formatBytes: String, isNetworkFailure: () => false }));
const store = vi.hoisted(() => ({
    subscribe: () => () => {},
    getState: () => none,
    clearFinished: () => {},
    remove: () => {},
}));
vi.mock('@/lib/drive/transfers/transfers', () => ({ transfers: store, useTransfers: () => none }));
vi.mock('@/lib/drive/transfers/downloads', () => ({ downloads: store, useDownloads: () => none }));
const { TransfersPanel } = await import('./transfers-panel');
const { toolRunRows } = await import('@/lib/drive/runs/tool-run-rows');

const cancelled: string[] = [];
function begin(title: string) {
    const row = toolRunRows.add(
        {
            title,
            cancelQuestion: '',
            cancelWarning: '',
            phase: 'making',
            line: 'Starting',
            progress: null,
            uploadId: null,
        },
        () => void cancelled.push(title),
    );
    return () => {
        row.update({ phase: 'done' });
        toolRunRows.remove(row.id);
    };
}
const question = () => screen.queryByRole('alertdialog')?.textContent ?? null;
const ask = () => userEvent.click(screen.getByRole('button', { name: 'Cancel all transfers' }));
afterEach(() => {
    cleanup();
    act(() => toolRunRows.forget());
    cancelled.length = 0;
});

test('the question goes with what it was asked about, and isn’t there for the next one', async () => {
    const over = begin('Copying “Plans”');
    render(<TransfersPanel />);
    await ask();
    expect(question()).toContain('Cancel this transfer?');
    act(over);
    act(() => void begin('Copying “Photos”'));
    await waitFor(() => expect(question()).toBeNull());
    expect(cancelled).toEqual([]);
});

test('one that began since the question was opened goes on', async () => {
    begin('Copying “Plans”');
    render(<TransfersPanel />);
    await ask();
    act(() => void begin('Copying “Photos”'));
    expect(question()).toContain('Cancel this transfer?');
    await userEvent.click(screen.getByRole('button', { name: 'Cancel it' }));
    expect(cancelled).toEqual(['Copying “Plans”']);
});
