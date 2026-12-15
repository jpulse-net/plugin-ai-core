/**
 * @name            jPulse Framework / Plugins / AI Core / WebApp / Model / AI Turn
 * @tagline         Turn records
 * @description     One user message and everything the agent did in response
 * @file            plugins/ai-core/webapp/model/aiTurn.js
 * @version         1.0.23
 * @release         2026-12-14
 * @repository      https://github.com/jpulse-net/plugin-ai-core
 * @author          Peter Thoeny, https://twiki.org & https://github.com/peterthoeny/
 * @copyright       2026 Peter Thoeny, https://twiki.org & https://github.com/peterthoeny/
 * @license         BUSL-1.1 -- see LICENSE file; for commercial use: team@jpulse.net
 * @genai           80%, Cursor 3.20, Grok 4.6
 */

import { ObjectId } from 'mongodb';

export const AI_TURNS_INDEXES = [
    {
        key: { threadId: 1, seq: 1 },
        unique: true,
        name: 'aiTurns_thread_seq'
    },
    {
        key: { createdAt: 1 },
        name: 'aiTurns_created'
    }
];

function dbCollection() {
    const db = global.Database?.getDb?.();
    if (!db) {
        throw new Error('Database connection not available');
    }
    return db.collection('aiTurns');
}

class AiTurnModel {
    static getCollection() {
        return this._collection || dbCollection();
    }

    static useCollection(collection) {
        this._collection = collection || null;
    }

    static async ensureIndexes() {
        const collection = this.getCollection();
        for (const spec of AI_TURNS_INDEXES) {
            const { key, ...options } = spec;
            await collection.createIndex(key, options);
        }
    }

    static async nextSeq(threadId) {
        const collection = this.getCollection();
        const last = await collection.find({ threadId: String(threadId) })
            .sort({ seq: -1 })
            .limit(1)
            .toArray();
        return (last[0]?.seq || 0) + 1;
    }

    static async create(params) {
        const collection = this.getCollection();
        const now = params.now || new Date();
        const doc = {
            threadId: String(params.threadId),
            seq: params.seq,
            userText: params.userText || '',
            agentText: '',
            toolCalls: [],
            proposals: [],
            events: [],
            sourceRefs: Array.isArray(params.sourceRefs) ? params.sourceRefs : [],
            usage: emptyUsage(),
            cost: null,
            costUnknown: false,
            provider: params.provider || '',
            model: params.model || '',
            status: 'running',
            cancelRequested: false,
            createdBy: params.createdBy || '',
            onBehalfOf: params.onBehalfOf || null,
            createdAt: now,
            updatedAt: now
        };
        const result = await collection.insertOne(doc);
        return { ...doc, _id: result.insertedId };
    }

    static async findById(id) {
        return this.getCollection().findOne({ _id: coerceId(id) });
    }

    /**
     * The newest `limit` turns, oldest of that window first.
     * An ascending limit would keep the start of a long thread and drop the turn just finished.
     */
    static async listByThread(threadId, limit = 50) {
        const rows = await this.getCollection()
            .find({ threadId: String(threadId) })
            .sort({ seq: -1 })
            .limit(limit)
            .toArray();
        rows.reverse();
        return rows;
    }

    static async requestCancel(id) {
        return this._update(id, { cancelRequested: true, updatedAt: new Date() });
    }

    static async finalize(id, fields) {
        return this._update(id, { ...fields, updatedAt: new Date() });
    }

    static async setProposals(id, list) {
        return this._update(id, {
            proposals: Array.isArray(list) ? list : [],
            updatedAt: new Date()
        });
    }

    static async markProposingOffered(id) {
        return this._update(id, { proposingOffered: true, updatedAt: new Date() });
    }

    static async appendEvent(id, event) {
        const collection = this.getCollection();
        await collection.updateOne(
            { _id: coerceId(id) },
            { $push: { events: event }, $set: { updatedAt: new Date() } }
        );
    }

    static async deleteByThreadIds(ids) {
        const collection = this.getCollection();
        const list = (Array.isArray(ids) ? ids : []).map((id) => String(id)).filter(Boolean);
        if (!list.length) {
            return 0;
        }
        let deleted = 0;
        for (const threadId of list) {
            const result = await collection.deleteMany({ threadId });
            deleted += result.deletedCount || 0;
        }
        return deleted;
    }

    static async purgeOlderThan(cutoff) {
        const collection = this.getCollection();
        const result = await collection.deleteMany({ createdAt: { $lt: cutoff } });
        return result.deletedCount || 0;
    }

    /**
     * Distinct threads with a turn in the inclusive day range, and failed/stalled turns.
     * Days are server-local, matching usage records.
     * @param {string} fromDay
     * @param {string} toDay
     * @returns {Promise<{ conversations: number, failedOrStalled: number }>}
     */
    static async usageWindow(fromDay, toDay) {
        const [fy, fm, fd] = String(fromDay).split('-').map(Number);
        const [ty, tm, td] = String(toDay).split('-').map(Number);
        const start = new Date(fy, fm - 1, fd);
        const end = new Date(ty, tm - 1, td + 1);
        const rows = await this.getCollection().find({
            createdAt: { $gte: start, $lt: end }
        }).toArray();
        const threads = new Set();
        let failedOrStalled = 0;
        for (const row of rows) {
            if (row.threadId) {
                threads.add(String(row.threadId));
            }
            if (row.status === 'failed' || row.status === 'stalled') {
                failedOrStalled += 1;
            }
        }
        return { conversations: threads.size, failedOrStalled };
    }

    /**
     * Surviving turn counts and the first remaining seq per thread.
     * Grouped in JS so the unit-test memory collection does not need $group.
     * Empty input is a no-query empty array. Ids with no turns return surviving 0.
     * @param {Array<string|object>} ids
     * @returns {Promise<Array<{threadId: string, surviving: number, minSeq: number}>>}
     */
    static async survivingByThreadIds(ids) {
        const list = (Array.isArray(ids) ? ids : []).map((id) => String(id)).filter(Boolean);
        if (!list.length) {
            return [];
        }
        const rows = await this.getCollection()
            .find({ threadId: { $in: list } }, { projection: { threadId: 1, seq: 1 } })
            .toArray();
        const byId = new Map();
        rows.forEach((row) => {
            const threadId = String(row.threadId);
            const seq = Number(row.seq) || 0;
            const current = byId.get(threadId);
            if (!current) {
                byId.set(threadId, { threadId, surviving: 1, minSeq: seq });
                return;
            }
            current.surviving += 1;
            if (seq < current.minSeq) {
                current.minSeq = seq;
            }
        });
        return list.map((threadId) => {
            return byId.get(threadId) || { threadId, surviving: 0, minSeq: 0 };
        });
    }

    /**
     * Thread ids that still have at least one turn. Empty input is a no-query empty set.
     * @param {Array<string|object>} ids
     * @returns {Promise<Set<string>>}
     */
    static async threadIdsWithTurns(ids) {
        const stats = await this.survivingByThreadIds(ids);
        return new Set(stats.filter((row) => row.surviving > 0).map((row) => row.threadId));
    }

    static async _update(id, fields) {
        const collection = this.getCollection();
        const result = await collection.findOneAndUpdate(
            { _id: coerceId(id) },
            { $set: fields },
            { returnDocument: 'after' }
        );
        return result?.value || result || null;
    }
}

function emptyUsage() {
    return { tokensIn: 0, tokensOut: 0, cacheWrite: 0, cacheRead: 0 };
}

function coerceId(id) {
    if (id && typeof id === 'object' && id._bsontype === 'ObjectId') {
        return id;
    }
    if (typeof id === 'string' && ObjectId.isValid(id)) {
        return new ObjectId(id);
    }
    return id;
}

export default AiTurnModel;

// EOF plugins/ai-core/webapp/model/aiTurn.js
