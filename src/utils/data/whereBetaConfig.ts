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
    /** Short id carried in button custom ids. Letters, digits and `_` only. */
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
    /** Moderators only. Same post, no ping, votes not saved. */
    PREVIEW_CHANNEL_ID: '1054762541387096124',

    /** The developer being asked about the beta. */
    TARGET_USER_ID: '240538847434244098',
    /** The only member who may choose the follow-up gif. */
    GRIMS_USER_ID: '206171752143912960',

    /** One post per channel in this window, so the ping can't be spammed. */
    COOLDOWN_MS: 60_000,

    /** Image on the main post. */
    MAIN_GIF_PATH: 'commands/whereBeta/grims_target_vanilla.gif',

    /** What Grims can pick from, in menu order. */
    GRIMS_GIFS: [
        { key: 'maid', label: 'Maid', path: 'commands/whereBeta/picks/femboy_maid.gif' },
        { key: 'maid_ragequit', label: 'Maid ragequit', path: 'commands/whereBeta/picks/femboy_maid_ragequit.gif' },
        { key: 'skirt', label: 'Skirt', path: 'commands/whereBeta/picks/femboy_skirt.gif' },
    ] as readonly WhereBetaGif[],

    /** Agree votes, as one JSON document. */
    S3_VOTES_KEY: isDevelopment
        ? 'data/where-beta/dev-where-beta-votes.json'
        : 'data/where-beta/where-beta-votes.json',
    VOTES_CACHE_TTL_MS: 5 * 60_000,
    /** Voter lists are kept for this many posts; the all-time total is kept forever. */
    MAX_TRACKED_POSTS: 200,

    EMBED_TITLE: 'Where beta?',
    EMBED_COLOR: 0xE74C3C,
    AGREE_EMOJI: '👍',
    AGREE_LABEL: 'Agree with Rapi',
    PICK_EMOJI: '🎯',
    PICK_LABEL: "Grims' pick",
} as const;

/**
 * Rapi's lines. `{target}` becomes a mention of the developer; inside an embed
 * that shows his name without pinging him (the ping is in the message itself).
 */
export const WHERE_BETA_LINES: readonly string[] = [
    'Commander, Shift Up shipped a new event, a collab and three Nikkes this week. {target} shipped a commit message.',
    'Intel report: the beta remains classified. Possibly because it does not exist.',
    "I've seen Rapture advance faster than this release.",
    'Status report on the beta, Commander: no change. As with the previous forty reports.',
    'Shift Up completed an anniversary event in the time {target} spent renaming a variable.',
    'Commander, I asked {target} for an estimate. I was told "soon". I have logged it beside the other "soon"s.',
    'The Ark was built faster than this beta. I checked the records.',
    'Shift Up delays a patch by one day and apologises with ten pulls. {target} has not offered a single gem.',
    'Reconnaissance complete. No beta found on the surface, in the Ark, or in the repository.',
    'Commander, {target} assures me the beta is "almost done". By that measure, so is the war with the Rapture.',
    'Shift Up has a full development team. {target} has one keyboard and, apparently, no deadline.',
    'I have fought alongside mass-produced Nikkes with faster release cycles. Awaiting the beta, {target}.',
];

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

export function findWhereBetaGif(key: string): WhereBetaGif | undefined {
    return WHERE_BETA_CONFIG.GRIMS_GIFS.find(gif => gif.key === key);
}

/** CDN URL of one of Grims' gifs. */
export function whereBetaGifUrl(gif: WhereBetaGif): string {
    return getCdnUrl(gif.path);
}
