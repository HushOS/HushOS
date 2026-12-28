import type { DriveNode } from '@hushos/drive/client';
import { nameKey } from '@hushos/crypto/drive';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { PlusIcon } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { useDrive } from '@/components/drive/drive-shell';
import { firstName } from '@/components/drive/sharing/add-someone';
import { coverOn, PhotoSquare, useCovers } from '@/components/photos/albums';
import { PendingLabel, Spinner } from '@/components/shared/motion';
import { Button } from '@/components/ui/button';
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from '@/components/ui/select';
import { toast } from '@/components/ui/toast';
import { seen, seersOf, type Seer } from '@/lib/drive/backup-here';
import { useClosesWithFolder } from '@/lib/drive/closes-with-folder';
import { driveError, folderQueryOptions, formatBytes } from '@/lib/drive/drive';
import { filesFromInput } from '@/lib/drive/transfers/dropped-files';
import { enqueueDropped } from '@/lib/drive/transfers/uploads';
import {
    aboutStored,
    addToAlbum,
    makeAlbum,
    sameAdding,
    whatToAdd,
    type Adding,
} from '@/lib/photos/add-to-album';
import { photosWord, type Album } from '@/lib/photos/albums';
import type { AlbumHome } from '@/lib/photos/album-homes';
import type { Photos } from '@/lib/photos/timeline';
import { cue } from '@/lib/platform/sounds';

/*
 * Photos into a family's album (docs/photos-design.md 4.3): which one, or a new one, and then who will be
 * able to see them and what they use, before anything goes. An album can also be made with nothing in it.
 */

type FamilyName = { id: string; name: string };
/* What goes in: photos of HushOS's, or files from this device into the album that is open. */
export type ToAdd = { nodes: DriveNode[] } | { files: File[]; album: DriveNode };
type What = {
    /* Null to make an empty album. */
    picked: ToAdd | null;
    /* What goes along with each photo. */
    whole: (nodes: readonly DriveNode[]) => DriveNode[];
    family: FamilyName;
    /* The family's folders something may be added to on this device. */
    homes: readonly AlbumHome[];
    onOpenChange: (open: boolean) => void;
    /* Once they are on their way. */
    onAdded?: () => void;
};

export function AddToAlbumDialog({
    open,
    photos,
    albums,
    ...what
}: What & {
    open: boolean;
    /* The family's photos, which the albums' fronts are of. */
    photos: Photos;
    albums: readonly Album[];
}) {
    return (
        <Dialog open={open} onOpenChange={what.onOpenChange}>
            <DialogContent className="sm:max-w-[480px]">
                {open && <Steps photos={photos} albums={albums} {...what} />}
            </DialogContent>
        </Dialog>
    );
}

function Steps({ photos, albums, ...what }: What & { photos: Photos; albums: readonly Album[] }) {
    const [into, setInto] = useState<DriveNode | 'new' | null>(what.picked ? null : 'new');
    const { picked, homes, family } = what;
    const files = picked && 'files' in picked ? picked : null;
    const those = useMemo(
        () =>
            albums.filter(
                ({ folder, settled }) =>
                    settled && homes.some(({ workspaceId }) => workspaceId === folder.workspaceId),
            ),
        [albums, homes],
    );
    useCovers(photos, those);
    const back = picked ? () => setInto(null) : null;
    // Deleted, or its folder went from this device: another is chosen.
    const chosen = into && into !== 'new' ? into : null;
    if (chosen && !albums.some(({ folder }) => folder.id === chosen.id)) setInto(null);
    useClosesWithFolder(chosen ? [chosen] : [], () => setInto(null));
    if (files) return <Into {...what} album={files.album} onBack={null} />;
    if (into === 'new') return <NewAlbum {...what} onBack={back} />;
    if (into) return <Into {...what} album={into} onBack={() => setInto(null)} />;
    return (
        <>
            <DialogHeader>
                <DialogTitle>Add {picked && wordOf(picked)}</DialogTitle>
                <DialogDescription className="sr-only">Choose an album.</DialogDescription>
            </DialogHeader>
            <div className="-mx-2 flex max-h-[min(26rem,60dvh)] flex-col overflow-y-auto">
                <Row onPress={() => setInto('new')} name="New album">
                    <span className="flex size-9 items-center justify-center rounded-md bg-highlight text-primary">
                        <PlusIcon aria-hidden="true" className="size-4" />
                    </span>
                </Row>
                {those.length > 0 && (
                    <h3 className="px-2 pt-3 pb-1 text-[13px] font-semibold wrap-anywhere text-muted-foreground">
                        {family.name}
                    </h3>
                )}
                {those.map((album) => (
                    <Row
                        key={album.folder.id}
                        onPress={() => setInto(album.folder)}
                        name={album.folder.name}
                        detail={photosWord(album.count)}
                    >
                        <PhotoSquare
                            versionId={coverOn(photos, album)}
                            className="size-9 rounded-md"
                        />
                    </Row>
                ))}
            </div>
        </>
    );
}

/* "4 photos"; files from this device are only called that where all of them are pictures or videos. */
function wordOf(picked: ToAdd, count?: number) {
    if ('nodes' in picked) return photosWord(count ?? picked.nodes.length);
    const { files } = picked;
    if (files.every(({ type }) => /^(image|video)\//.test(type))) return photosWord(files.length);
    return files.length === 1 ? '1 file' : `${files.length} files`;
}

function Row({
    name,
    detail,
    onPress,
    children,
}: {
    name: string;
    detail?: string;
    onPress: () => void;
    children: ReactNode;
}) {
    return (
        <button
            type="button"
            onClick={onPress}
            className="flex h-14 w-full shrink-0 cursor-pointer items-center gap-3 rounded-md px-2 text-left outline-none hover:bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring"
        >
            {children}
            <span className="min-w-0 flex-1 truncate text-[15px] font-semibold">{name}</span>
            {detail && <span className="shrink-0 text-[13px] text-muted-foreground">{detail}</span>}
        </button>
    );
}

function Into({ album, ...what }: What & { album: DriveNode; onBack: (() => void) | null }) {
    return (
        <Confirm
            {...what}
            folder={album}
            title={`Add to ${album.name}`}
            album={async () => album}
        />
    );
}

function NewAlbum({ onBack, ...what }: What & { onBack: (() => void) | null }) {
    const id = useId();
    const queryClient = useQueryClient();
    const { homes } = what;
    const [name, setName] = useState('');
    const [at, setAt] = useState(homes[0]?.workspaceId ?? '');
    const home = homes.find(({ workspaceId }) => workspaceId === at) ?? homes[0];
    const top = useQuery({
        ...folderQueryOptions(home?.rootId ?? '', home?.workspaceId),
        enabled: home !== undefined,
    });
    /* Kept through a second try: the album is there by then, and isn't made again. */
    const [made, setMade] = useState<DriveNode | null>(null);
    const called = name.trim();
    const taken =
        !made && top.data?.children.some((child) => nameKey(child.name) === nameKey(called));
    return (
        <Confirm
            {...what}
            onBack={onBack}
            title="New album"
            folder={made ?? top.data?.folder ?? null}
            unread={top.isError ? top.refetch : undefined}
            problem={taken ? `“${called}” is already in this folder. Try another name.` : null}
            ready={called !== '' && !taken}
            album={async () => {
                if (made) return made;
                const album = await makeAlbum(queryClient, top.data!.folder, called);
                setMade(album);
                return album;
            }}
        >
            <div className="flex flex-col gap-1.5">
                <label htmlFor={id} className="text-[13px] font-semibold">
                    Name
                </label>
                <Input
                    id={id}
                    value={name}
                    disabled={made !== null}
                    onChange={(event) => setName(event.target.value)}
                    autoComplete="off"
                    spellCheck={false}
                    maxLength={255}
                    className="h-11 text-[15px]"
                />
            </div>
            {homes.length > 1 && (
                <div className="flex flex-col gap-1.5">
                    <label htmlFor={`${id}-folder`} className="text-[13px] font-semibold">
                        Folder
                    </label>
                    <Select
                        value={home!.workspaceId}
                        disabled={made !== null}
                        onValueChange={(value) => value && setAt(value)}
                        items={Object.fromEntries(
                            homes.map(({ workspaceId, name }) => [workspaceId, name]),
                        )}
                    >
                        <SelectTrigger id={`${id}-folder`}>
                            <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                            {homes.map(({ workspaceId, name }) => (
                                <SelectItem key={workspaceId} value={workspaceId}>
                                    {name}
                                </SelectItem>
                            ))}
                        </SelectContent>
                    </Select>
                </div>
            )}
        </Confirm>
    );
}

const everyoneIn = (seers: readonly Seer[]) =>
    seers
        .map(({ who }) => who)
        .sort()
        .join();

/* Who will be able to see them and what they use, and the button that does it. */
function Confirm({
    title,
    folder,
    unread,
    problem = null,
    ready = true,
    album,
    picked,
    whole,
    family,
    onBack,
    onOpenChange,
    onAdded,
    children,
}: What & {
    title: string;
    /* The album, or the folder a new one is made in: whoever can open it will see them. Null while it opens. */
    folder: DriveNode | null;
    /* Tries again where the folder couldn't be opened. */
    unread?: () => unknown;
    problem?: string | null;
    ready?: boolean;
    /* The album they go into, made now where it is new. */
    album: () => Promise<DriveNode>;
    onBack: (() => void) | null;
    children?: ReactNode;
}) {
    const queryClient = useQueryClient();
    const navigate = useNavigate();
    const { userId } = useDrive();
    const isNew = children !== undefined;
    const [opening] = useState(() => crypto.randomUUID());
    const [progress, setProgress] = useState<number | null>(null);
    const [error, setError] = useState('');
    const gone = useRef(new Set<string>());
    /* Closed while they still go in: what became of it is then said in a toast. */
    const shown = useRef(true);
    useEffect(() => {
        shown.current = true;
        return () => void (shown.current = false);
    }, []);
    const fresh = { staleTime: Infinity, gcTime: 0, retry: false, enabled: folder !== null };
    const seersKey = ['photos', 'album-seers', opening, folder?.id];
    const seersNow = () =>
        seersOf(queryClient, userId, folder!, { groupId: family.id, name: family.name });
    const seers = useQuery({ ...fresh, queryKey: seersKey, queryFn: seersNow });
    /* Somebody outside the family can open it: nothing goes in under a key it has already. */
    const outside = seers.data?.some(({ kind }) => kind !== 'family') ?? false;
    const nodes = picked && 'nodes' in picked ? picked.nodes : null;
    const files = picked && 'files' in picked ? picked : null;
    const addingKey = ['photos', 'album-adding', opening, folder?.id, isNew, outside];
    const addingNow = () =>
        whatToAdd(
            queryClient,
            nodes!,
            whole,
            { workspaceId: folder!.workspaceId, outside, album: isNew ? null : folder },
            gone.current,
        );
    const adding = useQuery({
        ...fresh,
        enabled: seers.data !== undefined && nodes !== null,
        queryKey: addingKey,
        queryFn: addingNow,
    });
    const uses = files ? aboutStored(files.files) : adding.data?.bytes;
    const failed = unread !== undefined || seers.isError || adding.isError;
    const pending = progress !== null;
    const what = adding.data;
    const read = seers.data !== undefined && (picked === null || uses !== undefined);

    async function submit() {
        setProgress(0);
        setError('');
        try {
            // Somebody may have shared the album since it was opened here: that is said first.
            const now = await seersNow();
            if (everyoneIn(now) !== everyoneIn(seers.data!)) {
                queryClient.setQueryData(seersKey, now);
                setProgress(null);
                return setError('Who can see them has changed.');
            }
            // And somebody may have put one of the photos in.
            const plan = what && (await addingNow());
            if (what && plan && !sameAdding(what, plan)) {
                queryClient.setQueryData(addingKey, plan);
                setProgress(null);
                return setError('What goes in has changed.');
            }
            const into = await album();
            const uploading =
                what !== undefined &&
                (await addToAlbum(
                    queryClient,
                    what.nodes,
                    into,
                    outside,
                    gone.current,
                    setProgress,
                ));
            if (files) await enqueueDropped(queryClient, into, filesFromInput(files.files), []);
            cue('success');
            if (shown.current) {
                onOpenChange(false);
                onAdded?.();
            }
            // The uploads say the rest themselves.
            if (files) return;
            const show = () =>
                void navigate({ to: '/app/photos', search: { of: 'family', album: into.id } });
            if (!what && shown.current) return show();
            toast.add({
                type: 'success',
                title: uploading ? `Adding to ${into.name}` : `Added to ${into.name}`,
                actionProps: { children: 'Open', onClick: show },
            });
        } catch (error) {
            cue('error');
            if (!shown.current)
                toast.add({
                    type: 'error',
                    title: picked ? 'Couldn’t add the photos' : 'Couldn’t make the album',
                    description: driveError(error),
                });
            setError(driveError(error));
            setProgress(null);
            // What went in already is no part of the next try.
            if (gone.current.size) void adding.refetch();
        }
    }

    const label = !picked ? 'Create' : files || what ? `Add ${wordOf(picked, what?.count)}` : 'Add';
    const everyone = seers.data?.every(({ kind }) => kind === 'family');
    return (
        <form
            className="contents"
            noValidate
            onSubmit={(event) => {
                event.preventDefault();
                void submit();
            }}
        >
            <DialogHeader>
                <DialogTitle>{title}</DialogTitle>
                <DialogDescription className="sr-only">
                    Who can see the photos, and the space they use.
                </DialogDescription>
            </DialogHeader>
            {children}
            {problem && (
                <p role="alert" className="-mt-3 text-[13px] text-destructive wrap-anywhere">
                    {problem}
                </p>
            )}
            {failed ? (
                <p className="flex min-h-11 flex-wrap items-center justify-between gap-2 text-[15px]">
                    Couldn’t check who can see them.
                    <Button
                        type="button"
                        variant="outline"
                        onClick={() => {
                            void unread?.();
                            if (seers.isError) void seers.refetch();
                            if (adding.isError) void adding.refetch();
                        }}
                    >
                        Try again
                    </Button>
                </p>
            ) : (
                <dl className="flex flex-col">
                    <Fact name={picked ? 'Who can see them' : 'Who can see it'}>
                        {seers.data ? (
                            everyone ? (
                                family.name
                            ) : (
                                seen(seers.data, firstName)
                            )
                        ) : (
                            <Spinner />
                        )}
                    </Fact>
                    {picked && (
                        <Fact name="Uses">
                            {uses === undefined ? (
                                <Spinner />
                            ) : (
                                `${files ? 'About ' : ''}${formatBytes(uses)} of family space`
                            )}
                        </Fact>
                    )}
                </dl>
            )}
            {what && <LeftOut {...what} />}
            {error && (
                <p role="alert" className="text-[13px] text-destructive wrap-anywhere">
                    {error}
                </p>
            )}
            <DialogFooter>
                <Button
                    type="button"
                    variant="outline"
                    disabled={pending}
                    onClick={() => (onBack ? onBack() : onOpenChange(false))}
                >
                    {onBack ? 'Back' : 'Cancel'}
                </Button>
                <Button
                    type="submit"
                    disabled={pending || !ready || failed || !read || what?.count === 0}
                >
                    <PendingLabel
                        pending={pending}
                        idle={label}
                        busy={picked ? (progress ? `Adding… ${progress}` : 'Adding…') : 'Creating…'}
                    />
                </Button>
            </DialogFooter>
        </form>
    );
}

function Fact({ name, children }: { name: string; children: ReactNode }) {
    return (
        <div className="flex min-h-11 items-center justify-between gap-6 py-2">
            <dt className="shrink-0 text-[15px]">{name}</dt>
            <dd className="min-w-0 text-right text-[15px] wrap-anywhere text-muted-foreground">
                {children}
            </dd>
        </div>
    );
}

/* What of the choice doesn't go in, and why. */
function LeftOut({ there, large, closed }: Adding) {
    const said = [
        there > 0 && `${there} ${there === 1 ? 'is' : 'are'} already there.`,
        large > 0 && `${large} ${large === 1 ? 'is' : 'are'} too large to add here.`,
        closed > 0 && `${closed} can’t be opened here.`,
    ].filter(Boolean);
    if (!said.length) return null;
    return <p className="-mt-2 text-[13px] text-muted-foreground">{said.join(' ')}</p>;
}
