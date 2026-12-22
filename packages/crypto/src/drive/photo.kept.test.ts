import { expect, test } from 'vitest';
import shared from '../../../../crates/hushos-core/fixtures/photo-cases.json';
import { decode, encode } from '../primitives/keys';
import { openMetadata, sealMetadata } from './drive';
import { judgeKept } from './kept';
import { CAROL, DAVE, garbage, keptDrive } from './kept-testkit';
import { judgeLook } from './look';

/*
 * A name with a `photo` value in what the owner's device decides about names someone else replaced
 * (kept.ts) and about items a key change couldn't open (look.ts). To both the value is text: were an
 * unreadable one an unreadable name, the device would put an older name over a good one, or freeze a
 * file whose key it has.
 */
test.each([
    ['good', shared.written.at(-1)!.value],
    ['damaged', `1.${'A'.repeat(228)}`],
    ['later app’s', '2.of a later app’s'],
])('a name with a %s photo value counts as a name, and goes back whole', async (what, photo) => {
    const drive = await keptDrive(`photo ${what}`);
    const item = await drive.make('item', drive.root);
    const metadata = {
        name: 'IMG_4021.HEIC',
        mime: 'image/heic',
        size: 7,
        modified: null,
        attributes: { photo },
    };
    const context = { workspaceId: drive.workspaceId, nodeId: item.id, metadataVersion: 2 };
    const envelope = encode(await sealMetadata(metadata, item.key, context));

    await drive.rename(item, { by: DAVE, envelope });
    expect((await judgeKept(drive.read())).verdicts).toMatchObject([{ do: 'confirm' }]);
    expect((await judgeLook(drive.look(item))).looks).toMatchObject([{ do: 'rekey', name: 'own' }]);

    // Junk over it: that name is the one that goes back, not the older one without the value.
    await drive.rename(item, { by: CAROL, envelope: garbage('over the photo', 296) });
    const page = drive.read();
    expect((await judgeKept(page)).verdicts).toMatchObject([{ do: 'repair', name: 2 }]);
    expect((await judgeLook(drive.look(item))).looks).toMatchObject([{ do: 'rekey', name: 2 }]);
    const kept = page.page.items
        .find(({ node }) => node.id === item.id)!
        .names.find(({ metadataVersion }) => metadataVersion === 2)!;
    expect(await openMetadata(decode(kept.metadataEnvelope), item.key, context)).toEqual(metadata);
});
