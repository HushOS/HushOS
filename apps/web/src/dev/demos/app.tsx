import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useDialKit } from 'dialkit';
import { cn } from 'cn';
import { FolderOpenIcon, MoreHorizontalIcon, UploadIcon } from 'lucide-react';
import { useState, type ReactNode } from 'react';

import { AccessCell, type Access } from '@/components/shared/access-cell';
import { AccessMarker } from '@/components/drive/sharing/access';
import { FileMark } from '@/components/drive/file-mark';
import {
    EmptyState,
    RowMenuButton,
    RowName,
    SelectableMark,
    SkeletonRows,
} from '@/components/drive/file-list';
import { FamilyPlan, FamilyStorage } from '@/components/families/family-billing';
import { PageHeader } from '@/components/shared/page-header';
import { PersonAvatar } from '@/components/shared/person-avatar';
import { PortalLink } from '@/components/account/portal-link';
import { Segmented, Setting, SettingsGroup } from '@/components/account/settings';
import { StorageMeter } from '@/components/account/storage-card';
import { Button } from '@/components/ui/button';
import { Demo, Row, Sample, SheetFrame, States } from '@/dev/demo';
import { familyBillingQueryOptions, type FamilyBilling } from '@/lib/families/family-billing';
import { familyQueryOptions, type FamilyDetail } from '@/lib/families/families';

const GB = 1024 ** 3;

export function PageHeaderDemo() {
    const dial = useDialKit(
        'Page header',
        {
            paddingX: [32, 0, 48],
            paddingBottom: [24, 0, 48],
            titleSize: [28, 18, 40],
            actionGap: [8, 0, 24],
        },
        { id: 'page-header', defaultCollapsed: true },
    );
    const scope = '[data-tune="page-header"]';
    return (
        <Demo
            id="page-header"
            title="Page header"
            note="Title on the left at 20px rising to 28px, the page's few actions on the right, a line of context under it."
        >
            <style>{`@media (width >= 40rem) { ${scope} > div { padding-inline: ${dial.paddingX}px; padding-bottom: ${dial.paddingBottom}px; } ${scope} h1 { font-size: ${dial.titleSize}px; } }
${scope} h1 + div { gap: ${dial.actionGap}px; }`}</style>
            <SheetFrame className="pt-5">
                <div data-tune="page-header" data-measure="">
                    <PageHeader
                        title="Lisbon 2026"
                        description="You and Sam can open everything in this folder."
                    >
                        <Button variant="outline">Share</Button>
                        <Button>
                            <UploadIcon />
                            Upload
                        </Button>
                    </PageHeader>
                </div>
            </SheetFrame>
        </Demo>
    );
}

type Stub = {
    id: string;
    kind: 'file' | 'folder';
    name: string;
    changed: string;
    size: string;
    access?: Access;
};

const ROWS: Stub[] = [
    {
        id: 'lisbon',
        kind: 'folder',
        name: 'Lisbon 2026',
        changed: '12 Oct',
        size: '–',
        access: {
            people: [
                { id: 'sam', name: 'Sam' },
                { id: 'ana', name: 'Ana' },
            ],
            links: 1,
        },
    },
    { id: 'budget', kind: 'file', name: 'Budget.xlsx', changed: 'Yesterday', size: '48 KB' },
    {
        id: 'passport',
        kind: 'file',
        name: 'Passport scan with a long name that runs out of room.pdf',
        changed: '3 Sept',
        size: '2.1 MB',
        access: { people: [], links: 1 },
    },
    { id: 'notes', kind: 'file', name: 'Notes.md', changed: '1 Aug', size: '3 KB' },
];

/*
 * The file browser's rows (folder-view.tsx) with stub items: the same parts, columns and
 * classes, on the page sheet. One row selected, one hovered and one focused.
 */
export function FileRowsDemo() {
    const dial = useDialKit(
        'File row',
        {
            height: [56, 44, 72],
            paddingLeft: [32, 0, 48],
            markGap: [16, 4, 24],
            nameSize: [15, 13, 17],
        },
        { id: 'file-row', defaultCollapsed: true },
    );
    const [selected, setSelected] = useState<Set<string>>(new Set(['budget']));
    const toggle = (id: string) =>
        setSelected((current) => {
            const next = new Set(current);
            if (!next.delete(id)) next.add(id);
            return next;
        });
    const scope = '[data-tune="file-row"]';
    return (
        <Demo
            id="file-rows"
            title="File list rows"
            note="Rows of at least 56px with 36px marks and a rule between them; Shared with only where it differs. Budget is selected, the passport scan hovered and Notes focused."
        >
            <style>{`${scope} tbody tr { height: ${dial.height}px; }
@media (width >= 48rem) { ${scope} td:first-child > span > button:first-child { padding-left: ${dial.paddingLeft}px; padding-right: ${dial.markGap}px; } ${scope} td:first-child > span > span button { font-size: ${dial.nameSize}px; } }`}</style>
            <SheetFrame>
                <div data-tune="file-row" className="relative overflow-x-auto">
                    <table className="w-full min-w-[640px] table-fixed border-collapse text-left">
                        <thead>
                            <tr className="h-10 border-b border-rule text-[13px] text-muted-foreground">
                                <th className="pl-4 font-medium md:pl-8">Name</th>
                                <th className="w-44 font-medium">Shared with</th>
                                <th className="w-28 font-medium">Changed</th>
                                <th className="w-24 pr-2 text-right font-medium">Size</th>
                                <th className="w-16">
                                    <span className="sr-only">Actions</span>
                                </th>
                            </tr>
                        </thead>
                        <tbody>
                            {ROWS.map((row, index) => {
                                const isSelected = selected.has(row.id);
                                return (
                                    <tr
                                        key={row.id}
                                        aria-selected={isSelected}
                                        data-measure=""
                                        data-force={index === 2 ? 'hover' : undefined}
                                        className={cn(
                                            'group/row h-14 cursor-default border-b border-rule select-none last:border-0',
                                            isSelected ? 'bg-accent' : 'hover:bg-hover',
                                            index === 3 && 'ring-1 ring-ring ring-inset',
                                        )}
                                    >
                                        <td className="min-w-0 p-0">
                                            <RowName
                                                node={{
                                                    id: row.id,
                                                    workspaceId: 'demo',
                                                    name: row.name,
                                                    kind: 'file',
                                                    keyEpoch: 1,
                                                    metadataVersion: 1,
                                                    metadataEnvelope: '',
                                                    metadataSignature: null,
                                                    metadataSigner: null,
                                                    currentVersion: null,
                                                    integrity: null,
                                                }}
                                                onSelect={() => toggle(row.id)}
                                                thumbnail={
                                                    <SelectableMark
                                                        name={row.name}
                                                        checked={isSelected}
                                                        onToggle={() => toggle(row.id)}
                                                    >
                                                        <FileMark
                                                            kind={row.kind}
                                                            name={row.name}
                                                            size="list"
                                                        />
                                                    </SelectableMark>
                                                }
                                                name={row.name}
                                            />
                                        </td>
                                        <td className="min-w-0 pr-4">
                                            <AccessCell access={row.access} inherited={false} />
                                        </td>
                                        <td className="text-[13px] text-muted-foreground tabular-nums">
                                            {row.changed}
                                        </td>
                                        <td className="pr-2 text-right text-[13px] text-muted-foreground tabular-nums">
                                            {row.size}
                                        </td>
                                        <td className="pr-3 text-right sm:pr-5">
                                            <RowMenuButton aria-label={`More for ${row.name}`}>
                                                <MoreHorizontalIcon />
                                            </RowMenuButton>
                                        </td>
                                    </tr>
                                );
                            })}
                        </tbody>
                    </table>
                </div>
            </SheetFrame>
            <Row label="Loading">
                <SheetFrame className="w-full">
                    <SkeletonRows rows={2} />
                </SheetFrame>
            </Row>
            <Row label="Empty">
                <SheetFrame className="w-full">
                    <EmptyState
                        icon={FolderOpenIcon}
                        title="Nothing here yet"
                        body="Drop files anywhere on this page"
                    >
                        <Button>
                            <UploadIcon />
                            Upload files
                        </Button>
                        <Button variant="outline">New folder</Button>
                    </EmptyState>
                </SheetFrame>
            </Row>
        </Demo>
    );
}

export function PeopleDemo() {
    const people = [
        { id: 'sam', name: 'Sam Okafor' },
        { id: 'ana', name: 'Ana Ribeiro' },
        { id: 'jo', name: 'Jo Lindqvist' },
        { id: 'li', name: 'Li Wei' },
        { id: 'max', name: 'Max Berg' },
    ];
    return (
        <Demo
            id="people"
            title="Avatars and who can open"
            note="Four tones tell people apart; the blue link icon marks anyone with the link."
        >
            <Row label="Avatars">
                {[22, 24, 36, 48].map((size) => (
                    <Sample key={size} caption={`${size}px`}>
                        <span className="flex gap-2">
                            {people.slice(0, 4).map((person) => (
                                <PersonAvatar
                                    key={person.id}
                                    name={person.name}
                                    seed={person.id}
                                    size={size}
                                />
                            ))}
                        </span>
                    </Sample>
                ))}
            </Row>
            <Row label="Shared with, in a row">
                <Sample caption="Only you (says nothing)">
                    <AccessCell access={undefined} inherited={false} />
                </Sample>
                <Sample caption="Inherited">
                    <AccessCell access={undefined} inherited />
                </Sample>
                <Sample caption="People and a link">
                    <AccessCell
                        access={{ people: people.slice(0, 2), links: 1 }}
                        inherited={false}
                    />
                </Sample>
                <Sample caption="Detail">
                    <AccessCell
                        access={{ people: people.slice(0, 2), links: 1 }}
                        inherited={false}
                        detail
                    />
                </Sample>
            </Row>
            <Row label="Beside a folder's title">
                <AccessMarker access={{ people, links: 1 }} onOpen={() => {}} />
                <AccessMarker
                    access={{ people: people.slice(0, 1), links: 0 }}
                    via="Family"
                    onOpen={() => {}}
                />
            </Row>
        </Demo>
    );
}

export function SettingsDemo() {
    const [period, setPeriod] = useState<'month' | 'year'>('year');
    return (
        <Demo
            id="settings"
            title="Settings rows, storage and Card and invoices"
            note="A group with its title and its state beside it; rows with the label left and the actions right, one column down the page. What just happened is a toast, not a line under the row. Card and invoices (PortalLink) opens Polar's portal, so it is a link: muted words beside the blue icon."
        >
            <SheetFrame className="px-5 py-6 sm:px-8">
                <div className="max-w-2xl">
                    <SettingsGroup title="Plan and storage" description="Family Plus, paid yearly.">
                        <Setting label="Storage">
                            <span className="flex flex-col gap-1.5">
                                1.5 GB of 2 GB used
                                <StorageMeter
                                    used={1.5 * GB}
                                    quota={2 * GB}
                                    parts={{ files: 1.1 * GB, versions: 0.3 * GB, trash: 0.1 * GB }}
                                    className="h-1.5 max-w-64"
                                />
                            </span>
                        </Setting>
                        <Setting
                            label="Billing"
                            action={
                                <Segmented
                                    label="Billing period"
                                    options={[
                                        { value: 'month', label: 'Monthly' },
                                        { value: 'year', label: 'Yearly' },
                                    ]}
                                    value={period}
                                    onChange={setPeriod}
                                />
                            }
                        >
                            Two months free yearly
                        </Setting>
                        <Setting
                            label="Payment"
                            action={<PortalLink busy={false} onOpen={() => {}} />}
                        >
                            Visa ending 4242
                        </Setting>
                    </SettingsGroup>
                </div>
            </SheetFrame>
            <States states={['rest', 'hover', 'focus', 'disabled', 'busy']}>
                {({ state, disabled }) => (
                    <PortalLink busy={state === 'busy'} disabled={disabled} onOpen={() => {}} />
                )}
            </States>
        </Demo>
    );
}

/*
 * The family page's plan and storage as a member without billing sees them: the real
 * FamilyPlan and FamilyStorage, reading stub summaries from a query client of their own
 * whose queries never run (`enabled: false`), so nothing is fetched. Laid out as the family
 * page lays them (family-page.tsx): on the sheet, in its gutters and its 36px rhythm.
 */
const USER = 'playground-user';
const GROUP = 'playground-family';
const FAMILY = 'The Lindqvists';

function StubFamily({
    summary,
    names,
    children,
}: {
    summary: FamilyBilling;
    /* Members' names by user id, for the rows that name them (Storage's per person). */
    names?: Record<string, string>;
    children: ReactNode;
}) {
    const [client] = useState(() => {
        const stub = new QueryClient({
            defaultOptions: { queries: { enabled: false, retry: false } },
        });
        stub.setQueryData(familyBillingQueryOptions(USER, GROUP).queryKey, summary);
        if (names)
            stub.setQueryData(familyQueryOptions(USER, GROUP).queryKey, {
                members: Object.entries(names).map(([userId, name]) => ({ userId, name })),
            } as unknown as FamilyDetail);
        return stub;
    });
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

/* The family page's body: the sheet, its gutters and rhythm (family-page.tsx). */
function FamilyBody({ children }: { children: ReactNode }) {
    return (
        <SheetFrame className="py-6" data-measure="">
            <div className="flex max-w-3xl flex-col gap-9 px-5 sm:px-8">{children}</div>
        </SheetFrame>
    );
}

const plan = { productName: 'Family Plus', youPay: false } as const;

export function FamilyGlanceDemo() {
    const none = { usedBytes: '0', quotaBytes: '0' };
    const props = {
        userId: USER,
        groupId: GROUP,
        family: FAMILY,
        roles: [],
        onCheckoutSeen: () => {},
    };
    return (
        <Demo
            id="family-glance"
            title="Family plan glance"
            note="What a member without billing is shown: the plan beside the storage it gives, or why there is none."
        >
            <Row label="With a shared pool: the plan is a row of Storage">
                <StubFamily
                    summary={{
                        enabled: true,
                        view: 'member',
                        hasPlan: true,
                        planName: 'Family Plus',
                        storage: { usedBytes: String(120 * GB), quotaBytes: String(1024 * GB) },
                        usage: {
                            ownBytes: String(18 * GB),
                            foldersBytes: String(41 * GB),
                            members: null,
                        },
                    }}
                >
                    <div className="w-full">
                        <FamilyBody>
                            <FamilyPlan place="bottom" {...props} />
                            <FamilyStorage userId={USER} groupId={GROUP} />
                        </FamilyBody>
                    </div>
                </StubFamily>
            </Row>
            <Row label="A plan with no pool to show: Plan on its own">
                <StubFamily
                    summary={{
                        enabled: true,
                        view: 'member',
                        hasPlan: true,
                        planName: 'Family Plus',
                        storage: { usedBytes: String(120 * GB), quotaBytes: String(1024 * GB) },
                    }}
                >
                    <div className="w-full">
                        <FamilyBody>
                            <FamilyPlan place="bottom" {...props} />
                        </FamilyBody>
                    </div>
                </StubFamily>
            </Row>
            <Row label="No plan, paused, payment failed">
                <div className="w-full">
                    <FamilyBody>
                        <StubFamily
                            summary={{
                                enabled: true,
                                view: 'member',
                                hasPlan: false,
                                planName: null,
                                storage: null,
                            }}
                        >
                            <FamilyPlan place="top" {...props} />
                        </StubFamily>
                        <StubFamily
                            summary={{
                                enabled: true,
                                view: 'member',
                                hasPlan: false,
                                planName: null,
                                storage: none,
                                lapsedPlan: { ...plan, standing: 'paused' },
                            }}
                        >
                            <FamilyPlan place="top" {...props} />
                        </StubFamily>
                        <StubFamily
                            summary={{
                                enabled: true,
                                view: 'member',
                                hasPlan: false,
                                planName: null,
                                storage: none,
                                lapsedPlan: { ...plan, standing: 'payment-failed' },
                            }}
                        >
                            <FamilyPlan place="top" {...props} />
                        </StubFamily>
                    </FamilyBody>
                </div>
            </Row>
        </Demo>
    );
}

/* A tier as the catalogue lists it: $10, $20 or $30 a month with four places, $1.50 each after. */
const tier = (key: 'plus' | 'pro' | 'max', label: string, gib: number, base: number) => ({
    id: `${key}-month`,
    name: `Family ${label} (monthly)`,
    description: null,
    interval: 'month' as const,
    tier: key,
    recommended: key === 'pro',
    prices: { usd: { base, perMember: 150 } },
    includedMembers: 4,
    maxMembers: 20,
    quotaBytes: String(gib * GB),
});

/*
 * The payer's Billing section on a live plan, with its real dialogs. They call the real API,
 * which refuses the playground's family; the screenshots of their refusals answer those calls
 * in the browser (Playwright's page.route), so nothing reaches Polar.
 */
export function FamilyBillingDemo() {
    const day = 24 * 60 * 60 * 1000;
    // Read once: the period is dated from the first render, as the server dates it from now.
    const [now] = useState(() => Date.now());
    return (
        <Demo
            id="family-billing"
            title="Family plan billing"
            note="What the payer is shown on a live plan: Change plan, Add places and the rest, opening the real dialogs, then Storage as a manager reads it."
        >
            <Row label="Family Pro, eight places, the payer">
                <StubFamily
                    summary={{
                        enabled: true,
                        view: 'manage',
                        plans: [
                            tier('plus', 'Plus', 800, 1000),
                            tier('pro', 'Pro', 2048, 2000),
                            tier('max', 'Max', 4096, 3000),
                        ],
                        payer: { userId: USER, you: true },
                        subscription: {
                            id: 'playground-subscription',
                            productId: 'pro-month',
                            productName: 'Family Pro (monthly)',
                            status: 'active',
                            recurringInterval: 'month',
                            amount: 2600,
                            currency: 'usd',
                            units: 8,
                            paidUnits: 8,
                            pendingUnits: null,
                            pendingProductId: null,
                            paidProductId: 'pro-month',
                            includedMembers: 4,
                            quotaBytes: String(2048 * GB),
                            currentPeriodStart: new Date(now - 11 * day).toISOString(),
                            currentPeriodEnd: new Date(now + 20 * day).toISOString(),
                            cancelAtPeriodEnd: false,
                        },
                        lastPlan: null,
                        storage: { usedBytes: String(300 * GB), quotaBytes: String(2048 * GB) },
                        usage: {
                            ownBytes: '0',
                            foldersBytes: String(300 * GB),
                            members: [
                                { userId: USER, ownBytesRounded: String(42 * GB) },
                                { userId: 'playground-sam', ownBytesRounded: String(18 * GB) },
                                { userId: 'playground-ana', ownBytesRounded: '0' },
                            ],
                        },
                        seats: { used: 6, limit: 8 },
                        nextPlace: { amount: 96, currency: 'usd' },
                    }}
                    names={{ 'playground-sam': 'Sam Ortega', 'playground-ana': 'Ana Lindqvist' }}
                >
                    <div className="w-full">
                        <FamilyBody>
                            <FamilyPlan
                                place="bottom"
                                userId={USER}
                                groupId={GROUP}
                                family={FAMILY}
                                roles={['organizer', 'billing']}
                                onCheckoutSeen={() => {}}
                            />
                            <FamilyStorage userId={USER} groupId={GROUP} />
                        </FamilyBody>
                    </div>
                </StubFamily>
            </Row>
        </Demo>
    );
}
