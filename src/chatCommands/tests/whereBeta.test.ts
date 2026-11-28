/**
 * The `where beta` chat command, its Agree button and the picker Rapi DMs
 * afterwards. S3 is a fake bucket; the votes service on top of it is the real one. Messages and interactions are
 * scripted objects in the style of redeemCouponButton.test.ts.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ComponentType, MessageFlags, PermissionFlagsBits } from 'discord.js';

vi.stubEnv('CDN_DOMAIN_URL', 'https://cdn.example.com');

const send = vi.fn();
vi.mock('../../utils/cdn/config', () => ({
    s3Client: { send: (...args: unknown[]) => send(...args) },
    S3_BUCKET: 'test-bucket',
}));
const warnings = vi.fn();
vi.mock('../../utils/logger.js', () => ({
    logger: new Proxy({}, {
        get: (_, level) => (level === 'warning' ? (...args: unknown[]) => warnings(...args) : () => undefined),
    }),
}));

import {
    buildPickerPage,
    buildPickPost,
    buildWhereBetaPost,
    canRunWhereBeta,
    handleWhereBetaInteraction,
    parseWhereBetaId,
    PickerTarget,
    pickWhereBetaLine,
    resetWhereBetaCooldowns,
    validatePicker,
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
const OTHER_POST_ID = '400000000000000002';
const DM_CHANNEL_ID = '500000000000000001';
const POST_URL = `https://discord.com/channels/${CONFIG.GUILD_ID}/${CONFIG.LIVE_CHANNEL_ID}/${POST_ID}`;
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
    const grimsSend = vi.fn().mockResolvedValue({});
    return {
        guild: { id: opts.guildId ?? CONFIG.GUILD_ID },
        channel: { id: opts.channelId ?? CONFIG.LIVE_CHANNEL_ID },
        author: { id: MEMBER_ID, bot: false, send: vi.fn().mockResolvedValue({}) },
        client: { users: { fetch: vi.fn(async (id: string) => ({ id, send: grimsSend })) } },
        /** What Grims is sent, once the client has looked him up. */
        grimsSend,
        member: {
            id: MEMBER_ID,
            guild: { ownerId: 'owner-1' },
            permissions: { has: (p: bigint) => opts.moderator === true && p === PermissionFlagsBits.ModerateMembers },
            roles: { cache: { some: () => false } },
        },
        reply: vi.fn().mockResolvedValue({ id: POST_ID, url: POST_URL }),
    } as any;
}

/**
 * A press on a button: on the post by default, or in a DM with `inDm`.
 * `target` is the channel the client hands back when asked for one by id.
 */
function interact(customId: string, opts: {
    userId?: string;
    guildId?: string | null;
    channelId?: string;
    messageId?: string;
} = {}) {
    const channelId = opts.channelId ?? CONFIG.LIVE_CHANNEL_ID;
    const target = { isSendable: () => true, send: vi.fn().mockResolvedValue({}) };
    const post = buildWhereBetaPost(
        whereBetaModeFor(CONFIG.GUILD_ID, channelId) ?? 'live',
        { timesAsked: 47, totalAgrees: 0 },
        'A line.',
    );
    return {
        customId,
        user: { id: opts.userId ?? MEMBER_ID },
        guildId: 'guildId' in opts ? opts.guildId : CONFIG.GUILD_ID,
        channelId,
        channel: { isSendable: () => true, send: vi.fn().mockResolvedValue({}) },
        client: { channels: { fetch: vi.fn(async () => target) } },
        target,
        message: { id: opts.messageId ?? POST_ID, embeds: post.embeds.map(e => e.toJSON()) },
        replied: false,
        deferred: false,
        reply: vi.fn(async function (this: any) { this.replied = true; }),
        update: vi.fn(async function (this: any) { this.replied = true; }),
        deferUpdate: vi.fn(async function (this: any) { this.deferred = true; }),
        editReply: vi.fn().mockResolvedValue({}),
        followUp: vi.fn().mockResolvedValue({}),
    } as any;
}

const inPreview = { channelId: CONFIG.PREVIEW_CHANNEL_ID };
const inDm = { guildId: null, channelId: DM_CHANNEL_ID };
const grimsInDm = { ...inDm, userId: CONFIG.GRIMS_USER_ID };
const modInDm = { ...inDm, userId: MEMBER_ID };
/** The picker Grims gets for a live post, and the one a moderator gets for a preview. */
const livePicker: PickerTarget = {
    mode: 'live',
    channelId: CONFIG.LIVE_CHANNEL_ID,
    postId: POST_ID,
    userId: CONFIG.GRIMS_USER_ID,
};
const previewPicker: PickerTarget = {
    mode: 'preview',
    channelId: CONFIG.PREVIEW_CHANNEL_ID,
    postId: POST_ID,
    userId: MEMBER_ID,
};
/** A picker custom id, written out the way the format is documented. */
const pickerId = (action: string, t: PickerTarget, page: number) =>
    `wb:${action}:${t.mode}:${t.channelId}:${t.postId}:${t.userId}:${page}`;
const json = (builder: any) => builder.toJSON();
/** The buttons of a post or of an `update` payload (its last row). */
const buttons = (payload: any) => json(payload.components.at(-1)).components;
/** Every button of a message, across its rows. */
const allButtons = (payload: any) => payload.components.flatMap((row: any) => json(row).components);
const storedVotes = (s3: { stored: string | null }) => JSON.parse(s3.stored ?? '{}');
/** A votes document as S3 holds it. */
const document = (timesAsked: number, totalAgrees: number) =>
    JSON.stringify({ schemaVersion: 1, timesAsked, totalAgrees, posts: {}, lastUpdated: '' });
const askedField = (embed: any) => (embed.fields ?? []).find((f: any) => f.name === CONFIG.ASKED_FIELD_NAME);

let s3: ReturnType<typeof fakeS3>;

beforeEach(() => {
    send.mockReset();
    warnings.mockReset();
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
        expect(command.exemptFromRateLimit).toBe(true);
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
        expect(buttons(post).map((b: any) => b.custom_id)).toEqual(['wb:agree:preview']);
    });

    it('carries a line, the gif, the all-time total and the Agree button', async () => {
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
        expect(buttons(post)).toHaveLength(1);
        expect(buttons(post)[0]).toMatchObject({
            custom_id: 'wb:agree:live',
            label: `${CONFIG.AGREE_LABEL} · 0`,
            emoji: { name: CONFIG.AGREE_EMOJI },
        });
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
    it('parses the post button', () => {
        expect(parseWhereBetaId('wb:agree:live')).toEqual({ action: 'agree', mode: 'live' });
        expect(parseWhereBetaId('wb:agree:preview')).toEqual({ action: 'agree', mode: 'preview' });
    });

    it.each(['prev', 'next', 'send', 'skip'] as const)('parses a picker %s id back into what built it', action => {
        const page = buildPickerPage(livePicker, 2);
        const id = allButtons(page).map((b: any) => b.custom_id).find((c: string) => c.startsWith(`wb:${action}:`));
        expect(parseWhereBetaId(id)).toEqual({ action, target: livePicker, page: 2 });
    });

    it.each([
        'coupon:copy:czn:CODE',
        'wb',
        'wb:page',
        'wb:explode:live',
        'wb:agree:staging',
        'wb:agree:live:extra',
        'wb:send:live',
        `wb:send:live:${CONFIG.LIVE_CHANNEL_ID}:${POST_ID}:${CONFIG.GRIMS_USER_ID}`,
        `wb:send:live:${CONFIG.LIVE_CHANNEL_ID}:${POST_ID}:${CONFIG.GRIMS_USER_ID}:0:extra`,
        `wb:send:live:${CONFIG.LIVE_CHANNEL_ID}:${POST_ID}:${CONFIG.GRIMS_USER_ID}:-1`,
        `wb:send:live:${CONFIG.LIVE_CHANNEL_ID}:${POST_ID}:${CONFIG.GRIMS_USER_ID}:one`,
        `wb:send:live:not-a-channel:${POST_ID}:${CONFIG.GRIMS_USER_ID}:0`,
        `wb:send:live:${CONFIG.LIVE_CHANNEL_ID}:../etc:${CONFIG.GRIMS_USER_ID}:0`,
        `wb:send:live:${CONFIG.LIVE_CHANNEL_ID}:${POST_ID}:@everyone:0`,
        `wb:send:staging:${CONFIG.LIVE_CHANNEL_ID}:${POST_ID}:${CONFIG.GRIMS_USER_ID}:0`,
    ])('rejects %j', id => {
        expect(parseWhereBetaId(id)).toBeNull();
    });

    it('stays within the 100 characters Discord allows, with the longest ids there can be', () => {
        const longest = '9'.repeat(20); // a snowflake is a 64-bit number: 20 digits at most
        const target: PickerTarget = { mode: 'preview', channelId: longest, postId: longest, userId: longest };
        for (let page = 0; page < CONFIG.GRIMS_GIFS.length; page++) {
            for (const button of allButtons(buildPickerPage(target, page))) {
                expect(button.custom_id.length).toBeLessThanOrEqual(100);
            }
        }
        // And such an id still reads back.
        const id = allButtons(buildPickerPage(target, 0)).find((b: any) => b.custom_id.startsWith('wb:send:')).custom_id;
        expect(parseWhereBetaId(id)).toEqual({ action: 'send', target, page: 0 });
        expect('wb:agree:preview'.length).toBeLessThanOrEqual(100);
    });

    it('gives every button on a page its own id', () => {
        const ids = allButtons(buildPickerPage(livePicker, 0)).map((b: any) => b.custom_id);
        expect(new Set(ids).size).toBe(ids.length);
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
        expect(buttons(update).map((b: any) => b.custom_id)).toEqual(['wb:agree:live']);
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
        const inDm = interact('wb:agree:live', { guildId: null, channelId: DM_CHANNEL_ID });

        for (const press of [liveIdInPreview, previewIdInLive, elsewhere, inDm]) {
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

    it('drops the retired pick button from an older post when someone agrees', async () => {
        const press = interact('wb:agree:live');
        await handleWhereBetaInteraction(press);
        const ids = buttons(press.update.mock.calls[0][0]).map((b: any) => b.custom_id);
        expect(ids.some((id: string) => id.startsWith('wb:pick'))).toBe(false);
    });

    it('answers the retired pick button on an older post without doing anything', async () => {
        const press = interact('wb:pick:live', { userId: CONFIG.GRIMS_USER_ID });
        await handleWhereBetaInteraction(press);
        expect(press.reply).toHaveBeenCalledWith({ content: expect.stringContaining('retired'), ...ephemeral });
        expect(press.client.channels.fetch).not.toHaveBeenCalled();
    });
});

describe('the picker DM', () => {
    it('goes to Grims after a live post, with the request number, a link to the post and page 1', async () => {
        s3.stored = document(46, 0);
        const msg = message();

        await command.execute(msg);

        expect(msg.client.users.fetch).toHaveBeenCalledWith(CONFIG.GRIMS_USER_ID);
        expect(msg.grimsSend).toHaveBeenCalledTimes(1);
        expect(msg.author.send).not.toHaveBeenCalled();
        const dm = msg.grimsSend.mock.calls[0][0];
        expect(dm.content).toContain('asked about again');
        expect(dm.content).toContain('#47');
        expect(dm.content).toContain(POST_URL);
        expect(json(dm.embeds[0]).title).toContain('Maid (1/3)');
        expect(parseWhereBetaId(allButtons(dm)[0].custom_id)).toMatchObject({
            target: {
                mode: 'live',
                channelId: CONFIG.LIVE_CHANNEL_ID,
                postId: POST_ID,
                userId: CONFIG.GRIMS_USER_ID,
            },
            page: 0,
        });
    });

    it('is sent after the post, not before', async () => {
        const order: string[] = [];
        const msg = message();
        msg.reply.mockImplementation(async () => { order.push('post'); return { id: POST_ID, url: POST_URL }; });
        msg.grimsSend.mockImplementation(async () => { order.push('dm'); return {}; });

        await command.execute(msg);

        expect(order).toEqual(['post', 'dm']);
    });

    it('leaves the public post with the Agree button only', async () => {
        const msg = message();
        await command.execute(msg);
        const post = msg.reply.mock.calls[0][0];
        expect(post.components).toHaveLength(1);
        expect(buttons(post).map((b: any) => b.custom_id)).toEqual(['wb:agree:live']);
    });

    it('goes to the moderator who asked, not Grims, for a preview', async () => {
        const msg = message({ ...inPreview, moderator: true });

        await command.execute(msg);

        expect(msg.author.send).toHaveBeenCalledTimes(1);
        expect(msg.grimsSend).not.toHaveBeenCalled();
        expect(msg.client.users.fetch).not.toHaveBeenCalled();
        const dm = msg.author.send.mock.calls[0][0];
        expect(dm.content).toContain('Preview');
        expect(parseWhereBetaId(allButtons(dm)[0].custom_id)).toMatchObject({
            target: { mode: 'preview', channelId: CONFIG.PREVIEW_CHANNEL_ID, postId: POST_ID, userId: MEMBER_ID },
        });
    });

    it('falls back to a built link when the post has no url, and omits an unknown request number', async () => {
        send.mockRejectedValue(new Error('S3 is down'));
        const msg = message();
        msg.reply.mockResolvedValue({ id: POST_ID });

        await command.execute(msg);

        const dm = msg.grimsSend.mock.calls[0][0];
        expect(dm.content).toContain(`https://discord.com/channels/${CONFIG.GUILD_ID}/${CONFIG.LIVE_CHANNEL_ID}/${POST_ID}`);
        expect(dm.content).not.toContain('#');
    });

    it('sends Grims at most one DM per throttle window, however many posts land in it', async () => {
        vi.useFakeTimers();
        const sends: number[] = [];
        const postAt = async (advanceMs: number) => {
            vi.advanceTimersByTime(advanceMs);
            const msg = message();
            await command.execute(msg);
            expect(msg.reply).toHaveBeenCalledTimes(1); // the post always goes out
            sends.push(msg.grimsSend.mock.calls.length);
        };

        await postAt(0);                                  // t = 0: DM
        await postAt(CONFIG.COOLDOWN_MS);                 // inside the window: no DM
        await postAt(CONFIG.COOLDOWN_MS);                 // still inside: no DM
        await postAt(CONFIG.GRIMS_DM_COOLDOWN_MS - 2 * CONFIG.COOLDOWN_MS - 1); // 1 ms short: no DM
        await postAt(CONFIG.COOLDOWN_MS);                 // past the window: DM

        expect(sends).toEqual([1, 0, 0, 0, 1]);
        expect(CONFIG.GRIMS_DM_COOLDOWN_MS).toBe(5 * 60_000);
    });

    it('does not throttle preview DMs, and a preview does not use up Grims\' window', async () => {
        vi.useFakeTimers();
        const first = message({ ...inPreview, moderator: true });
        await command.execute(first);
        vi.advanceTimersByTime(CONFIG.COOLDOWN_MS);
        const second = message({ ...inPreview, moderator: true });
        await command.execute(second);
        const live = message();
        await command.execute(live);

        expect(first.author.send).toHaveBeenCalledTimes(1);
        expect(second.author.send).toHaveBeenCalledTimes(1);
        expect(live.grimsSend).toHaveBeenCalledTimes(1);
    });

    it.each([
        ['his DMs are closed', (msg: any) => msg.grimsSend.mockRejectedValue(Object.assign(new Error('Cannot send messages to this user'), { code: 50007 }))],
        ['he cannot be fetched', (msg: any) => msg.client.users.fetch.mockRejectedValue(new Error('Unknown User'))],
    ])('still posts, and does not throw, when %s', async (_, breakDm) => {
        const msg = message();
        breakDm(msg);

        await expect(command.execute(msg)).resolves.toBeUndefined();

        expect(msg.reply).toHaveBeenCalledTimes(1);
        expect(msg.reply.mock.calls[0][0].content).toBe(TARGET);
        expect(storedVotes(s3).timesAsked).toBe(1);
    });

    it('logs a warning when the DM fails', async () => {
        const msg = message();
        msg.grimsSend.mockRejectedValue(new Error('Cannot send messages to this user'));
        await command.execute(msg);
        expect(warnings).toHaveBeenCalled();
    });

    it('tries again on the next post after a failed DM instead of waiting out the window', async () => {
        vi.useFakeTimers();
        const failing = message();
        failing.grimsSend.mockRejectedValue(new Error('Cannot send messages to this user'));
        await command.execute(failing);
        vi.advanceTimersByTime(CONFIG.COOLDOWN_MS);
        const next = message();

        await command.execute(next);

        expect(next.grimsSend).toHaveBeenCalledTimes(1);
    });

    it('sends no DM for a message that was ignored', async () => {
        const wrongChannel = message({ channelId: OTHER_CHANNEL_ID, moderator: true });
        const notMod = message({ ...inPreview });
        await command.execute(wrongChannel);
        await command.execute(notMod);
        await command.execute(message());
        const onCooldown = message();
        await command.execute(onCooldown);

        for (const msg of [wrongChannel, notMod, onCooldown]) {
            expect(msg.grimsSend).not.toHaveBeenCalled();
            expect(msg.author.send).not.toHaveBeenCalled();
        }
    });
});

describe('the picker pages', () => {
    it.each(CONFIG.GRIMS_GIFS.map((gif, i) => [gif.label, i, gif] as const))(
        'shows %s on its own page as the embed image',
        (label, index, gif) => {
            const page = buildPickerPage(livePicker, index);
            const embed = json(page.embeds[0]);
            expect(embed.title).toContain(`${label} (${index + 1}/${CONFIG.GRIMS_GIFS.length})`);
            expect(embed.image.url).toBe(`https://cdn.example.com/${gif.path}`);
            expect(embed.thumbnail).toBeUndefined();
            expect(embed.footer.text).toBe('3 gifs in total');
        }
    );

    it('has ◀, the page, ▶, then Send this one and Skip, and no menu', () => {
        const page = buildPickerPage(livePicker, 1);
        expect(page.components).toHaveLength(2);
        expect(allButtons(page).map((b: any) => b.label)).toEqual(['◀', 'Page 2 of 3', '▶', 'Send this one', 'Skip']);
        expect(allButtons(page).every((b: any) => b.type === ComponentType.Button)).toBe(true);
        expect(allButtons(page).map((b: any) => b.disabled === true)).toEqual([false, true, false, false, false]);
    });

    it('labels the three gifs as configured', () => {
        expect(CONFIG.GRIMS_GIFS.map(g => g.label)).toEqual(['Maid', 'Maid ragequit', 'Skirt']);
    });

    it('marks a preview picker in the footer', () => {
        expect(json(buildPickerPage(previewPicker, 0).embeds[0]).footer.text).toBe('Preview · 3 gifs in total');
    });

    const titleAfter = async (action: 'prev' | 'next', from: number) => {
        const press = interact(pickerId(action, livePicker, from), grimsInDm);
        await handleWhereBetaInteraction(press);
        expect(press.update).toHaveBeenCalledTimes(1);
        return json(press.update.mock.calls[0][0].embeds[0]).title as string;
    };

    it('▶ moves forward and wraps from the last page to the first', async () => {
        expect(await titleAfter('next', 0)).toContain('Maid ragequit (2/3)');
        expect(await titleAfter('next', 1)).toContain('Skirt (3/3)');
        expect(await titleAfter('next', 2)).toContain('Maid (1/3)');
    });

    it('◀ moves back and wraps from the first page to the last', async () => {
        expect(await titleAfter('prev', 2)).toContain('Maid ragequit (2/3)');
        expect(await titleAfter('prev', 1)).toContain('Maid (1/3)');
        expect(await titleAfter('prev', 0)).toContain('Skirt (3/3)');
    });

    it('carries the target through a page turn and arms Send with the page shown', async () => {
        const press = interact(pickerId('next', previewPicker, 0), { ...modInDm });

        await handleWhereBetaInteraction(press);

        const page = press.update.mock.calls[0][0];
        const sendId = allButtons(page).find((b: any) => b.label === 'Send this one').custom_id;
        expect(parseWhereBetaId(sendId)).toEqual({ action: 'send', target: previewPicker, page: 1 });
        // Turning a page posts nothing and leaves the DM's text alone.
        expect(page.content).toBeUndefined();
        expect(press.client.channels.fetch).not.toHaveBeenCalled();
        expect(s3.puts).toHaveLength(0);
    });

    it('treats an out-of-range page as wrapped, never as a missing gif', () => {
        expect(json(buildPickerPage(livePicker, 3).embeds[0]).title).toContain('Maid (1/3)');
        expect(json(buildPickerPage(livePicker, -1).embeds[0]).title).toContain('Skirt (3/3)');
        expect(json(buildPickPost('live', 7).embeds[0]).image.url).toContain('femboy_maid_ragequit.gif');
    });
});

describe('who may use a picker', () => {
    const everyAction = ['prev', 'next', 'send', 'skip'] as const;

    const expectRefused = (press: any) => {
        expect(press.reply).toHaveBeenCalledTimes(1);
        expect(press.reply).toHaveBeenCalledWith({
            content: 'Only Grims gets to choose the punishment, Commander.',
            ...ephemeral,
        });
        expect(press.update).not.toHaveBeenCalled();
        expect(press.deferUpdate).not.toHaveBeenCalled();
        expect(press.editReply).not.toHaveBeenCalled();
        expect(press.client.channels.fetch).not.toHaveBeenCalled();
        expect(press.target.send).not.toHaveBeenCalled();
        expect(s3.puts).toHaveLength(0);
    };

    it.each(everyAction)('refuses %s from anyone but the member the picker was sent to', async action => {
        const press = interact(pickerId(action, livePicker, 0), { ...inDm, userId: MEMBER_ID });
        await handleWhereBetaInteraction(press);
        expectRefused(press);
    });

    it.each(everyAction)('refuses %s from the developer himself', async action => {
        const press = interact(pickerId(action, livePicker, 0), { ...inDm, userId: CONFIG.TARGET_USER_ID });
        await handleWhereBetaInteraction(press);
        expectRefused(press);
    });

    it.each(everyAction)('refuses a live %s whose encoded user is not Grims, even pressed by that user', async action => {
        const forged: PickerTarget = { ...livePicker, userId: MEMBER_ID };
        const press = interact(pickerId(action, forged, 0), { ...inDm, userId: MEMBER_ID });
        await handleWhereBetaInteraction(press);
        expectRefused(press);
    });

    it.each(everyAction)('refuses a preview %s from someone other than the moderator it was sent to', async action => {
        const press = interact(pickerId(action, previewPicker, 0), { ...inDm, userId: CONFIG.GRIMS_USER_ID });
        await handleWhereBetaInteraction(press);
        expectRefused(press);
    });

    it.each([
        ['an arbitrary channel in live mode', { ...livePicker, channelId: OTHER_CHANNEL_ID }, grimsInDm],
        ['the preview channel in live mode', { ...livePicker, channelId: CONFIG.PREVIEW_CHANNEL_ID }, grimsInDm],
        ['the live channel in preview mode', { ...previewPicker, channelId: CONFIG.LIVE_CHANNEL_ID }, modInDm],
        ['an arbitrary channel in preview mode', { ...previewPicker, channelId: OTHER_CHANNEL_ID }, modInDm],
    ] as const)('never posts to %s', async (_, target, presser) => {
        for (const action of everyAction) {
            const press = interact(pickerId(action, target, 0), presser);
            await handleWhereBetaInteraction(press);
            expectRefused(press);
        }
    });

    it('validatePicker allows exactly the configured pairs', () => {
        expect(validatePicker(livePicker, CONFIG.GRIMS_USER_ID)).toBe(true);
        expect(validatePicker(previewPicker, MEMBER_ID)).toBe(true);
        // Grims may preview too, if he is the moderator who asked.
        expect(validatePicker({ ...previewPicker, userId: CONFIG.GRIMS_USER_ID }, CONFIG.GRIMS_USER_ID)).toBe(true);

        expect(validatePicker(livePicker, MEMBER_ID)).toBe(false);
        expect(validatePicker({ ...livePicker, userId: MEMBER_ID }, MEMBER_ID)).toBe(false);
        expect(validatePicker({ ...livePicker, channelId: CONFIG.PREVIEW_CHANNEL_ID }, CONFIG.GRIMS_USER_ID)).toBe(false);
        expect(validatePicker({ ...previewPicker, channelId: CONFIG.LIVE_CHANNEL_ID }, MEMBER_ID)).toBe(false);
        expect(validatePicker({ ...previewPicker, channelId: OTHER_CHANNEL_ID }, MEMBER_ID)).toBe(false);
    });

    it.each(everyAction)('lets Grims through for %s on his live picker', async action => {
        const press = interact(pickerId(action, livePicker, 0), grimsInDm);
        await handleWhereBetaInteraction(press);
        expect(press.reply).not.toHaveBeenCalled();
    });
});

describe('Send this one', () => {
    it('posts just the mention and the gif on that page to the live channel, pinging the developer', async () => {
        const press = interact(pickerId('send', livePicker, 1), grimsInDm);

        await handleWhereBetaInteraction(press);

        // Looked up through the client, by the configured id: the press came from a DM.
        expect(press.client.channels.fetch).toHaveBeenCalledTimes(1);
        expect(press.client.channels.fetch).toHaveBeenCalledWith(CONFIG.LIVE_CHANNEL_ID);
        expect(press.channel.send).not.toHaveBeenCalled(); // never into the DM itself
        expect(press.target.send).toHaveBeenCalledTimes(1);
        const post = press.target.send.mock.calls[0][0];
        expect(post.content).toBe(TARGET);
        expect(post.allowedMentions).toEqual({ users: [CONFIG.TARGET_USER_ID], repliedUser: false });
        expect(post.embeds).toHaveLength(1);
        const embed = json(post.embeds[0]);
        expect(embed.image.url).toBe('https://cdn.example.com/commands/whereBeta/picks/femboy_maid_ragequit.gif');
        expect(embed.title).toBeUndefined();
        expect(embed.description).toBeUndefined();
        expect(post.components).toBeUndefined();
    });

    it('then closes the DM with a confirmation and no components', async () => {
        const press = interact(pickerId('send', livePicker, 0), grimsInDm);

        await handleWhereBetaInteraction(press);

        expect(press.deferUpdate).toHaveBeenCalledTimes(1);
        expect(press.editReply).toHaveBeenCalledWith({
            content: expect.stringContaining('**Maid**'),
            embeds: [],
            components: [],
        });
    });

    it("a moderator's preview Send posts in the preview channel with no ping and saves nothing", async () => {
        const press = interact(pickerId('send', previewPicker, 2), modInDm);

        await handleWhereBetaInteraction(press);

        expect(press.client.channels.fetch).toHaveBeenCalledWith(CONFIG.PREVIEW_CHANNEL_ID);
        const post = press.target.send.mock.calls[0][0];
        expect(post.content).toBe(TARGET);
        expect(post.allowedMentions).toEqual({ parse: [], repliedUser: false });
        expect(json(post.embeds[0]).image.url).toBe('https://cdn.example.com/commands/whereBeta/picks/femboy_skirt.gif');
        expect(s3.puts).toHaveLength(0);
    });

    it('saves the claim in S3 for a live post, keeping its votes', async () => {
        await handleWhereBetaInteraction(interact('wb:agree:live'));

        await handleWhereBetaInteraction(interact(pickerId('send', livePicker, 0), grimsInDm));

        expect(storedVotes(s3).posts[POST_ID]).toMatchObject({ voters: [MEMBER_ID], pickSent: true });
        expect(storedVotes(s3).totalAgrees).toBe(1);
    });

    it('allows one gif per post, even after a restart: the stale DM says so and closes itself', async () => {
        await handleWhereBetaInteraction(interact(pickerId('send', livePicker, 0), grimsInDm));
        getWhereBetaVotesService().reset();

        const again = interact(pickerId('send', livePicker, 2), grimsInDm);
        await handleWhereBetaInteraction(again);
        const paging = interact(pickerId('next', livePicker, 0), grimsInDm);
        await handleWhereBetaInteraction(paging);
        const otherPost = interact(pickerId('send', { ...livePicker, postId: OTHER_POST_ID }, 2), grimsInDm);
        await handleWhereBetaInteraction(otherPost);

        const alreadyDelivered = { content: expect.stringContaining('already been delivered'), embeds: [], components: [] };
        expect(again.target.send).not.toHaveBeenCalled();
        expect(again.editReply).toHaveBeenCalledWith(alreadyDelivered);
        expect(paging.update).toHaveBeenCalledWith(alreadyDelivered);
        expect(otherPost.target.send).toHaveBeenCalledTimes(1);
    });

    it('sends once when Send is pressed twice at the same moment', async () => {
        const a = interact(pickerId('send', livePicker, 0), grimsInDm);
        const b = interact(pickerId('send', livePicker, 0), grimsInDm);

        await Promise.all([handleWhereBetaInteraction(a), handleWhereBetaInteraction(b)]);

        expect(a.target.send.mock.calls.length + b.target.send.mock.calls.length).toBe(1);
    });

    it.each([
        ['the gif fails to send', (press: any) => press.target.send.mockRejectedValue(new Error('Missing Permissions'))],
        ['the channel cannot be fetched', (press: any) => press.client.channels.fetch.mockRejectedValue(new Error('Unknown Channel'))],
        ['the channel is gone', (press: any) => press.client.channels.fetch.mockResolvedValue(null)],
    ])('gives the pick back when %s, and keeps the picker so he can retry', async (_, breakSend) => {
        const failing = interact(pickerId('send', livePicker, 0), grimsInDm);
        breakSend(failing);

        await handleWhereBetaInteraction(failing);

        expect(failing.editReply).toHaveBeenCalledWith({ content: expect.stringContaining("didn't go out") });
        expect(storedVotes(s3).posts[POST_ID].pickSent).toBeUndefined();

        const retry = interact(pickerId('send', livePicker, 0), grimsInDm);
        await handleWhereBetaInteraction(retry);
        expect(retry.target.send).toHaveBeenCalledTimes(1);
        expect(storedVotes(s3).posts[POST_ID].pickSent).toBe(true);
    });

    it('releases a preview claim in memory too', async () => {
        const failing = interact(pickerId('send', previewPicker, 0), modInDm);
        failing.target.send.mockRejectedValue(new Error('Missing Permissions'));
        await handleWhereBetaInteraction(failing);

        const retry = interact(pickerId('send', previewPicker, 0), modInDm);
        await handleWhereBetaInteraction(retry);
        const third = interact(pickerId('send', previewPicker, 0), modInDm);
        await handleWhereBetaInteraction(third);

        expect(retry.target.send).toHaveBeenCalledTimes(1);
        expect(third.target.send).not.toHaveBeenCalled();
        expect(s3.puts).toHaveLength(0);
    });

    it('apologises without posting when the claim cannot be saved', async () => {
        send.mockRejectedValue(new Error('S3 is down'));
        const press = interact(pickerId('send', livePicker, 0), grimsInDm);

        await handleWhereBetaInteraction(press);

        expect(press.target.send).not.toHaveBeenCalled();
        expect(press.followUp).toHaveBeenCalledWith({ content: expect.stringContaining('something went wrong'), ...ephemeral });
    });
});

describe('Skip', () => {
    it('closes the DM, posts nothing and leaves the post open to nobody else', async () => {
        const press = interact(pickerId('skip', livePicker, 1), grimsInDm);

        await handleWhereBetaInteraction(press);

        expect(press.update).toHaveBeenCalledWith({
            content: expect.stringContaining('Nothing was sent'),
            embeds: [],
            components: [],
        });
        expect(press.client.channels.fetch).not.toHaveBeenCalled();
        expect(press.target.send).not.toHaveBeenCalled();
        expect(s3.puts).toHaveLength(0);
    });
});
