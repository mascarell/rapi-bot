/**
 * `where beta`: a member asks where the beta is, and Rapi pings the developer
 * with a dry remark, a gif, an "Agree with Rapi" counter and a button only
 * Grims can use to send a follow-up gif.
 *
 * Home server only: one live channel, plus a moderators' preview channel where
 * nobody is pinged and votes aren't saved. Every button and menu is routed by
 * custom id from `discord.ts`, so they keep working after a restart:
 *
 *   wb:agree:<mode>                    Agree with Rapi (on the post)
 *   wb:pick:<mode>                     Grims' pick (on the post)
 *   wb:select:<mode>:<postId>          gif menu (Grims' private picker)
 *   wb:send:<mode>:<postId>:<gifKey>   Send it
 *   wb:cancel:<mode>                   Cancel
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
    StringSelectMenuBuilder,
    StringSelectMenuInteraction,
} from 'discord.js';
import { CommandRegistry } from './types.js';
import { getWhereBetaVotesService, WhereBetaCounts, WhereBetaPostRef } from '../services/whereBetaVotesService.js';
import {
    findWhereBetaGif,
    formatWhereBetaLine,
    WHERE_BETA_CONFIG,
    WHERE_BETA_LINES,
    WhereBetaGif,
    whereBetaGifUrl,
    whereBetaMainGifUrl,
    WhereBetaMode,
    whereBetaModeFor,
} from '../utils/data/whereBetaConfig.js';
import { isModeratorMember } from '../utils/permissionHelpers.js';
import { logger } from '../utils/logger.js';

/** First segment of every custom id this command owns. */
export const WHERE_BETA_ID_PREFIX = 'wb';

type WhereBetaAction = 'agree' | 'pick' | 'select' | 'send' | 'cancel';
const ACTIONS: readonly WhereBetaAction[] = ['agree', 'pick', 'select', 'send', 'cancel'];

export type WhereBetaInteraction = ButtonInteraction | StringSelectMenuInteraction;

const TARGET_MENTION = `<@${WHERE_BETA_CONFIG.TARGET_USER_ID}>`;

const TEXT = {
    alreadyCounted: 'Already counted, Commander. One agreement per report.',
    grimsOnly: 'Only Grims gets to choose the punishment, Commander.',
    pickUsed: 'The punishment for this report has already been delivered, Commander.',
    wrongPlace: "This report isn't active here, Commander.",
    unknownGif: "That gif isn't in the armory any more, Commander.",
    sendFailed: "Commander, the gif didn't go out. Nothing was used up; try again.",
    cancelled: 'Standing down. Nothing was sent.',
    failed: 'Commander, something went wrong on my end. Try again in a moment.',
} as const;

// channelId -> when Rapi last posted there
const lastPost = new Map<string, number>();

/** Forget every channel's cooldown (tests). */
export function resetWhereBetaCooldowns(): void {
    lastPost.clear();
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

/** The two buttons under the post, with the post's current agree count. */
export function buildPostRow(mode: WhereBetaMode, agreeCount: number): ActionRowBuilder<ButtonBuilder> {
    return new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
            .setCustomId(`${WHERE_BETA_ID_PREFIX}:agree:${mode}`)
            .setEmoji(WHERE_BETA_CONFIG.AGREE_EMOJI)
            .setLabel(`${WHERE_BETA_CONFIG.AGREE_LABEL} · ${agreeCount}`)
            .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
            .setCustomId(`${WHERE_BETA_ID_PREFIX}:pick:${mode}`)
            .setEmoji(WHERE_BETA_CONFIG.PICK_EMOJI)
            .setLabel(WHERE_BETA_CONFIG.PICK_LABEL)
            .setStyle(ButtonStyle.Secondary),
    );
}

/**
 * Rapi's post: the mention, the remark, how many times it's been asked, the
 * gif and the buttons. `counts` is null when S3 couldn't be reached.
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

/** Grims' private picker: the menu, a preview of the selected gif, Send it and Cancel. */
export function buildPicker(mode: WhereBetaMode, postId: string, selected: WhereBetaGif) {
    const embed = new EmbedBuilder()
        .setColor(WHERE_BETA_CONFIG.EMBED_COLOR)
        .setTitle(`${WHERE_BETA_CONFIG.PICK_EMOJI} ${WHERE_BETA_CONFIG.PICK_LABEL}`)
        .setDescription(`Selected: **${selected.label}**. Only you can see this until you send it.`)
        .setImage(whereBetaGifUrl(selected));

    const menu = new StringSelectMenuBuilder()
        .setCustomId(`${WHERE_BETA_ID_PREFIX}:select:${mode}:${postId}`)
        .setPlaceholder('Choose the punishment')
        .addOptions(WHERE_BETA_CONFIG.GRIMS_GIFS.map(gif => ({
            label: gif.label,
            value: gif.key,
            default: gif.key === selected.key,
        })));

    const buttons = new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
            .setCustomId(`${WHERE_BETA_ID_PREFIX}:send:${mode}:${postId}:${selected.key}`)
            .setLabel('Send it')
            .setStyle(ButtonStyle.Danger),
        new ButtonBuilder()
            .setCustomId(`${WHERE_BETA_ID_PREFIX}:cancel:${mode}`)
            .setLabel('Cancel')
            .setStyle(ButtonStyle.Secondary),
    );

    return {
        embeds: [embed],
        components: [new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu), buttons],
    };
}

/** The message Grims' choice becomes: just the mention and the gif. */
export function buildPickPost(mode: WhereBetaMode, gif: WhereBetaGif) {
    return {
        content: TARGET_MENTION,
        embeds: [new EmbedBuilder().setColor(WHERE_BETA_CONFIG.EMBED_COLOR).setImage(whereBetaGifUrl(gif))],
        allowedMentions: mentionsFor(mode),
    };
}

export const whereBetaCommands: CommandRegistry = {
    whereBeta: {
        name: WHERE_BETA_CONFIG.COMMAND_NAME,
        description: 'Ask Rapi where the beta is (home server only)',
        unlisted: true,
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

            await msg.reply(buildWhereBetaPost(mode, counts));
        },
    },
};

export interface ParsedWhereBetaId {
    action: WhereBetaAction;
    mode: WhereBetaMode;
    /** `select` and `send`: the post the picker was opened from. */
    postId?: string;
    /** `send`: the chosen gif. */
    gifKey?: string;
}

/** Read one of this command's custom ids; null for anything else. */
export function parseWhereBetaId(customId: string): ParsedWhereBetaId | null {
    const [prefix, action, mode, postId, gifKey] = customId.split(':');
    if (prefix !== WHERE_BETA_ID_PREFIX) return null;
    const known = ACTIONS.find(a => a === action);
    if (!known || (mode !== 'live' && mode !== 'preview')) return null;
    return { action: known, mode, postId, gifKey };
}

async function replyPrivately(interaction: WhereBetaInteraction, content: string): Promise<void> {
    await interaction.reply({ content, flags: MessageFlags.Ephemeral });
}

/** Replace Grims' picker with a closing line. */
const closed = (content: string) => ({ content, embeds: [], components: [] });

async function handleAgree(interaction: WhereBetaInteraction, mode: WhereBetaMode): Promise<void> {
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

async function handlePick(interaction: WhereBetaInteraction, mode: WhereBetaMode): Promise<void> {
    const post: WhereBetaPostRef = { messageId: interaction.message.id, channelId: interaction.channelId, mode };
    if (await getWhereBetaVotesService().isPickSent(post)) {
        await replyPrivately(interaction, TEXT.pickUsed);
        return;
    }
    await interaction.reply({
        ...buildPicker(mode, post.messageId, WHERE_BETA_CONFIG.GRIMS_GIFS[0]),
        flags: MessageFlags.Ephemeral,
    });
}

async function handleSelect(interaction: WhereBetaInteraction, parsed: ParsedWhereBetaId): Promise<void> {
    const gif = interaction.isStringSelectMenu() ? findWhereBetaGif(interaction.values[0] ?? '') : undefined;
    if (!gif || !parsed.postId) {
        await replyPrivately(interaction, TEXT.unknownGif);
        return;
    }
    await interaction.update(buildPicker(parsed.mode, parsed.postId, gif));
}

async function handleSend(interaction: WhereBetaInteraction, parsed: ParsedWhereBetaId): Promise<void> {
    const gif = findWhereBetaGif(parsed.gifKey ?? '');
    if (!gif || !parsed.postId) {
        await replyPrivately(interaction, TEXT.unknownGif);
        return;
    }
    const channel = interaction.channel;
    if (!channel?.isSendable()) {
        await replyPrivately(interaction, TEXT.failed);
        return;
    }

    // Saving the claim and posting can take a moment; hold the picker open.
    await interaction.deferUpdate();

    const votes = getWhereBetaVotesService();
    const post: WhereBetaPostRef = { messageId: parsed.postId, channelId: interaction.channelId, mode: parsed.mode };
    if (!(await votes.claimPick(post))) {
        await interaction.editReply(closed(TEXT.pickUsed));
        return;
    }

    try {
        await channel.send(buildPickPost(parsed.mode, gif));
    } catch (error) {
        logger.error`[whereBeta] Failed to send Grims' pick: ${error}`;
        await votes.releasePick(post).catch(() => {});
        await interaction.editReply({ content: TEXT.sendFailed });
        return;
    }

    await interaction.editReply(closed(`Sent: **${gif.label}**. Punishment delivered.`));
}

/**
 * Every button and menu of the command. Called from the global interaction
 * handler for custom ids starting `wb:`.
 */
export async function handleWhereBetaInteraction(interaction: WhereBetaInteraction): Promise<void> {
    const parsed = parseWhereBetaId(interaction.customId);
    if (!parsed) return;

    try {
        // The id says which mode the post was made in; the channel has to agree,
        // so a preview button can never ping and a live one is never free.
        if (whereBetaModeFor(interaction.guildId, interaction.channelId) !== parsed.mode) {
            await replyPrivately(interaction, TEXT.wrongPlace);
            return;
        }

        if (parsed.action === 'agree') {
            await handleAgree(interaction, parsed.mode);
            return;
        }

        // Everything else is Grims', checked again on every step.
        if (interaction.user.id !== WHERE_BETA_CONFIG.GRIMS_USER_ID) {
            await replyPrivately(interaction, TEXT.grimsOnly);
            return;
        }

        if (parsed.action === 'pick') await handlePick(interaction, parsed.mode);
        else if (parsed.action === 'select') await handleSelect(interaction, parsed);
        else if (parsed.action === 'send') await handleSend(interaction, parsed);
        else await interaction.update(closed(TEXT.cancelled));
    } catch (error) {
        logger.error`[whereBeta] ${parsed.action} failed for ${interaction.user.id}: ${error}`;
        const respond = interaction.replied || interaction.deferred
            ? interaction.followUp({ content: TEXT.failed, flags: MessageFlags.Ephemeral })
            : interaction.reply({ content: TEXT.failed, flags: MessageFlags.Ephemeral });
        await respond.catch(() => {});
    }
}
