/**
 * `where beta`: a member asks where the beta is, and Rapi pings the developer
 * with a dry remark, a gif and an "Agree with Rapi" counter. After a live post
 * Rapi DMs Grims a private picker, from which he can send one follow-up gif
 * to the channel.
 *
 * Home server only: one live channel, plus a moderators' preview channel where
 * nobody is pinged, votes aren't saved, and the picker goes to the moderator
 * who asked. Every button is routed by custom id from `discord.ts`, so they
 * keep working after a restart:
 *
 *   wb:agree:<mode>                                          on the post
 *   wb:<prev|next|send|skip>:<mode>:<channelId>:<postId>:<userId>:<page>
 *                                                            on the DM picker
 *
 * A DM has no server or channel to check, so the picker's ids carry where the
 * gif goes and who may press, and `validatePicker` checks all of it against
 * the config on every press.
 */

import {
    ActionRowBuilder,
    ButtonBuilder,
    ButtonInteraction,
    ButtonStyle,
    EmbedBuilder,
    Message,
    MessageFlags,
    MessageMentionOptions,
} from 'discord.js';
import { CommandRegistry } from './types.js';
import { getWhereBetaVotesService, WhereBetaCounts, WhereBetaPostRef } from '../services/whereBetaVotesService.js';
import {
    formatWhereBetaLine,
    WHERE_BETA_CONFIG,
    WHERE_BETA_LINES,
    whereBetaGifUrl,
    whereBetaMainGifUrl,
    WhereBetaMode,
    whereBetaModeFor,
} from '../utils/data/whereBetaConfig.js';
import { EmbedTemplates } from '../utils/embedTemplates.js';
import { isModeratorMember } from '../utils/permissionHelpers.js';
import { logger } from '../utils/logger.js';

/** First segment of every custom id this command owns. */
export const WHERE_BETA_ID_PREFIX = 'wb';

type PickerAction = 'prev' | 'next' | 'send' | 'skip';
const PICKER_ACTIONS: readonly PickerAction[] = ['prev', 'next', 'send', 'skip'];
/** Discord ids: digits only, so nothing else can ride along in a custom id. */
const SNOWFLAKE = /^\d{17,20}$/;

const TARGET_MENTION = `<@${WHERE_BETA_CONFIG.TARGET_USER_ID}>`;

const TEXT = {
    alreadyCounted: 'Already counted, Commander. One agreement per report.',
    notYours: 'Only Grims gets to choose the punishment, Commander.',
    retired: "Grims' pick has moved to a private channel, Commander. This button is retired.",
    pickUsed: 'The punishment for this report has already been delivered, Commander.',
    wrongPlace: "This report isn't active here, Commander.",
    sendFailed: "Commander, the gif didn't go out. Nothing was used up; try again.",
    skipped: 'Standing down. Nothing was sent.',
    failed: 'Commander, something went wrong on my end. Try again in a moment.',
} as const;

// channelId -> when Rapi last posted there
const lastPost = new Map<string, number>();
// When Rapi last sent Grims a picker (live posts only).
let lastGrimsDm = 0;

/** Forget every cooldown (tests). */
export function resetWhereBetaCooldowns(): void {
    lastPost.clear();
    lastGrimsDm = 0;
}

function onCooldown(channelId: string): boolean {
    return Date.now() - (lastPost.get(channelId) ?? 0) < WHERE_BETA_CONFIG.COOLDOWN_MS;
}

/**
 * The mode this message runs in, or null if it should be ignored: wrong
 * server or channel, or the preview channel and the author isn't a moderator.
 */
export function whereBetaModeForMessage(msg: Message): WhereBetaMode | null {
    const mode = whereBetaModeFor(msg.guild?.id, msg.channel.id);
    if (mode === 'preview' && !(msg.member && isModeratorMember(msg.member))) return null;
    return mode;
}

/** Whether `where beta` answers this message at all. Anything else is ignored in silence. */
export function canRunWhereBeta(msg: Message): boolean {
    return whereBetaModeForMessage(msg) !== null && !onCooldown(msg.channel.id);
}

/**
 * A random line with its placeholders filled in. `count` is how many times
 * the beta has been asked for; without it, lines that quote it are left out.
 */
export function pickWhereBetaLine(
    count: number | null,
    random: () => number = Math.random,
    lines: readonly string[] = WHERE_BETA_LINES,
): string {
    const usable = count === null ? lines.filter(line => !line.includes('{count}')) : lines;
    const pool = usable.length > 0 ? usable : lines;
    const line = pool[Math.floor(random() * pool.length)] ?? pool[0];
    return formatWhereBetaLine(line, { count });
}

/** Live pings the developer and nobody else; preview pings nobody. */
function mentionsFor(mode: WhereBetaMode): MessageMentionOptions {
    return mode === 'live'
        ? { users: [WHERE_BETA_CONFIG.TARGET_USER_ID], repliedUser: false }
        : { parse: [], repliedUser: false };
}

function footerText(mode: WhereBetaMode, totalAgrees: number | null): string {
    const total = totalAgrees === null
        ? ''
        : totalAgrees === 1
            ? '1 Commander agrees with Rapi'
            : `${totalAgrees} Commanders agree with Rapi`;
    const preview = mode === 'preview' ? 'Preview' : '';
    return [preview, total].filter(Boolean).join(' · ');
}

/** The button under the post, with the post's current agree count. */
export function buildPostRow(mode: WhereBetaMode, agreeCount: number): ActionRowBuilder<ButtonBuilder> {
    return new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
            .setCustomId(`${WHERE_BETA_ID_PREFIX}:agree:${mode}`)
            .setEmoji(WHERE_BETA_CONFIG.AGREE_EMOJI)
            .setLabel(`${WHERE_BETA_CONFIG.AGREE_LABEL} · ${agreeCount}`)
            .setStyle(ButtonStyle.Primary),
    );
}

/**
 * Rapi's post: the mention, the remark, how many times it's been asked, the
 * gif and the Agree button. `counts` is null when S3 couldn't be reached.
 */
export function buildWhereBetaPost(
    mode: WhereBetaMode,
    counts: WhereBetaCounts | null,
    line = pickWhereBetaLine(counts?.timesAsked ?? null),
) {
    const embed = new EmbedBuilder()
        .setColor(WHERE_BETA_CONFIG.EMBED_COLOR)
        .setTitle(WHERE_BETA_CONFIG.EMBED_TITLE)
        .setDescription(line)
        .setImage(whereBetaMainGifUrl());
    if (counts) {
        embed.addFields({ name: WHERE_BETA_CONFIG.ASKED_FIELD_NAME, value: String(counts.timesAsked), inline: true });
    }
    const footer = footerText(mode, counts?.totalAgrees ?? null);
    if (footer) embed.setFooter({ text: footer });

    return {
        content: TARGET_MENTION,
        embeds: [embed],
        components: [buildPostRow(mode, 0)],
        allowedMentions: mentionsFor(mode),
    };
}

/** Everything a picker's buttons carry: where the gif goes and who may send it. */
export interface PickerTarget {
    mode: WhereBetaMode;
    /** The channel the gif is posted to. */
    channelId: string;
    /** Rapi's post the picker belongs to. */
    postId: string;
    /** The only member who may press. */
    userId: string;
}

const pageCount = (): number => WHERE_BETA_CONFIG.GRIMS_GIFS.length;
/** Bring any page number into range, wrapping at both ends. */
const wrapPage = (page: number): number => ((page % pageCount()) + pageCount()) % pageCount();

function pickerId(action: PickerAction, target: PickerTarget, page: number): string {
    return [WHERE_BETA_ID_PREFIX, action, target.mode, target.channelId, target.postId, target.userId, page].join(':');
}

/**
 * One page of the picker, in the style of `/mod media list`: the gif as the
 * embed image, ◀ / page / ▶, then Send this one and Skip.
 */
export function buildPickerPage(target: PickerTarget, page: number) {
    const index = wrapPage(page);
    const gif = WHERE_BETA_CONFIG.GRIMS_GIFS[index];
    const total = pageCount();
    const url = whereBetaGifUrl(gif);

    const embed = EmbedTemplates.info(`${WHERE_BETA_CONFIG.PICK_EMOJI} ${WHERE_BETA_CONFIG.PICK_LABEL}: ${gif.label} (${index + 1}/${total})`)
        .setThumbnail(null)
        .setURL(url)
        .setDescription(`Choose the punishment.\n[Open / download](${url})`)
        .setImage(url)
        .setFooter({
            text: [target.mode === 'preview' ? 'Preview' : '', `${total} gif${total === 1 ? '' : 's'} in total`]
                .filter(Boolean).join(' · '),
        });

    const navigation = new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
            .setCustomId(pickerId('prev', target, index))
            .setLabel('◀')
            .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
            .setCustomId(`${WHERE_BETA_ID_PREFIX}:page`)
            .setLabel(`Page ${index + 1} of ${total}`)
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(true),
        new ButtonBuilder()
            .setCustomId(pickerId('next', target, index))
            .setLabel('▶')
            .setStyle(ButtonStyle.Primary),
    );
    const decision = new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
            .setCustomId(pickerId('send', target, index))
            .setLabel('Send this one')
            .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
            .setCustomId(pickerId('skip', target, index))
            .setLabel('Skip')
            .setStyle(ButtonStyle.Secondary),
    );

    return { embeds: [embed], components: [navigation, decision] };
}

/** The DM that carries the picker: what happened, a link to the post, and page 1. */
export function buildPickerDm(target: PickerTarget, postUrl: string, timesAsked: number | null) {
    const request = timesAsked === null ? '' : ` Request #${timesAsked}.`;
    const preview = target.mode === 'preview' ? ' (Preview: nobody is pinged.)' : '';
    return {
        content: `Commander, the beta has been asked about again.${request}${preview}\n${postUrl}`,
        ...buildPickerPage(target, 0),
    };
}

/** The message a pick becomes: just the mention and the gif. */
export function buildPickPost(mode: WhereBetaMode, page: number) {
    const gif = WHERE_BETA_CONFIG.GRIMS_GIFS[wrapPage(page)];
    return {
        content: TARGET_MENTION,
        embeds: [new EmbedBuilder().setColor(WHERE_BETA_CONFIG.EMBED_COLOR).setImage(whereBetaGifUrl(gif))],
        allowedMentions: mentionsFor(mode),
    };
}

/**
 * DM the picker for a post that just went out: to Grims for a live post (at
 * most one per `GRIMS_DM_COOLDOWN_MS`), to the moderator who asked for a
 * preview. Never throws: the post is already out and must not be affected.
 */
async function sendPickerDm(
    trigger: Message,
    post: Message,
    mode: WhereBetaMode,
    timesAsked: number | null,
): Promise<void> {
    const throttled = mode === 'live';
    const previousDm = lastGrimsDm;
    try {
        if (throttled) {
            if (Date.now() - lastGrimsDm < WHERE_BETA_CONFIG.GRIMS_DM_COOLDOWN_MS) return;
            lastGrimsDm = Date.now();
        }

        const userId = mode === 'live' ? WHERE_BETA_CONFIG.GRIMS_USER_ID : trigger.author.id;
        const target: PickerTarget = { mode, channelId: trigger.channel.id, postId: post.id, userId };
        const postUrl = post.url
            ?? `https://discord.com/channels/${WHERE_BETA_CONFIG.GUILD_ID}/${target.channelId}/${target.postId}`;

        const user = mode === 'live' ? await trigger.client.users.fetch(userId) : trigger.author;
        await user.send(buildPickerDm(target, postUrl, timesAsked));
    } catch (error) {
        // DMs closed, user gone, Discord down: the next post may try again.
        if (throttled) lastGrimsDm = previousDm;
        logger.warning`[whereBeta] Couldn't DM the picker for a ${mode} post: ${error}`;
    }
}

export const whereBetaCommands: CommandRegistry = {
    whereBeta: {
        name: WHERE_BETA_CONFIG.COMMAND_NAME,
        description: 'Ask Rapi where the beta is (home server only)',
        unlisted: true,
        // Its own per-channel cooldown is the spam control.
        exemptFromRateLimit: true,
        canRun: canRunWhereBeta,
        async execute(msg: Message) {
            const mode = whereBetaModeForMessage(msg);
            if (!mode || onCooldown(msg.channel.id)) return;
            lastPost.set(msg.channel.id, Date.now());

            // A live post is counted first, so it shows its own number. Preview
            // only reads. The numbers are decoration: if S3 is unreachable the
            // post goes out without them rather than not at all.
            const votes = getWhereBetaVotesService();
            let counts: WhereBetaCounts | null = null;
            try {
                counts = mode === 'live' ? await votes.recordAsk() : await votes.getCounts();
            } catch (error) {
                logger.warning`[whereBeta] Couldn't ${mode === 'live' ? 'count this ask' : 'read the counts'}: ${error}`;
            }

            const post = await msg.reply(buildWhereBetaPost(mode, counts));
            // Only once the post is out, and never able to fail it.
            await sendPickerDm(msg, post, mode, counts?.timesAsked ?? null);
        },
    },
};

export type ParsedWhereBetaId =
    | { action: 'agree'; mode: WhereBetaMode }
    /** The 🎯 button older posts still carry. */
    | { action: 'pick'; mode: WhereBetaMode }
    | { action: PickerAction; target: PickerTarget; page: number };

const asMode = (value: string | undefined): WhereBetaMode | null =>
    value === 'live' || value === 'preview' ? value : null;

/** Read one of this command's custom ids; null for anything else or anything malformed. */
export function parseWhereBetaId(customId: string): ParsedWhereBetaId | null {
    const parts = customId.split(':');
    const [prefix, action] = parts;
    const mode = asMode(parts[2]);
    if (prefix !== WHERE_BETA_ID_PREFIX || !mode) return null;

    if (action === 'agree' || action === 'pick') {
        return parts.length === 3 ? { action, mode } : null;
    }

    const pickerAction = PICKER_ACTIONS.find(a => a === action);
    const [channelId, postId, userId, page] = parts.slice(3);
    if (!pickerAction || parts.length !== 7) return null;
    if (![channelId, postId, userId].every(id => SNOWFLAKE.test(id))) return null;
    if (!/^\d{1,3}$/.test(page)) return null;
    return { action: pickerAction, target: { mode, channelId, postId, userId }, page: Number(page) };
}

/**
 * Whether this press on a picker is allowed. The ids come from a custom id,
 * so nothing in them is trusted until it matches the config: the presser must
 * be the member the picker was sent to, a live picker belongs to Grims alone,
 * and the gif can only go to that mode's configured channel.
 */
export function validatePicker(target: PickerTarget, presserId: string): boolean {
    if (presserId !== target.userId) return false;
    if (target.mode === 'live' && target.userId !== WHERE_BETA_CONFIG.GRIMS_USER_ID) return false;
    const allowedChannel = target.mode === 'live'
        ? WHERE_BETA_CONFIG.LIVE_CHANNEL_ID
        : WHERE_BETA_CONFIG.PREVIEW_CHANNEL_ID;
    return target.channelId === allowedChannel;
}

async function replyPrivately(interaction: ButtonInteraction, content: string): Promise<void> {
    await interaction.reply({ content, flags: MessageFlags.Ephemeral });
}

/** Replace the picker with a closing line. */
const closed = (content: string) => ({ content, embeds: [], components: [] });

async function handleAgree(interaction: ButtonInteraction, mode: WhereBetaMode): Promise<void> {
    // The id says which mode the post was made in; the channel has to agree,
    // so a preview vote is never saved and a live one always is.
    if (whereBetaModeFor(interaction.guildId, interaction.channelId) !== mode) {
        await replyPrivately(interaction, TEXT.wrongPlace);
        return;
    }

    const result = await getWhereBetaVotesService().agree(
        { messageId: interaction.message.id, channelId: interaction.channelId, mode },
        interaction.user.id,
    );
    if (!result.added) {
        await replyPrivately(interaction, TEXT.alreadyCounted);
        return;
    }

    const [original] = interaction.message.embeds;
    const footer = footerText(mode, result.total);
    await interaction.update({
        ...(original && footer ? { embeds: [EmbedBuilder.from(original).setFooter({ text: footer })] } : {}),
        components: [buildPostRow(mode, result.count)],
    });
}

async function handleSend(interaction: ButtonInteraction, target: PickerTarget, page: number): Promise<void> {
    // Saving the claim and posting can take a moment; hold the picker open.
    await interaction.deferUpdate();

    const votes = getWhereBetaVotesService();
    const post: WhereBetaPostRef = { messageId: target.postId, channelId: target.channelId, mode: target.mode };
    if (!(await votes.claimPick(post))) {
        await interaction.editReply(closed(TEXT.pickUsed));
        return;
    }

    try {
        // The press came from a DM, so the channel is looked up by id.
        // `validatePicker` has already pinned that id to the config.
        const channel = await interaction.client.channels.fetch(target.channelId);
        if (!channel?.isSendable()) throw new Error(`Channel ${target.channelId} can't be posted to`);
        await channel.send(buildPickPost(target.mode, page));
    } catch (error) {
        logger.error`[whereBeta] Failed to send the pick: ${error}`;
        await votes.releasePick(post).catch(() => {});
        await interaction.editReply({ content: TEXT.sendFailed });
        return;
    }

    const gif = WHERE_BETA_CONFIG.GRIMS_GIFS[wrapPage(page)];
    await interaction.editReply(closed(`Sent: **${gif.label}**. Punishment delivered.`));
}

async function handlePicker(
    interaction: ButtonInteraction,
    action: PickerAction,
    target: PickerTarget,
    page: number,
): Promise<void> {
    if (!validatePicker(target, interaction.user.id)) {
        await replyPrivately(interaction, TEXT.notYours);
        return;
    }

    if (action === 'skip') {
        await interaction.update(closed(TEXT.skipped));
        return;
    }
    if (action === 'send') {
        await handleSend(interaction, target, page);
        return;
    }

    // A picker left open after its post was dealt with closes itself.
    const post: WhereBetaPostRef = { messageId: target.postId, channelId: target.channelId, mode: target.mode };
    if (await getWhereBetaVotesService().isPickSent(post)) {
        await interaction.update(closed(TEXT.pickUsed));
        return;
    }
    await interaction.update(buildPickerPage(target, action === 'next' ? page + 1 : page - 1));
}

/**
 * Every button of the command. Called from the global interaction handler
 * for custom ids starting `wb:`.
 */
export async function handleWhereBetaInteraction(interaction: ButtonInteraction): Promise<void> {
    const parsed = parseWhereBetaId(interaction.customId);
    if (!parsed) return;

    try {
        if (parsed.action === 'agree') await handleAgree(interaction, parsed.mode);
        else if (parsed.action === 'pick') await replyPrivately(interaction, TEXT.retired);
        else await handlePicker(interaction, parsed.action, parsed.target, parsed.page);
    } catch (error) {
        logger.error`[whereBeta] ${parsed.action} failed for ${interaction.user.id}: ${error}`;
        const respond = interaction.replied || interaction.deferred
            ? interaction.followUp({ content: TEXT.failed, flags: MessageFlags.Ephemeral })
            : interaction.reply({ content: TEXT.failed, flags: MessageFlags.Ephemeral });
        await respond.catch(() => {});
    }
}
