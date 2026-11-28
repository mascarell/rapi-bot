import { describe, it, expect, vi, beforeEach } from 'vitest';

const send = vi.fn();
vi.mock('../../utils/cdn/config', () => ({
    s3Client: { send: (...args: unknown[]) => send(...args) },
    S3_BUCKET: 'test-bucket',
}));
vi.mock('../../utils/logger.js', () => ({
    logger: new Proxy({}, { get: () => () => undefined }),
}));

import { getWhereBetaVotesService, WhereBetaPostRef, WhereBetaVotesData } from '../whereBetaVotesService';
import { WHERE_BETA_CONFIG } from '../../utils/data/whereBetaConfig';

const live = (messageId = 'post-1'): WhereBetaPostRef => ({
    messageId,
    channelId: WHERE_BETA_CONFIG.LIVE_CHANNEL_ID,
    mode: 'live',
});
const preview = (messageId = 'post-1'): WhereBetaPostRef => ({
    messageId,
    channelId: WHERE_BETA_CONFIG.PREVIEW_CHANNEL_ID,
    mode: 'preview',
});

/** Fake bucket holding the one votes document. `null` = the file doesn't exist yet. */
function fakeS3(initial: WhereBetaVotesData | null = null, opts: { putDelayMs?: number } = {}) {
    const state = { stored: initial ? JSON.stringify(initial) : null as string | null, gets: 0, puts: [] as any[] };
    send.mockImplementation(async (command: any) => {
        const name = command.constructor.name;
        if (name === 'GetObjectCommand') {
            state.gets++;
            if (state.stored === null) throw Object.assign(new Error('missing'), { name: 'NoSuchKey' });
            const body = state.stored;
            return { Body: { transformToString: async () => body } };
        }
        if (name === 'PutObjectCommand') {
            if (opts.putDelayMs) await new Promise(resolve => setTimeout(resolve, opts.putDelayMs));
            state.puts.push(command.input);
            state.stored = command.input.Body;
            return {};
        }
        throw new Error(`unexpected ${name}`);
    });
    return state;
}

const saved = (state: { stored: string | null }): WhereBetaVotesData => JSON.parse(state.stored ?? '{}');

describe('WhereBetaVotesService', () => {
    const service = getWhereBetaVotesService();

    beforeEach(() => {
        send.mockReset();
        service.reset();
    });

    it('starts from zero when the file does not exist, without writing it', async () => {
        const s3 = fakeS3();
        expect(await service.getTotalAgrees()).toBe(0);
        expect(s3.puts).toHaveLength(0);
    });

    it('saves an agree as JSON under the configured key', async () => {
        const s3 = fakeS3();

        const result = await service.agree(live(), 'user-1');

        expect(result).toEqual({ added: true, count: 1, total: 1 });
        expect(s3.puts).toHaveLength(1);
        expect(s3.puts[0]).toMatchObject({
            Bucket: 'test-bucket',
            Key: WHERE_BETA_CONFIG.S3_VOTES_KEY,
            ContentType: 'application/json',
        });
        expect(saved(s3).totalAgrees).toBe(1);
        expect(saved(s3).posts['post-1']).toMatchObject({
            channelId: WHERE_BETA_CONFIG.LIVE_CHANNEL_ID,
            voters: ['user-1'],
        });
    });

    it('counts a member once per post and does not write the repeat', async () => {
        const s3 = fakeS3();
        await service.agree(live(), 'user-1');

        const again = await service.agree(live(), 'user-1');

        expect(again).toEqual({ added: false, count: 1, total: 1 });
        expect(s3.puts).toHaveLength(1);
        expect(saved(s3).posts['post-1'].voters).toEqual(['user-1']);
    });

    it('lets the same member agree on another post; the total spans posts', async () => {
        const s3 = fakeS3();
        await service.agree(live('post-1'), 'user-1');

        const other = await service.agree(live('post-2'), 'user-1');

        expect(other).toEqual({ added: true, count: 1, total: 2 });
        expect(saved(s3).totalAgrees).toBe(2);
    });

    it('keeps every vote when many members click at once', async () => {
        const s3 = fakeS3(null, { putDelayMs: 2 });
        const users = Array.from({ length: 25 }, (_, i) => `user-${i}`);

        const results = await Promise.all(users.map(user => service.agree(live(), user)));

        expect(results.every(r => r.added)).toBe(true);
        expect(results.map(r => r.count).sort((a, b) => a - b)).toEqual(users.map((_, i) => i + 1));
        expect(saved(s3).totalAgrees).toBe(25);
        expect([...saved(s3).posts['post-1'].voters].sort()).toEqual([...users].sort());
    });

    it('counts one vote when the same member double-clicks', async () => {
        const s3 = fakeS3(null, { putDelayMs: 2 });

        const results = await Promise.all([service.agree(live(), 'user-1'), service.agree(live(), 'user-1')]);

        expect(results.filter(r => r.added)).toHaveLength(1);
        expect(saved(s3).totalAgrees).toBe(1);
    });

    it('still knows who voted after a restart', async () => {
        const s3 = fakeS3();
        await service.agree(live(), 'user-1');
        service.reset(); // a new process: nothing in memory

        expect(await service.agree(live(), 'user-1')).toEqual({ added: false, count: 1, total: 1 });
        expect(await service.agree(live(), 'user-2')).toEqual({ added: true, count: 2, total: 2 });
        expect(saved(s3).totalAgrees).toBe(2);
    });

    it('answers from the cache instead of reading S3 on every click', async () => {
        const s3 = fakeS3();
        await service.agree(live(), 'user-1');
        await service.agree(live(), 'user-2');
        await service.getTotalAgrees();
        expect(s3.gets).toBe(1);
    });

    it('does not keep a vote that failed to save', async () => {
        const s3 = fakeS3();
        await service.agree(live(), 'user-1');
        const working = send.getMockImplementation()!;
        send.mockImplementation(async (command: any) => {
            if (command.constructor.name === 'PutObjectCommand') throw new Error('S3 is down');
            return working(command);
        });

        await expect(service.agree(live(), 'user-2')).rejects.toThrow('S3 is down');

        send.mockImplementation(working);
        expect(await service.getTotalAgrees()).toBe(1);
        // The lock is free again and the member can retry.
        expect(await service.agree(live(), 'user-2')).toEqual({ added: true, count: 2, total: 2 });
        expect(saved(s3).totalAgrees).toBe(2);
    });

    it('refuses to vote, rather than start over, when S3 cannot be read', async () => {
        send.mockRejectedValue(Object.assign(new Error('boom'), { name: 'InternalError' }));

        await expect(service.agree(live(), 'user-1')).rejects.toThrow('boom');

        expect(send.mock.calls.some(([c]) => c.constructor.name === 'PutObjectCommand')).toBe(false);
    });

    it('drops the oldest posts beyond the limit but keeps the all-time total', async () => {
        const posts: WhereBetaVotesData['posts'] = {};
        for (let i = 0; i < WHERE_BETA_CONFIG.MAX_TRACKED_POSTS; i++) {
            posts[`old-${i}`] = {
                channelId: WHERE_BETA_CONFIG.LIVE_CHANNEL_ID,
                createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
                voters: ['user-9'],
            };
        }
        const s3 = fakeS3({
            schemaVersion: 1,
            timesAsked: 3,
            totalAgrees: WHERE_BETA_CONFIG.MAX_TRACKED_POSTS,
            posts,
            lastUpdated: '2026-01-01T00:00:00.000Z',
        });

        await service.agree(live('newest'), 'user-1');

        const after = saved(s3);
        expect(Object.keys(after.posts)).toHaveLength(WHERE_BETA_CONFIG.MAX_TRACKED_POSTS);
        expect(after.posts['old-0']).toBeUndefined();
        expect(after.posts['old-1']).toBeDefined();
        expect(after.posts.newest.voters).toEqual(['user-1']);
        expect(after.totalAgrees).toBe(WHERE_BETA_CONFIG.MAX_TRACKED_POSTS + 1);
        expect(after.timesAsked).toBe(3);
    });

    describe('times asked', () => {
        it('starts at zero and is saved next to the votes on every ask', async () => {
            const s3 = fakeS3();
            expect(await service.getCounts()).toEqual({ timesAsked: 0, totalAgrees: 0 });

            expect(await service.recordAsk()).toEqual({ timesAsked: 1, totalAgrees: 0 });
            await service.agree(live(), 'user-1');
            expect(await service.recordAsk()).toEqual({ timesAsked: 2, totalAgrees: 1 });

            expect(s3.puts.every(put => put.Key === WHERE_BETA_CONFIG.S3_VOTES_KEY)).toBe(true);
            expect(saved(s3)).toMatchObject({ timesAsked: 2, totalAgrees: 1 });
            expect(saved(s3).posts['post-1'].voters).toEqual(['user-1']);
        });

        it('continues from the saved number after a restart', async () => {
            fakeS3();
            await service.recordAsk();
            service.reset();
            expect(await service.recordAsk()).toEqual({ timesAsked: 2, totalAgrees: 0 });
        });

        it('reads a document saved before the counter existed as zero', async () => {
            const s3 = fakeS3();
            s3.stored = JSON.stringify({ schemaVersion: 1, totalAgrees: 4, posts: {}, lastUpdated: '' });
            expect(await service.getCounts()).toEqual({ timesAsked: 0, totalAgrees: 4 });
            expect(await service.recordAsk()).toEqual({ timesAsked: 1, totalAgrees: 4 });
        });

        it('loses neither asks nor votes when they arrive together', async () => {
            const s3 = fakeS3(null, { putDelayMs: 2 });

            const asks = await Promise.all([
                service.recordAsk(),
                service.agree(live(), 'user-1'),
                service.recordAsk(),
                service.agree(live(), 'user-2'),
                service.recordAsk(),
            ]);

            expect(saved(s3)).toMatchObject({ timesAsked: 3, totalAgrees: 2 });
            expect([asks[0], asks[2], asks[4]].map((a: any) => a.timesAsked)).toEqual([1, 2, 3]);
        });

        it('is not changed by reading, voting, or preview', async () => {
            const s3 = fakeS3();
            await service.recordAsk();
            await service.getCounts();
            await service.agree(live(), 'user-1');
            await service.agree(preview(), 'mod-1');
            await service.claimPick(preview());
            expect(saved(s3).timesAsked).toBe(1);
        });

        it('does not count an ask that failed to save', async () => {
            fakeS3();
            await service.recordAsk();
            const working = send.getMockImplementation()!;
            send.mockImplementation(async (command: any) => {
                if (command.constructor.name === 'PutObjectCommand') throw new Error('S3 is down');
                return working(command);
            });
            await expect(service.recordAsk()).rejects.toThrow('S3 is down');
            send.mockImplementation(working);
            expect(await service.recordAsk()).toEqual({ timesAsked: 2, totalAgrees: 0 });
        });
    });

    describe('preview', () => {
        it('dedupes per post but never writes to S3 or moves the total', async () => {
            const s3 = fakeS3();
            await service.agree(live(), 'user-1');

            const first = await service.agree(preview('preview-1'), 'mod-1');
            const repeat = await service.agree(preview('preview-1'), 'mod-1');
            const second = await service.agree(preview('preview-1'), 'mod-2');

            expect(first).toEqual({ added: true, count: 1, total: 1 });
            expect(repeat).toEqual({ added: false, count: 1, total: 1 });
            expect(second).toEqual({ added: true, count: 2, total: 1 });
            expect(s3.puts).toHaveLength(1); // the live vote only
            expect(saved(s3).posts['preview-1']).toBeUndefined();
            expect(await service.getTotalAgrees()).toBe(1);
        });

        it('still counts when the total cannot be read', async () => {
            send.mockRejectedValue(new Error('boom'));
            expect(await service.agree(preview(), 'mod-1')).toEqual({ added: true, count: 1, total: null });
        });

        it("claims Grims' pick in memory only", async () => {
            const s3 = fakeS3();
            expect(await service.claimPick(preview())).toBe(true);
            expect(await service.isPickSent(preview())).toBe(true);
            expect(await service.claimPick(preview())).toBe(false);
            await service.releasePick(preview());
            expect(await service.claimPick(preview())).toBe(true);
            expect(s3.puts).toHaveLength(0);
        });
    });

    describe("Grims' pick", () => {
        it('can be claimed once per post, and the claim is saved', async () => {
            const s3 = fakeS3();

            expect(await service.isPickSent(live())).toBe(false);
            expect(await service.claimPick(live())).toBe(true);
            expect(await service.claimPick(live())).toBe(false);
            expect(await service.claimPick(live('post-2'))).toBe(true);

            expect(saved(s3).posts['post-1'].pickSent).toBe(true);
            service.reset();
            expect(await service.isPickSent(live())).toBe(true);
        });

        it('gives exactly one of two simultaneous claims', async () => {
            fakeS3(null, { putDelayMs: 2 });
            const claims = await Promise.all([service.claimPick(live()), service.claimPick(live())]);
            expect(claims.filter(Boolean)).toHaveLength(1);
        });

        it('can be released after a failed send, keeping the votes', async () => {
            const s3 = fakeS3();
            await service.agree(live(), 'user-1');
            await service.claimPick(live());

            await service.releasePick(live());

            expect(saved(s3).posts['post-1'].pickSent).toBeUndefined();
            expect(saved(s3).posts['post-1'].voters).toEqual(['user-1']);
            expect(await service.claimPick(live())).toBe(true);
        });
    });
});
