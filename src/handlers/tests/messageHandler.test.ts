import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ChannelType } from 'discord.js';

const execute = vi.fn();
const canRun = vi.fn();

vi.mock('../../chatCommands/index.js', () => ({
    getChatCommand: vi.fn((name: string) => {
        if (name === 'where beta') return { name, execute, canRun, exemptFromRateLimit: true };
        return name === 'booba?' || name === 'ccp rules' ? { name, execute } : undefined;
    }),
}));
vi.mock('../../utils/sensitiveTermsChecker.js', () => ({ checkSensitiveTerms: vi.fn() }));
vi.mock('../../services/slurModerationService.js', () => ({
    getSlurModerationService: () => ({ checkMessage: vi.fn() }),
}));
vi.mock('../../services/embedFix/urlFixService.js', () => ({ checkEmbedFixUrls: vi.fn() }));
vi.mock('../coopPingHandler.js', () => ({ checkCoopPing: vi.fn() }));
vi.mock('../../utils/cdn/mediaManager.js', () => ({ getRandomCdnMediaUrl: vi.fn() }));
vi.mock('../../services/uptimeService.js', () => ({
    getUptimeService: () => ({ incrementCommands: vi.fn() }),
}));
vi.mock('../../utils/logger.js', () => ({
    logger: new Proxy({}, { get: () => () => undefined }),
}));
vi.mock('../../utils/util.js', () => ({
    findRoleByName: vi.fn(() => undefined),
    logError: vi.fn(),
    isMessageCommand: () => true,
}));
vi.mock('../../utils/chatCommandRateLimiter.js', () => ({
    CHAT_COMMAND_RATE_LIMIT: { maxCommands: 3, violatorThreshold: 5, timeoutViolations: 8 },
    ChatCommandRateLimiter: {
        check: vi.fn(),
        getRemainingTime: vi.fn(() => 1000),
        getViolationCount: vi.fn(() => 0),
    },
}));

import { ChatCommandRateLimiter } from '../../utils/chatCommandRateLimiter.js';
import { handleMessage } from '../messageHandler';
import { WHERE_BETA_CONFIG } from '../../utils/data/whereBetaConfig';

const RAPI_BOT_CHANNEL_ID = '100000000000000001';
const OTHER_CHANNEL_ID = '100000000000000002';

function textChannel(id: string, name: string) {
    return { id, name, type: ChannelType.GuildText };
}

function setup(opts: { content: string; inChannel: 'rapi-bot' | 'general'; guildHasRapiBot: boolean }) {
    const rapiBot = textChannel(RAPI_BOT_CHANNEL_ID, 'rapi-bot');
    const general = textChannel(OTHER_CHANNEL_ID, 'general');
    const channels = opts.guildHasRapiBot ? [rapiBot, general] : [general];
    const warning = { delete: vi.fn().mockResolvedValue(undefined) };
    const msg: any = {
        content: opts.content,
        mentions: { everyone: false, users: { has: () => false } },
        author: { id: '200000000000000001', bot: false },
        member: { roles: { cache: { has: () => false } } },
        guild: {
            id: '300000000000000001',
            channels: { cache: { find: (fn: (c: any) => boolean) => channels.find(fn) } },
            emojis: { cache: { find: () => undefined } },
        },
        channel: opts.inChannel === 'rapi-bot' ? rapiBot : general,
        reply: vi.fn().mockResolvedValue(warning),
    };
    const bot: any = {
        commands: new Map([
            ['booba?', { name: 'booba?', execute }],
            ['ccp rules', { name: 'ccp rules', execute }],
            [WHERE_BETA_CONFIG.COMMAND_NAME, { name: WHERE_BETA_CONFIG.COMMAND_NAME, execute }],
        ]),
    };
    return { msg, bot };
}

describe('handleMessage chat command gating', () => {
    beforeEach(() => {
        execute.mockReset();
        vi.mocked(ChatCommandRateLimiter.check).mockReset().mockReturnValue(true);
    });

    it('runs a non-ccp command outside #rapi-bot, counted by the limiter', async () => {
        const { msg, bot } = setup({ content: 'booba?', inChannel: 'general', guildHasRapiBot: true });
        await handleMessage(msg, bot);
        expect(ChatCommandRateLimiter.check).toHaveBeenCalledTimes(1);
        expect(execute).toHaveBeenCalledTimes(1);
        expect(msg.reply).not.toHaveBeenCalled();
    });

    it('blocks a spammed non-ccp command outside #rapi-bot and points at #rapi-bot', async () => {
        vi.mocked(ChatCommandRateLimiter.check).mockReturnValue(false);
        const { msg, bot } = setup({ content: 'booba?', inChannel: 'general', guildHasRapiBot: true });
        await handleMessage(msg, bot);
        expect(execute).not.toHaveBeenCalled();
        expect(msg.reply).toHaveBeenCalledWith({
            content: expect.stringContaining(`Use <#${RAPI_BOT_CHANNEL_ID}> for unlimited commands.`),
        });
    });

    it('runs the command inside #rapi-bot without consulting the limiter', async () => {
        const { msg, bot } = setup({ content: 'booba?', inChannel: 'rapi-bot', guildHasRapiBot: true });
        await handleMessage(msg, bot);
        expect(execute).toHaveBeenCalledTimes(1);
        expect(ChatCommandRateLimiter.check).not.toHaveBeenCalled();
    });

    it('runs the command with no limit in a guild without #rapi-bot', async () => {
        const { msg, bot } = setup({ content: 'booba?', inChannel: 'general', guildHasRapiBot: false });
        await handleMessage(msg, bot);
        expect(ChatCommandRateLimiter.check).not.toHaveBeenCalled();
        expect(execute).toHaveBeenCalledTimes(1);
    });

    it('rate-limits a ccp command outside #rapi-bot', async () => {
        const { msg, bot } = setup({ content: 'ccp rules', inChannel: 'general', guildHasRapiBot: true });
        await handleMessage(msg, bot);
        expect(ChatCommandRateLimiter.check).toHaveBeenCalledTimes(1);
        expect(execute).toHaveBeenCalledTimes(1);
    });

    it('times the member out once blocked attempts reach the configured trigger', async () => {
        vi.mocked(ChatCommandRateLimiter.check).mockReturnValue(false);
        vi.mocked(ChatCommandRateLimiter.getViolationCount).mockReturnValue(8);
        const { msg, bot } = setup({ content: 'booba?', inChannel: 'general', guildHasRapiBot: true });
        msg.member.timeout = vi.fn().mockResolvedValue(undefined);
        await handleMessage(msg, bot);
        expect(msg.member.timeout).toHaveBeenCalledWith(300000, expect.stringContaining('8+'));
        expect(execute).not.toHaveBeenCalled();
    });

    it('only warns, without a timeout, one attempt below the trigger', async () => {
        vi.mocked(ChatCommandRateLimiter.check).mockReturnValue(false);
        vi.mocked(ChatCommandRateLimiter.getViolationCount).mockReturnValue(7);
        const { msg, bot } = setup({ content: 'booba?', inChannel: 'general', guildHasRapiBot: true });
        msg.member.timeout = vi.fn();
        await handleMessage(msg, bot);
        expect(msg.member.timeout).not.toHaveBeenCalled();
        expect(msg.reply).toHaveBeenCalledWith({ content: expect.stringContaining('too frequently') });
    });

    it('does not run the command when the limiter says no', async () => {
        vi.mocked(ChatCommandRateLimiter.check).mockReturnValue(false);
        const { msg, bot } = setup({ content: 'ccp rules', inChannel: 'general', guildHasRapiBot: true });
        await handleMessage(msg, bot);
        expect(execute).not.toHaveBeenCalled();
        expect(msg.reply).toHaveBeenCalledWith({
            content: expect.stringContaining('too frequently'),
        });
    });
});

describe('handleMessage and a command tied to a place (where beta)', () => {
    beforeEach(() => {
        execute.mockReset();
        canRun.mockReset().mockReturnValue(true);
        vi.mocked(ChatCommandRateLimiter.check).mockReset().mockReturnValue(true);
        vi.mocked(ChatCommandRateLimiter.getViolationCount).mockReset().mockReturnValue(0);
    });

    it.each(['where beta', 'Where beta??', 'WHERE BETA!', '  where beta?  '])(
        'runs the command for %j without counting it against the spam limit',
        async content => {
            const { msg, bot } = setup({ content, inChannel: 'general', guildHasRapiBot: true });
            await handleMessage(msg, bot);
            expect(canRun).toHaveBeenCalledWith(msg);
            expect(ChatCommandRateLimiter.check).not.toHaveBeenCalled();
            expect(execute).toHaveBeenCalledTimes(1);
        }
    );

    it('does nothing, and counts nothing, where the command says it cannot run', async () => {
        canRun.mockReturnValue(false);
        const { msg, bot } = setup({ content: 'where beta?', inChannel: 'general', guildHasRapiBot: true });
        await handleMessage(msg, bot);
        expect(execute).not.toHaveBeenCalled();
        expect(ChatCommandRateLimiter.check).not.toHaveBeenCalled();
        expect(msg.reply).not.toHaveBeenCalled();
    });

    it('never reaches the limiter, the warning or the timeout, however often it is posted', async () => {
        // A limiter that would refuse everything and report a member far past the timeout trigger.
        vi.mocked(ChatCommandRateLimiter.check).mockReturnValue(false);
        vi.mocked(ChatCommandRateLimiter.getViolationCount).mockReturnValue(99);
        const timeout = vi.fn();

        for (let i = 0; i < 10; i++) {
            const { msg, bot } = setup({ content: 'where beta', inChannel: 'general', guildHasRapiBot: true });
            msg.member.timeout = timeout;
            await handleMessage(msg, bot);
            expect(msg.reply).not.toHaveBeenCalled();
        }

        expect(execute).toHaveBeenCalledTimes(10);
        expect(ChatCommandRateLimiter.check).not.toHaveBeenCalled();
        expect(ChatCommandRateLimiter.getViolationCount).not.toHaveBeenCalled();
        expect(timeout).not.toHaveBeenCalled();
    });

    it('still limits every other chat command in the same channel', async () => {
        const first = setup({ content: 'booba?', inChannel: 'general', guildHasRapiBot: true });
        await handleMessage(first.msg, first.bot);
        expect(ChatCommandRateLimiter.check)
            .toHaveBeenCalledWith(first.msg.guild.id, first.msg.author.id, 'booba?');
        expect(execute).toHaveBeenCalledTimes(1);

        vi.mocked(ChatCommandRateLimiter.check).mockReturnValue(false);
        const blocked = setup({ content: 'booba?', inChannel: 'general', guildHasRapiBot: true });
        await handleMessage(blocked.msg, blocked.bot);
        expect(execute).toHaveBeenCalledTimes(1);
        expect(blocked.msg.reply).toHaveBeenCalledWith({ content: expect.stringContaining('too frequently') });
    });

    it('leaves longer sentences alone', async () => {
        const { msg, bot } = setup({ content: 'so where beta at', inChannel: 'general', guildHasRapiBot: true });
        await handleMessage(msg, bot);
        expect(canRun).not.toHaveBeenCalled();
        expect(execute).not.toHaveBeenCalled();
    });
});
