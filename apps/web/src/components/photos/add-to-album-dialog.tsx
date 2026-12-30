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
import { sessionNow } from '@/lib/account/device-session';
import { seen, seersOf, type Seer } from '@/lib/drive/backup-here';
import { useClosesWithFolder } from '@/lib/drive/closes-with-folder';
import { MAKING_ROOM } from '@hushos/drive/making-room';
import { driveError, folderQueryOptions, formatBytes } from '@/lib/drive/drive';
import { endedWait, useRoomWait } from '@/lib/drive/room-wait';
import { filesFromInput } from '@/lib/drive/transfers/dropped-files';
import { enqueueDropped } from '@/lib/drive/transfers/uploads';
import {
    ADDING_CHANGED,
    aboutStored,
    addToAlbum,
    lately,
    makeAlbum,
    sameAdding,
    versionsOf,
    whatToAdd,
    type Adding,
    type Versions,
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
    /* As they were when they were picked, which the first thing said is held against. */
    const [seenAs] = useState(() =>
        versionsOf(picked && 'nodes' in picked ? what.whole(picked.nodes) : []),
    );
    const those = useMemo(
        () =>
            albums.filter(
                ({ folder, settled }) =>
                    settled && homes.some(({ workspaceId }) => workspaceId === folder.workspaceId),
            ),
        [albums, homes],
    );
    const back = picked ? () => setInto(null) : null;
    // Deleted, or its folder went from this device: another is chosen.
    const chosen = into && into !== 'new' ? into : null;
    if (chosen && !albums.some(({ folder }) => folder.id === chosen.id)) setInto(null);
    useClosesWithFolder(chosen ? [chosen] : [], () => setInto(null));
    if (files) return <Into {...what} seenAs={seenAs} album={files.album} onBack={null} />;
    if (into === 'new') return <NewAlbum {...what} seenAs={seenAs} onBack={back} />;
    if (into) return <Into {...what} seenAs={seenAs} album={into} onBack={() => setInto(null)} />;
    return (
        <>
            <DialogHeader>
                <DialogTitle>Add {picked && wordOf(picked)}</DialogTitle>
                <DialogDescription className="sr-only">Choose an album.</DialogDescription>
            </DialogHeader>
            <Choices photos={photos} albums={those} family={family} onPick={setInto} />
        </>
    );
}

function Choices({
    photos,
    albums,
    family,
    onPick,
}: {
    photos: Photos;
    albums: readonly Album[];
    family: FamilyName;
    onPick: (into: DriveNode | 'new') => void;
}) {
    const list = useCovers<HTMLUListElement>(photos, albums);
    return (
        <div className="-mx-2 flex max-h-[min(26rem,60dvh)] flex-col overflow-y-auto">
            <Row onPress={() => onPick('new')} name="New album">
                <span className="flex size-9 items-center justify-center rounded-md bg-highlight text-primary">
                    <PlusIcon aria-hidden="true" className="size-4" />
                </span>
            </Row>
            {albums.length > 0 && (
                <h3 className="px-2 pt-3 pb-1 text-[13px] font-semibold wrap-anywhere text-muted-foreground">
                    {family.name}
                </h3>
            )}
            <ul ref={list}>
                {albums.map((album) => (
                    <li key={album.folder.id}>
                        <Row
                            onPress={() => onPick(album.folder)}
                            name={album.folder.name}
                            detail={photosWord(album.count)}
                        >
                            <PhotoSquare
                                versionId={coverOn(photos, album)}
                                front={album.folder.id}
                                className="size-9 rounded-md"
                            />
                        </Row>
                    </li>
                ))}
            </ul>
        </div>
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

type Said = What & { seenAs: Versions; onBack: (() => void) | null };
function Into({ album, ...what }: Said & { album: DriveNode }) {
    return (
        <Confirm
            {...what}
            folder={album}
            title={`Add to ${album.name}`}
            album={async () => album}
        />
    );
}

function NewAlbum({ onBack, ...what }: Said) {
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
            exists={made !== null}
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
    exists = true,
    unread,
    problem = null,
    ready = true,
    album,
    picked,
    whole,
    seenAs,
    family,
    onBack,
    onOpenChange,
    onAdded,
    children,
}: Said & {
    title: string;
    /* The album, or the folder a new one is made in: whoever can open it will see them. Null while it opens. */
    folder: DriveNode | null;
    /* Whether that is the album: a new one is, from when it was made. */
    exists?: boolean;
    /* Tries again where the folder couldn't be opened. */
    unread?: () => unknown;
    problem?: string | null;
    ready?: boolean;
    /* The album they go into, made now where it is new. */
    album: () => Promise<DriveNode>;
    children?: ReactNode;
}) {
    const queryClient = useQueryClient();
    const navigate = useNavigate();
    const { userId } = useDrive();
    const [opening] = useState(() => crypto.randomUUID());
    const [progress, setProgress] = useState<number | null>(null);
    const [error, setError] = useState('');
    const gone = useRef(new Map<string, DriveNode>());
    /* What the person has seen of each: as picked, then as it was said when they pressed the button. */
    const known = useRef(seenAs);
    /* Closed while they still go in: what became of it is then said in a toast. */
    const shown = useRef(true);
    useEffect(() => {
        shown.current = true;
        return () => void (shown.current = false);
    }, []);
    const fresh = { staleTime: Infinity, gcTime: 0, retry: false, enabled: folder !== null };
    const seersKey = (of?: DriveNode) => ['photos', 'album-seers', opening, of?.id];
    const seersNow = (of: DriveNode) =>
        seersOf(queryClient, userId, of, { groupId: family.id, name: family.name });
    const seers = useQuery({
        ...fresh,
        queryKey: seersKey(folder ?? undefined),
        queryFn: () => seersNow(folder!),
    });
    const nodes = picked && 'nodes' in picked ? picked.nodes : null;
    const files = picked && 'files' in picked ? picked : null;
    const addingKey = ['photos', 'album-adding', opening, folder?.id, exists];
    const addingNow = () =>
        whatToAdd(
            queryClient,
            nodes!,
            whole,
            { workspaceId: folder!.workspaceId, album: exists ? folder : null },
            known.current,
            gone.current,
        );
    const adding = useQuery({
        ...fresh,
        enabled: folder !== null && nodes !== null,
        queryKey: addingKey,
        queryFn: addingNow,
    });
    const uses = files ? aboutStored(files.files) : adding.data?.bytes;
    const failed = unread !== undefined || seers.isError || adding.isError;
    const pending = progress !== null;
    const room = useRoomWait();
    const what = adding.data;
    const read = seers.data !== undefined && (picked === null || uses !== undefined);

    /* Said in the dialog; closed meanwhile, in a toast: nothing ever just doesn't happen. */
    function stopped(message: string) {
        if (!shown.current)
            toast.add({
                type: 'error',
                title: picked ? 'Couldn’t add the photos' : 'Couldn’t make the album',
                description: message,
            });
        setError(message);
        setProgress(null);
    }
    async function submit() {
        setProgress(0);
        setError('');
        // Whoever comes after this session is told nothing of it.
        const here = sessionNow();
        if (what) {
            known.current = what.versions;
            queryClient.setQueryData(addingKey, { ...what, changed: false });
        }
        // Somebody may have shared the album since it was opened here, or while the photos go in.
        const said = everyoneIn(seers.data!);
        let into = folder!;
        const stands = lately(async () => {
            const now = await seersNow(into);
            if (everyoneIn(now) === said) return;
            queryClient.setQueryData(seersKey(into), now);
            throw new Error('Who can see them has changed.');
        });
        let plan: Adding | undefined;
        try {
            await stands();
            // And somebody may have put one of the photos in, or changed one.
            plan = what && (await addingNow());
            if (what && plan && !sameAdding(what, plan)) {
                if (!here()) return;
                queryClient.setQueryData(addingKey, plan);
                return stopped(ADDING_CHANGED);
            }
            into = await album();
            const uploading =
                plan !== undefined &&
                (await addToAlbum(
                    queryClient,
                    plan.nodes,
                    into,
                    gone.current,
                    stands,
                    setProgress,
                    room.begin(),
                ));
            if (files)
                await enqueueDropped(queryClient, into, filesFromInput(files.files), [], stands);
            if (!here()) return;
            cue('success');
            if (shown.current) {
                onOpenChange(false);
                onAdded?.();
            }
            // The uploads say the rest themselves.
            if (files) return;
            const show = () => {
                if (here())
                    void navigate({ to: '/app/photos', search: { of: 'family', album: into.id } });
            };
            if (!what && shown.current) return show();
            toast.add({
                type: 'success',
                title: uploading ? `Adding to ${into.name}` : `Added to ${into.name}`,
                actionProps: { children: 'Open', onClick: show },
            });
        } catch (error) {
            if (!here()) return;
            // Of those that were to go in this time, the photos that did, each with what stands behind it.
            const went = (nodes ?? []).filter((photo) => {
                const ids = whole([photo]).map(({ id }) => id);
                const its = plan?.nodes.filter(({ id }) => ids.includes(id)) ?? [];
                return its.length > 0 && its.every(({ id }) => gone.current.has(id));
            }).length;
            if (endedWait(error, { went, of: plan?.count ?? 0, done: 'added' })) {
                setProgress(null);
            } else {
                cue('error');
                stopped(driveError(error));
            }
            // What went in already is no part of the next try, nor is what was said of a photo that changed.
            void queryClient.invalidateQueries({ queryKey: addingKey.slice(0, 3) });
        }
    }

    const label = !picked ? 'Create' : files || what ? `Add ${wordOf(picked, what?.count)}` : 'Add';
    const changed = !pending && what?.changed && error !== ADDING_CHANGED;
    const said = [error, changed && ADDING_CHANGED].filter(Boolean).join(' ');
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
            {said && (
                <p role="alert" className="text-[13px] text-destructive wrap-anywhere">
                    {said}
                </p>
            )}
            <DialogFooter>
                <Button
                    type="button"
                    variant="outline"
                    disabled={pending && !room.making}
                    onClick={() =>
                        room.making ? room.cancel() : onBack ? onBack() : onOpenChange(false)
                    }
                >
                    {onBack && !room.making ? 'Back' : 'Cancel'}
                </Button>
                <Button
                    type="submit"
                    disabled={pending || !ready || failed || !read || what?.count === 0}
                >
                    <PendingLabel
                        pending={pending}
                        idle={label}
                        busy={
                            room.making
                                ? MAKING_ROOM
                                : picked
                                  ? progress
                                      ? `Adding… ${progress}`
                                      : 'Adding…'
                                  : 'Creating…'
                        }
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
function LeftOut({ there, twice, large, closed }: Adding) {
    const said = [
        there > 0 && `${there} ${there === 1 ? 'is' : 'are'} already there.`,
        twice > 0 && `${twice} ${twice === 1 ? 'was' : 'were'} picked twice.`,
        large > 0 && `${large} ${large === 1 ? 'is' : 'are'} too large to add here.`,
        closed > 0 && `${closed} can’t be opened here.`,
    ].filter(Boolean);
    if (!said.length) return null;
    return <p className="-mt-2 text-[13px] text-muted-foreground">{said.join(' ')}</p>;
}
