import { Accordion as AccordionPrimitive } from '@base-ui/react/accordion';
import { cn } from 'cn';
import { ChevronDownIcon } from 'lucide-react';
import { useId, useState, type ComponentProps, type ReactNode } from 'react';
import { Input } from '@/components/ui/input';
import { SECRET_FIELD } from '@/components/auth/password-input';
import { segmentOn, segmentTrack } from '@/components/ui/segment';

/*
 * The pieces Settings and Family are built from: the page across the pane, a group with
 * its title and no rule beneath, rows with the label left and the actions right, a
 * segmented choice, and a labelled field for the dialogs that ask for a password.
 */

/*
 * A settings page: its header and its content across the whole pane, inside the page's
 * usual padding, as Files and the other lists are. The rows stretch with it: the label
 * column, the value, and the actions at the pane's right padding edge, so every row's
 * actions still end on one line. Only running text is held to a readable measure (a
 * group's description, a page's), never the page.
 */
export function SettingsPage({ className, children, ...props }: ComponentProps<'div'>) {
    return (
        <div className={cn('flex w-full flex-col', className)} {...props}>
            {children}
        </div>
    );
}

/*
 * A group of rows under its title. `status` says the group's state once, beside the
 * title (On, Off); `action` is the group's own, at the end of that line. A group says
 * what it is in its title and has no sentence beneath: `description` is for the pages
 * that explain a choice (a plan, a family), not for the rest of Settings.
 *
 * `outlined`, for Settings: the rows sit in one card with a hairline between them, so the eye
 * follows a label to its button across a wide pane. A group whose section already says what
 * it is (a name and an email under Profile) has no title.
 */
export function SettingsGroup({
    title,
    status,
    description,
    action,
    outlined = false,
    children,
}: {
    title?: string;
    status?: ReactNode;
    description?: string;
    action?: ReactNode;
    outlined?: boolean;
    children?: ReactNode;
}) {
    const id = useId();
    const rows = outlined ? (
        <div
            className={cn(
                'flex flex-col rounded-xl border border-rule',
                // Whatever the group holds, a row, a list of rows or a line of words, keeps one gutter.
                '**:data-setting:px-4 [&>:is(p,[aria-busy])]:px-4',
                '[&>*+*]:border-t [&>*+*]:border-rule [&>ul>li+li]:border-t [&>ul>li+li]:border-rule',
                title !== undefined && 'mt-2',
            )}
        >
            {children}
        </div>
    ) : (
        children
    );
    if (title === undefined) return rows;
    return (
        <section aria-labelledby={id} className="flex flex-col">
            <div className="hang-end flex items-end justify-between gap-4 pb-1">
                <div className="flex min-w-0 flex-col gap-0.5">
                    <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
                        <h2 id={id} className="text-lg font-bold tracking-[-0.01em]">
                            {title}
                        </h2>
                        {status && (
                            // Read with its title: "Two-step sign-in: On", not a bare "On".
                            <span className="contents">
                                <span className="sr-only">{title}: </span>
                                {status}
                            </span>
                        )}
                    </div>
                    {description && (
                        <p className="max-w-[43.1em] text-sm text-muted-foreground">
                            {description}
                        </p>
                    )}
                </div>
                {action}
            </div>
            {rows}
        </section>
    );
}

/*
 * A group folded away under its title (Advanced, a family's technical details): the whole
 * heading row is the button, with a chevron at the action column's edge that turns when
 * it opens. Closed until pressed, and nothing remembers it. The title starts where the
 * other titles do and the chevron ends where the actions do. Open, the row looks as it
 * did closed: no fill. Under the pointer its words and chevron take the accent, and the
 * ring is for the keyboard only.
 */
export function SettingsDisclosure({
    title,
    children,
    data,
}: {
    title: string;
    children: ReactNode;
    /* `data-*` attributes for the group, which tests and verification find it by. */
    data?: Record<`data-${string}`, string | boolean>;
}) {
    return (
        <AccordionPrimitive.Root className="flex flex-col">
            {/* The panel is the region, named by its trigger (Base UI): no section of our own around it. */}
            <AccordionPrimitive.Item value="open" className="flex flex-col" {...data}>
                {/* oxlint-disable-next-line jsx-a11y/heading-has-content -- the trigger below is its content */}
                <AccordionPrimitive.Header render={<h2 />} className="flex">
                    <AccordionPrimitive.Trigger className="group/disclosure flex min-h-11 flex-1 cursor-pointer items-center justify-between gap-4 rounded-md text-left text-lg font-bold tracking-[-0.01em] outline-none hover:text-primary focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-solid focus-visible:outline-ring">
                        {title}
                        <ChevronDownIcon
                            aria-hidden="true"
                            className="size-4 shrink-0 text-muted-foreground transition-transform group-hover/disclosure:text-primary group-aria-expanded/disclosure:rotate-180 motion-reduce:transition-none"
                        />
                    </AccordionPrimitive.Trigger>
                </AccordionPrimitive.Header>
                {/* Kept mounted while folded: a row in it may be mid-work (a family folder's keys being replaced), and unmounting would drop what it is doing. */}
                <AccordionPrimitive.Panel keepMounted className="flex flex-col">
                    {children}
                </AccordionPrimitive.Panel>
            </AccordionPrimitive.Item>
        </AccordionPrimitive.Root>
    );
}

/*
 * One row: label, what it is now, and its actions. Rows, and groups, are told apart by
 * their spacing, not by rules. The label column fits the longest fixed label ("Member
 * list version") on one line; a long name wraps. A page whose labels are longer sets
 * `--setting-label` around its rows.
 *
 * The actions are one column down the whole page: every row's end at the same right
 * edge, centred on the row, each a 36px button (44px for a finger) with the same gap.
 * Use `outline` for an action and `destructive-outline` for one that removes, so a row
 * of them has one shape and one baseline. (A quiet button that ends a row still hangs its
 * padding, `hang-end`, for the pages that have one: its words end on the same edge.) A row without a label (a key under its kind,
 * a device) keeps the columns: its text starts where the values do.
 *
 * What fits is the row's own to say, not the window's: a narrow pane beside an open sidebar is as
 * tight as a phone. There the label has a line of its own and the actions stay at the right edge:
 * beside the value while they fit, on a line beneath it when they don't. The value keeps
 * 144px beside them, so one action sits beside it and two go beneath: a name is never
 * squeezed until it breaks inside a word. A row with no value (a switch) keeps its label
 * and its action on one line.
 *
 * Every row is 60px tall, or 68px for a finger: a button with 12px above and below. One without
 * a button (an email, a switch) is no shorter, and a label on two lines still fits; only two
 * lines of value make a taller row. Label, value and action share its centre line.
 */
export function Setting({
    label,
    children,
    action,
    below,
    top = false,
    data,
}: {
    label?: ReactNode;
    children?: ReactNode;
    action?: ReactNode;
    below?: ReactNode;
    /* A value many lines tall (a list): the label sits beside its first line, not its middle. */
    top?: boolean;
    /* `data-*` attributes for the row, which tests and verification find it by. */
    data?: Record<`data-${string}`, string | boolean>;
}) {
    const bare = children === undefined || children === null || children === false;
    return (
        <div {...data} data-setting className="@container/row flex flex-col gap-2 py-2.5">
            <div
                className={cn(
                    'flex flex-wrap gap-x-4 gap-y-1.5 @[22rem]/row:gap-x-6',
                    top ? 'items-start' : 'min-h-10 items-center pointer-coarse:min-h-12',
                )}
            >
                {label !== undefined && (
                    <span
                        className={cn(
                            'text-sm font-semibold wrap-break-word',
                            bare
                                ? 'min-w-0 flex-1'
                                : 'w-full @[22rem]/row:w-(--setting-label,8.5rem) @[22rem]/row:shrink-0',
                        )}
                    >
                        {label}
                    </span>
                )}
                {!bare && (
                    <div
                        className={cn(
                            'min-w-0 max-w-full flex-1 basis-36 text-[15px] @[22rem]/row:min-w-min @[22rem]/row:basis-20',
                            // Without a label its words still start where the other values do.
                            label === undefined &&
                                '@[22rem]/row:ml-[calc(var(--setting-label,8.5rem)+1.5rem)]',
                            // A box of its own: in the line of text it would sit on its baseline, lower.
                            '[&>.font-mono]:block',
                            // Under its label it is a line of its own, as tall as one with a button.
                            !top &&
                                '@max-[22rem]/row:min-h-9 @max-[22rem]/row:content-center @max-[22rem]/row:pointer-coarse:min-h-11',
                        )}
                    >
                        {children}
                    </div>
                )}
                <div
                    data-setting-actions
                    className="hang-end ms-auto flex flex-wrap items-center justify-end gap-2 empty:hidden"
                >
                    {action}
                </div>
            </div>
            {below && (
                <div className="@[22rem]/row:pl-[calc(var(--setting-label,8.5rem)+1.5rem)]">
                    {below}
                </div>
            )}
        </div>
    );
}

/* As tall as a button with its track, 36px or 44px for a finger. */
export function Segmented<T extends string>({
    label,
    options,
    value,
    onChange,
    disabled,
}: {
    label: string;
    options: readonly { value: T; label: string }[];
    value: T;
    onChange: (value: T) => void;
    disabled?: boolean;
}) {
    return (
        <fieldset
            className={cn(
                'm-0 flex w-fit max-w-full min-w-0 flex-wrap gap-1 rounded-md border-0 p-1',
                segmentTrack,
            )}
        >
            <legend className="sr-only">{label}</legend>
            {options.map((option) => (
                <button
                    key={option.value}
                    type="button"
                    aria-pressed={value === option.value}
                    disabled={disabled}
                    onClick={() => onChange(option.value)}
                    className={cn(
                        'h-7 cursor-pointer rounded-sm px-2.5 text-sm font-semibold sm:px-3.5 pointer-coarse:h-9 whitespace-nowrap outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring disabled:cursor-default',
                        value === option.value
                            ? segmentOn
                            : 'text-muted-foreground hover:text-foreground',
                    )}
                >
                    {option.label}
                </button>
            ))}
        </fieldset>
    );
}

/* A labelled field for a dialog: the label above, a hint or the error below, and Show for passwords. */
export function DialogField({
    label,
    hint,
    error,
    type,
    className,
    ...props
}: Omit<ComponentProps<typeof Input>, 'id'> & {
    label: string;
    hint?: ReactNode;
    error?: string;
}) {
    const id = useId();
    const [shown, setShown] = useState(false);
    const secret = type === 'password';
    const describedBy = [error && `${id}-error`, hint && `${id}-hint`].filter(Boolean).join(' ');
    return (
        <div className="flex flex-col gap-1.5">
            <label htmlFor={id} className="text-[13px] font-semibold">
                {label}
            </label>
            <div className="relative">
                <Input
                    id={id}
                    type={secret && shown ? 'text' : type}
                    aria-invalid={Boolean(error)}
                    aria-describedby={describedBy || undefined}
                    className={cn('text-[15px]', secret && 'pr-16', className)}
                    {...props}
                    // Shown as text, a password would go to the browser's cloud spellcheck.
                    {...(secret ? SECRET_FIELD : {})}
                />
                {secret && (
                    <button
                        type="button"
                        onClick={() => setShown((value) => !value)}
                        aria-label={shown ? 'Hide password' : 'Show password'}
                        aria-pressed={shown}
                        className="absolute inset-y-1 right-1 cursor-pointer rounded-sm px-2.5 text-[13px] font-semibold text-primary hover:bg-hover"
                    >
                        {shown ? 'Hide' : 'Show'}
                    </button>
                )}
            </div>
            {error ? (
                <p id={`${id}-error`} role="alert" className="text-[13px] text-destructive">
                    {error}
                </p>
            ) : (
                hint && (
                    <p id={`${id}-hint`} className="text-[13px] text-muted-foreground">
                        {hint}
                    </p>
                )
            )}
        </div>
    );
}
