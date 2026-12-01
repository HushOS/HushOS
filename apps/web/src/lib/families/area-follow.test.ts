import { describe, expect, test } from 'vitest';
import { followOnce } from '@/lib/families/area-follow';

/*
 * The family folders' background feed. A folder retired, or a family this person was removed
 * from, answers its feed with 404: its old catalogue would stay searchable while the tick
 * retried it for ever. Its family is checked again instead, whose answer prunes it.
 */

function area(groupId: string, outcome: 'ok' | number | 'offline', phase = 'ready') {
    const area = {
        userId: 'u1',
        groupId,
        pulled: 0,
        client: {
            catalogueState: { phase },
            catchUp: async () => {
                area.pulled++;
                if (outcome === 'offline') throw new TypeError('Failed to fetch');
                if (typeof outcome === 'number')
                    throw Object.assign(new Error('This workspace does not exist.'), {
                        status: outcome,
                    });
            },
        },
    };
    return area;
}

describe('following family folders’ feeds', () => {
    test('a folder whose feed says it is gone has its family checked again, once per family', async () => {
        const rechecked: string[] = [];
        const gone = area('g1', 404);
        const alsoGone = area('g1', 404);
        const fine = area('g2', 'ok');
        await followOnce([gone, alsoGone, fine], async (_, groupId) => {
            rechecked.push(groupId);
        });
        expect(rechecked).toEqual(['g1']);
        expect([gone.pulled, alsoGone.pulled, fine.pulled]).toEqual([1, 1, 1]);
    });

    test('a passing failure is only tried again on the next tick', async () => {
        const rechecked: string[] = [];
        await followOnce([area('g1', 'offline'), area('g1', 500)], async (_, groupId) => {
            rechecked.push(groupId);
        });
        expect(rechecked).toEqual([]);
    });

    test('pulls only built catalogues, and stops when following stops', async () => {
        const building = area('g1', 'ok', 'opening');
        const first = area('g1', 'ok');
        const second = area('g1', 'ok');
        let going = true;
        first.client.catchUp = async () => {
            first.pulled++;
            going = false;
        };
        await followOnce(
            [building, first, second],
            async () => {},
            () => going,
        );
        expect([building.pulled, first.pulled, second.pulled]).toEqual([0, 1, 0]);
    });
});
