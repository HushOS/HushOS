import {
    Body,
    Button,
    Column,
    Container,
    Head,
    Heading,
    Html,
    Img,
    Link,
    Preview,
    Row,
    Section,
    Text,
} from 'react-email';

/*
 * The mails to an affiliate from whoever is above them: an invitation, and a change that takes
 * something away (a commission lowered, a pause, a removal). Same sheet as the family invitation.
 * The names in them are what people typed, so the subject of an invitation has none, and the words
 * around a name are HushOS's.
 *
 * Paper, in email form: a desk-coloured ground, one sheet with a hairline
 * edge, ink-blue text, dotted leaders between the facts, and a single blue
 * button. Dark mode swaps to the dark desk. Everything is inline-safe for
 * mail clients.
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

export type AffiliateMailKind =
    | 'invited'
    | 'lowered'
    | 'lowered-along'
    | 'paused'
    | 'removed'
    | 'removed-no-commission';

export default function AffiliateMail({
    kind = 'invited',
    name = 'Ada Lindgren',
    code = 'MAYA20',
    commission = '12%',
    before = '20%',
    discount = '20% off, for as long as they stay',
    mayAdd = true,
    openUntil = '13 January 2027',
    openUrl = 'http://localhost:5173/affiliate-invite#invite=token',
    logoUrl = '/static/hushos-logo-square.png',
    marker = 'preview',
}: {
    kind?: AffiliateMailKind;
    /** Whoever is above, or HushOS. */
    name?: string;
    code?: string;
    commission?: string;
    /** The commission there was. */
    before?: string;
    /** What the code takes off; null where it takes nothing off. */
    discount?: string | null;
    mayAdd?: boolean;
    openUntil?: string;
    openUrl?: string;
    /** The logo: the brand square as one image, the same in both colour schemes. */
    logoUrl?: string;
    /** Different in every message; see the end of the body. */
    marker?: string;
}) {
    const words = {
        invited: {
            heading: 'You’re invited to earn with HushOS',
            text: `${name} invites you to become an affiliate. You get your own code, and a share of what people pay who come through it.`,
        },
        lowered: {
            heading: 'Your commission changed',
            text: `${name} changed your commission from ${before} to ${commission}. It counts from the next payment on. What you’ve earned stays yours.`,
        },
        'lowered-along': {
            heading: 'Your commission changed',
            text: `Your commission went from ${before} to ${commission}, because the commission above yours was lowered. It counts from the next payment on. What you’ve earned stays yours.`,
        },
        paused: {
            heading: 'Your code is paused',
            text: `${name} paused your code ${code}. Nobody can use it until it’s turned on again. You go on earning from people you already brought.`,
        },
        removed: {
            heading: `You’re no longer an affiliate with ${name}`,
            text: `${name} removed you. Your code ${code} has stopped. You go on earning from people you already brought, and HushOS pays you what you’re owed.`,
        },
        'removed-no-commission': {
            heading: `You’re no longer an affiliate with ${name}`,
            text: `${name} removed you. Your code ${code} has stopped, and later payments earn you nothing. HushOS pays you what you’re owed.`,
        },
    }[kind];
    const facts: [string, string][] = [
        ['From', name],
        ['Your code', code],
        ['You earn', `${commission} of what they pay, before tax`],
        ...(discount === null ? [] : [['They get', discount] as [string, string]]),
        ...(mayAdd ? [['You can add people', 'Yes'] as [string, string]] : []),
        ['Open until', openUntil],
    ];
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
                        html { background-color: #000000 !important; }
                        .email-body { background-color: #000000 !important; color: #ecedf1 !important; }
                        .email-body > table > tbody > tr > td { background-color: #000000 !important; color: #ecedf1 !important; }
                        .email-card { background-color: #1c1c1e !important; border-color: #38383a !important; }
                        .email-cell { border-color: #38383a !important; }
                        .email-heading, .email-value { color: #ecedf1 !important; }
                        .email-muted { color: #9a9ea9 !important; }
                        .email-link { color: #aab8f4 !important; }
                        .email-button { background-color: #aab8f4 !important; color: #121833 !important; }
                    }
                    [data-ogsc] .email-body { background-color: #000000 !important; color: #ecedf1 !important; }
                    [data-ogsc] .email-body > table > tbody > tr > td { background-color: #000000 !important; color: #ecedf1 !important; }
                    [data-ogsc] .email-card { background-color: #1c1c1e !important; border-color: #38383a !important; }
                    [data-ogsc] .email-cell { border-color: #38383a !important; }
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
            <Preview>
                {kind === 'invited' ? `${name} invites you to earn with HushOS.` : words.text}
            </Preview>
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
                                    {kind === 'invited' ? 'Invitation' : 'Affiliate'}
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
                            {words.heading}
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
                            {words.text}
                        </Text>
                    </Section>
                    <Section className="email-pad" style={{ padding: '0 28px 28px' }}>
                        <Button
                            className="email-button"
                            href={openUrl}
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
                            {kind === 'invited' ? 'See the invitation' : 'Open your Affiliate page'}
                        </Button>
                    </Section>
                    {kind === 'invited' && (
                        <>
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
                                    Nothing happens unless you accept. Don’t know them? Ignore this,
                                    or choose No thanks on the page. HushOS never asks for your
                                    password by email.{' '}
                                    <Link
                                        className="email-link"
                                        href={openUrl}
                                        // The printed link is one long word: unbroken, it widened the card past a phone's edge.
                                        style={{ color: '#2c428e', wordBreak: 'break-all' }}
                                    >
                                        {openUrl}
                                    </Link>
                                </Text>
                            </Section>
                        </>
                    )}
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
