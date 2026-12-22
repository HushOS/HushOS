import { createFileRoute } from '@tanstack/react-router';
import { CopyIcon, DownloadIcon, PrinterIcon } from 'lucide-react';
import { useEffect, useState } from 'react';
import { NewKeyDialog } from '@/components/account/account-dialogs';
import { Spinner } from '@/components/shared/motion';
import { SettingsUp } from '@/components/account/settings-up';
import {
    AskForPhrase,
    downloadKit,
    KitSheet,
    PhraseGrid,
    PhraseQr,
    useRecoveryBackup,
} from '@/components/account/recovery-phrase';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { UnlockDevice } from '@/components/auth/unlock-device';
import { authClient } from '@/lib/auth/auth-client';
import { authError } from '@/lib/platform/form';
import { cue } from '@/lib/platform/sounds';
import { copySecret } from '@/lib/platform/clipboard';

export const Route = createFileRoute('/_authenticated/app/settings/security/recovery-phrase')({
    head: () => ({
        meta: [{ title: 'Recovery phrase · HushOS' }, { name: 'referrer', content: 'no-referrer' }],
    }),
    component: RecoveryKeyPage,
});

/*
 * The recovery phrase, to look at again: the account's password, every time, then the
 * 24 words, a kit to download or print, and making a new phrase when the old one may have
 * been seen. Printing prints the words and nothing else on the page.
 */
function RecoveryKeyPage() {
    const { user } = Route.useRouteContext();
    const {
        unlocked,
        backup,
        loadError,
        asks,
        asked,
        atOnce,
        open,
        openUnlocked,
        unlocker,
        problem,
        saved: nowSaved,
    } = useRecoveryBackup(user);
    const [copied, setCopied] = useState(false);
    const [error, setError] = useState('');
    const [making, setMaking] = useState(false);
    const [saved, setSaved] = useState(false);
    const [confirming, setConfirming] = useState(false);
    useEffect(() => {
        if (!copied) return;
        const timer = window.setTimeout(() => setCopied(false), 2_000);
        return () => window.clearTimeout(timer);
    }, [copied]);

    async function copy() {
        if (!backup) return;
        setError('');
        try {
            await copySecret(backup.phrase);
            cue('success', { volume: 0.4 });
            setCopied(true);
        } catch {
            cue('error');
            setError('Copying isn’t available here. Download the kit instead.');
        }
    }
    async function confirm() {
        if (!backup) return;
        setConfirming(true);
        setError('');
        try {
            await authClient.confirmRecoveryBackup(backup.recovery.recoveryVersion);
            cue('ready');
            nowSaved();
        } catch (cause) {
            cue('error');
            setError(authError(cause));
        } finally {
            setConfirming(false);
        }
    }

    return (
        <>
            <div className="flex flex-col gap-5">
                {/* On a phone both are in the top bar (settings/route.tsx). */}
                <div className="-mb-3 flex items-center gap-1 max-md:hidden">
                    <SettingsUp to="/app/settings/security" label="Back to Sign-in and security" />
                    <h2 className="text-lg font-bold tracking-[-0.01em]">Recovery phrase</h2>
                </div>
                <p className="text-[15px] text-muted-foreground">
                    These 24 words get you back in if you forget your password. Keep them private
                    and offline: HushOS can’t recover them.
                </p>
                {backup && unlocked ? (
                    <>
                        <PhraseGrid phrase={backup.phrase} fit asked={asked} />
                        <KitSheet email={user.email} phrase={backup.phrase} />
                        {error && (
                            <p role="alert" className="text-sm text-destructive">
                                {error}
                            </p>
                        )}
                        <PhraseQr phrase={backup.phrase}>
                            <Button variant="outline" onClick={() => downloadKit(user, backup)}>
                                <DownloadIcon />
                                Download kit
                            </Button>
                            <Button variant="outline" onClick={() => window.print()}>
                                <PrinterIcon />
                                Print
                            </Button>
                            <Button variant="ghost" onClick={() => void copy()}>
                                <CopyIcon />
                                {copied ? 'Copied' : 'Copy words'}
                            </Button>
                        </PhraseQr>
                        {!backup.confirmed && (
                            <div className="flex flex-col gap-3 rounded-xl bg-warning-soft px-4 py-3.5">
                                <label
                                    htmlFor="phrase-saved"
                                    className="flex cursor-pointer items-start gap-3 text-sm leading-snug"
                                >
                                    <Checkbox
                                        id="phrase-saved"
                                        checked={saved}
                                        onCheckedChange={(value) => setSaved(value === true)}
                                        className="mt-px"
                                    />
                                    I’ve saved my recovery phrase somewhere private. HushOS can’t
                                    recover it for me.
                                </label>
                                <Button
                                    className="w-fit"
                                    disabled={!saved || confirming}
                                    onClick={() => void confirm()}
                                >
                                    {confirming ? 'Saving…' : 'I’ve saved it'}
                                </Button>
                            </div>
                        )}
                    </>
                ) : asks === 'unlock' ? (
                    <div className="flex max-w-md flex-col gap-3">
                        <p className="text-sm font-semibold">Unlock to see your recovery phrase.</p>
                        <UnlockDevice user={user} owner={unlocker} onUnlocked={openUnlocked} />
                    </div>
                ) : asks === 'password' ? (
                    <AskForPhrase atOnce={atOnce} open={open} problem={problem} />
                ) : loadError ? (
                    <p role="alert" className="text-sm text-destructive">
                        {loadError}
                    </p>
                ) : (
                    <output className="flex items-center gap-2 text-sm text-muted-foreground">
                        <Spinner />
                        Opening your recovery phrase
                    </output>
                )}
                {unlocked && (
                    <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 border-t border-rule pt-5">
                        <div className="flex flex-col gap-0.5">
                            <span className="text-[15px] font-semibold">
                                Lost your kit, or think someone saw it?
                            </span>
                            <span className="text-sm text-muted-foreground">
                                The old one stops working.
                            </span>
                        </div>
                        <Button variant="outline" onClick={() => setMaking(true)}>
                            Make a new phrase
                        </Button>
                    </div>
                )}
            </div>
            <NewKeyDialog
                user={user}
                action="recovery-key"
                open={making}
                onOpenChange={setMaking}
            />
        </>
    );
}
