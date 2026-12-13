import {
    SlashCommandBuilder,
    ChatInputCommandInteraction,
    EmbedBuilder,
    InteractionContextType,
    MessageFlags,
} from 'discord.js';
import { getSlurModerationService, MemberFilterView } from '../services/slurModerationService.js';
import { SLUR_MOD_CONFIG } from '../utils/data/slurModerationConfig.js';
import { EmbedTemplates } from '../utils/embedTemplates.js';
import { handleCommandError } from '../utils/commandErrorHandler.js';
import { createPaginatedMessage } from './utils/paginationBuilder.js';

const TIMEOUT_MINUTES = Math.round(SLUR_MOD_CONFIG.TIMEOUT_DURATION_MS / 60_000);

const spoiler = (term: string) => `||${term.replace(/\|/g, '')}||`;

const plural = (n: number) => `${n} word${n === 1 ? '' : 's'}`;

/**
 * The words this server's moderators have banned, spoilered, one page per
 * `LIST_PAGE_SIZE`. The built-in list is a count only, for members as for
 * moderators: the bot is public and that list isn't handed out.
 */
export function buildBannedPages(guildName: string, view: MemberFilterView): EmbedBuilder[] {
    const { serverTerms, builtInCount } = view;
    const size = SLUR_MOD_CONFIG.LIST_PAGE_SIZE;

    const intro =
        `Using one of these in **${guildName}** gets the message deleted and a ` +
        `${TIMEOUT_MINUTES}-minute timeout. Tap a word to reveal it.`;
    const builtIn =
        builtInCount > 0
            ? `\n\nRapi also blocks ${plural(builtInCount)} in every server (well-known slurs). Those aren't listed.`
            : '';

    const chunks: string[][] = [];
    for (let i = 0; i < serverTerms.length; i += size) chunks.push(serverTerms.slice(i, i + size));
    if (chunks.length === 0) chunks.push([]);

    return chunks.map(chunk =>
        EmbedTemplates.info(`Banned words: ${guildName}`)
            .setDescription(
                `${intro}\n\n**This server's list (${serverTerms.length})**\n` +
                    (chunk.length > 0
                        ? chunk.map(t => `• ${spoiler(t)}`).join('\n')
                        : "_This server's moderators haven't added any words._") +
                    builtIn
            )
            .setFooter({ text: 'Whole words only, any capitalisation, common letter swaps caught.' })
    );
}

export default {
    data: new SlashCommandBuilder()
        .setContexts(InteractionContextType.Guild)
        .setName('banned')
        .setDescription('The words banned in this server (only you see the list)'),
    async execute(interaction: ChatInputCommandInteraction) {
        try {
            const guild = interaction.guild;
            if (!guild) {
                await interaction.reply({
                    content: 'This command only works in a server.',
                    flags: MessageFlags.Ephemeral,
                });
                return;
            }
            // Ephemeral before anything else: the list must never land in the channel.
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });
            const view = await getSlurModerationService().getMemberView(guild);
            await createPaginatedMessage(interaction, buildBannedPages(guild.name, view), {
                customIdPrefix: `banned_${interaction.id}`,
            });
        } catch (error) {
            await handleCommandError(interaction, error, 'banned');
        }
    },
};
