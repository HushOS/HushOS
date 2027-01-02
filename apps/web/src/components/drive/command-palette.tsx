import { useHotkey } from '@tanstack/react-hotkeys';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate, useRouter } from '@tanstack/react-router';
import { defaultFilter } from 'cmdk';
import {
    ArrowUpIcon,
    CopyIcon,
    CornerDownLeftIcon,
    CreditCardIcon,
    DownloadIcon,
    FileIcon,
    FolderIcon,
    FolderOpenIcon,
    FolderPlusIcon,
    FolderInputIcon,
    GiftIcon,
    HistoryIcon,
    KeyRoundIcon,
    LayoutGridIcon,
    ListIcon,
    LockKeyholeIcon,
    LogOutIcon,
    MonitorIcon,
    MoonIcon,
    PencilIcon,
    SearchIcon,
    SettingsIcon,
    Share2Icon,
    SquareCheckIcon,
    SquareIcon,
    SunIcon,
    TagIcon,
    Trash2Icon,
    UploadIcon,
    TextQuoteIcon,
} from 'lucide-react';
import { useState } from 'react';
import {
    contacts,
    usePlacesBelow,
    useWorkspacePlaces,
    type NavItem,
} from '@/components/app/app-sidebar';
import { openDeviceDialog } from '@/components/account/device-control';
import { Highlight } from '@/components/drive/viewers/highlight';
import { Kbd } from '@/components/drive/kbd';
import { keyLabel, shortcuts } from '@/components/drive/shortcuts';
import { useTheme } from '@/components/theme/theme-provider';
import { searchHash } from '@/lib/platform/search';
import { OwnWordsDialog } from '@/components/account/own-words-dialog';
import {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import {
    CommandDialog,
    CommandEmpty,
    CommandGroup,
    CommandInput,
    CommandItem,
    CommandList,
    CommandSeparator,
    CommandShortcut,
} from '@/components/ui/command';
import { toast } from '@/components/ui/toast';
import { useAuthView } from '@/lib/auth/auth-view';
import {
    driveError,
    searchBuilding,
    searchEverywhere,
    searchFailures,
    useCatalogueState,
    useCataloguesVersion,
} from '@/lib/drive/drive';
import type { PlacedHit } from '@/lib/drive/everywhere';
import { downloadNodes } from '@/lib/drive/transfers/downloads';
import { useOpenNode } from '@/lib/drive/open-node';
import { setPaletteOpen, setPaletteQuery, usePaletteState } from '@/lib/drive/palette';
import { nodeKind } from '@/lib/viewers/previews';
import { useBillingEnabled } from '@/lib/billing/queries';
import { cue } from '@/lib/platform/sounds';
import { emptyTrashAll } from '@/lib/drive/trash';
import { emptiedTitle } from '@/lib/drive/trash-place';
import { useTrashQuestion, useTrashTitle } from '@/lib/drive/trash-question';
import { useWaitingLoss, waitingInMyTrash } from '@/lib/drive/waiting-loss';
import { WaitingLossLine } from '@/components/drive/waiting-loss';
import { leaveApp } from '@/lib/auth/sign-out';

function Keys({ id }: { id: string }) {
    const shortcut = shortcuts.find((entry) => entry.id === id);
    if (!shortcut) return null;
    return (
        <CommandShortcut className="flex items-center gap-1">
            {shortcut.keys.map((key) => (
                <Kbd key={key}>{keyLabel(key)}</Kbd>
            ))}
        </CommandShortcut>
    );
}

/*
 * Mod+K, anywhere under /app: what can be done here (the folder view lends its
 * actions and the folders in view while it is on screen), where to go, the
 * trash, and this device. Anything that destroys or shuts something asks first.
 */
/* Settings, and the pages in it worth a name of their own here; each still answers to its old one. */
const account: (NavItem & { keywords?: string[] })[] = [
    {
        to: '/app/settings',
        label: 'Settings',
        icon: SettingsIcon,
        active: () => false,
        keywords: ['account'],
    },
    {
        to: '/app/settings/storage',
        label: 'Plan and storage',
        icon: CreditCardIcon,
        active: () => false,
        keywords: ['plan and storage', 'storage', 'billing'],
    },
    {
        to: '/app/settings/security/recovery-phrase',
        label: 'Recovery phrase',
        icon: KeyRoundIcon,
        active: () => false,
    },
    { to: '/app/referrals', label: 'Invite friends', icon: GiftIcon, active: () => false },
];
/* Search results keep the catalogue's order and a chosen result's actions are never filtered by the file's name. */
const SEARCH_HITS = 8;
function paletteFilter(value: string, search: string, keywords?: string[]) {
    if (value.startsWith('hit:') || value.startsWith('act:')) return 1;
    // An old name counts from its start only: matched letter by letter, as a label is, "account"
    // would put Settings first for "sign out".
    const typed = search.trim().toLowerCase();
    if (typed && keywords?.some((word) => word.startsWith(typed))) return 1;
    return defaultFilter(value, search);
}

export function CommandCenter({ user }: { user: { id: string; role: string } }) {
    const { open, query, context } = usePaletteState();
    const catalogue = useCatalogueState();
    const { open: openNode, reveal } = useOpenNode();
    /* A result the person stepped into: the list becomes what can be done with it. */
    const [chosen, setChosen] = useState<PlacedHit | null>(null);
    const typed = query.trim();
    // Read alongside every catalogue's state, so results refresh as rows open (family folders' too).
    useCataloguesVersion();
    const hits =
        typed && !chosen && catalogue.phase !== 'idle'
            ? searchEverywhere(typed, SEARCH_HITS, nodeKind)
            : [];
    // One's own catalogue, a family folder's, or family folders yet to open: a partial answer.
    const indexing = searchBuilding();
    // The highlighted row is ours to steer: the best match as typing refines it,
    // and Open the moment a result is stepped into. Arrow keys still move it.
    const [selected, setSelected] = useState('');
    const firstHit = hits[0] ? `hit:${hits[0].node.id}` : '';
    const [seenFirst, setSeenFirst] = useState('');
    if (firstHit !== seenFirst) {
        setSeenFirst(firstHit);
        if (firstHit) setSelected(firstHit);
    }
    function choose(hit: PlacedHit | null) {
        setChosen(hit);
        setSelected(hit ? 'act:open' : firstHit);
    }
    function close(value: boolean) {
        setPaletteOpen(value);
        if (!value) {
            setPaletteQuery('');
            setChosen(null);
            setSelected('');
        }
    }
    const navigate = useNavigate();
    const router = useRouter();
    const queryClient = useQueryClient();
    const billing = useBillingEnabled();
    const below = usePlacesBelow(user.role === 'admin');
    const workspace = useWorkspacePlaces();
    const { theme, setTheme } = useTheme();
    const unlocked = useAuthView((state) => state.unlockedUserId) === user.id;
    const [confirm, setConfirm] = useState<'empty-trash' | null>(null);
    const [showingWords, setShowingWords] = useState(false);
    const [busy, setBusy] = useState(false);
    useHotkey('Mod+K', () => setPaletteOpen(!open));
    useHotkey('/', () => setPaletteOpen(true), { ignoreInputs: true, preventDefault: true });
    const run = (action: () => void) => () => {
        close(false);
        action();
    };
    const go = (to: string, search?: Record<string, string>, hash?: string) =>
        run(() => void navigate({ to, search, hash } as never));
    const selection = context?.selection ?? [];
    const one = selection.length === 1;
    const some = selection.length > 0;

    const { loss: lost, refused } = useWaitingLoss(confirm !== null, undefined, waitingInMyTrash);
    const question = useTrashQuestion(confirm !== null, () => setConfirm(null));
    const title = useTrashTitle(user.id, confirm !== null);
    async function emptyTrash() {
        if (lost.state !== 'known') return;
        setBusy(true);
        let again = false;
        let gone = 0;
        try {
            const { upTo, stands } = question;
            const done = await emptyTrashAll(queryClient, user.id, {
                upTo,
                told: lost.told,
                stands,
                onProgress: (sofar) => (gone = sofar),
            });
            if (done === null) return;
            cue('close');
            toast.add({
                type: 'success',
                title: emptiedTitle(done.changed),
            });
        } catch (error) {
            if (!question.stands()) return;
            again = await refused(error, gone);
            if (again || !question.stands()) return;
            cue('error');
            toast.add({
                type: 'error',
                title: 'The Trash couldn’t be emptied',
                description: driveError(error),
            });
        } finally {
            setBusy(false);
            if (!again) setConfirm(null);
        }
    }
    async function signOut() {
        try {
            // The palette has closed, so the page dims while the device is cleared.
            await leaveApp(router, { dim: true });
        } catch {
            cue('error');
            toast.add({ type: 'error', title: 'Could not sign out. Please try again.' });
        }
    }

    const places: (NavItem & { keywords?: string[] })[] = [
        ...workspace.before,
        ...workspace.after,
        contacts,
        ...account.map((item) =>
            // Where nothing is sold, the page is called what it is.
            item.to === '/app/settings/storage' && !billing ? { ...item, label: 'Storage' } : item,
        ),
        ...below,
    ];
    return (
        <>
            <CommandDialog
                open={open}
                onOpenChange={close}
                filter={paletteFilter}
                value={selected}
                onValueChange={setSelected}
                onKeyDown={(event) => {
                    // Escape, or Backspace on an empty box, steps out of a chosen result
                    // to the results; the dialog only closes from the results.
                    if (
                        chosen &&
                        (event.key === 'Escape' || (event.key === 'Backspace' && !query))
                    ) {
                        event.preventDefault();
                        event.stopPropagation();
                        choose(null);
                    }
                }}
            >
                <CommandInput
                    // No "name" in here: password managers read that word as a username field.
                    placeholder={
                        chosen
                            ? `What to do with “${chosen.node.name}”`
                            : 'Search files and folders, or type a command…'
                    }
                    value={query}
                    onValueChange={setPaletteQuery}
                    name="command"
                    autoComplete="off"
                    autoCorrect="off"
                    spellCheck={false}
                    data-1p-ignore
                    data-lpignore="true"
                    data-bwignore
                    data-form-type="other"
                />
                <CommandList>
                    <CommandEmpty>
                        {typed && searchFailures().length > 0
                            ? 'Search couldn’t get ready in this browser.'
                            : typed && indexing
                              ? 'Search is still getting ready.'
                              : 'Nothing matches.'}
                    </CommandEmpty>
                    {chosen && (
                        <CommandGroup>
                            <div className="flex items-center gap-2.5 px-2 py-2 text-sm">
                                {chosen.node.kind === 'folder' ? (
                                    <FolderIcon className="size-4 shrink-0 text-primary" />
                                ) : (
                                    <FileIcon className="size-4 shrink-0" />
                                )}
                                <span className="flex min-w-0 flex-col">
                                    <span className="truncate">{chosen.node.name}</span>
                                    <span className="truncate text-xs text-muted-foreground">
                                        {chosen.path.join(' › ')}
                                    </span>
                                </span>
                            </div>
                            <CommandItem
                                value="act:open"
                                onSelect={run(() => openNode(chosen.node))}
                            >
                                <CornerDownLeftIcon />
                                {chosen.node.kind === 'folder' ? 'Open folder' : 'Open'}
                            </CommandItem>
                            <CommandItem
                                value="act:reveal"
                                onSelect={run(() => reveal(chosen.node))}
                            >
                                <FolderOpenIcon />
                                Go to{' '}
                                {chosen.path.length ? `“${chosen.path.at(-1)}”` : 'its folder'}
                            </CommandItem>
                            {chosen.node.kind === 'file' && (
                                <CommandItem
                                    value="act:download"
                                    onSelect={run(() => void downloadNodes([chosen.node]))}
                                >
                                    <DownloadIcon />
                                    Download
                                </CommandItem>
                            )}
                            <CommandItem value="act:back" onSelect={() => choose(null)}>
                                <ArrowUpIcon />
                                Back to results
                                <CommandShortcut>esc</CommandShortcut>
                            </CommandItem>
                        </CommandGroup>
                    )}
                    {!chosen && hits.length > 0 && (
                        <>
                            <CommandGroup heading="Files and folders">
                                {hits.map((hit) => (
                                    <CommandItem
                                        key={hit.node.id}
                                        value={`hit:${hit.node.id}`}
                                        keywords={[hit.node.name]}
                                        onSelect={() => choose(hit)}
                                    >
                                        {hit.node.kind === 'folder' ? (
                                            <FolderIcon className="text-primary" />
                                        ) : (
                                            <FileIcon />
                                        )}
                                        <span className="flex min-w-0 flex-col">
                                            <span className="truncate">
                                                <Highlight text={hit.node.name} query={typed} />
                                            </span>
                                            <span className="truncate text-xs text-muted-foreground">
                                                {hit.path.join(' › ')}
                                            </span>
                                        </span>
                                    </CommandItem>
                                ))}
                                <CommandItem
                                    value="hit:all"
                                    onSelect={go('/app/search', undefined, searchHash(typed))}
                                >
                                    <SearchIcon />
                                    All matches for “{typed}”
                                </CommandItem>
                            </CommandGroup>
                            <CommandSeparator />
                        </>
                    )}
                    {!chosen && context && (
                        <>
                            <CommandGroup heading="Here">
                                <CommandItem
                                    disabled={!context.allowed.newFolder}
                                    onSelect={run(context.actions.newFolder)}
                                >
                                    <FolderPlusIcon />
                                    New folder
                                    <Keys id="new-folder" />
                                </CommandItem>
                                {context.actions.upload && (
                                    <CommandItem
                                        disabled={!context.allowed.upload}
                                        onSelect={run(context.actions.upload)}
                                    >
                                        <UploadIcon />
                                        Upload files
                                    </CommandItem>
                                )}
                                <CommandItem
                                    disabled={!one || !context.allowed.rename}
                                    onSelect={run(context.actions.rename)}
                                >
                                    <PencilIcon />
                                    Rename {one ? `“${selection[0]!.name}”` : ''}
                                    <Keys id="rename" />
                                </CommandItem>
                                <CommandItem
                                    disabled={!some || !context.allowed.move}
                                    onSelect={run(context.actions.move)}
                                >
                                    <FolderInputIcon />
                                    Move {some ? `${selection.length} selected` : ''}
                                    <Keys id="move" />
                                </CommandItem>
                                <CommandItem
                                    disabled={!some || !context.allowed.copy}
                                    onSelect={run(context.actions.copy)}
                                >
                                    <CopyIcon />
                                    Copy {some ? `${selection.length} selected` : ''}
                                    <Keys id="copy" />
                                </CommandItem>
                                {context.actions.share && (
                                    <CommandItem
                                        disabled={!one || !context.allowed.share}
                                        onSelect={run(context.actions.share)}
                                    >
                                        <Share2Icon />
                                        Share {one ? `“${selection[0]!.name}”` : ''}
                                    </CommandItem>
                                )}
                                <CommandItem
                                    disabled={
                                        !one ||
                                        selection[0]!.kind !== 'file' ||
                                        !context.allowed.versions
                                    }
                                    onSelect={run(context.actions.versions)}
                                >
                                    <HistoryIcon />
                                    Versions{' '}
                                    {one && selection[0]!.kind === 'file'
                                        ? `of “${selection[0]!.name}”`
                                        : ''}
                                </CommandItem>
                                {context.actions.tags && (
                                    <CommandItem
                                        disabled={!some || !context.allowed.tags}
                                        onSelect={run(context.actions.tags)}
                                    >
                                        <TagIcon />
                                        Tags {some ? `for ${selection.length} selected` : ''}
                                        <Keys id="tags" />
                                    </CommandItem>
                                )}
                                <CommandItem
                                    disabled={!some}
                                    onSelect={run(context.actions.download)}
                                >
                                    <DownloadIcon />
                                    Download {some ? `${selection.length} selected` : ''}
                                    <Keys id="download" />
                                </CommandItem>
                                <CommandItem
                                    disabled={!some || !context.allowed.trash}
                                    onSelect={run(context.actions.trash)}
                                >
                                    <Trash2Icon />
                                    Move {some ? `${selection.length} selected` : ''} to trash
                                    <Keys id="trash" />
                                </CommandItem>
                                <CommandItem
                                    disabled={!context.rows}
                                    onSelect={run(
                                        selection.length === context.rows
                                            ? context.clearSelection
                                            : context.selectAll,
                                    )}
                                >
                                    {selection.length === context.rows && context.rows > 0 ? (
                                        <SquareIcon />
                                    ) : (
                                        <SquareCheckIcon />
                                    )}
                                    {selection.length === context.rows && context.rows > 0
                                        ? 'Deselect all'
                                        : 'Select all'}
                                    <Keys id="select-all" />
                                </CommandItem>
                                <CommandItem
                                    onSelect={run(() =>
                                        context.setView(context.view === 'grid' ? 'list' : 'grid'),
                                    )}
                                >
                                    {context.view === 'grid' ? <ListIcon /> : <LayoutGridIcon />}
                                    {context.view === 'grid' ? 'Show as list' : 'Show as grid'}
                                </CommandItem>
                            </CommandGroup>
                            <CommandSeparator />
                        </>
                    )}
                    {!chosen && (
                        <CommandGroup heading="Go to">
                            {context && (
                                <CommandItem onSelect={go('/app/drive')}>
                                    <FolderIcon />
                                    Top folder
                                </CommandItem>
                            )}
                            {context?.parentId && (
                                <CommandItem
                                    onSelect={run(
                                        () =>
                                            void navigate({
                                                to: '/app/drive/f/$folderId',
                                                params: { folderId: context.parentId! },
                                            }),
                                    )}
                                >
                                    <ArrowUpIcon />
                                    Enclosing folder
                                </CommandItem>
                            )}
                            {places.map((item) => (
                                <CommandItem
                                    key={item.to}
                                    keywords={item.keywords}
                                    onSelect={go(item.to)}
                                >
                                    <item.icon />
                                    {item.label}
                                </CommandItem>
                            ))}
                            <CommandItem value="shared with me" onSelect={go('/app/shared')}>
                                <Share2Icon />
                                Shared with me
                            </CommandItem>
                            <CommandItem
                                value="shared by me"
                                onSelect={go('/app/shared', { view: 'by-me' })}
                            >
                                <Share2Icon />
                                Shared by me
                            </CommandItem>
                        </CommandGroup>
                    )}
                    {!chosen && (
                        <>
                            {unlocked && (
                                <>
                                    <CommandSeparator />
                                    <CommandGroup heading="Trash">
                                        <CommandItem
                                            value="empty trash"
                                            onSelect={run(() => setConfirm('empty-trash'))}
                                        >
                                            <Trash2Icon />
                                            Empty Trash
                                        </CommandItem>
                                    </CommandGroup>
                                </>
                            )}
                            <CommandSeparator />
                            <CommandGroup heading="This device">
                                {unlocked && (
                                    <CommandItem
                                        value="your twelve words fingerprint check"
                                        onSelect={run(() => setShowingWords(true))}
                                    >
                                        <TextQuoteIcon />
                                        Your twelve words
                                    </CommandItem>
                                )}
                                {unlocked && (
                                    <CommandItem
                                        value="lock device browser"
                                        onSelect={run(openDeviceDialog)}
                                    >
                                        <LockKeyholeIcon />
                                        Lock on this browser
                                    </CommandItem>
                                )}
                                {(
                                    [
                                        ['light', 'Appearance: light', SunIcon],
                                        ['dark', 'Appearance: dark', MoonIcon],
                                        ['system', 'Appearance: system', MonitorIcon],
                                    ] as const
                                ).map(([value, label, Icon]) => (
                                    <CommandItem
                                        key={value}
                                        value={label}
                                        disabled={theme === value}
                                        onSelect={run(() => setTheme(value))}
                                    >
                                        <Icon />
                                        {label}
                                        {theme === value && <CommandShortcut>now</CommandShortcut>}
                                    </CommandItem>
                                ))}
                                <CommandItem value="sign out" onSelect={run(() => void signOut())}>
                                    <LogOutIcon />
                                    Sign out
                                </CommandItem>
                            </CommandGroup>
                        </>
                    )}
                    {!chosen && context && context.folders.length > 0 && (
                        <>
                            <CommandSeparator />
                            <CommandGroup heading="Folders here">
                                {context.folders.map((folder) => (
                                    <CommandItem
                                        key={folder.id}
                                        value={`folder ${folder.name}`}
                                        onSelect={run(
                                            () =>
                                                void navigate({
                                                    to: '/app/drive/f/$folderId',
                                                    params: { folderId: folder.id },
                                                }),
                                        )}
                                    >
                                        <FolderIcon className="text-primary" />
                                        <span className="truncate">{folder.name}</span>
                                    </CommandItem>
                                ))}
                            </CommandGroup>
                        </>
                    )}
                </CommandList>
            </CommandDialog>
            <OwnWordsDialog userId={user.id} open={showingWords} onOpenChange={setShowingWords} />
            <AlertDialog
                open={confirm !== null}
                onOpenChange={(value) => !value && !busy && setConfirm(null)}
            >
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>{title}</AlertDialogTitle>
                        <AlertDialogDescription>{question.says}</AlertDialogDescription>
                    </AlertDialogHeader>
                    <WaitingLossLine loss={lost} />
                    <AlertDialogFooter>
                        <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
                        <AlertDialogAction
                            variant="destructive"
                            disabled={busy || !question.ready || lost.state !== 'known'}
                            onClick={() => void emptyTrash()}
                        >
                            {busy ? 'Emptying the Trash…' : 'Empty Trash'}
                        </AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
        </>
    );
}
