import {
    Body,
    Button,
    Column,
    Container,
    Head,
    Heading,
    Html,
    Img,
    Preview,
    Row,
    Section,
    Text,
} from 'react-email';

/*
 * A family's stand-in taking over (docs/groups-design.md 3.7, "Who is told"). To whoever manages the
 * family: that the stand-in asked (`asked`), that they soon can (`soon`), that they did (`done`). To the
 * stand-in, whose phone somebody else may have: that they asked (`asked-self`), soon can (`soon-self`), can now (`ready`) and did
 * (`done-self`). The names are the ones people typed, made harmless by the server (takeover.ts); the time
 * is written by it, in UTC, since a day alone could be over already where the reader is.
 *
 * The button opens HushOS, and that is what stops a take-over. Nothing in the mail does: whoever reads the
 * mailbox isn't the manager. Same sheet as the other family mails.
 */
/* Hidden everywhere, Outlook included; a variable, since React's types lack mso-hide. */
const hidden = { display: 'none', msoHide: 'all' };
const sans = 'Geist, -apple-system, "Segoe UI", Roboto, Arial, sans-serif';
const label = {
    margin: 0,
    fontSize: '13px',
    lineHeight: '20px',
    fontWeight: 600,
    color: '#5a6380',
};

export type FamilyTakeoverKind =
    | 'asked'
    | 'soon'
    | 'done'
    | 'asked-self'
    | 'soon-self'
    | 'ready'
    | 'done-self';

export default function FamilyTakeover({
    kind = 'asked',
    groupName = 'The Lovelaces',
    standInName = 'Sam',
    standInEmail = 'sam@example.com',
    day = '27 January 2027',
    when = '27 January 2027, 10:14 UTC',
    appUrl = 'https://hushos.com/app/family',
    logoUrl = '/static/hushos-logo-square.png',
    marker = 'preview',
}: {
    kind?: FamilyTakeoverKind;
    /** The family's name, as its organiser typed it. */
    groupName?: string;
    /** The stand-in, as they named themselves, and their address. */
    standInName?: string;
    standInEmail?: string;
    /** From when they can take over: the day, and the day with the time, in UTC. */
    day?: string;
    when?: string;
    /** Where the button goes: the family page. */
    appUrl?: string;
    /** The logo: the brand square as one image, the same in both colour schemes. */
    logoUrl?: string;
    /** Different in every message; see the end of the body. */
    marker?: string;
}) {
    const family = ['Family', `“${groupName}”`];
    const standIn = [
        ['Stand-in', standInName],
        ['Address', standInEmail],
    ];
    const from = ['Can take over from', when];
    const toManagers = 'You get this because you manage this family. It can’t be turned off.';
    const toStandIn =
        'You get this because you are this family’s stand-in. It can’t be turned off.';
    const running = `${standInName} asked to take over “${groupName}” as its stand-in. Open HushOS to stop this. Otherwise ${standInName} can also manage the family from ${when}.`;
    const waiting = `You can take over “${groupName}” from ${when} if nobody who manages it opens HushOS before then. If this wasn’t you, take it back in HushOS and change your password.`;
    const copy = {
        asked: {
            heading: `${standInName} asked to take over your family.`,
            body: running,
            facts: [family, ...standIn, from],
            footer: toManagers,
        },
        soon: {
            heading: `${standInName} can take over your family from ${day}.`,
            body: running,
            facts: [family, ...standIn, from],
            footer: toManagers,
        },
        done: {
            heading: `${standInName} now manages your family.`,
            body: `${standInName} took over “${groupName}” as its stand-in. You still manage it, and can change ${standInName}’s role in HushOS.`,
            facts: [family, ...standIn],
            footer: toManagers,
        },
        'asked-self': {
            heading: 'You asked to take over your family.',
            body: waiting,
            facts: [family, from],
            footer: toStandIn,
        },
        'soon-self': {
            heading: `You can take over your family from ${day}.`,
            body: waiting,
            facts: [family, from],
            footer: toStandIn,
        },
        ready: {
            heading: 'You can take over your family now.',
            body: `Nobody stopped it. Open HushOS to take over “${groupName}”. If this wasn’t you, take it back and change your password.`,
            facts: [family],
            footer: toStandIn,
        },
        'done-self': {
            heading: 'You now manage your family.',
            body: `You took over “${groupName}” as its stand-in. If this wasn’t you, change your password.`,
            facts: [family],
            footer: toManagers,
        },
    }[kind];
    const facts = copy.facts as [string, string][];
    return (
        <Html lang="en">
            <Head>
                <meta name="color-scheme" content="light dark" />
                <meta name="supported-color-schemes" content="light dark" />
                {/* React Email moves the body's inline styles onto a cell inside it; the class stays on the body. */}
                <style>{`
                    :root { color-scheme: light dark; supported-color-schemes: light dark; }
                    html { background-color: #f3f4f8; }
                    @media (prefers-color-scheme: dark) {
                        html { background-color: #0f1013 !important; }
                        .email-body { background-color: #0f1013 !important; color: #ecedf1 !important; }
                        .email-body > table > tbody > tr > td { background-color: #0f1013 !important; color: #ecedf1 !important; }
                        .email-card { background-color: #17181c !important; border-color: #2a2c33 !important; }
                        .email-cell { border-color: #2a2c33 !important; }
                        .email-heading, .email-value { color: #ecedf1 !important; }
                        .email-muted { color: #9a9ea9 !important; }
                        .email-link { color: #aab8f4 !important; }
                        .email-button { background-color: #aab8f4 !important; color: #121833 !important; }
                    }
                    [data-ogsc] .email-body { background-color: #0f1013 !important; color: #ecedf1 !important; }
                    [data-ogsc] .email-body > table > tbody > tr > td { background-color: #0f1013 !important; color: #ecedf1 !important; }
                    [data-ogsc] .email-card { background-color: #17181c !important; border-color: #2a2c33 !important; }
                    [data-ogsc] .email-cell { border-color: #2a2c33 !important; }
                    [data-ogsc] .email-heading, [data-ogsc] .email-value { color: #ecedf1 !important; }
                    [data-ogsc] .email-muted { color: #9a9ea9 !important; }
                    [data-ogsc] .email-link { color: #aab8f4 !important; }
                    [data-ogsc] .email-button { background-color: #aab8f4 !important; color: #121833 !important; }
                    @media (max-width: 480px) {
                        .email-body > table > tbody > tr > td { padding: 16px 8px !important; }
                        .email-pad { padding: 20px 18px !important; }
                    }
                `}</style>
            </Head>
            <Preview>{copy.body}</Preview>
            <Body
                className="email-body"
                style={{
                    backgroundColor: '#f3f4f8',
                    margin: 0,
                    padding: '40px 16px',
                    fontFamily: sans,
                    color: '#17203a',
                }}
            >
                <Container
                    className="email-card"
                    style={{
                        maxWidth: '560px',
                        margin: '0 auto',
                        backgroundColor: '#ffffff',
                        border: '1px solid #e2e5ee',
                        borderRadius: '16px',
                    }}
                >
                    <Section
                        className="email-pad email-cell"
                        style={{ padding: '18px 28px', borderBottom: '1px solid #e2e5ee' }}
                    >
                        <Row>
                            <Column style={{ width: '34px', verticalAlign: 'middle' }}>
                                {/*
                                 * The black square and its mark are one image: Gmail on iOS repaints
                                 * CSS colours in the dark but never images, so a square drawn in CSS
                                 * behind the mark turned white under it.
                                 */}
                                <Img
                                    src={logoUrl}
                                    alt=""
                                    width="26"
                                    height="26"
                                    style={{ display: 'block' }}
                                />
                            </Column>
                            <Column style={{ verticalAlign: 'middle' }}>
                                <Text
                                    className="email-heading"
                                    style={{
                                        margin: 0,
                                        fontSize: '16px',
                                        lineHeight: '26px',
                                        fontWeight: 700,
                                        color: '#17203a',
                                    }}
                                >
                                    HushOS
                                </Text>
                            </Column>
                            <Column style={{ verticalAlign: 'middle', textAlign: 'right' }}>
                                <Text className="email-muted" style={label}>
                                    Family
                                </Text>
                            </Column>
                        </Row>
                    </Section>
                    <Section className="email-pad" style={{ padding: '28px 28px 24px' }}>
                        <Heading
                            className="email-heading"
                            style={{
                                margin: '0 0 12px',
                                fontSize: '26px',
                                lineHeight: '32px',
                                fontWeight: 800,
                                letterSpacing: '-0.6px',
                                color: '#17203a',
                            }}
                        >
                            {copy.heading}
                        </Heading>
                        <Text
                            className="email-muted"
                            style={{
                                fontSize: '15px',
                                lineHeight: '24px',
                                margin: 0,
                                color: '#5a6380',
                            }}
                        >
                            {copy.body}
                        </Text>
                    </Section>
                    <Section className="email-pad" style={{ padding: '0 28px 24px' }}>
                        <Button
                            className="email-button"
                            href={appUrl}
                            style={{
                                display: 'inline-block',
                                backgroundColor: '#2c428e',
                                color: '#ffffff',
                                padding: '13px 22px',
                                borderRadius: '10px',
                                fontSize: '15px',
                                lineHeight: '20px',
                                fontWeight: 700,
                                textDecoration: 'none',
                            }}
                        >
                            Open HushOS
                        </Button>
                    </Section>
                    <Section className="email-pad" style={{ padding: '0 28px 28px' }}>
                        <table
                            role="presentation"
                            cellPadding={0}
                            cellSpacing={0}
                            width="100%"
                            style={{ borderCollapse: 'collapse' }}
                        >
                            <tbody>
                                {facts.map(([key, value]) => (
                                    <tr key={key}>
                                        <td
                                            className="email-cell"
                                            style={{
                                                width: '44%',
                                                padding: '9px 0',
                                                borderTop: '1px solid #e2e5ee',
                                            }}
                                        >
                                            <Text className="email-muted" style={label}>
                                                {key}
                                            </Text>
                                        </td>
                                        <td
                                            className="email-cell"
                                            style={{
                                                padding: '9px 0',
                                                borderTop: '1px solid #e2e5ee',
                                                textAlign: 'right',
                                            }}
                                        >
                                            <Text
                                                className="email-value"
                                                style={{
                                                    margin: 0,
                                                    fontSize: '14px',
                                                    lineHeight: '20px',
                                                    fontWeight: 400,
                                                    color: '#17203a',
                                                    // A long address or name wraps rather than pushing the card off a phone.
                                                    overflowWrap: 'anywhere',
                                                    wordBreak: 'break-word',
                                                }}
                                            >
                                                {value}
                                            </Text>
                                        </td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </Section>
                    <Section
                        className="email-pad email-cell"
                        style={{ padding: '20px 28px', borderTop: '1px solid #e2e5ee' }}
                    >
                        <Text
                            className="email-muted"
                            style={{
                                margin: 0,
                                fontSize: '13px',
                                lineHeight: '20px',
                                color: '#5a6380',
                            }}
                        >
                            {copy.footer}
                        </Text>
                    </Section>
                </Container>
                {/*
                 * Different in every message, and last: Gmail folds the end of a message
                 * behind "•••" when it matches an earlier one in the thread.
                 */}
                <span data-marker="" style={hidden}>
                    {marker}
                </span>
            </Body>
        </Html>
    );
}
