import { Message } from 'discord.js';

/**
 * Chat command (message-based, not slash command)
 */
export interface MessageCommand {
    name: string;
    description?: string;
    execute: (msg: Message, args?: string[]) => Promise<void>;
    /**
     * For a command tied to a place or a role. When this returns false the
     * message is ignored in silence and doesn't count against the spam limit.
     */
    canRun?: (msg: Message) => boolean;
    /** Left out of `/help`, e.g. because it only works in one server. */
    unlisted?: boolean;
}

/**
 * Command registry type
 */
export type CommandRegistry = Record<string, MessageCommand>;
