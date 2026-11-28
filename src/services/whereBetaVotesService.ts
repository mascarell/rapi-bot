/**
 * Where Beta Votes Service
 *
 * How many times `where beta` has been asked, who agreed with Rapi on each
 * post, the all-time number of agrees, and whether Grims has already sent his
 * gif for a post. Kept as one
 * JSON document in S3. Preview posts are tracked in memory only, so a
 * moderator's dry run never changes the saved numbers.
 */

import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { s3Client, S3_BUCKET } from '../utils/cdn/config.js';
import { WHERE_BETA_CONFIG, WhereBetaMode } from '../utils/data/whereBetaConfig.js';
import { logger } from '../utils/logger.js';

const CURRENT_SCHEMA_VERSION = 1;

export interface WhereBetaPostVotes {
    channelId: string;
    createdAt: string;
    /** Discord ids of the members who agreed, one entry each. */
    voters: string[];
    /** Grims has sent his gif for this post. */
    pickSent?: boolean;
}

export interface WhereBetaVotesData {
    schemaVersion: number;
    /** Live posts Rapi has made. Preview and cooldown-ignored messages don't count. */
    timesAsked: number;
    /** Every agree ever counted, including on posts no longer tracked. */
    totalAgrees: number;
    /** Keyed by the id of Rapi's post. */
    posts: Record<string, WhereBetaPostVotes>;
    lastUpdated: string;
}

export interface WhereBetaPostRef {
    messageId: string;
    channelId: string;
    mode: WhereBetaMode;
}

/** The two running numbers shown on a post. */
export interface WhereBetaCounts {
    timesAsked: number;
    totalAgrees: number;
}

export interface AgreeResult {
    /** False when this member had already agreed on this post. */
    added: boolean;
    /** Agrees on this post. */
    count: number;
    /** All-time agrees, or null if they couldn't be read (preview only). */
    total: number | null;
}

class WhereBetaVotesService {
    private static instance: WhereBetaVotesService;
    private cache: WhereBetaVotesData | null = null;
    private cacheExpiry = 0;
    /** Serialises every read-modify-write, so two clicks never overwrite each other. */
    private writeChain: Promise<unknown> = Promise.resolve();
    /** Preview posts: never saved. */
    private previewPosts = new Map<string, { voters: Set<string>; pickSent: boolean }>();

    private constructor() {}

    static getInstance(): WhereBetaVotesService {
        if (!WhereBetaVotesService.instance) {
            WhereBetaVotesService.instance = new WhereBetaVotesService();
        }
        return WhereBetaVotesService.instance;
    }

    /** All-time agrees across every live post. */
    async getTotalAgrees(): Promise<number> {
        return (await this.getData()).totalAgrees;
    }

    /** The running numbers as they stand, without changing them. */
    async getCounts(): Promise<WhereBetaCounts> {
        const { timesAsked, totalAgrees } = await this.getData();
        return { timesAsked, totalAgrees };
    }

    /**
     * Count one live `where beta` and save it. Returns the numbers including
     * this one, so the post it is counted for can show them.
     */
    async recordAsk(): Promise<WhereBetaCounts> {
        return this.withLock(async () => {
            const data = await this.getData();
            data.timesAsked++;
            await this.saveData(data);
            return { timesAsked: data.timesAsked, totalAgrees: data.totalAgrees };
        });
    }

    /**
     * Count a member's agree on a post. Each member counts once per post; a
     * second press changes nothing and comes back with `added: false`.
     */
    async agree(post: WhereBetaPostRef, userId: string): Promise<AgreeResult> {
        if (post.mode === 'preview') {
            const entry = this.previewPost(post.messageId);
            const added = !entry.voters.has(userId);
            entry.voters.add(userId);
            return { added, count: entry.voters.size, total: await this.totalOrNull() };
        }

        return this.withLock(async () => {
            const data = await this.getData();
            const entry = this.trackedPost(data, post);
            if (entry.voters.includes(userId)) {
                return { added: false, count: entry.voters.length, total: data.totalAgrees };
            }
            entry.voters.push(userId);
            data.totalAgrees++;
            await this.saveData(data);
            return { added: true, count: entry.voters.length, total: data.totalAgrees };
        });
    }

    /** Whether Grims has already sent his gif for this post. */
    async isPickSent(post: WhereBetaPostRef): Promise<boolean> {
        if (post.mode === 'preview') {
            return this.previewPosts.get(post.messageId)?.pickSent === true;
        }
        return (await this.getData()).posts[post.messageId]?.pickSent === true;
    }

    /**
     * Take the one gif a post allows. False if it was already taken. Claimed
     * before the gif goes out, so a double press can't send two.
     */
    async claimPick(post: WhereBetaPostRef): Promise<boolean> {
        if (post.mode === 'preview') {
            const entry = this.previewPost(post.messageId);
            if (entry.pickSent) return false;
            entry.pickSent = true;
            return true;
        }

        return this.withLock(async () => {
            const data = await this.getData();
            const entry = this.trackedPost(data, post);
            if (entry.pickSent) return false;
            entry.pickSent = true;
            await this.saveData(data);
            return true;
        });
    }

    /** Give the pick back after the gif failed to send. */
    async releasePick(post: WhereBetaPostRef): Promise<void> {
        if (post.mode === 'preview') {
            const entry = this.previewPosts.get(post.messageId);
            if (entry) entry.pickSent = false;
            return;
        }

        await this.withLock(async () => {
            const data = await this.getData();
            const entry = data.posts[post.messageId];
            if (!entry?.pickSent) return;
            delete entry.pickSent;
            await this.saveData(data);
        });
    }

    /** Drop everything held in memory (tests). */
    reset(): void {
        this.cache = null;
        this.cacheExpiry = 0;
        this.writeChain = Promise.resolve();
        this.previewPosts.clear();
    }

    private withLock<T>(work: () => Promise<T>): Promise<T> {
        const run = this.writeChain.then(work, work);
        this.writeChain = run.catch(() => {});
        return run;
    }

    private async totalOrNull(): Promise<number | null> {
        try {
            return await this.getTotalAgrees();
        } catch {
            return null;
        }
    }

    private previewPost(messageId: string): { voters: Set<string>; pickSent: boolean } {
        let entry = this.previewPosts.get(messageId);
        if (!entry) {
            entry = { voters: new Set(), pickSent: false };
            this.previewPosts.set(messageId, entry);
            // Same bound as the saved posts; a Map keeps insertion order.
            if (this.previewPosts.size > WHERE_BETA_CONFIG.MAX_TRACKED_POSTS) {
                const oldest = this.previewPosts.keys().next().value;
                if (oldest !== undefined) this.previewPosts.delete(oldest);
            }
        }
        return entry;
    }

    /** The post's entry, created on first use. Old posts make room for new ones. */
    private trackedPost(data: WhereBetaVotesData, post: WhereBetaPostRef): WhereBetaPostVotes {
        let entry = data.posts[post.messageId];
        if (!entry) {
            entry = { channelId: post.channelId, createdAt: new Date().toISOString(), voters: [] };
            data.posts[post.messageId] = entry;

            const ids = Object.keys(data.posts);
            if (ids.length > WHERE_BETA_CONFIG.MAX_TRACKED_POSTS) {
                ids.sort((a, b) => data.posts[a].createdAt.localeCompare(data.posts[b].createdAt));
                for (const id of ids.slice(0, ids.length - WHERE_BETA_CONFIG.MAX_TRACKED_POSTS)) {
                    if (id !== post.messageId) delete data.posts[id];
                }
            }
        }
        return entry;
    }

    /** The document from S3, cached. A missing file is an empty document. */
    private async getData(): Promise<WhereBetaVotesData> {
        if (this.cache && Date.now() < this.cacheExpiry) {
            return this.cache;
        }

        try {
            const response = await s3Client.send(new GetObjectCommand({
                Bucket: S3_BUCKET,
                Key: WHERE_BETA_CONFIG.S3_VOTES_KEY,
            }));
            const body = await response.Body?.transformToString();
            this.cache = body ? this.normalise(JSON.parse(body)) : this.defaultData();
        } catch (error: any) {
            if (error?.name !== 'NoSuchKey' && error?.Code !== 'NoSuchKey') {
                // Never fall back to an empty document here: saving it would
                // wipe every vote.
                logger.error`[whereBeta] Error fetching votes: ${error}`;
                throw error;
            }
            this.cache = this.defaultData();
        }
        this.cacheExpiry = Date.now() + WHERE_BETA_CONFIG.VOTES_CACHE_TTL_MS;
        return this.cache;
    }

    private async saveData(data: WhereBetaVotesData): Promise<void> {
        data.lastUpdated = new Date().toISOString();
        try {
            await s3Client.send(new PutObjectCommand({
                Bucket: S3_BUCKET,
                Key: WHERE_BETA_CONFIG.S3_VOTES_KEY,
                Body: JSON.stringify(data, null, 2),
                ContentType: 'application/json',
            }));
        } catch (error) {
            // The change is in memory but not in S3: read it again next time.
            this.cache = null;
            this.cacheExpiry = 0;
            throw error;
        }
        this.cache = data;
        this.cacheExpiry = Date.now() + WHERE_BETA_CONFIG.VOTES_CACHE_TTL_MS;
    }

    private normalise(raw: Partial<WhereBetaVotesData>): WhereBetaVotesData {
        return {
            schemaVersion: raw.schemaVersion ?? CURRENT_SCHEMA_VERSION,
            timesAsked: raw.timesAsked ?? 0,
            totalAgrees: raw.totalAgrees ?? 0,
            posts: raw.posts ?? {},
            lastUpdated: raw.lastUpdated ?? new Date().toISOString(),
        };
    }

    private defaultData(): WhereBetaVotesData {
        return {
            schemaVersion: CURRENT_SCHEMA_VERSION,
            timesAsked: 0,
            totalAgrees: 0,
            posts: {},
            lastUpdated: new Date().toISOString(),
        };
    }
}

export function getWhereBetaVotesService(): WhereBetaVotesService {
    return WhereBetaVotesService.getInstance();
}

export { WhereBetaVotesService };
