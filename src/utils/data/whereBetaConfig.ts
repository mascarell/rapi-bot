/**
 * The `where beta` chat command: members ask where the beta is and Rapi pings
 * the developer about it. Home server only. Every id, limit, asset and line
 * the command uses lives here.
 */

import { getCdnUrl } from '../../config/assets.js';
import { HOME_GUILD_ID } from './homeGuild.js';

const isDevelopment = process.env.NODE_ENV === 'development';

/** `live` pings for real; `preview` is the moderators' dry run. */
export type WhereBetaMode = 'live' | 'preview';

export interface WhereBetaGif {
    /** Short stable id. Letters, digits and `_` only. */
    key: string;
    /** Name shown in the picker. */
    label: string;
    /** S3 key, relative to the CDN root. */
    path: string;
}

export const WHERE_BETA_CONFIG = {
    /** Name the command is registered under; also the normalised trigger. */
    COMMAND_NAME: 'where beta',

    GUILD_ID: HOME_GUILD_ID,
    /** Anyone can trigger it here, and the developer is pinged. */
    LIVE_CHANNEL_ID: '1092610373682729111',
    /** Moderators only. Same post, no ping, votes not saved; the picker goes to the moderator. */
    PREVIEW_CHANNEL_ID: '1054762541387096124',

    /** The developer being asked about the beta. */
    TARGET_USER_ID: '240538847434244098',
    /** The member Rapi DMs the gif picker to after a live post; only he may use it. */
    GRIMS_USER_ID: '206171752143912960',

    /** One post per channel in this window, so the ping can't be spammed. */
    COOLDOWN_MS: 60_000,

    /** Grims gets at most one picker DM in this window; live posts inside it send none. */
    GRIMS_DM_COOLDOWN_MS: 5 * 60_000,

    /** Image on the main post. */
    MAIN_GIF_PATH: 'commands/whereBeta/grims_target_vanilla.gif',

    /** What Grims can pick from, one per page of the picker, in this order. */
    GRIMS_GIFS: [
        { key: 'maid', label: 'Maid', path: 'commands/whereBeta/picks/femboy_maid.gif' },
        { key: 'maid_ragequit', label: 'Maid ragequit', path: 'commands/whereBeta/picks/femboy_maid_ragequit.gif' },
        { key: 'skirt', label: 'Skirt', path: 'commands/whereBeta/picks/femboy_skirt.gif' },
    ] as readonly WhereBetaGif[],

    /** The ask counter and the agree votes, as one JSON document. */
    S3_VOTES_KEY: isDevelopment
        ? 'data/where-beta/dev-where-beta-votes.json'
        : 'data/where-beta/where-beta-votes.json',
    VOTES_CACHE_TTL_MS: 5 * 60_000,
    /** Voter lists are kept for this many posts; the all-time total is kept forever. */
    MAX_TRACKED_POSTS: 200,

    EMBED_TITLE: 'Where beta?',
    /** Name of the embed field showing how many times it has been asked. */
    ASKED_FIELD_NAME: 'Beta requests filed',
    EMBED_COLOR: 0xE74C3C,
    AGREE_EMOJI: '👍',
    AGREE_LABEL: 'Agree with Rapi',
    PICK_EMOJI: '🎯',
    PICK_LABEL: "Grims' pick",
} as const;

/**
 * Rapi's lines; one is picked at random per post.
 *
 * A line may use two optional placeholders (see `formatWhereBetaLine`):
 * - `{dev}`: a mention of the developer. Inside an embed it shows his name
 *   without pinging him (the ping is in the message itself).
 * - `{count}`: how many times `where beta` has been asked, this time included.
 *   A line with `{count}` is skipped when the count can't be read.
 */
export const WHERE_BETA_LINES: readonly string[] = [
    'Commander. Shift Up ships a new event every two weeks. {dev} has shipped zero betas in the same window. I checked twice.',
    '{dev}, Shift Up built NIKKE *and* Stellar Blade. You built a channel full of people asking where the beta is.',
    "Anniversary update: on time. Summer event: on time. Collab: on time. {dev}'s beta: loading.",
    "Shift Up's dev note is out. {dev}'s is two words long, and both of them are 'soon'.",
    'Shift Up compensates for extended maintenance with gems. {dev} compensates with silence.',
    "Extended maintenance? No, Commander. That's just {dev}'s normal release schedule.",
    'Status report: the beta has sat in the Outpost so long, Anis started charging it rent.',
    "I ran the beta through the Simulation Room. It didn't load.",
    'Neon asked if the beta has more firepower. I told her it has more delays.',
    "Syuen would have sold the beta by now. Twice. {dev} hasn't even sold us a date.",
    'Shifty refused to announce this one, Commander. She only announces things that exist.',
    'Recon complete. No beta detected in this sector. Possibly a Lost Relic.',
    "Red Hood held off the Rapture alone. {dev} can't hold off a version bump.",
    "The beta's pity is at 200 pulls, and we still don't have it.",
    "Even Anis gets out of bed on payday. What's your excuse, {dev}?",
    'The Rapture advance faster than this release.',
    'Beta request #{count} logged, {dev}. Filed with the other ones. In the bin.',
    'This channel has asked {count} times. The Rapture have attacked fewer times this month.',
    '{count} requests, Commander. At this point the beta is a Raid Boss, and {dev} is the one hiding from it.',
    "I'm a Nikke, {dev}. I follow orders. Here's one: ship the beta. Request #{count}.",
];

/** Fill a line's `{dev}` and `{count}` placeholders. Either may be absent or repeated. */
export function formatWhereBetaLine(line: string, values: { count: number | null }): string {
    return line
        .replace(/\{dev\}/g, `<@${WHERE_BETA_CONFIG.TARGET_USER_ID}>`)
        .replace(/\{count\}/g, values.count === null ? '?' : String(values.count));
}

/** `where beta`, any case, with optional trailing `?` and `!`. */
const TRIGGER = /^where\s+beta[?!]*$/i;

/** Whether a message's text is the `where beta` trigger. */
export function isWhereBetaTrigger(content: string): boolean {
    return TRIGGER.test(content.trim());
}

/** Which mode a channel runs in, or null where the command does nothing. */
export function whereBetaModeFor(guildId: string | null | undefined, channelId: string): WhereBetaMode | null {
    if (guildId !== WHERE_BETA_CONFIG.GUILD_ID) return null;
    if (channelId === WHERE_BETA_CONFIG.LIVE_CHANNEL_ID) return 'live';
    if (channelId === WHERE_BETA_CONFIG.PREVIEW_CHANNEL_ID) return 'preview';
    return null;
}

/** CDN URL of the image on the main post. */
export function whereBetaMainGifUrl(): string {
    return getCdnUrl(WHERE_BETA_CONFIG.MAIN_GIF_PATH);
}

/** CDN URL of one of Grims' gifs. */
export function whereBetaGifUrl(gif: WhereBetaGif): string {
    return getCdnUrl(gif.path);
}
