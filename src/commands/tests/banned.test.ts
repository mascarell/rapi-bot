import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MessageFlags } from 'discord.js';

vi.mock('../../utils/cdn/config', () => ({
    s3Client: { send: vi.fn() },
    S3_BUCKET: 'test-bucket',
}));

vi.mock('../../config/assets', () => ({
    cacheBust: (url: string) => url,
    getAssetUrls: () => ({
        rapiBot: { thumbnail: 'https://example.com/thumb.png' },
        nikke: { logo: 'https://example.com/nikke.png' },
    }),
}));

vi.mock('../../services/slurModerationService', async importOriginal => ({
    ...(await importOriginal<typeof import('../../services/slurModerationService')>()),
    getSlurModerationService: vi.fn(),
}));

import { getSlurModerationService } from '../../services/slurModerationService';
import { SLUR_MOD_CONFIG } from '../../utils/data/slurModerationConfig';

const { default: bannedCommand, buildBannedPages } = await import('../banned');

/* Placeholder terms only. */
const TERM = 'zorptest';
const OTHER = 'quuxtest';

let service: { getMemberView: ReturnType<typeof vi.fn> };

function makeInteraction(opts: { guild?: any } = {}) {
    const collector = { on: vi.fn() };
    const interaction: any = {
        id: 'interaction-1',
        guild: 'guild' in opts ? opts.guild : { id: '111111111111111111', name: 'Test Guild' },
        user: { id: 'member-1' },
        // A plain member: no permissions, no roles.
        memberPermissions: { has: () => false },
        member: { roles: [] },
        deferred: false,
        replied: false,
        reply: vi.fn().mockImplementation(async () => { interaction.replied = true; }),
        deferReply: vi.fn().mockImplementation(async () => { interaction.deferred = true; }),
        editReply: vi.fn().mockResolvedValue({ createMessageComponentCollector: () => collector }),
        followUp: vi.fn().mockResolvedValue(undefined),
    };
    return interaction;
}

const descriptionOf = (interaction: any) => interaction.editReply.mock.calls[0][0].embeds[0].toJSON().description as string;

beforeEach(() => {
    vi.clearAllMocks();
    service = { getMemberView: vi.fn().mockResolvedValue({ serverTerms: [TERM, OTHER], builtInCount: 12 }) };
    vi.mocked(getSlurModerationService).mockReturnValue(service as any);
});

describe('/banned', () => {
    it('is a top-level command every member can see', () => {
        const json = bannedCommand.data.toJSON();
        expect(json.name).toBe('banned');
        expect(json.default_member_permissions ?? null).toBeNull();
        expect(json.options ?? []).toHaveLength(0);
    });

    it('shows a plain member this server\'s words, spoilered', async () => {
        const interaction = makeInteraction();
        await bannedCommand.execute(interaction);

        expect(service.getMemberView).toHaveBeenCalledWith(interaction.guild);
        const description = descriptionOf(interaction);
        expect(description).toContain(`||${TERM}||`);
        expect(description).toContain(`||${OTHER}||`);
        expect(description).toContain('Test Guild');
    });

    it('answers only to the member who asked, never in the channel', async () => {
        const interaction = makeInteraction();
        await bannedCommand.execute(interaction);

        expect(interaction.deferReply).toHaveBeenCalledTimes(1);
        expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
        expect(interaction.reply).not.toHaveBeenCalled();
        expect(interaction.followUp).not.toHaveBeenCalled();
        // Ephemeral is set before the list is even read.
        expect(interaction.deferReply.mock.invocationCallOrder[0]).toBeLessThan(
            service.getMemberView.mock.invocationCallOrder[0]
        );
    });

    it('mentions the built-in list as a count only', async () => {
        const interaction = makeInteraction();
        await bannedCommand.execute(interaction);
        const description = descriptionOf(interaction);
        expect(description).toContain('12 words');
        expect(description).toContain("aren't listed");
    });

    it('says so when the server has no words of its own', async () => {
        service.getMemberView.mockResolvedValue({ serverTerms: [], builtInCount: 0 });
        const interaction = makeInteraction();
        await bannedCommand.execute(interaction);
        const description = descriptionOf(interaction);
        expect(description).toContain("haven't added any words");
        expect(description).not.toContain('every server');
    });

    it('pages a long list with Previous / Next buttons', async () => {
        const terms = Array.from({ length: SLUR_MOD_CONFIG.LIST_PAGE_SIZE * 2 + 1 }, (_, i) => `term${i}test`);
        service.getMemberView.mockResolvedValue({ serverTerms: terms, builtInCount: 0 });
        const interaction = makeInteraction();
        await bannedCommand.execute(interaction);

        const sent = interaction.editReply.mock.calls[0][0];
        expect(sent.components).toHaveLength(1);
        expect(sent.components[0].toJSON().components[1].label).toBe('Page 1 of 3');
    });

    it('fails ephemerally when the list cannot be loaded', async () => {
        service.getMemberView.mockRejectedValue(new Error('S3 is down'));
        const interaction = makeInteraction();
        await bannedCommand.execute(interaction);

        expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
        expect(interaction.reply).not.toHaveBeenCalled();
        const shown = JSON.stringify([...interaction.editReply.mock.calls, ...interaction.followUp.mock.calls]);
        expect(shown).not.toContain(TERM);
    });

    it('refuses outside a server, ephemerally', async () => {
        const interaction = makeInteraction({ guild: null });
        await bannedCommand.execute(interaction);
        expect(interaction.reply).toHaveBeenCalledWith(expect.objectContaining({ flags: MessageFlags.Ephemeral }));
        expect(service.getMemberView).not.toHaveBeenCalled();
    });
});

describe('buildBannedPages', () => {
    it('puts every term on exactly one page and keeps each page within Discord limits', () => {
        const terms = Array.from({ length: 95 }, (_, i) => `${'x'.repeat(40)}${i}test`);
        const pages = buildBannedPages('Test Guild', { serverTerms: terms, builtInCount: 300 });

        expect(pages).toHaveLength(Math.ceil(95 / SLUR_MOD_CONFIG.LIST_PAGE_SIZE));
        const all = pages.map(p => p.toJSON().description ?? '').join('\n');
        for (const term of terms) expect(all.split(`||${term}||`)).toHaveLength(2);
        for (const page of pages) expect((page.toJSON().description ?? '').length).toBeLessThanOrEqual(4096);
    });

    it('cannot be broken out of its spoiler by a stray pipe', () => {
        const [page] = buildBannedPages('Test Guild', { serverTerms: ['zo||rp'], builtInCount: 0 });
        expect(page.toJSON().description).toContain('||zorp||');
    });

    it('uses the singular for one built-in word', () => {
        const [page] = buildBannedPages('Test Guild', { serverTerms: [], builtInCount: 1 });
        expect(page.toJSON().description).toContain('1 word ');
    });
});
