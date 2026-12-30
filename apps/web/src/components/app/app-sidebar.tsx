import type { StorageAllowance } from '@hushos/auth/api';
import { cn } from 'cn';
import { Brand } from '@/components/marks/brand';
import { Spinner } from '@/components/shared/motion';
import { PersonAvatar } from '@/components/shared/person-avatar';
import { driveClient, folderQueryOptions, formatDay, useCatalogueState } from '@/lib/drive/drive';
import { familyTierName } from '@/lib/billing/plans';
import { Progress, ProgressValue } from '@/components/ui/progress';
import {
    Sidebar,
    SidebarContent,
    SidebarFooter,
    SidebarGroup,
    SidebarGroupLabel,
    SidebarGroupContent,
    SidebarHeader,
    SidebarMenu,
    SidebarMenuButton,
    SidebarMenuItem,
    SidebarRail,
    useSidebar,
} from '@/components/ui/sidebar';
import {
    billingQueryOptions,
    catalogueQueryOptions,
    formatSpace,
    storageQueryOptions,
    useBillingEnabled,
    roomTaken,
} from '@/lib/billing/queries';
import { useIsAffiliate } from '@/lib/billing/own-affiliate';
import { lapsedPlan, livePlan, planStanding } from '@hushos/billing/protocol';
import { useQuery } from '@tanstack/react-query';
import { Link, useLocation, useRouter } from '@tanstack/react-router';
import {
    FlagIcon,
    FolderIcon,
    HouseIcon,
    ImageIcon,
    PercentIcon,
    Share2Icon,
    ShieldCheckIcon,
    TagIcon,
    Trash2Icon,
    ContactIcon,
    UsersIcon,
} from 'lucide-react';
import { useEffect } from 'react';
import {
    activeFamily,
    canManage,
    useWaitingOn,
    familiesQueryOptions,
    familyItemActive,
    useGroupsEnabled,
} from '@/lib/families/families-shell';
import { useYourFamily } from '@/lib/families/your-family';
import { usePhotosOffered } from '@/lib/photos/offered';
import { SearchButton } from '@/components/app/search-button';
import { UserMenu } from '@/components/app/user-menu';
import { Badge } from '@/components/ui/badge';

export type NavItem = {
    to:
        | '/app'
        | '/app/drive'
        | '/app/photos'
        | '/app/trash'
        | '/app/shared'
        | '/app/contacts'
        | '/app/affiliate'
        | '/app/tags'
        | '/app/settings'
        | '/app/settings/storage'
        | '/app/settings/security/recovery-phrase'
        | '/app/referrals'
        | '/app/admin'
        | '/app/admin/reports'
        | '/app/admin/affiliates';
    label: string;
    icon: typeof FolderIcon;
    active: (pathname: string) => boolean;
    billing?: boolean;
};
const under = (prefix: string) => (pathname: string) =>
    pathname === prefix || pathname.startsWith(`${prefix}/`);
/* Not in the sidebar: one click from Shared, and in the command palette. */
export const contacts: NavItem = {
    to: '/app/contacts',
    label: 'Contacts',
    icon: ContactIcon,
    active: under('/app/contacts'),
};
/*
 * The places, in the sidebar's order: one list, one size. The family (or Family, for someone in
 * none) goes in after My files (FAMILY_SLOT), where the sidebar draws it.
 */
const workspace: NavItem[] = [
    // Home is where the app opens; My files is the top folder and every folder page.
    {
        to: '/app',
        label: 'Home',
        icon: HouseIcon,
        // All recent files opens from Home, so Home stays marked there.
        active: (p) => p === '/app' || p === '/app/' || under('/app/recent')(p),
    },
    {
        to: '/app/drive',
        label: 'My files',
        icon: FolderIcon,
        active: (p) => p === '/app/drive' || under('/app/drive/f')(p),
    },
    {
        to: '/app/shared',
        label: 'Shared',
        icon: Share2Icon,
        // Contacts opens from Shared, so its place stays marked there.
        active: (p) => under('/app/shared')(p) || contacts.active(p),
    },
    { to: '/app/tags', label: 'Tags', icon: TagIcon, active: under('/app/tags') },
    { to: '/app/trash', label: 'Trash', icon: Trash2Icon, active: under('/app/trash') },
];
const FAMILY_SLOT = 2;
/* After My files, where the server offers it. */
const photos: NavItem = {
    to: '/app/photos',
    label: 'Photos',
    icon: ImageIcon,
    active: under('/app/photos'),
};
export function useWorkspacePlaces() {
    const offered = usePhotosOffered() === true;
    return {
        before: offered
            ? [...workspace.slice(0, FAMILY_SLOT), photos]
            : workspace.slice(0, FAMILY_SLOT),
        after: workspace.slice(FAMILY_SLOT),
    };
}
const operator: NavItem[] = [
    {
        to: '/app/admin',
        label: 'Management',
        icon: ShieldCheckIcon,
        active: (pathname) => pathname === '/app/admin',
    },
    {
        to: '/app/admin/reports',
        label: 'Reports',
        icon: FlagIcon,
        active: under('/app/admin/reports'),
    },
    {
        to: '/app/admin/affiliates',
        label: 'Affiliates',
        icon: PercentIcon,
        active: under('/app/admin/affiliates'),
        billing: true,
    },
];
const affiliate: NavItem = {
    to: '/app/affiliate',
    label: 'Affiliate',
    icon: PercentIcon,
    active: under('/app/affiliate'),
};
/*
 * The places under the line: an operator's, and an affiliate's own page. That one comes last, so
 * nothing moves when the server has said who is one, and never reads like the operators' Affiliates.
 */
export function usePlacesBelow(isOperator: boolean): NavItem[] {
    const billing = useBillingEnabled();
    const isAffiliate = useIsAffiliate();
    const theirs = isOperator ? operator.filter((entry) => !entry.billing || billing) : [];
    if (!isAffiliate) return theirs;
    return [...theirs, isOperator ? { ...affiliate, label: 'My affiliate page' } : affiliate];
}

/*
 * The catalogue build, while it runs: one plain line, no counts of what was pulled or
 * opened, which nobody can act on. Silent once ready.
 */
function CatalogueStatus() {
    const state = useCatalogueState();
    if (state.phase === 'idle' || state.phase === 'ready') return null;
    const line =
        state.phase === 'failed'
            ? 'Search couldn’t get ready. Reload to try again.'
            : 'Getting search ready';
    return (
        <output className="flex items-center gap-2 px-3 text-xs text-muted-foreground rail:hidden">
            {state.phase !== 'failed' && <Spinner className="size-3 shrink-0" />}
            <span className="truncate">{line}</span>
        </output>
    );
}

/*
 * The storage at the foot of the sidebar (docs/families-shared-pool.md 7.1): what is used, a bar,
 * and a second line only when there is something to know, all one link to Plan and storage. While
 * the person's files draw from their family's pool, it is the pool on every page (named after the
 * family for assistive tech and in the rail's tooltip; the family item above shows the name): My
 * files and the family folders spend the same storage. Otherwise it is their own space, labelled
 * My files when they are in a family (a family without a live plan, or a server that sells none),
 * so it never reads as the family's.
 */
function StorageMeter({ userId }: { userId: string }) {
    const { data: storage } = useQuery(storageQueryOptions);
    const family = useYourFamily(userId);
    if (storage?.pool) return <PoolMeter family={storage.pool.name} storage={storage} />;
    return <OwnMeter label={family ? 'My files' : null} />;
}

const usedOf = (storage: StorageAllowance) =>
    `${formatSpace(roomTaken(storage).toString())} of ${formatSpace(storage.quotaBytes)} used`;

/*
 * The family's pool, as the server counts it for a member (each part in whole GB): what is
 * stored, what is free, and when nothing is, that the family's storage is full. Uploads stop
 * for everyone then, in My files and the family folders alike; nothing is deleted.
 */
function PoolMeter({ family, storage }: { family: string; storage: StorageAllowance }) {
    const quota = Number(storage.quotaBytes);
    const used = quota > 0 ? Math.min(1, Math.max(0, Number(roomTaken(storage)) / quota)) : 1;
    const full = BigInt(storage.availableBytes) <= 0n;
    const usedLine = usedOf(storage);
    const line = full
        ? 'The family’s storage is full'
        : `${formatSpace(storage.availableBytes)} free`;
    return (
        <Meter
            kind="pool"
            used={used}
            nearlyFull={full || used >= 0.95}
            usedLine={usedLine}
            // The family item above names the family; the bar's name still says whose pool it is.
            bar={`Storage used, ${family}`}
            says={`${family}: ${usedLine}, ${line}`}
            line={line}
        />
    );
}

/* The person's own space; `label` names it where it could be read as something else's. */
function OwnMeter({ label }: { label: string | null }) {
    const { data: storage } = useQuery(storageQueryOptions);
    const billing = useBillingEnabled();
    const { data: catalogue } = useQuery({ ...catalogueQueryOptions, enabled: billing });
    const { data: summary } = useQuery({ ...billingQueryOptions, enabled: billing });
    const used = storage ? Number(roomTaken(storage)) / Number(storage.quotaBytes) : 0;
    // "Get more room" only while a plan with more room than the current one is on sale.
    const current = livePlan(summary?.subscription);
    const lapsed = lapsedPlan(summary?.subscription);
    const currentQuota = current ? BigInt(current.quotaBytes) : 0n;
    const canUpgrade = Boolean(
        catalogue?.plans.some((plan) => BigInt(plan.quotaBytes) > currentQuota),
    );
    const ending = current?.cancelAtPeriodEnd ? current : null;
    // Nearly full: the bar and the line turn red, and the line offers more room.
    const nearlyFull = used >= 0.95;
    const plan = ending
        ? `${ending.productName} ends ${formatDay(ending.currentPeriodEnd)}`
        : lapsed
          ? `${familyTierName({ name: lapsed.productName })}${planStanding(lapsed) === 'paused' ? ' is paused' : '’s payment failed'}`
          : null;
    const free = storage ? `${formatSpace(storage.availableBytes)} free` : null;
    const usedLine = storage ? `${label ? `${label}: ` : ''}${usedOf(storage)}` : null;
    return (
        <Meter
            kind="own"
            used={used}
            nearlyFull={nearlyFull && !ending}
            usedLine={usedLine ?? 'Opening your account…'}
            bar="Storage used"
            says={[usedLine ?? 'Storage', storage && (plan ?? free)].filter(Boolean).join(', ')}
            line={plan ?? (nearlyFull ? free : null)}
            next={ending ? 'Resume plan' : nearlyFull && canUpgrade ? 'Get more room' : null}
        />
    );
}

/*
 * The meter as it is drawn. Folded to the icon rail it is a short bar in the places' 40px square,
 * its words in the tooltip and the link's name (aria-label, never a second text node: the page
 * holds one storage reading, and only one of the two is shown at a time).
 */
function Meter({
    kind,
    used,
    nearlyFull,
    usedLine,
    bar,
    says,
    line,
    next,
}: {
    kind: 'own' | 'pool';
    used: number;
    nearlyFull: boolean;
    usedLine: string;
    /* The bar's own name. */
    bar: string;
    /* Everything it could say, for the folded one, which draws none of it. */
    says: string;
    line: string | null;
    /* What to do about it, on the page it opens. */
    next?: string | null;
}) {
    const page = useBillingEnabled() ? 'Plan and storage' : 'Storage';
    const name = `${page}: ${[says, next].filter(Boolean).join(', ')}`;
    return (
        <>
            <SidebarMenu className="hidden rail:flex">
                <SidebarMenuItem>
                    <SidebarMenuButton
                        render={<Link to="/app/settings/storage" />}
                        tooltip={says}
                        aria-label={name}
                        data-storage-rail
                        className={cn(item, collapsed)}
                    >
                        {/* A short bar, as the open meter draws it: still, so it never reads as loading. */}
                        <svg viewBox="0 0 20 20" aria-hidden="true">
                            <rect x="1" y="8" width="18" height="4" rx="2" className="fill-field" />
                            <rect
                                x="1"
                                y="8"
                                width={Math.max(
                                    used > 0 ? 4 : 0,
                                    18 * Math.min(1, Math.max(0, used)),
                                )}
                                height="4"
                                rx="2"
                                className={nearlyFull ? 'fill-destructive' : 'fill-primary'}
                            />
                        </svg>
                    </SidebarMenuButton>
                </SidebarMenuItem>
            </SidebarMenu>
            <Link
                to="/app/settings/storage"
                aria-label={name}
                data-storage-meter={kind}
                className="flex flex-col gap-2 rounded-md px-3 py-2 outline-none hover:bg-hover focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring rail:hidden"
            >
                <Progress
                    value={Math.round(used * 100)}
                    aria-label={bar}
                    className={cn(
                        'gap-2 **:data-[slot=progress-track]:h-1.5 **:data-[slot=progress-track]:rounded-full',
                        nearlyFull && '**:data-[slot=progress-indicator]:bg-destructive',
                    )}
                >
                    <ProgressValue className="ml-0 text-[13px] text-foreground tabular-nums">
                        {() => usedLine}
                    </ProgressValue>
                </Progress>
                {(line || next) && (
                    <span className="flex flex-wrap justify-between gap-x-3 gap-y-0.5 text-[13px] tabular-nums">
                        {line && (
                            <span
                                className={
                                    nearlyFull ? 'text-destructive' : 'text-muted-foreground'
                                }
                            >
                                {line}
                            </span>
                        )}
                        {next && <span className="font-semibold text-primary">{next}</span>}
                    </span>
                )}
            </Link>
        </>
    );
}

/*
 * Collapsed, every place is a 40px square (the expanded row's height) with its icon in the
 * middle, and the label leaves the layout instead of being clipped beside it. It stays the
 * link's name for a screen reader (sr-only, not hidden); the tooltip shows it on hover or focus.
 */
const collapsed = 'rail:size-10! rail:justify-center rail:p-0! rail:[&>span:last-child]:sr-only';
/* Every place is one size: a 40px row, 15px label, 18px icon. */
/* The active place is tinted, semibold and its icon heavier: never tint alone. */
const item =
    'h-10 gap-3 rounded-md px-3 text-[15px] font-normal text-foreground hover:bg-hover hover:text-foreground data-active:bg-accent data-active:font-semibold data-active:text-accent-foreground data-active:hover:bg-accent [&_svg]:size-[18px] [&_svg]:stroke-[1.9] data-active:[&_svg]:stroke-[2.3]';
const group = 'p-0';

function NavItems({ items, pathname }: { items: NavItem[]; pathname: string }) {
    // One answer for the tint and for aria-current: the router's own would mark every place whose
    // path the page's begins with (Home on every page, My files on a shared folder's).
    return items.map((entry) => (
        <SidebarMenuItem key={entry.to}>
            <SidebarMenuButton
                render={<Link to={entry.to} activeOptions={{ exact: true }} />}
                isActive={entry.active(pathname)}
                aria-current={entry.active(pathname) ? 'page' : undefined}
                tooltip={entry.label}
                className={cn(item, collapsed)}
            >
                <entry.icon aria-hidden="true" />
                <span>{entry.label}</span>
            </SidebarMenuButton>
        </SidebarMenuItem>
    ));
}

/* Collapsed, the avatar stays and the name goes; a count stays too, at the square's corner. */
const familyCollapsed =
    'rail:size-10! rail:justify-center rail:p-0! rail:[&>[data-family-name]]:sr-only';

/*
 * The family, one place after My files: its avatar and name, opening the family's folders
 * (/app/family/folders), and active there and on the family's own page (/app/family), which the
 * folders' Family settings and Account → Family lead to. A count shows while people wait to be
 * let in or members wait to be checked; it is still, never pulsing. This slot is where the
 * switcher goes when companies arrive.
 */
function FamilyItem({ userId, pathname }: { userId: string; pathname: string }) {
    const family = useYourFamily(userId);
    const waiting = useWaitingOn(
        userId,
        family?.id ?? '',
        family !== undefined && canManage(family.roles),
    );
    if (!family) return null;
    const name = waiting > 0 ? `${family.name}, ${waiting} waiting for you` : family.name;
    return (
        <SidebarMenuItem data-family-item data-family-id={family.id}>
            <SidebarMenuButton
                render={<Link to="/app/family/folders" />}
                isActive={familyItemActive(pathname)}
                tooltip={name}
                aria-label={waiting > 0 ? name : undefined}
                className={cn(item, familyCollapsed, 'relative')}
            >
                <PersonAvatar name={family.name} seed={family.id} size={20} className="-mx-px" />
                <span data-family-name className="truncate">
                    {family.name}
                </span>
                {waiting > 0 && (
                    <Badge
                        aria-hidden="true"
                        data-family-waiting={waiting}
                        className="ml-auto h-5 min-w-5 rounded-full bg-secondary px-1.5 text-secondary-foreground tabular-nums rail:absolute rail:top-0.5 rail:right-0.5 rail:ml-0 rail:h-4 rail:min-w-4 rail:px-1 rail:text-[10px]"
                    >
                        {waiting}
                    </Badge>
                )}
            </SidebarMenuButton>
        </SidebarMenuItem>
    );
}

/*
 * Family for someone in no family, or only waiting to join one, where families are served: it
 * opens Account → Family (/app/family), where they create one or finish joining. In a family,
 * the family's own item stands there instead (FamilyItem).
 */
function FamilyPlace({ userId, pathname }: { userId: string; pathname: string }) {
    const enabled = useGroupsEnabled();
    const families = useQuery({ ...familiesQueryOptions(userId), enabled });
    if (!enabled || families.isPending || activeFamily(families.data)) return null;
    return (
        <SidebarMenuItem data-family-place>
            <SidebarMenuButton
                render={<Link to="/app/family" />}
                isActive={under('/app/family')(pathname)}
                tooltip="Family"
                className={cn(item, collapsed)}
            >
                <UsersIcon aria-hidden="true" />
                <span>Family</span>
            </SidebarMenuButton>
        </SidebarMenuItem>
    );
}

/*
 * The page whose place is marked: a folder's page is My files', and Shared's while the folder is in
 * someone else's drive, told as its page tells it: by the workspace it is listed in, which is this
 * person's own or isn't (a family they left can still share with them). That comes from the page's
 * own listing, which this only reads, or from where this tab has seen the folder before (the Shared
 * page, the folder above it).
 */
const FOLDER_PAGE = '/app/drive/f/';
function usePlace(pathname: string) {
    const folderId = pathname.startsWith(FOLDER_PAGE) ? pathname.slice(FOLDER_PAGE.length) : '';
    const { data } = useQuery({
        ...folderQueryOptions(folderId),
        placeholderData: undefined,
        enabled: false,
    });
    const own = driveClient.drawnWorkspace;
    if (!folderId || !own) return pathname;
    const workspaceId = data?.folder.workspaceId ?? driveClient.workspaceFor(folderId);
    return workspaceId === own.workspaceId ? pathname : '/app/shared';
}

export function AppSidebar({
    user,
}: {
    user: { id: string; name: string; email: string; role?: 'member' | 'admin' };
}) {
    const pathname = usePlace(useLocation({ select: (location) => location.pathname }));
    const { state, isMobile, setOpenMobile } = useSidebar();
    const rail = state === 'collapsed' && !isMobile;
    const router = useRouter();
    const places = useWorkspacePlaces();
    const isOperator = user.role === 'admin';
    const below = usePlacesBelow(isOperator);
    useEffect(
        () => router.subscribe('onBeforeNavigate', () => setOpenMobile(false)),
        [router, setOpenMobile],
    );
    return (
        <Sidebar collapsible="icon" className="group-data-[side=left]:border-r-0">
            {/*
             * The brand's line: on a desk the page has no top bar, so search sits here, at the
             * right; collapsed it stacks under the logo as a 40px square. Below a desk the page's
             * compact top bar holds it (app/route.tsx), so it is not here. The account menu is the
             * sidebar's last row, under the storage meter, at every width.
             */}
            <SidebarHeader className="flex-row items-center gap-1 px-4 pt-4 pb-0 rail:flex-col rail:gap-2 rail:px-2">
                {/*
                 * The column's text edge is the places' icons, 28px in (DESIGN.md: align the text, not
                 * the box); their tinted rows hang 12px outside it. The logo's square starts on that
                 * edge, and its 6px gap puts the name on the labels' edge, 58px in.
                 */}
                <Brand
                    to="/app"
                    compact={state === 'collapsed'}
                    className="mr-auto h-9 rounded-md border-r-0 pr-1 pl-3 rail:mr-0 rail:size-10 rail:justify-center rail:px-0 rail:[&_[data-wordmark-name]]:sr-only [&>span]:gap-1.5"
                />
                <SearchButton
                    side={rail ? 'right' : 'bottom'}
                    className="max-lg:hidden rail:size-10"
                />
            </SidebarHeader>
            <SidebarContent className="gap-5 px-4 pt-5 rail:px-2">
                <SidebarGroup className={group}>
                    <SidebarGroupContent>
                        <SidebarMenu className="gap-0.5">
                            <NavItems items={places.before} pathname={pathname} />
                            <FamilyItem userId={user.id} pathname={pathname} />
                            <FamilyPlace userId={user.id} pathname={pathname} />
                            <NavItems items={places.after} pathname={pathname} />
                        </SidebarMenu>
                    </SidebarGroupContent>
                </SidebarGroup>
                {below.length > 0 && (
                    // The rule sets these apart; the name is for assistive tech only.
                    <SidebarGroup className="border-t border-rule p-0 pt-4">
                        {isOperator && (
                            <SidebarGroupLabel className="sr-only">Operator</SidebarGroupLabel>
                        )}
                        <SidebarGroupContent>
                            <SidebarMenu className="gap-0.5">
                                <NavItems items={below} pathname={pathname} />
                            </SidebarMenu>
                        </SidebarGroupContent>
                    </SidebarGroup>
                )}
            </SidebarContent>
            <SidebarFooter className="gap-4 px-4 pt-2 pb-4 rail:px-2">
                <CatalogueStatus />
                <StorageMeter userId={user.id} />
                {/* The same column as the places' rows: its tint on their edges, the avatar on their icons. */}
                <UserMenu
                    user={user}
                    side={rail ? 'right' : 'top'}
                    align={rail ? 'end' : 'start'}
                    folded={rail}
                />
            </SidebarFooter>
            <SidebarRail />
        </Sidebar>
    );
}
