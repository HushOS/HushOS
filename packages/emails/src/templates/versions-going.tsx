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
 * A plan ended, and older versions of files will be deleted for it (docs/version-history-design.md 3): sent before
 * any of them goes, to somebody about their own files, or to every manager of a family about its folders. Fixed words
 * and one date, in UTC: no file, no family's name, nothing anyone typed. Same sheet as the invitation.
 *
 * Paper, in email form: a desk-coloured ground, one sheet with a hairline
 * edge, ink-blue text, and a single blue button. Dark mode swaps to the dark desk.
 * Everything is inline-safe for mail clients.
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

const paragraph = { fontSize: '15px', lineHeight: '24px', margin: 0, color: '#5a6380' };

export type VersionsGoingKind = 'own' | 'family';

const heading: Record<VersionsGoingKind, string> = {
    own: 'Older versions of your files will be deleted from',
    family: 'Older versions in your family’s folders will be deleted from',
};

export default function VersionsGoing({
    kind = 'own',
    deletedFrom = '28 January 2027',
    openUrl = 'http://localhost:5173/app',
    logoUrl = '/static/hushos-logo-square.png',
    marker = 'preview',
}: {
    /** Whose: somebody's own files, or a family's folders, which every manager is told of. */
    kind?: VersionsGoingKind;
    /** The first day one may be deleted, written out in UTC. */
    deletedFrom?: string;
    openUrl?: string;
    /** The logo: the brand square as one image, the same in both colour schemes. */
    logoUrl?: string;
    /** Different in every message; see the end of the body. */
    marker?: string;
}) {
    const words =
        kind === 'own'
            ? [
                  'Your files are now on the free plan. There, an older version of a file stays for 30 days, or less when new files need the space.',
                  `Versions older than that are deleted from ${deletedFrom} and can’t be restored. Your files themselves stay.`,
                  'To keep an older version, download or restore it before then. With a paid plan again by then, nothing changes.',
              ]
            : [
                  'Your family no longer has a plan. Without one, an older version of a file in the family’s folders stays for 30 days.',
                  `Versions older than that are deleted from ${deletedFrom} and can’t be restored. The files themselves stay.`,
                  'To keep an older version, download or restore it before then. If the family has a plan again by then, nothing changes.',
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
                {heading[kind]} {deletedFrom}.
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
                                    {kind === 'own' ? 'Your files' : 'Family'}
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
                            {heading[kind]} {deletedFrom}.
                        </Heading>
                        {words.map((text, index) => (
                            <Text
                                key={text}
                                className="email-muted"
                                style={{ ...paragraph, marginTop: index ? '12px' : 0 }}
                            >
                                {text}
                            </Text>
                        ))}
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
                            Open HushOS
                        </Button>
                    </Section>
                    {kind === 'family' && (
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
                                Every manager of the family gets this email.
                            </Text>
                        </Section>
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
