import { cn } from 'cn';
import { LockIcon, LockOpenIcon } from 'lucide-react';
import { useId, useState } from 'react';
import { Checkbox } from '@/components/ui/checkbox';

/*
 * The Google Drive post's hands-on piece: two drives, one where the company holds a key and one
 * where only you do, and four people who try the door. It says so where encryption changes nothing:
 * a stolen password opens both, and two-step sign-in is what stops it. The left column is what
 * Google writes of a personal account (linked in the post) and is true of most drives; the right is
 * HushOS, forgotten passwords included (content/security.mdx, "Your recovery phrase gets you back
 * in"). Every answer is in the page before anyone picks.
 */

/* `says` where neither Opens nor Stays shut is fair. */
type Answer = { opens: boolean; says?: string; why: string };
type Visitor = { name: string; theirs: Answer; yours: Answer };

const visitors: Visitor[] = [
    {
        name: 'Someone with your password',
        theirs: { opens: true, why: 'As far as the drive can tell, it’s you.' },
        yours: {
            opens: true,
            why: 'As far as the drive can tell, it’s you. No lock helps with that.',
        },
    },
    {
        name: 'Someone who works there',
        theirs: {
            opens: true,
            says: 'Could open',
            why: 'What stops them is the company’s rules, not the lock. Good companies enforce theirs.',
        },
        yours: {
            opens: false,
            why: 'We have the locked file and no key. There’s no rule to break.',
        },
    },
    {
        name: 'A court order',
        theirs: {
            opens: true,
            why: 'A company that can open a file can be ordered to hand it over, opened.',
        },
        yours: {
            opens: false,
            why: 'We can hand over what we hold: the locked file, your email address, sizes and times.',
        },
    },
    {
        name: 'You, without your password',
        theirs: { opens: true, why: 'They check it’s really you, and let you back in.' },
        yours: {
            opens: true,
            why: 'With your recovery phrase, yes. Without it, we can’t let you in either.',
        },
    },
];

const stopped: Answer = {
    opens: false,
    why: 'The password is right, but the second step is on your phone, and your phone is with you.',
};

export function WhoHoldsTheKey() {
    const [picked, setPicked] = useState(1);
    const [twoStep, setTwoStep] = useState(false);
    const twoStepId = useId();
    return (
        <section
            aria-labelledby="who-holds-the-key-title"
            className="mt-6 grid gap-5 rounded-xl bg-muted/70 p-5 sm:p-6"
        >
            <p id="who-holds-the-key-title" className="text-lg font-bold">
                Who’s at the door?
            </p>
            <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
                {visitors.map(({ name }, index) => (
                    <button
                        key={name}
                        type="button"
                        aria-pressed={picked === index}
                        onClick={() => setPicked(index)}
                        className={cn(
                            'min-h-14 cursor-pointer rounded-md px-3 py-2 text-[15px] leading-snug text-balance outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring',
                            picked === index
                                ? 'bg-primary font-bold text-primary-foreground'
                                : 'bg-background text-foreground hover:bg-accent',
                        )}
                    >
                        {name}
                    </button>
                ))}
            </div>
            <label
                htmlFor={twoStepId}
                className="flex min-h-11 cursor-pointer items-center gap-2.5 text-[15px]"
            >
                <Checkbox
                    id={twoStepId}
                    checked={twoStep}
                    onCheckedChange={(value) => setTwoStep(value === true)}
                />
                Two-step sign-in is on
            </label>
            <div aria-live="polite" className="grid gap-3 sm:grid-cols-2">
                <Door
                    title="The company has a key"
                    who="Google Drive, and most others"
                    side="theirs"
                    picked={picked}
                    twoStep={twoStep}
                />
                <Door
                    title="Only you have the key"
                    who="HushOS"
                    side="yours"
                    picked={picked}
                    twoStep={twoStep}
                />
            </div>
        </section>
    );
}

function Door({
    title,
    who,
    side,
    picked,
    twoStep,
}: {
    title: string;
    who: string;
    side: 'theirs' | 'yours';
    picked: number;
    twoStep: boolean;
}) {
    return (
        <div className="min-h-[13rem] rounded-md bg-background p-5 sm:min-h-[15.5rem] lg:min-h-[13rem]">
            <p className="m-0 font-bold">{title}</p>
            <p className="m-0 text-sm text-muted-foreground">{who}</p>
            {visitors.map((visitor, index) => {
                const { opens, says, why } = index === 0 && twoStep ? stopped : visitor[side];
                const Icon = opens ? LockOpenIcon : LockIcon;
                return (
                    <div key={visitor.name} hidden={picked !== index}>
                        <p className="mt-4 mb-0 flex items-center gap-2 text-xl font-bold">
                            <Icon aria-hidden="true" className="size-5 shrink-0" />
                            <span className="sr-only">{visitor.name}: </span>
                            {says ?? (opens ? 'Opens' : 'Stays shut')}
                        </p>
                        <p className="mt-1 mb-0 text-[15px] leading-relaxed text-pretty">{why}</p>
                    </div>
                );
            })}
        </div>
    );
}
