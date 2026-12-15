/**
 * @name            jPulse Framework / Plugins / AI Core / WebApp / Agent / Settings
 * @tagline         Effective AI settings
 * @description     Site config tab and plugin debug flag; code defaults then MongoDB
 * @file            plugins/ai-core/webapp/utils/agent/settings.js
 * @version         1.0.23
 * @release         2026-12-14
 * @repository      https://github.com/jpulse-net/plugin-ai-core
 * @author          Peter Thoeny, https://twiki.org & https://github.com/peterthoeny/
 * @copyright       2026 Peter Thoeny, https://twiki.org & https://github.com/peterthoeny/
 * @license         BUSL-1.1 -- see LICENSE file; for commercial use: team@jpulse.net
 * @genai           80%, Cursor 3.21, Grok 4.7
 */

import { DEFAULT_CLAIM_PHRASES } from '../proposals/index.js';
import { DEFAULT_CAPS } from './quota.js';

let cachedSettings = null;

export const DEFAULT_RETRY_WAIT_MS = Object.freeze([2000, 4000, 10000]);
export const DEFAULT_RETRY_AFTER_CAP_MS = 30000;
export const RETRY_WAIT_MAX_MS = 60000;
export const RETRY_WAIT_MAX_ENTRIES = 5;

/**
 * Site Config has not saved Max rounds per turn yet. app.conf is the
 * new-deployment value. A saved number, including 8, still wins.
 * @returns {number|null}
 */
export function appConfMaxRounds() {
    const value = global.appConfig?.controller?.aiAgent?.maxRoundsPerTurn;
    if (Number.isFinite(value) && value > 0) {
        return value;
    }
    return null;
}

export const AI_CONFIG_DEFAULTS = {
    enabled: true,
    allowedRoles: ['user', 'admin', 'root'],
    defaultProvider: '',
    defaultModel: '',
    allowedModels: [],
    maxUserRequestsPerDay: 200,
    maxUserTokensPerDay: 400000,
    maxUserCostPerMonth: 0,
    maxRoundsPerTurn: 8,
    turnTimeoutMs: 120000,
    retryWaitMs: DEFAULT_RETRY_WAIT_MS.slice(),
    retryAfterCapMs: DEFAULT_RETRY_AFTER_CAP_MS,
    defaultToolTimeoutMs: 10000,
    maxContextChars: 100000,
    disabledTools: [],
    reviewedTools: [],
    retentionDays: 90,
    autoTitle: true,
    siteInstructions: '',
    proposalClaimPhrases: DEFAULT_CLAIM_PHRASES.slice(),
    sourcesEnabled: true,
    sourceMimeTypes: ['text/plain', 'text/markdown', 'text/csv', 'text/html'],
    maxSourcesPerConversation: 5,
    maxSourceChars: 1000000,
    maxTotalSourceChars: 2000000,
    maxSourceReadChars: 24000,
    maxSourceReadsPerTurn: 8,
    urlIngestEnabled: true,
    urlMaxBytes: 5242880,
    urlTimeoutMs: 15000,
    urlAllowedHosts: [],
    urlBlockedHosts: [],
    maxConvertBytes: 26214400,
    maxConvertPages: 100,
    convertTimeoutMs: 30000,
    imagesEnabled: true,
    imageMimeTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
    maxImageBytes: 4194304,
    maxImageEdge: 2048,
    imageStageTtlSec: 300
};

function asArray(value) {
    if (Array.isArray(value)) {
        return value;
    }
    if (typeof value === 'string' && value.trim()) {
        try {
            const parsed = JSON.parse(value);
            return Array.isArray(parsed) ? parsed : value.split(/[\s,]+/).filter(Boolean);
        } catch {
            return value.split(/[\s,]+/).filter(Boolean);
        }
    }
    return [];
}

function asLines(value) {
    if (Array.isArray(value)) {
        return value.map(row => String(row || '').trim()).filter(Boolean);
    }
    if (typeof value === 'string' && value.trim()) {
        return value.split(/\n/).map(row => row.trim()).filter(Boolean);
    }
    return [];
}

/**
 * Never saved (undefined/null) is the default schedule; a saved empty value
 * is no retries. Entries are clamped to 0..RETRY_WAIT_MAX_MS, at most
 * RETRY_WAIT_MAX_ENTRIES, non-numeric entries dropped.
 * @param {string|number[]|null|undefined} value
 * @returns {number[]}
 */
export function parseRetryWaits(value) {
    if (value === undefined || value === null) {
        return DEFAULT_RETRY_WAIT_MS.slice();
    }
    const list = Array.isArray(value) ? value : String(value).split(/[\s,]+/);
    return list
        .filter(entry => String(entry).trim() !== '')
        .map(Number)
        .filter(Number.isFinite)
        .map(ms => Math.min(Math.max(Math.round(ms), 0), RETRY_WAIT_MAX_MS))
        .slice(0, RETRY_WAIT_MAX_ENTRIES);
}

export function cacheSettings(settings) {
    cachedSettings = settings || null;
    return cachedSettings;
}

export function getCachedSettings() {
    return cachedSettings;
}

/**
 * @param {object} [sources]
 * @returns {object}
 */
/**
 * Missing uses the code default. A finite number above 0 is the cap.
 * 0 or negative is no cap. The old maxRequestsPerDay / maxTokensPerDay keys are ignored.
 * @param {*} value
 * @param {number|null} fallback
 * @returns {number|null}
 */
function positiveCap(value, fallback) {
    const raw = (value === undefined || value === null || value === '') ? fallback : Number(value);
    if (!Number.isFinite(raw) || raw <= 0) {
        return null;
    }
    return raw;
}

function capsFromSite(site) {
    const caps = [];
    const requests = positiveCap(site.maxUserRequestsPerDay, AI_CONFIG_DEFAULTS.maxUserRequestsPerDay);
    const tokens = positiveCap(site.maxUserTokensPerDay, AI_CONFIG_DEFAULTS.maxUserTokensPerDay);
    const cost = positiveCap(site.maxUserCostPerMonth, AI_CONFIG_DEFAULTS.maxUserCostPerMonth);
    if (requests != null) {
        caps.push({ dimension: 'requests', period: 'day', limit: requests });
    }
    if (tokens != null) {
        caps.push({ dimension: 'tokens', period: 'day', limit: tokens });
    }
    if (cost != null) {
        caps.push({ dimension: 'cost', period: 'month', limit: cost });
    }
    return caps;
}

export function mergeSettings(sources = {}) {
    const site = sources.site || {};
    const plugin = sources.plugin || {};
    const allowedModels = asArray(site.allowedModels);
    const disabledTools = asArray(site.disabledTools);
    const reviewedTools = asArray(site.reviewedTools);
    return {
        enabled: site.enabled !== false,
        allowedRoles: asArray(site.allowedRoles).length
            ? asArray(site.allowedRoles)
            : AI_CONFIG_DEFAULTS.allowedRoles,
        defaultProvider: site.defaultProvider || '',
        defaultModel: site.defaultModel || '',
        allowedModels,
        caps: capsFromSite(site),
        maxRoundsPerTurn: Number.isFinite(site.maxRoundsPerTurn)
            ? site.maxRoundsPerTurn
            : (appConfMaxRounds() ?? AI_CONFIG_DEFAULTS.maxRoundsPerTurn),
        turnTimeoutMs: Number.isFinite(site.turnTimeoutMs)
            ? site.turnTimeoutMs
            : AI_CONFIG_DEFAULTS.turnTimeoutMs,
        retryWaitMs: parseRetryWaits(site.retryWaitMs),
        retryAfterCapMs: Number.isFinite(site.retryAfterCapMs) && site.retryAfterCapMs > 0
            ? site.retryAfterCapMs
            : AI_CONFIG_DEFAULTS.retryAfterCapMs,
        defaultToolTimeoutMs: Number.isFinite(site.defaultToolTimeoutMs)
            ? site.defaultToolTimeoutMs
            : AI_CONFIG_DEFAULTS.defaultToolTimeoutMs,
        maxContextChars: Number.isFinite(site.maxContextChars)
            ? site.maxContextChars
            : AI_CONFIG_DEFAULTS.maxContextChars,
        policy: {
            reviewedToolNames: reviewedTools,
            disabledToolNames: disabledTools
        },
        retentionDays: Number.isFinite(site.retentionDays)
            ? site.retentionDays
            : AI_CONFIG_DEFAULTS.retentionDays,
        autoTitle: site.autoTitle !== false,
        siteInstructions: site.siteInstructions || '',
        debugDumps: plugin.debugDumps === true,
        maxSourceReadsPerTurn: Number.isFinite(site.maxSourceReadsPerTurn)
            ? site.maxSourceReadsPerTurn
            : AI_CONFIG_DEFAULTS.maxSourceReadsPerTurn,
        sourcesEnabled: site.sourcesEnabled !== false,
        sourceMimeTypes: asArray(site.sourceMimeTypes).length
            ? asArray(site.sourceMimeTypes)
            : AI_CONFIG_DEFAULTS.sourceMimeTypes.slice(),
        maxSourcesPerConversation: Number.isFinite(site.maxSourcesPerConversation)
            ? site.maxSourcesPerConversation
            : AI_CONFIG_DEFAULTS.maxSourcesPerConversation,
        maxSourceChars: Number.isFinite(site.maxSourceChars)
            ? site.maxSourceChars
            : AI_CONFIG_DEFAULTS.maxSourceChars,
        maxTotalSourceChars: Number.isFinite(site.maxTotalSourceChars)
            ? site.maxTotalSourceChars
            : AI_CONFIG_DEFAULTS.maxTotalSourceChars,
        maxSourceReadChars: Number.isFinite(site.maxSourceReadChars)
            ? site.maxSourceReadChars
            : AI_CONFIG_DEFAULTS.maxSourceReadChars,
        urlIngestEnabled: site.urlIngestEnabled !== false,
        urlMaxBytes: Number.isFinite(site.urlMaxBytes)
            ? site.urlMaxBytes
            : AI_CONFIG_DEFAULTS.urlMaxBytes,
        urlTimeoutMs: Number.isFinite(site.urlTimeoutMs)
            ? site.urlTimeoutMs
            : AI_CONFIG_DEFAULTS.urlTimeoutMs,
        urlAllowedHosts: asArray(site.urlAllowedHosts),
        urlBlockedHosts: asArray(site.urlBlockedHosts),
        maxConvertBytes: Number.isFinite(site.maxConvertBytes)
            ? site.maxConvertBytes
            : AI_CONFIG_DEFAULTS.maxConvertBytes,
        maxConvertPages: Number.isFinite(site.maxConvertPages)
            ? site.maxConvertPages
            : AI_CONFIG_DEFAULTS.maxConvertPages,
        convertTimeoutMs: Number.isFinite(site.convertTimeoutMs)
            ? site.convertTimeoutMs
            : AI_CONFIG_DEFAULTS.convertTimeoutMs,
        imagesEnabled: site.imagesEnabled !== false,
        imageMimeTypes: asArray(site.imageMimeTypes).length
            ? asArray(site.imageMimeTypes)
            : AI_CONFIG_DEFAULTS.imageMimeTypes.slice(),
        maxImageBytes: Number.isFinite(site.maxImageBytes)
            ? site.maxImageBytes
            : AI_CONFIG_DEFAULTS.maxImageBytes,
        maxImageEdge: Number.isFinite(site.maxImageEdge)
            ? site.maxImageEdge
            : AI_CONFIG_DEFAULTS.maxImageEdge,
        imageStageTtlSec: Number.isFinite(site.imageStageTtlSec)
            ? site.imageStageTtlSec
            : AI_CONFIG_DEFAULTS.imageStageTtlSec,
        proposalClaimPhrases: asLines(site.proposalClaimPhrases).length
            ? asLines(site.proposalClaimPhrases)
            : DEFAULT_CLAIM_PHRASES.slice()
    };
}

/**
 * PluginModel is not published on global (ConfigModel is). hello-world imports
 * it from webapp/model/plugin.js; do the same so the plugin-config checkbox
 * is actually read.
 */
async function resolvePluginModel(override) {
    if (override?.getByName) {
        return override;
    }
    if (global.PluginModel?.getByName) {
        return global.PluginModel;
    }
    try {
        const mod = await import('../../../../../webapp/model/plugin.js');
        return mod.default;
    } catch {
        return null;
    }
}

export async function loadSettings(deps = {}) {
    let site = {};
    try {
        const ConfigModel = deps.configModel || global.ConfigModel;
        if (ConfigModel?.findById) {
            const docName = global.appConfig?.controller?.config?.defaultDocName || 'global';
            const doc = await ConfigModel.findById(docName, true);
            site = doc?.data?.ai || {};
        }
    } catch {
        site = {};
    }
    let plugin = {};
    try {
        const PluginModel = await resolvePluginModel(deps.pluginModel);
        if (PluginModel?.getByName) {
            const row = await PluginModel.getByName('ai-core');
            plugin = row?.config || {};
        }
    } catch {
        plugin = {};
    }
    const merged = mergeSettings({ site, plugin });
    return cacheSettings(merged);
}

export function roleAllowed(actor, settings) {
    const roles = actor?.roles || [];
    const allowed = settings.allowedRoles || [];
    if (!allowed.length) {
        return true;
    }
    return roles.some(role => allowed.includes(role));
}

export { DEFAULT_CAPS };

// EOF plugins/ai-core/webapp/utils/agent/settings.js
