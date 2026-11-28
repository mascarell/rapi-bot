/**
 * The `where beta` chat command and its buttons. S3 is a fake bucket; the
 * votes service on top of it is the real one. Messages and interactions are
 * scripted objects in the style of redeemCouponButton.test.ts.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { MessageFlags, PermissionFlagsBits } from 'discord.js';

vi.stubEnv('CDN_DOMAIN_URL', 'https://cdn.example.com');

const send = vi.fn();
vi.mock('../../utils/cdn/config', () => ({
    s3Client: { send: (...args: unknown[]) => send(...args) },
    S3_BUCKET: 'test-bucket',
}));
vi.mock('../../utils/logger.js', () => ({
    logger: new Proxy({}, { get: () => () => undefined }),
}));

import {
    buildPicker,
    buildWhereBetaPost,
    canRunWhereBeta,
    handleWhereBetaInteraction,
    parseWhereBetaId,
    pickWhereBetaLine,
    resetWhereBetaCooldowns,
    whereBetaCommands,
} from '../whereBeta';
import { getChatCommand } from '../index';
import { getWhereBetaVotesService } from '../../services/whereBetaVotesService';
import {
    formatWhereBetaLine,
    isWhereBetaTrigger,
    WHERE_BETA_CONFIG as CONFIG,
    WHERE_BETA_LINES,
    whereBetaModeFor,
} from '../../utils/data/whereBetaConfig';

const TARGET = `<@${CONFIG.TARGET_USER_ID}>`;
const OTHER_GUILD_ID = '300000000000000001';
const OTHER_CHANNEL_ID = '100000000000000002';
const MEMBER_ID = '200000000000000001';
const POST_ID = '400000000000000001';
const ephemeral = { flags: MessageFlags.Ephemeral };

const command = whereBetaCommands.whereBeta;

/** Fake bucket holding the votes document. */
function fakeS3() {
    const state = { stored: null as string | null, puts: [] as any[] };
    send.mockImplementation(async (cmd: any) => {
        const name = cmd.constructor.name;
        if (name === 'GetObjectCommand') {
            if (state.stored === null) throw Object.assign(new Error('missing'), { name: 'NoSuchKey' });
            const body = state.stored;
            return { Body: { transformToString: async () => body } };
        }
        if (name === 'PutObjectCommand') {
            state.puts.push(cmd.input);
            state.stored = cmd.input.Body;
            return {};
        }
        throw new Error(`unexpected ${name}`);
    });
    return state;
}

function message(opts: { guildId?: string; channelId?: string; moderator?: boolean } = {}) {
    return {
        guild: { id: opts.guildId ?? CONFIG.GUILD_ID },
        channel: { id: opts.channelId ?? CONFIG.LIVE_CHANNEL_ID },
        author: { id: MEMBER_ID, bot: false },
        member: {
            id: MEMBER_ID,
            guild: { ownerId: 'owner-1' },
            permissions: { has: (p: bigint) => opts.moderator === true && p === PermissionFlagsBits.ModerateMembers },
            roles: { cache: { some: () => false } },
        },
        reply: vi.fn().mockResolvedValue({}),
    } as any;
}

/** A press on a button, or a menu choice when `values` is given. */
function interact(customId: string, opts: {
    userId?: string;
    guildId?: string;
    channelId?: string;
    messageId?: string;
    values?: string[];
} = {}) {
    const channelId = opts.channelId ?? CONFIG.LIVE_CHANNEL_ID;
    const post = buildWhereBetaPost(
        whereBetaModeFor(CONFIG.GUILD_ID, channelId) ?? 'live',
        { timesAsked: 47, totalAgrees: 0 },
        'A line.',
    );
    return {
        customId,
        user: { id: opts.userId ?? MEMBER_ID },
        guildId: opts.guildId ?? CONFIG.GUILD_ID,
        channelId,
        channel: { isSendable: () => true, send: vi.fn().mockResolvedValue({}) },
        message: { id: opts.messageId ?? POST_ID, embeds: post.embeds.map(e => e.toJSON()) },
        values: opts.values,
        isStringSelectMenu: () => opts.values !== undefined,
        replied: false,
        deferred: false,
        reply: vi.fn(async function (this: any) { this.replied = true; }),
        update: vi.fn(async function (this: any) { this.replied = true; }),
        deferUpdate: vi.fn(async function (this: any) { this.deferred = true; }),
        editReply: vi.fn().mockResolvedValue({}),
        followUp: vi.fn().mockResolvedValue({}),
    } as any;
}

const grims = { userId: CONFIG.GRIMS_USER_ID };
const inPreview = { channelId: CONFIG.PREVIEW_CHANNEL_ID };
const json = (builder: any) => builder.toJSON();
/** The buttons of a post or of an `update` payload. */
const buttons = (payload: any) => json(payload.components.at(-1)).components;
const storedVotes = (s3: { stored: string | null }) => JSON.parse(s3.stored ?? '{}');
/** A votes document as S3 holds it. */
const document = (timesAsked: number, totalAgrees: number) =>
    JSON.stringify({ schemaVersion: 1, timesAsked, totalAgrees, posts: {}, lastUpdated: '' });
const askedField = (embed: any) => (embed.fields ?? []).find((f: any) => f.name === CONFIG.ASKED_FIELD_NAME);

let s3: ReturnType<typeof fakeS3>;

beforeEach(() => {
    send.mockReset();
    s3 = fakeS3();
    getWhereBetaVotesService().reset();
    resetWhereBetaCooldowns();
});

afterEach(() => {
    vi.useRealTimers();
});

describe('trigger', () => {
    it.each(['where beta', 'Where beta', 'WHERE BETA', 'where beta?', 'Where beta??', 'where beta!', 'where beta?!', '  where  beta?  '])(
        'matches %j',
        text => expect(isWhereBetaTrigger(text)).toBe(true)
    );

    it.each(['', 'where', 'beta', 'wherebeta', 'where is beta', 'where beta at', 'so where beta', 'where beta.', 'where betas', '/where beta'])(
        'ignores %j',
        text => expect(isWhereBetaTrigger(text)).toBe(false)
    );

    it('is registered as a chat command under the name the handler looks up', () => {
        expect(getChatCommand(CONFIG.COMMAND_NAME)).toBe(command);
        expect(command.unlisted).toBe(true);
        expect(command.canRun).toBe(canRunWhereBeta);
    });
});

describe('where it works', () => {
    it('maps the two configured channels of the home server to a mode and nothing else', () => {
        expect(whereBetaModeFor(CONFIG.GUILD_ID, CONFIG.LIVE_CHANNEL_ID)).toBe('live');
        expect(whereBetaModeFor(CONFIG.GUILD_ID, CONFIG.PREVIEW_CHANNEL_ID)).toBe('preview');
        expect(whereBetaModeFor(CONFIG.GUILD_ID, OTHER_CHANNEL_ID)).toBeNull();
        expect(whereBetaModeFor(OTHER_GUILD_ID, CONFIG.LIVE_CHANNEL_ID)).toBeNull();
        expect(whereBetaModeFor(null, CONFIG.LIVE_CHANNEL_ID)).toBeNull();
    });

    it('answers anyone in the live channel', async () => {
        const msg = message();
        expect(canRunWhereBeta(msg)).toBe(true);
        await command.execute(msg);
        expect(msg.reply).toHaveBeenCalledTimes(1);
    });

    it('answers a moderator in the preview channel', async () => {
        const msg = message({ ...inPreview, moderator: true });
        expect(canRunWhereBeta(msg)).toBe(true);
        await command.execute(msg);
        expect(msg.reply).toHaveBeenCalledTimes(1);
    });

    it.each([
        ['a member in the preview channel', { ...inPreview }],
        ['another channel of the home server', { channelId: OTHER_CHANNEL_ID, moderator: true }],
        ['the same channel id in another server', { guildId: OTHER_GUILD_ID, moderator: true }],
    ])('stays silent for %s', async (_, opts) => {
        const msg = message(opts);
        expect(canRunWhereBeta(msg)).toBe(false);
        await command.execute(msg);
        expect(msg.reply).not.toHaveBeenCalled();
        expect(send).not.toHaveBeenCalled();
    });
});

describe('the post', () => {
    it('pings the developer, and only him, in the live channel', async () => {
        const msg = message();

        await command.execute(msg);

        const post = msg.reply.mock.calls[0][0];
        expect(post.content).toBe(TARGET);
        expect(post.allowedMentions).toEqual({ users: [CONFIG.TARGET_USER_ID], repliedUser: false });
    });

    it('pings nobody in preview and says so in the footer', async () => {
        const msg = message({ ...inPreview, moderator: true });

        await command.execute(msg);

        const post = msg.reply.mock.calls[0][0];
        expect(post.content).toBe(TARGET);
        expect(post.allowedMentions).toEqual({ parse: [], repliedUser: false });
        expect(json(post.embeds[0]).footer.text).toBe('Preview · 0 Commanders agree with Rapi');
        expect(buttons(post).map((b: any) => b.custom_id)).toEqual(['wb:agree:preview', 'wb:pick:preview']);
    });

    it('carries a line, the gif, the all-time total and both buttons', async () => {
        s3.stored = document(46, 12);
        const msg = message();

        await command.execute(msg);

        const post = msg.reply.mock.calls[0][0];
        const embed = json(post.embeds[0]);
        expect(WHERE_BETA_LINES.map(l => formatWhereBetaLine(l, { count: 47 }))).toContain(embed.description);
        expect(embed.description).not.toMatch(/\{\w+\}/);
        expect(embed.image.url).toBe(`https://cdn.example.com/${CONFIG.MAIN_GIF_PATH}`);
        expect(embed.footer.text).toBe('12 Commanders agree with Rapi');
        expect(embed.footer.text).not.toContain('Preview');
        const [agree, pick] = buttons(post);
        expect(agree).toMatchObject({
            custom_id: 'wb:agree:live',
            label: `${CONFIG.AGREE_LABEL} · 0`,
            emoji: { name: CONFIG.AGREE_EMOJI },
        });
        expect(pick).toMatchObject({ custom_id: 'wb:pick:live', label: CONFIG.PICK_LABEL, emoji: { name: CONFIG.PICK_EMOJI } });
    });

    it('still posts when the total cannot be read', async () => {
        send.mockRejectedValue(new Error('S3 is down'));
        const msg = message();

        await command.execute(msg);

        const post = msg.reply.mock.calls[0][0];
        expect(post.content).toBe(TARGET);
        expect(post.allowedMentions).toEqual({ users: [CONFIG.TARGET_USER_ID], repliedUser: false });
        const embed = json(post.embeds[0]);
        expect(embed.footer).toBeUndefined();
        expect(embed.fields).toBeUndefined();
        // No count to quote, so no line that quotes one.
        const withoutCount = WHERE_BETA_LINES.filter(l => !l.includes('{count}'));
        expect(withoutCount.map(l => formatWhereBetaLine(l, { count: null }))).toContain(embed.description);
    });

    it('has the 20 approved lines, none repeated', () => {
        expect(WHERE_BETA_LINES).toHaveLength(20);
        expect(new Set(WHERE_BETA_LINES).size).toBe(20);
    });

    it.each(WHERE_BETA_LINES.map((line, i) => [i + 1, line] as const))(
        'line %i is non-empty, fits an embed description and has nothing unfilled',
        (_, line) => {
            expect(line.trim().length).toBeGreaterThan(0);
            // The largest count the line will plausibly ever carry.
            for (const count of [1, 47, Number.MAX_SAFE_INTEGER]) {
                const filled = formatWhereBetaLine(line, { count });
                expect(filled.trim().length).toBeGreaterThan(0);
                expect(filled.length).toBeLessThanOrEqual(4096);
                expect(filled).not.toMatch(/\{[^}]*\}/);
            }
        }
    );

    it('keeps the italics in the Stellar Blade line', () => {
        expect(WHERE_BETA_LINES[1]).toContain('NIKKE *and* Stellar Blade');
    });

    it('uses only the two documented placeholders, and some line uses each', () => {
        const used = new Set(WHERE_BETA_LINES.flatMap(l => l.match(/\{\w+\}/g) ?? []));
        expect([...used].sort()).toEqual(['{count}', '{dev}']);
    });
});

describe('line placeholders', () => {
    it('fills {dev} with the mention and {count} with the running count', () => {
        expect(formatWhereBetaLine('Request {count}, {dev}.', { count: 47 })).toBe(`Request 47, ${TARGET}.`);
    });

    it('fills a placeholder every time it appears', () => {
        expect(formatWhereBetaLine('{dev} {count} {dev} {count}', { count: 3 })).toBe(`${TARGET} 3 ${TARGET} 3`);
    });

    it('leaves a line without placeholders, and unknown braces, alone', () => {
        expect(formatWhereBetaLine('No beta.', { count: 5 })).toBe('No beta.');
        expect(formatWhereBetaLine('{target} {Count} {}', { count: 5 })).toBe('{target} {Count} {}');
    });

    it('picks across the whole array and fills what it picked', () => {
        const lines = ['first {dev}', 'middle', 'last {count}'];
        expect(pickWhereBetaLine(9, () => 0, lines)).toBe(`first ${TARGET}`);
        expect(pickWhereBetaLine(9, () => 0.5, lines)).toBe('middle');
        expect(pickWhereBetaLine(9, () => 0.999999, lines)).toBe('last 9');
    });

    it('skips lines that quote the count when the count is unknown', () => {
        const lines = ['asked {count} times', 'plain {dev}'];
        for (const roll of [0, 0.5, 0.999999]) {
            expect(pickWhereBetaLine(null, () => roll, lines)).toBe(`plain ${TARGET}`);
        }
    });

    it('never leaves a raw placeholder, even if every line quotes the count', () => {
        expect(pickWhereBetaLine(null, () => 0, ['asked {count} times'])).toBe('asked ? times');
    });

    it('fills every shipped line completely', () => {
        for (const line of WHERE_BETA_LINES) {
            expect(formatWhereBetaLine(line, { count: 47 })).not.toMatch(/\{\w*\}/);
        }
    });
});

describe('times asked', () => {
    it('counts a live post, saves it, and shows the new number on that post', async () => {
        s3.stored = document(46, 12);
        const msg = message();

        await command.execute(msg);

        expect(storedVotes(s3)).toMatchObject({ timesAsked: 47, totalAgrees: 12 });
        expect(s3.puts).toHaveLength(1);
        expect(s3.puts[0].Key).toBe(CONFIG.S3_VOTES_KEY);
        const embed = json(msg.reply.mock.calls[0][0].embeds[0]);
        expect(askedField(embed)).toMatchObject({ name: 'Beta requests filed', value: '47' });
    });

    it('saves the count before the post is sent', async () => {
        const order: string[] = [];
        const working = send.getMockImplementation()!;
        send.mockImplementation(async (cmd: any) => {
            if (cmd.constructor.name === 'PutObjectCommand') order.push('saved');
            return working(cmd);
        });
        const msg = message();
        msg.reply.mockImplementation(async () => { order.push('posted'); return {}; });

        await command.execute(msg);

        expect(order).toEqual(['saved', 'posted']);
    });

    it('starts at 1 and goes up by one per post', async () => {
        vi.useFakeTimers();
        const values: string[] = [];
        for (let i = 0; i < 3; i++) {
            const msg = message();
            await command.execute(msg);
            values.push(askedField(json(msg.reply.mock.calls[0][0].embeds[0])).value);
            vi.advanceTimersByTime(CONFIG.COOLDOWN_MS);
        }
        expect(values).toEqual(['1', '2', '3']);
        expect(storedVotes(s3).timesAsked).toBe(3);
    });

    it('hands the new number to a line that quotes it', async () => {
        s3.stored = document(46, 0);
        const spy = vi.spyOn(Math, 'random').mockReturnValue(
            (WHERE_BETA_LINES.findIndex(l => l.includes('{count}')) + 0.5) / WHERE_BETA_LINES.length
        );
        const msg = message();

        await command.execute(msg);
        spy.mockRestore();

        expect(json(msg.reply.mock.calls[0][0].embeds[0]).description).toContain('47');
    });

    it('does not count a preview, but shows the current number', async () => {
        s3.stored = document(46, 12);
        const msg = message({ ...inPreview, moderator: true });

        await command.execute(msg);

        expect(s3.puts).toHaveLength(0);
        expect(storedVotes(s3).timesAsked).toBe(46);
        expect(askedField(json(msg.reply.mock.calls[0][0].embeds[0])).value).toBe('46');
    });

    it('does not count a message ignored during the cooldown', async () => {
        await command.execute(message());
        const ignored = message();

        await command.execute(ignored);

        expect(ignored.reply).not.toHaveBeenCalled();
        expect(storedVotes(s3).timesAsked).toBe(1);
        expect(s3.puts).toHaveLength(1);
    });

    it('does not count messages in places where the command does nothing', async () => {
        await command.execute(message({ ...inPreview }));
        await command.execute(message({ channelId: OTHER_CHANNEL_ID, moderator: true }));
        await command.execute(message({ guildId: OTHER_GUILD_ID }));
        expect(s3.puts).toHaveLength(0);
    });

    it('stays on the post when someone agrees', async () => {
        const press = interact('wb:agree:live');
        await handleWhereBetaInteraction(press);
        const embed = json(press.update.mock.calls[0][0].embeds[0]);
        expect(askedField(embed).value).toBe('47');
        expect(embed.footer.text).toBe('1 Commander agrees with Rapi');
    });
});

describe('cooldown', () => {
    it('posts once per channel within the window and again after it', async () => {
        vi.useFakeTimers();
        const first = message();
        const second = message();
        const third = message();

        await command.execute(first);
        vi.advanceTimersByTime(CONFIG.COOLDOWN_MS - 1);
        expect(canRunWhereBeta(second)).toBe(false);
        await command.execute(second);
        vi.advanceTimersByTime(1);
        expect(canRunWhereBeta(third)).toBe(true);
        await command.execute(third);

        expect(first.reply).toHaveBeenCalledTimes(1);
        expect(second.reply).not.toHaveBeenCalled();
        expect(third.reply).toHaveBeenCalledTimes(1);
    });

    it('is separate for the live and preview channels', async () => {
        const liveMsg = message();
        const previewMsg = message({ ...inPreview, moderator: true });

        await command.execute(liveMsg);
        await command.execute(previewMsg);

        expect(liveMsg.reply).toHaveBeenCalledTimes(1);
        expect(previewMsg.reply).toHaveBeenCalledTimes(1);
    });

    it('is not started by a message that was ignored', async () => {
        await command.execute(message({ ...inPreview }));
        const mod = message({ ...inPreview, moderator: true });
        await command.execute(mod);
        expect(mod.reply).toHaveBeenCalledTimes(1);
    });
});

describe('custom ids', () => {
    it('parses every id the command creates', () => {
        expect(parseWhereBetaId('wb:agree:live')).toMatchObject({ action: 'agree', mode: 'live' });
        expect(parseWhereBetaId('wb:pick:preview')).toMatchObject({ action: 'pick', mode: 'preview' });
        expect(parseWhereBetaId(`wb:select:live:${POST_ID}`)).toMatchObject({ action: 'select', postId: POST_ID });
        expect(parseWhereBetaId(`wb:send:live:${POST_ID}:maid_ragequit`))
            .toEqual({ action: 'send', mode: 'live', postId: POST_ID, gifKey: 'maid_ragequit' });
        expect(parseWhereBetaId('wb:cancel:live')).toMatchObject({ action: 'cancel' });
    });

    it('rejects anything else', () => {
        expect(parseWhereBetaId('coupon:copy:czn:CODE')).toBeNull();
        expect(parseWhereBetaId('wb:explode:live')).toBeNull();
        expect(parseWhereBetaId('wb:agree:staging')).toBeNull();
        expect(parseWhereBetaId('wb')).toBeNull();
    });

    it('stays within the 100 characters Discord allows', () => {
        const longestKey = CONFIG.GRIMS_GIFS.map(g => g.key).sort((a, b) => b.length - a.length)[0];
        expect(`wb:send:preview:${'9'.repeat(20)}:${longestKey}`.length).toBeLessThanOrEqual(100);
        for (const gif of CONFIG.GRIMS_GIFS) expect(gif.key).toMatch(/^[a-z0-9_]+$/);
    });

    it('ignores an interaction that is not its own', async () => {
        const press = interact('coupon:copy:czn:CODE');
        await handleWhereBetaInteraction(press);
        expect(press.reply).not.toHaveBeenCalled();
        expect(press.update).not.toHaveBeenCalled();
    });
});

describe('Agree with Rapi', () => {
    it('saves the vote and updates the button and the footer in place', async () => {
        const press = interact('wb:agree:live');

        await handleWhereBetaInteraction(press);

        expect(storedVotes(s3)).toMatchObject({ totalAgrees: 1, posts: { [POST_ID]: { voters: [MEMBER_ID] } } });
        expect(s3.puts[0].Key).toBe(CONFIG.S3_VOTES_KEY);
        expect(press.update).toHaveBeenCalledTimes(1);
        const update = press.update.mock.calls[0][0];
        expect(buttons(update)[0].label).toBe(`${CONFIG.AGREE_LABEL} · 1`);
        expect(buttons(update).map((b: any) => b.custom_id)).toEqual(['wb:agree:live', 'wb:pick:live']);
        expect(json(update.embeds[0]).footer.text).toBe('1 Commander agrees with Rapi');
        expect(json(update.embeds[0]).description).toBe('A line.');
        // An edit must not touch the mention.
        expect(update.content).toBeUndefined();
        expect(press.reply).not.toHaveBeenCalled();
    });

    it('tells a member who already agreed, privately, and changes nothing', async () => {
        await handleWhereBetaInteraction(interact('wb:agree:live'));
        const again = interact('wb:agree:live');

        await handleWhereBetaInteraction(again);

        expect(again.reply).toHaveBeenCalledWith({ content: expect.stringContaining('Already counted'), ...ephemeral });
        expect(again.update).not.toHaveBeenCalled();
        expect(s3.puts).toHaveLength(1);
        expect(storedVotes(s3).totalAgrees).toBe(1);
    });

    it('counts each member and each post separately', async () => {
        await handleWhereBetaInteraction(interact('wb:agree:live'));
        const second = interact('wb:agree:live', { userId: 'user-2' });
        const otherPost = interact('wb:agree:live', { messageId: 'post-2' });

        await handleWhereBetaInteraction(second);
        await handleWhereBetaInteraction(otherPost);

        expect(buttons(second.update.mock.calls[0][0])[0].label).toBe(`${CONFIG.AGREE_LABEL} · 2`);
        expect(buttons(otherPost.update.mock.calls[0][0])[0].label).toBe(`${CONFIG.AGREE_LABEL} · 1`);
        expect(json(otherPost.update.mock.calls[0][0].embeds[0]).footer.text).toBe('3 Commanders agree with Rapi');
    });

    it('loses no vote when several members click at once', async () => {
        const presses = Array.from({ length: 10 }, (_, i) => interact('wb:agree:live', { userId: `user-${i}` }));

        await Promise.all(presses.map(handleWhereBetaInteraction));

        expect(storedVotes(s3).totalAgrees).toBe(10);
        expect(storedVotes(s3).posts[POST_ID].voters).toHaveLength(10);
        const labels = presses.map(p => buttons(p.update.mock.calls[0][0])[0].label);
        expect(labels).toContain(`${CONFIG.AGREE_LABEL} · 10`);
    });

    it('in preview, updates the button but saves nothing', async () => {
        s3.stored = document(3, 7);
        const press = interact('wb:agree:preview', inPreview);

        await handleWhereBetaInteraction(press);

        const update = press.update.mock.calls[0][0];
        expect(buttons(update)[0].label).toBe(`${CONFIG.AGREE_LABEL} · 1`);
        expect(json(update.embeds[0]).footer.text).toBe('Preview · 7 Commanders agree with Rapi');
        expect(s3.puts).toHaveLength(0);

        const again = interact('wb:agree:preview', inPreview);
        await handleWhereBetaInteraction(again);
        expect(again.reply).toHaveBeenCalledWith({ content: expect.stringContaining('Already counted'), ...ephemeral });
    });

    it('refuses a button whose mode does not match the channel it is in', async () => {
        const liveIdInPreview = interact('wb:agree:live', inPreview);
        const previewIdInLive = interact('wb:agree:preview');
        const elsewhere = interact('wb:agree:live', { guildId: OTHER_GUILD_ID });

        for (const press of [liveIdInPreview, previewIdInLive, elsewhere]) {
            await handleWhereBetaInteraction(press);
            expect(press.reply).toHaveBeenCalledWith({ content: expect.any(String), ...ephemeral });
            expect(press.update).not.toHaveBeenCalled();
        }
        expect(s3.puts).toHaveLength(0);
    });

    it('apologises privately when the vote cannot be saved', async () => {
        send.mockRejectedValue(new Error('S3 is down'));
        const press = interact('wb:agree:live');

        await handleWhereBetaInteraction(press);

        expect(press.update).not.toHaveBeenCalled();
        expect(press.reply).toHaveBeenCalledWith({ content: expect.stringContaining('something went wrong'), ...ephemeral });
    });
});

describe("Grims' pick: only Grims, on every step", () => {
    const steps: Array<[string, string, string[] | undefined]> = [
        ['opening the picker', 'wb:pick:live', undefined],
        ['choosing a gif', `wb:select:live:${POST_ID}`, ['skirt']],
        ['sending', `wb:send:live:${POST_ID}:skirt`, undefined],
        ['cancelling', 'wb:cancel:live', undefined],
    ];

    it.each(steps)('turns anyone else away when %s', async (_, customId, values) => {
        const press = interact(customId, { values });

        await handleWhereBetaInteraction(press);

        expect(press.reply).toHaveBeenCalledTimes(1);
        expect(press.reply).toHaveBeenCalledWith({
            content: 'Only Grims gets to choose the punishment, Commander.',
            ...ephemeral,
        });
        expect(press.update).not.toHaveBeenCalled();
        expect(press.deferUpdate).not.toHaveBeenCalled();
        expect(press.channel.send).not.toHaveBeenCalled();
        expect(s3.puts).toHaveLength(0);
    });

    it.each(steps)('turns the developer himself away when %s', async (_, customId, values) => {
        const press = interact(customId, { values, userId: CONFIG.TARGET_USER_ID });
        await handleWhereBetaInteraction(press);
        expect(press.reply).toHaveBeenCalledWith({ content: expect.stringContaining('Only Grims'), ...ephemeral });
        expect(press.channel.send).not.toHaveBeenCalled();
    });

    it.each(steps)('lets Grims through when %s', async (_, customId, values) => {
        const press = interact(customId, { values, ...grims });
        await handleWhereBetaInteraction(press);
        const replies = press.reply.mock.calls.map((c: any[]) => c[0].content);
        expect(replies).not.toContain('Only Grims gets to choose the punishment, Commander.');
    });
});

describe("Grims' pick: the picker", () => {
    it('opens privately with the menu, a preview of the first gif, Send it and Cancel', async () => {
        const press = interact('wb:pick:live', grims);

        await handleWhereBetaInteraction(press);

        expect(press.reply).toHaveBeenCalledTimes(1);
        const picker = press.reply.mock.calls[0][0];
        expect(picker.flags).toBe(MessageFlags.Ephemeral);
        const [first] = CONFIG.GRIMS_GIFS;
        expect(json(picker.embeds[0]).image.url).toBe(`https://cdn.example.com/${first.path}`);
        expect(json(picker.embeds[0]).description).toContain(first.label);

        const menu = json(picker.components[0]).components[0];
        expect(menu.custom_id).toBe(`wb:select:live:${POST_ID}`);
        expect(menu.options.map((o: any) => o.label)).toEqual(['Maid', 'Maid ragequit', 'Skirt']);
        expect(menu.options.map((o: any) => o.value)).toEqual(CONFIG.GRIMS_GIFS.map(g => g.key));
        expect(menu.options.filter((o: any) => o.default).map((o: any) => o.value)).toEqual([first.key]);

        expect(buttons(picker).map((b: any) => [b.label, b.custom_id])).toEqual([
            ['Send it', `wb:send:live:${POST_ID}:${first.key}`],
            ['Cancel', 'wb:cancel:live'],
        ]);
        // Opening the picker sends nothing and pings nobody.
        expect(press.channel.send).not.toHaveBeenCalled();
    });

    it.each(CONFIG.GRIMS_GIFS.map(gif => [gif.label, gif] as const))(
        'shows %s when it is selected and arms Send it with it',
        async (_, gif) => {
            const choice = interact(`wb:select:live:${POST_ID}`, { ...grims, values: [gif.key] });

            await handleWhereBetaInteraction(choice);

            expect(choice.update).toHaveBeenCalledTimes(1);
            const picker = choice.update.mock.calls[0][0];
            expect(json(picker.embeds[0]).image.url).toBe(`https://cdn.example.com/${gif.path}`);
            expect(json(picker.embeds[0]).description).toContain(`**${gif.label}**`);
            const menu = json(picker.components[0]).components[0];
            expect(menu.options.filter((o: any) => o.default).map((o: any) => o.value)).toEqual([gif.key]);
            expect(buttons(picker)[0].custom_id).toBe(`wb:send:live:${POST_ID}:${gif.key}`);
            expect(choice.channel.send).not.toHaveBeenCalled();
        }
    );

    it('keeps the mode and the post through a selection in preview', async () => {
        const choice = interact(`wb:select:preview:${POST_ID}`, { ...grims, ...inPreview, values: ['skirt'] });

        await handleWhereBetaInteraction(choice);

        const picker = choice.update.mock.calls[0][0];
        expect(json(picker.components[0]).components[0].custom_id).toBe(`wb:select:preview:${POST_ID}`);
        expect(buttons(picker).map((b: any) => b.custom_id))
            .toEqual([`wb:send:preview:${POST_ID}:skirt`, 'wb:cancel:preview']);
    });

    it('rejects a gif that is not in the config', async () => {
        const choice = interact(`wb:select:live:${POST_ID}`, { ...grims, values: ['../secrets'] });
        await handleWhereBetaInteraction(choice);
        expect(choice.update).not.toHaveBeenCalled();
        expect(choice.reply).toHaveBeenCalledWith({ content: expect.any(String), ...ephemeral });
    });

    it('Cancel closes the picker and sends nothing', async () => {
        const cancel = interact('wb:cancel:live', grims);

        await handleWhereBetaInteraction(cancel);

        expect(cancel.update).toHaveBeenCalledWith({ content: expect.stringContaining('Nothing was sent'), embeds: [], components: [] });
        expect(cancel.channel.send).not.toHaveBeenCalled();
        expect(s3.puts).toHaveLength(0);
    });

    it('builds a picker that fits Discord limits', () => {
        const picker = buildPicker('live', POST_ID, CONFIG.GRIMS_GIFS[0]);
        expect(picker.components).toHaveLength(2);
        expect(CONFIG.GRIMS_GIFS.length).toBeLessThanOrEqual(25);
    });
});

describe("Grims' pick: Send it", () => {
    it('posts just the mention and the chosen gif, pinging the developer', async () => {
        const sendIt = interact(`wb:send:live:${POST_ID}:maid_ragequit`, grims);

        await handleWhereBetaInteraction(sendIt);

        expect(sendIt.channel.send).toHaveBeenCalledTimes(1);
        const post = sendIt.channel.send.mock.calls[0][0];
        expect(post.content).toBe(TARGET);
        expect(post.allowedMentions).toEqual({ users: [CONFIG.TARGET_USER_ID], repliedUser: false });
        expect(post.embeds).toHaveLength(1);
        const embed = json(post.embeds[0]);
        expect(embed.image.url).toBe('https://cdn.example.com/commands/whereBeta/picks/femboy_maid_ragequit.gif');
        expect(embed.title).toBeUndefined();
        expect(embed.description).toBeUndefined();
        expect(post.components).toBeUndefined();
    });

    it('then confirms in the picker and removes its controls', async () => {
        const sendIt = interact(`wb:send:live:${POST_ID}:maid`, grims);

        await handleWhereBetaInteraction(sendIt);

        expect(sendIt.deferUpdate).toHaveBeenCalledTimes(1);
        expect(sendIt.editReply).toHaveBeenCalledWith({
            content: expect.stringContaining('**Maid**'),
            embeds: [],
            components: [],
        });
    });

    it('sends the same post in preview without pinging anyone, and saves nothing', async () => {
        const sendIt = interact(`wb:send:preview:${POST_ID}:skirt`, { ...grims, ...inPreview });

        await handleWhereBetaInteraction(sendIt);

        const post = sendIt.channel.send.mock.calls[0][0];
        expect(post.content).toBe(TARGET);
        expect(post.allowedMentions).toEqual({ parse: [], repliedUser: false });
        expect(json(post.embeds[0]).image.url).toBe('https://cdn.example.com/commands/whereBeta/picks/femboy_skirt.gif');
        expect(s3.puts).toHaveLength(0);
    });

    it('allows one gif per post, even after a restart', async () => {
        await handleWhereBetaInteraction(interact(`wb:send:live:${POST_ID}:maid`, grims));
        getWhereBetaVotesService().reset();

        const second = interact(`wb:send:live:${POST_ID}:skirt`, grims);
        await handleWhereBetaInteraction(second);
        const reopen = interact('wb:pick:live', grims);
        await handleWhereBetaInteraction(reopen);
        const otherPost = interact('wb:send:live:post-2:skirt', grims);
        await handleWhereBetaInteraction(otherPost);

        expect(second.channel.send).not.toHaveBeenCalled();
        expect(second.editReply).toHaveBeenCalledWith({
            content: expect.stringContaining('already been delivered'),
            embeds: [],
            components: [],
        });
        expect(reopen.reply).toHaveBeenCalledWith({ content: expect.stringContaining('already been delivered'), ...ephemeral });
        expect(otherPost.channel.send).toHaveBeenCalledTimes(1);
    });

    it('sends once when Send it is pressed twice at the same moment', async () => {
        const a = interact(`wb:send:live:${POST_ID}:maid`, grims);
        const b = interact(`wb:send:live:${POST_ID}:maid`, grims);

        await Promise.all([handleWhereBetaInteraction(a), handleWhereBetaInteraction(b)]);

        expect(a.channel.send.mock.calls.length + b.channel.send.mock.calls.length).toBe(1);
    });

    it('keeps the votes on the post when the pick is saved', async () => {
        await handleWhereBetaInteraction(interact('wb:agree:live'));
        await handleWhereBetaInteraction(interact(`wb:send:live:${POST_ID}:maid`, grims));
        expect(storedVotes(s3).posts[POST_ID]).toMatchObject({ voters: [MEMBER_ID], pickSent: true });
        expect(storedVotes(s3).totalAgrees).toBe(1);
    });

    it('gives the pick back if the gif fails to send, so Grims can retry', async () => {
        const failing = interact(`wb:send:live:${POST_ID}:maid`, grims);
        failing.channel.send.mockRejectedValue(new Error('Missing Permissions'));

        await handleWhereBetaInteraction(failing);

        expect(failing.editReply).toHaveBeenCalledWith({ content: expect.stringContaining("didn't go out") });
        expect(storedVotes(s3).posts[POST_ID].pickSent).toBeUndefined();

        const retry = interact(`wb:send:live:${POST_ID}:maid`, grims);
        await handleWhereBetaInteraction(retry);
        expect(retry.channel.send).toHaveBeenCalledTimes(1);
    });

    it('rejects a gif key that is not in the config without sending', async () => {
        const sendIt = interact(`wb:send:live:${POST_ID}:nope`, grims);
        await handleWhereBetaInteraction(sendIt);
        expect(sendIt.channel.send).not.toHaveBeenCalled();
        expect(sendIt.reply).toHaveBeenCalledWith({ content: expect.any(String), ...ephemeral });
    });

    it('refuses a live Send it pressed in the preview channel', async () => {
        const sendIt = interact(`wb:send:live:${POST_ID}:maid`, { ...grims, ...inPreview });
        await handleWhereBetaInteraction(sendIt);
        expect(sendIt.channel.send).not.toHaveBeenCalled();
        expect(sendIt.reply).toHaveBeenCalledWith({ content: expect.any(String), ...ephemeral });
    });
});
