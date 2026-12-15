/**
 * @name            jPulse Framework / Plugins / AI Core / WebApp / Controller / AI Core
 * @tagline         AI agent controller, hooks, and global.AiCore
 * @description     Defines the hook catalog, publishes AiCore, and serves HTTP/SSE turns
 * @file            plugins/ai-core/webapp/controller/aiCore.js
 * @version         1.0.23
 * @release         2026-12-14
 * @repository      https://github.com/jpulse-net/plugin-ai-core
 * @author          Peter Thoeny, https://twiki.org & https://github.com/peterthoeny/
 * @copyright       2026 Peter Thoeny, https://twiki.org & https://github.com/peterthoeny/
 * @license         BUSL-1.1 -- see LICENSE file; for commercial use: team@jpulse.net
 * @genai           80%, Cursor 3.21, Grok 4.7
 */

import {
    broadcastCancel,
    deleteByScope,
    filterAllowedModels,
    firstExceededCap,
    gateModelsForVision,
    historyRange,
    listProviders,
    loadSettings,
    periodRange,
    onAiQuotaCheck,
    onAiQuotaSettle,
    pairOnMenu,
    pickDefaultModel,
    providerMap,
    queryHasImages,
    quotaSnapshot,
    roleAllowed,
    runTurn,
    subscribeCancelBroadcast
} from '../utils/agent/index.js';
import AiThreadModel from '../model/aiThread.js';
import AiTurnModel from '../model/aiTurn.js';
import AiUsageModel from '../model/aiUsage.js';
import {
    actorFromRequest,
    discoverToolModules,
    getModuleByHash,
    listModuleManifest,
    onBehalfOfLogSuffix,
    registerTools,
    resolveTools,
    scanToolModules,
    threadOwner
} from '../utils/tools/index.js';
import { chooseTransport, openSseTurn, registerAiNamespace } from '../utils/transport/index.js';
import {
    applyProposalRecord,
    DEFAULT_CLAIM_PHRASES,
    persistTurnProposals,
    proposalsFromTurn,
    undoProposalRecord
} from '../utils/proposals/index.js';
import {
    clientFetchMessage,
    convertDocument,
    deleteStagedImage,
    deleteStagedThread,
    converterMimeList,
    maxConvertBytesOf,
    fetchAcceptList,
    ingestFetchedBody,
    isAllowedImageMime,
    listConverters,
    maxImageBytesOf,
    normalizeImageMime,
    publicConverters,
    redisImagesAvailable,
    stageImage,
    threadHasStagedImages
} from '../utils/attachments/index.js';
import { sourceToolDescriptors } from '../utils/attachments/tools.js';
import {
    collectStreamBody,
    headerOrQuery,
    sanitizeImageMeta,
    sanitizeSourceMeta
} from '../utils/attachments/stream.js';
import { AI_CONFIG_DEFAULTS, appConfMaxRounds } from '../utils/agent/settings.js';

const LogController = global.LogController;
const CommonUtils = global.CommonUtils;

function sendError(req, res, status, message, code) {
    if (CommonUtils?.sendError) {
        return CommonUtils.sendError(req, res, status, message, code);
    }
    return res.status(status).json({ success: false, error: message, code });
}

function logReq(req, method, actor, extra = '') {
    const suffix = onBehalfOfLogSuffix(actor);
    LogController?.logRequest?.(req, method, `${extra}${suffix}`.trim());
}

function logOk(req, method, actor, extra = '') {
    const suffix = onBehalfOfLogSuffix(actor);
    LogController?.logInfo?.(req, method, `success: ${extra}${suffix}`);
}

function logErr(req, method, actor, error) {
    const suffix = onBehalfOfLogSuffix(actor);
    LogController?.logError?.(req, method, `error: ${error.message}${suffix}`);
}

class AiCoreController {
    static hookDefinitions = {
        onAiProviderRegister: {
            description: 'Contribute a provider descriptor',
            mode: 'execute',
            onError: 'continue',
            canModify: true,
            contextKeys: ['providers'],
            since: '1.0.0'
        },
        onAiComplete: {
            description: 'Run one completion; emit normalized events',
            mode: 'executeForPlugin',
            onError: 'abort',
            canModify: true,
            contextKeys: ['threadId', 'model', 'system', 'messages', 'tools', 'emit', 'abortSignal', 'round'],
            since: '1.0.0'
        },
        onAiToolRegister: {
            description: 'Contribute tool descriptors',
            mode: 'execute',
            onError: 'continue',
            canModify: true,
            contextKeys: ['tools', 'actor'],
            since: '1.0.0'
        },
        onAiToolExecute: {
            description: 'Execute an owner\'s server-host tool',
            mode: 'executeForPlugin',
            onError: 'abort',
            canModify: true,
            contextKeys: ['tool', 'args', 'actor', 'scope', 'result'],
            since: '1.0.0'
        },
        onAiToolData: {
            description: 'Supply a shared tool module\'s data on the server',
            mode: 'executeFirst',
            onError: 'abort',
            canModify: true,
            contextKeys: ['tool', 'actor', 'data'],
            since: '1.0.0'
        },
        onAiScopeResolve: {
            description: 'Resolve scope, labels, and the actor\'s capabilities in it',
            mode: 'executeFirst',
            onError: 'abort',
            canModify: true,
            contextKeys: ['actor', 'scopeId', 'scopeType', 'scope'],
            since: '1.0.0'
        },
        onAiScopeTypes: {
            description: 'Name the scope types this site or plugin defines',
            mode: 'execute',
            onError: 'continue',
            canModify: true,
            contextKeys: ['req', 'scopeTypes'],
            since: '1.0.19'
        },
        onAiPromptFragment: {
            description: 'Contribute system-prompt fragments',
            mode: 'execute',
            onError: 'continue',
            canModify: true,
            contextKeys: ['fragments', 'actor', 'scope'],
            since: '1.0.0'
        },
        onAiQuotaCheck: {
            description: 'Resolve the username and its caps, and reserve; veto by throwing',
            mode: 'executeFirst',
            onError: 'abort',
            canModify: true,
            contextKeys: ['actor', 'settings', 'now', 'usageModel', 'thread', 'provider', 'model', 'quota'],
            since: '1.0.0'
        },
        onAiQuotaSettle: {
            description: 'Apply actual usage to the reserved username',
            mode: 'execute',
            onError: 'continue',
            canModify: true,
            contextKeys: ['actor', 'quota', 'usage', 'scope'],
            since: '1.0.0'
        },
        onAiTurnBefore: {
            description: 'Last veto point before a turn runs',
            mode: 'execute',
            onError: 'abort',
            canModify: true,
            contextKeys: ['actor', 'thread', 'userText'],
            since: '1.0.0'
        },
        onAiTurnAfter: {
            description: 'Turn finished; the propose/apply layer listens here',
            mode: 'execute',
            onError: 'continue',
            canModify: true,
            contextKeys: ['actor', 'thread', 'turn', 'status'],
            since: '1.0.0'
        }
    };

    static hooks = {
        onAiQuotaCheck: { handler: 'onAiQuotaCheck', priority: 1000 },
        onAiQuotaSettle: { handler: 'onAiQuotaSettle', priority: 1000 },
        onAiTurnAfter: { handler: 'onAiTurnAfter', priority: 1000 }
    };

    static onAiQuotaCheck = onAiQuotaCheck;
    static onAiQuotaSettle = onAiQuotaSettle;

    static async onAiTurnAfter(ctx) {
        const settings = await loadSettings();
        await persistTurnProposals(ctx, {
            turnModel: AiTurnModel,
            phrases: settings.proposalClaimPhrases,
            async wasOffered() {
                const resolved = await resolveTools(ctx.actor, { policy: settings.policy });
                return (resolved.tools || []).some(tool => tool.proposes);
            }
        });
        return ctx;
    }

    static routes = [
        { method: 'GET', path: '/api/1/ai/capability', handler: 'apiCapability', auth: 'user' },
        { method: 'GET', path: '/api/1/ai/tool-module/:hash/:file', handler: 'apiToolModule', auth: 'user' },
        { method: 'POST', path: '/api/1/ai/source/fetch', handler: 'apiFetchSource', auth: 'user' },
        {
            method: 'POST',
            path: '/api/1/ai/source/convert',
            handler: 'apiConvertSource',
            auth: 'user',
            bodyMode: 'stream',
            bodyLimit: '25mb'
        },
        {
            method: 'POST',
            path: '/api/1/ai/image/stage',
            handler: 'apiStageImage',
            auth: 'user',
            bodyMode: 'stream',
            bodyLimit: '25mb'
        },
        { method: 'DELETE', path: '/api/1/ai/thread/:id/image/:imageId', handler: 'apiDeleteStagedImage', auth: 'user' },
        { method: 'DELETE', path: '/api/1/ai/thread/:id/images', handler: 'apiDeleteStagedImages', auth: 'user' },
        { method: 'POST', path: '/api/1/ai/thread', handler: 'apiCreateThread', auth: 'user' },
        { method: 'GET', path: '/api/1/ai/thread', handler: 'apiListThreads', auth: 'user' },
        { method: 'GET', path: '/api/1/ai/thread/:id', handler: 'apiGetThread', auth: 'user' },
        { method: 'PUT', path: '/api/1/ai/thread/:id', handler: 'apiRenameThread', auth: 'user' },
        { method: 'DELETE', path: '/api/1/ai/thread/:id', handler: 'apiDeleteThread', auth: 'user' },
        { method: 'PUT', path: '/api/1/ai/thread/:id/archive', handler: 'apiArchiveThread', auth: 'user' },
        { method: 'GET', path: '/api/1/ai/thread/:id/turns', handler: 'apiListTurns', auth: 'user' },
        { method: 'POST', path: '/api/1/ai/thread/:id/turn', handler: 'apiStartTurn', auth: 'user' },
        { method: 'POST', path: '/api/1/ai/thread/:id/cancel', handler: 'apiCancelTurn', auth: 'user' },
        { method: 'POST', path: '/api/1/ai/turn/:id/applied', handler: 'apiTurnApplied', auth: 'user' },
        { method: 'POST', path: '/api/1/ai/turn/:id/undone', handler: 'apiTurnUndone', auth: 'user' },
        { method: 'GET', path: '/api/1/ai/usage', handler: 'apiUsage', auth: 'admin' }
    ];

    static async initialize() {
        if (global.ConfigModel?.extendSchema) {
            global.ConfigModel.extendSchema({
                ai: {
                    _meta: {
                        tabLabel: '{{i18n.view.ui.ai.config.tabLabel}}',
                        order: 80,
                        description: '{{i18n.view.ui.ai.config.tabDescription}}',
                        maxColumns: 2
                    },
                    enabled: {
                        type: 'boolean',
                        default: true,
                        label: '{{i18n.view.ui.ai.config.enabled}}'
                    },
                    allowedRoles: {
                        type: 'array',
                        default: ['user', 'admin', 'root'],
                        inputType: 'tagInput',
                        pattern: '[a-z0-9_-]+',
                        normalize: 'lowercase',
                        label: '{{i18n.view.ui.ai.config.allowedRoles}}'
                    },
                    defaultProvider: {
                        type: 'string',
                        default: '',
                        label: '{{i18n.view.ui.ai.config.defaultProvider}}'
                    },
                    defaultModel: {
                        type: 'string',
                        default: '',
                        label: '{{i18n.view.ui.ai.config.defaultModel}}',
                        help: '{{i18n.view.ui.ai.config.defaultModelHelp}}'
                    },
                    allowedModels: {
                        type: 'string',
                        default: '',
                        inputType: 'textarea',
                        rows: 4,
                        fullWidth: true,
                        startNewRow: true,
                        label: '{{i18n.view.ui.ai.config.allowedModels}}',
                        help: '{{i18n.view.ui.ai.config.allowedModelsHelp}}'
                    },
                    maxUserRequestsPerDay: {
                        type: 'number',
                        default: 200,
                        label: '{{i18n.view.ui.ai.config.maxUserRequestsPerDay}}',
                        help: '{{i18n.view.ui.ai.config.maxUserRequestsPerDayHelp}}'
                    },
                    maxUserTokensPerDay: {
                        type: 'number',
                        default: 400000,
                        label: '{{i18n.view.ui.ai.config.maxUserTokensPerDay}}',
                        help: '{{i18n.view.ui.ai.config.maxUserTokensPerDayHelp}}'
                    },
                    maxUserCostPerMonth: {
                        type: 'number',
                        default: 0,
                        label: '{{i18n.view.ui.ai.config.maxUserCostPerMonth}}',
                        help: '{{i18n.view.ui.ai.config.maxUserCostPerMonthHelp}}'
                    },
                    maxRoundsPerTurn: {
                        type: 'number',
                        default: appConfMaxRounds() ?? 8,
                        label: '{{i18n.view.ui.ai.config.maxRoundsPerTurn}}'
                    },
                    turnTimeoutMs: {
                        type: 'number',
                        default: 120000,
                        label: '{{i18n.view.ui.ai.config.turnTimeoutMs}}'
                    },
                    retryWaitMs: {
                        type: 'string',
                        default: AI_CONFIG_DEFAULTS.retryWaitMs.join(', '),
                        label: '{{i18n.view.ui.ai.config.retryWaitMs}}',
                        help: '{{i18n.view.ui.ai.config.retryWaitMsHelp}}'
                    },
                    retryAfterCapMs: {
                        type: 'number',
                        default: AI_CONFIG_DEFAULTS.retryAfterCapMs,
                        label: '{{i18n.view.ui.ai.config.retryAfterCapMs}}',
                        help: '{{i18n.view.ui.ai.config.retryAfterCapMsHelp}}'
                    },
                    defaultToolTimeoutMs: {
                        type: 'number',
                        default: 10000,
                        label: '{{i18n.view.ui.ai.config.defaultToolTimeoutMs}}',
                        help: '{{i18n.view.ui.ai.config.defaultToolTimeoutMsHelp}}'
                    },
                    maxContextChars: {
                        type: 'number',
                        default: 100000,
                        label: '{{i18n.view.ui.ai.config.maxContextChars}}'
                    },
                    disabledTools: {
                        type: 'string',
                        default: '',
                        inputType: 'textarea',
                        rows: 3,
                        fullWidth: true,
                        startNewRow: true,
                        label: '{{i18n.view.ui.ai.config.disabledTools}}',
                        help: '{{i18n.view.ui.ai.config.disabledToolsHelp}}'
                    },
                    reviewedTools: {
                        type: 'string',
                        default: '',
                        inputType: 'textarea',
                        rows: 3,
                        fullWidth: true,
                        label: '{{i18n.view.ui.ai.config.reviewedTools}}'
                    },
                    retentionDays: {
                        type: 'number',
                        default: 90,
                        label: '{{i18n.view.ui.ai.config.retentionDays}}',
                        help: '{{i18n.view.ui.ai.config.retentionDaysHelp}}'
                    },
                    autoTitle: {
                        type: 'boolean',
                        default: true,
                        label: '{{i18n.view.ui.ai.config.autoTitle}}'
                    },
                    siteInstructions: {
                        type: 'string',
                        default: '',
                        inputType: 'textarea',
                        rows: 6,
                        fullWidth: true,
                        startNewRow: true,
                        label: '{{i18n.view.ui.ai.config.siteInstructions}}'
                    },
                    proposalClaimPhrases: {
                        type: 'string',
                        default: DEFAULT_CLAIM_PHRASES.join('\n'),
                        inputType: 'textarea',
                        rows: 8,
                        fullWidth: true,
                        startNewRow: true,
                        label: '{{i18n.view.ui.ai.config.proposalClaimPhrases}}',
                        help: '{{i18n.view.ui.ai.config.proposalClaimPhrasesHelp}}'
                    },
                    sourcesEnabled: {
                        type: 'boolean',
                        default: true,
                        label: '{{i18n.view.ui.ai.config.sourcesEnabled}}'
                    },
                    sourceMimeTypes: {
                        type: 'string',
                        default: AI_CONFIG_DEFAULTS.sourceMimeTypes.join(', '),
                        label: '{{i18n.view.ui.ai.config.sourceMimeTypes}}'
                    },
                    maxSourcesPerConversation: {
                        type: 'number',
                        default: 5,
                        label: '{{i18n.view.ui.ai.config.maxSourcesPerConversation}}'
                    },
                    maxSourceChars: {
                        type: 'number',
                        default: 1000000,
                        label: '{{i18n.view.ui.ai.config.maxSourceChars}}',
                        help: '{{i18n.view.ui.ai.config.maxSourceCharsHelp}}'
                    },
                    maxTotalSourceChars: {
                        type: 'number',
                        default: 2000000,
                        label: '{{i18n.view.ui.ai.config.maxTotalSourceChars}}'
                    },
                    maxSourceReadChars: {
                        type: 'number',
                        default: 24000,
                        label: '{{i18n.view.ui.ai.config.maxSourceReadChars}}'
                    },
                    maxSourceReadsPerTurn: {
                        type: 'number',
                        default: 8,
                        label: '{{i18n.view.ui.ai.config.maxSourceReadsPerTurn}}'
                    },
                    urlIngestEnabled: {
                        type: 'boolean',
                        default: true,
                        label: '{{i18n.view.ui.ai.config.urlIngestEnabled}}'
                    },
                    urlMaxBytes: {
                        type: 'number',
                        default: 5242880,
                        label: '{{i18n.view.ui.ai.config.urlMaxBytes}}'
                    },
                    urlTimeoutMs: {
                        type: 'number',
                        default: 15000,
                        label: '{{i18n.view.ui.ai.config.urlTimeoutMs}}'
                    },
                    urlAllowedHosts: {
                        type: 'string',
                        default: '',
                        label: '{{i18n.view.ui.ai.config.urlAllowedHosts}}',
                        help: '{{i18n.view.ui.ai.config.urlAllowedHostsHelp}}'
                    },
                    urlBlockedHosts: {
                        type: 'string',
                        default: '',
                        label: '{{i18n.view.ui.ai.config.urlBlockedHosts}}'
                    },
                    maxConvertBytes: {
                        type: 'number',
                        default: 26214400,
                        label: '{{i18n.view.ui.ai.config.maxConvertBytes}}',
                        help: '{{i18n.view.ui.ai.config.maxConvertBytesHelp}}'
                    },
                    maxConvertPages: {
                        type: 'number',
                        default: 100,
                        label: '{{i18n.view.ui.ai.config.maxConvertPages}}'
                    },
                    convertTimeoutMs: {
                        type: 'number',
                        default: 30000,
                        label: '{{i18n.view.ui.ai.config.convertTimeoutMs}}'
                    },
                    imagesEnabled: {
                        type: 'boolean',
                        default: true,
                        label: '{{i18n.view.ui.ai.config.imagesEnabled}}'
                    },
                    imageMimeTypes: {
                        type: 'string',
                        default: AI_CONFIG_DEFAULTS.imageMimeTypes.join(', '),
                        label: '{{i18n.view.ui.ai.config.imageMimeTypes}}'
                    },
                    maxImageBytes: {
                        type: 'number',
                        default: 4194304,
                        label: '{{i18n.view.ui.ai.config.maxImageBytes}}',
                        help: '{{i18n.view.ui.ai.config.maxImageBytesHelp}}'
                    },
                    maxImageEdge: {
                        type: 'number',
                        default: 2048,
                        label: '{{i18n.view.ui.ai.config.maxImageEdge}}'
                    },
                    imageStageTtlSec: {
                        type: 'number',
                        default: 300,
                        label: '{{i18n.view.ui.ai.config.imageStageTtlSec}}'
                    }
                }
            });
        }

        try {
            await AiThreadModel.ensureIndexes();
            await AiTurnModel.ensureIndexes();
            await AiUsageModel.ensureIndexes();
        } catch (error) {
            LogController?.logError?.(null, 'aiCore.initialize', `error: indexes ${error.message}`);
        }

        subscribeCancelBroadcast();
        discoverToolModules();
        registerTools(sourceToolDescriptors(), 'ai-core');
        await registerAiNamespace();

        await this.purgeOldTurns();
        this.startRetentionTimer();

        global.AiCore = {
            registerTools,
            resolveTools,
            scanToolModules,
            runTurn: (opts) => runTurn({
                ...opts,
                threadModel: opts.threadModel || AiThreadModel,
                turnModel: opts.turnModel || AiTurnModel,
                usageModel: opts.usageModel || AiUsageModel
            }),
            listProviders,
            loadSettings,
            deleteByScope: (opts) => deleteByScope(opts, {
                threadModel: AiThreadModel,
                turnModel: AiTurnModel,
                deleteStagedThread
            })
        };
    }

    static async _gate(req, res) {
        const settings = await loadSettings();
        const actor = actorFromRequest(req, {
            scopeType: req.body?.scopeType || req.query?.scopeType,
            scopeId: req.body?.scopeId || req.query?.scopeId
        });
        if (!settings.enabled) {
            sendError(req, res, 403, 'AI is disabled', 'AI_DISABLED');
            return null;
        }
        if (!roleAllowed(actor, settings)) {
            sendError(req, res, 403, 'AI is not allowed for this role', 'AI_ROLE_DENIED');
            return null;
        }
        return { settings, actor };
    }

    static async _ownedThread(req, actor, id) {
        const thread = await AiThreadModel.findById(id);
        if (!thread) {
            return null;
        }
        if (thread.createdBy !== threadOwner(actor)) {
            return false;
        }
        return thread;
    }

    static async _ownedTurn(req, actor, id) {
        const turn = await AiTurnModel.findById(id);
        if (!turn) {
            return null;
        }
        if (turn.createdBy !== threadOwner(actor)) {
            return false;
        }
        return turn;
    }

    static async apiCapability(req, res) {
        const start = Date.now();
        try {
            const gated = await this._gate(req, res);
            if (!gated) {
                return;
            }
            const { settings, actor } = gated;
            logReq(req, 'aiCore.apiCapability', actor);
            const hasSources = req.query.hasSources === '1'
                || req.query.hasSources === 'true'
                || req.query.hasSources === true;
            const threadId = String(req.query.threadId || '');
            const stagedImages = threadId
                ? await threadHasStagedImages(threadOwner(actor), threadId)
                : false;
            const hasImages = queryHasImages(req.query) || stagedImages;
            const resolved = await resolveTools(actor, {
                policy: settings.policy,
                settings,
                hasSources
            });
            const providers = await listProviders();
            const menu = gateModelsForVision(filterAllowedModels(providers, settings), {
                hasImages
            });
            const quota = await quotaSnapshot(actor.username, settings.caps);
            const converters = publicConverters(await listConverters());
            const imagesAvailable = settings.imagesEnabled !== false && redisImagesAvailable();
            res.json({
                success: true,
                data: {
                    username: threadOwner(actor),
                    transport: chooseTransport(resolved.tools),
                    tools: resolved.publicTools,
                    withheld: resolved.withheld,
                    modules: listModuleManifest(),
                    models: menu,
                    providers: providerMap(menu, providers),
                    defaultModel: pickDefaultModel(menu, settings),
                    quota,
                    retentionDays: settings.retentionDays,
                    proposalClaimPhrases: settings.proposalClaimPhrases,
                    scope: resolved.scope,
                    sourcesEnabled: settings.sourcesEnabled !== false,
                    urlIngestEnabled: settings.urlIngestEnabled !== false,
                    imagesEnabled: settings.imagesEnabled !== false,
                    imagesAvailable,
                    hasImages,
                    converters,
                    converterMimes: converterMimeList(converters),
                    sourceMimeTypes: settings.sourceMimeTypes,
                    maxSourcesPerConversation: settings.maxSourcesPerConversation,
                    maxSourceChars: settings.maxSourceChars,
                    maxTotalSourceChars: settings.maxTotalSourceChars,
                    maxSourceReadChars: settings.maxSourceReadChars,
                    maxConvertBytes: maxConvertBytesOf(settings),
                    maxImageBytes: maxImageBytesOf(settings),
                    maxImageEdge: settings.maxImageEdge,
                    imageMimeTypes: settings.imageMimeTypes
                }
            });
            logOk(req, 'aiCore.apiCapability', actor, `${Date.now() - start}ms`);
        } catch (error) {
            logErr(req, 'aiCore.apiCapability', actorFromRequest(req), error);
            return sendError(req, res, 500, 'Failed to read AI capability', 'AI_CAPABILITY_FAILED');
        }
    }

    static async apiToolModule(req, res) {
        try {
            const gated = await this._gate(req, res);
            if (!gated) {
                return;
            }
            const { actor } = gated;
            logReq(req, 'aiCore.apiToolModule', actor);
            discoverToolModules();
            const file = String(req.params.file || '');
            const name = file.replace(/\.js$/i, '');
            const entry = getModuleByHash(req.params.hash, name);
            if (!entry || !entry.ok) {
                return sendError(req, res, 409, 'Tool module hash is stale; reload the page', 'AI_MODULE_STALE');
            }
            res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
            res.send(entry.source);
            logOk(req, 'aiCore.apiToolModule', actor, name);
        } catch (error) {
            logErr(req, 'aiCore.apiToolModule', actorFromRequest(req), error);
            return sendError(req, res, 500, 'Failed to serve tool module', 'AI_MODULE_FAILED');
        }
    }

    static async apiCreateThread(req, res) {
        try {
            const gated = await this._gate(req, res);
            if (!gated) {
                return;
            }
            const { settings, actor } = gated;
            actor.scopeType = req.body?.scopeType || actor.scopeType;
            actor.scopeId = req.body?.scopeId || actor.scopeId;
            logReq(req, 'aiCore.apiCreateThread', actor);
            const fields = {
                scopeType: actor.scopeType,
                scopeId: actor.scopeId,
                createdBy: threadOwner(actor),
                onBehalfOf: actor.onBehalfOf,
                label: req.body?.label || '',
                provider: req.body?.provider || settings.defaultProvider,
                model: req.body?.model || settings.defaultModel
            };
            const thread = req.body?.forceNew
                ? await AiThreadModel.startNew(fields)
                : await AiThreadModel.findOrCreateActive(fields);
            res.json({ success: true, data: thread });
            logOk(req, 'aiCore.apiCreateThread', actor, String(thread._id));
        } catch (error) {
            logErr(req, 'aiCore.apiCreateThread', actorFromRequest(req), error);
            return sendError(req, res, 500, 'Failed to create thread', 'AI_THREAD_CREATE_FAILED');
        }
    }

    static async apiListThreads(req, res) {
        try {
            const gated = await this._gate(req, res);
            if (!gated) {
                return;
            }
            const { actor } = gated;
            logReq(req, 'aiCore.apiListThreads', actor);
            const requested = Number(req.query.limit);
            const hasLimit = Number.isFinite(requested) && requested > 0;
            const threads = await AiThreadModel.listForOwner({
                createdBy: threadOwner(actor),
                scopeType: req.query.scopeType,
                scopeId: req.query.scopeId,
                status: req.query.status,
                limit: 100
            });
            const stats = await AiTurnModel.survivingByThreadIds(
                threads.map((row) => row && row._id)
            );
            const byId = new Map(stats.map((row) => [row.threadId, row]));
            const visible = threads.filter((row) => {
                if (!row) {
                    return false;
                }
                const info = byId.get(String(row._id)) || { surviving: 0, minSeq: 0 };
                return row.status !== 'archived' || info.surviving > 0;
            }).map((row) => {
                const info = byId.get(String(row._id)) || { surviving: 0, minSeq: 0 };
                return Object.assign({}, row, {
                    surviving: info.surviving,
                    minSeq: info.minSeq
                });
            });
            const listed = hasLimit
                ? visible.slice(0, Math.min(Math.floor(requested), 100))
                : visible;
            res.json({ success: true, data: listed });
            logOk(req, 'aiCore.apiListThreads', actor, `${listed.length} threads`);
        } catch (error) {
            logErr(req, 'aiCore.apiListThreads', actorFromRequest(req), error);
            return sendError(req, res, 500, 'Failed to list threads', 'AI_THREAD_LIST_FAILED');
        }
    }

    static async apiGetThread(req, res) {
        try {
            const gated = await this._gate(req, res);
            if (!gated) {
                return;
            }
            const { actor } = gated;
            logReq(req, 'aiCore.apiGetThread', actor);
            const thread = await this._ownedThread(req, actor, req.params.id);
            if (thread == null) {
                return sendError(req, res, 404, 'Thread not found', 'AI_THREAD_NOT_FOUND');
            }
            if (thread === false) {
                return sendError(req, res, 403, 'Not your thread', 'AI_THREAD_FORBIDDEN');
            }
            res.json({ success: true, data: thread });
            logOk(req, 'aiCore.apiGetThread', actor, String(thread._id));
        } catch (error) {
            logErr(req, 'aiCore.apiGetThread', actorFromRequest(req), error);
            return sendError(req, res, 500, 'Failed to read thread', 'AI_THREAD_GET_FAILED');
        }
    }

    static async apiRenameThread(req, res) {
        try {
            const gated = await this._gate(req, res);
            if (!gated) {
                return;
            }
            const { settings, actor } = gated;
            logReq(req, 'aiCore.apiRenameThread', actor);
            const thread = await this._ownedThread(req, actor, req.params.id);
            if (thread == null) {
                return sendError(req, res, 404, 'Thread not found', 'AI_THREAD_NOT_FOUND');
            }
            if (thread === false) {
                return sendError(req, res, 403, 'Not your thread', 'AI_THREAD_FORBIDDEN');
            }
            const body = req.body && typeof req.body === 'object' ? req.body : {};
            const fields = {};
            if (Object.prototype.hasOwnProperty.call(body, 'label')) {
                fields.label = body.label;
            }
            if (Object.prototype.hasOwnProperty.call(body, 'provider')
                || Object.prototype.hasOwnProperty.call(body, 'model')) {
                const provider = Object.prototype.hasOwnProperty.call(body, 'provider')
                    ? String(body.provider || '')
                    : thread.provider;
                const model = Object.prototype.hasOwnProperty.call(body, 'model')
                    ? String(body.model || '')
                    : thread.model;
                const providers = await listProviders();
                const menu = filterAllowedModels(providers, settings);
                if (!pairOnMenu(menu, provider, model)) {
                    return sendError(
                        req,
                        res,
                        400,
                        'That provider and model are not available',
                        'AI_MODEL_NOT_ALLOWED'
                    );
                }
                fields.provider = provider;
                fields.model = model;
            }
            const updated = Object.keys(fields).length
                ? await AiThreadModel.updateThread(thread._id, fields)
                : thread;
            res.json({ success: true, data: updated });
            logOk(req, 'aiCore.apiRenameThread', actor, String(thread._id));
        } catch (error) {
            logErr(req, 'aiCore.apiRenameThread', actorFromRequest(req), error);
            return sendError(req, res, 500, 'Failed to rename thread', 'AI_THREAD_RENAME_FAILED');
        }
    }

    static async apiArchiveThread(req, res) {
        try {
            const gated = await this._gate(req, res);
            if (!gated) {
                return;
            }
            const { actor } = gated;
            logReq(req, 'aiCore.apiArchiveThread', actor);
            const thread = await this._ownedThread(req, actor, req.params.id);
            if (thread == null) {
                return sendError(req, res, 404, 'Thread not found', 'AI_THREAD_NOT_FOUND');
            }
            if (thread === false) {
                return sendError(req, res, 403, 'Not your thread', 'AI_THREAD_FORBIDDEN');
            }
            const updated = await AiThreadModel.archive(thread._id);
            res.json({ success: true, data: updated });
            logOk(req, 'aiCore.apiArchiveThread', actor, String(thread._id));
        } catch (error) {
            logErr(req, 'aiCore.apiArchiveThread', actorFromRequest(req), error);
            return sendError(req, res, 500, 'Failed to archive thread', 'AI_THREAD_ARCHIVE_FAILED');
        }
    }

    static async apiDeleteThread(req, res) {
        try {
            const gated = await this._gate(req, res);
            if (!gated) {
                return;
            }
            const { actor } = gated;
            logReq(req, 'aiCore.apiDeleteThread', actor);
            const thread = await this._ownedThread(req, actor, req.params.id);
            if (thread == null) {
                return sendError(req, res, 404, 'Thread not found', 'AI_THREAD_NOT_FOUND');
            }
            if (thread === false) {
                return sendError(req, res, 403, 'Not your thread', 'AI_THREAD_FORBIDDEN');
            }
            const wasActive = thread.status === 'active';
            const owner = threadOwner(actor);
            const scopeType = thread.scopeType;
            const scopeId = thread.scopeId;
            await AiTurnModel.deleteByThreadIds([thread._id]);
            await deleteStagedThread(owner, String(thread._id));
            await AiThreadModel.deleteById(thread._id);
            let next = null;
            if (wasActive) {
                const remaining = await AiThreadModel.listForOwner({
                    createdBy: owner,
                    scopeType,
                    scopeId,
                    limit: 100
                });
                next = remaining[0]
                    ? await AiThreadModel.activate(remaining[0]._id)
                    : await AiThreadModel.findOrCreateActive({
                        scopeType,
                        scopeId,
                        createdBy: owner,
                        provider: thread.provider,
                        model: thread.model
                    });
            } else {
                const active = await AiThreadModel.listForOwner({
                    createdBy: owner,
                    scopeType,
                    scopeId,
                    status: 'active',
                    limit: 1
                });
                next = active[0] || await AiThreadModel.findOrCreateActive({
                    scopeType,
                    scopeId,
                    createdBy: owner,
                    provider: thread.provider,
                    model: thread.model
                });
            }
            res.json({ success: true, data: { deleted: true, thread: next } });
            logOk(req, 'aiCore.apiDeleteThread', actor, String(thread._id));
        } catch (error) {
            logErr(req, 'aiCore.apiDeleteThread', actorFromRequest(req), error);
            return sendError(req, res, 500, 'Failed to delete thread', 'AI_THREAD_DELETE_FAILED');
        }
    }

    static async apiListTurns(req, res) {
        try {
            const gated = await this._gate(req, res);
            if (!gated) {
                return;
            }
            const { actor } = gated;
            logReq(req, 'aiCore.apiListTurns', actor);
            const thread = await this._ownedThread(req, actor, req.params.id);
            if (thread == null) {
                return sendError(req, res, 404, 'Thread not found', 'AI_THREAD_NOT_FOUND');
            }
            if (thread === false) {
                return sendError(req, res, 403, 'Not your thread', 'AI_THREAD_FORBIDDEN');
            }
            const turns = (await AiTurnModel.listByThread(thread._id)).map((turn) => ({
                ...turn,
                proposals: proposalsFromTurn(turn)
            }));
            res.json({ success: true, data: turns });
            logOk(req, 'aiCore.apiListTurns', actor, `${turns.length} turns`);
        } catch (error) {
            logErr(req, 'aiCore.apiListTurns', actorFromRequest(req), error);
            return sendError(req, res, 500, 'Failed to list turns', 'AI_TURN_LIST_FAILED');
        }
    }

    static async apiStartTurn(req, res) {
        const actorGuess = actorFromRequest(req);
        try {
            const gated = await this._gate(req, res);
            if (!gated) {
                return;
            }
            const { settings, actor } = gated;
            logReq(req, 'aiCore.apiStartTurn', actor);
            const thread = await this._ownedThread(req, actor, req.params.id);
            if (thread == null) {
                return sendError(req, res, 404, 'Thread not found', 'AI_THREAD_NOT_FOUND');
            }
            if (thread === false) {
                return sendError(req, res, 403, 'Not your thread', 'AI_THREAD_FORBIDDEN');
            }
            actor.scopeType = thread.scopeType;
            actor.scopeId = thread.scopeId;
            const { sink, close, abortSignal } = openSseTurn(req, res, String(thread._id));
            try {
                await runTurn({
                    actor,
                    thread,
                    threadId: thread._id,
                    userText: req.body?.text || req.body?.userText || '',
                    settings,
                    sink,
                    abortSignal,
                    provider: req.body?.provider,
                    model: req.body?.model,
                    context: req.body?.context,
                    target: req.body?.target,
                    script: req.body?.script,
                    sources: sanitizeSourceMeta(req.body?.sources),
                    images: sanitizeImageMeta(req.body?.images),
                    threadModel: AiThreadModel,
                    turnModel: AiTurnModel,
                    usageModel: AiUsageModel
                });
                logOk(req, 'aiCore.apiStartTurn', actor, String(thread._id));
            } finally {
                close();
            }
        } catch (error) {
            logErr(req, 'aiCore.apiStartTurn', actorGuess, error);
            if (!res.headersSent) {
                const status = error.code === 'AI_QUOTA_EXCEEDED' ? 429
                    : error.code === 'AI_LEASE_HELD' ? 409
                    : error.code === 'AI_NO_PROVIDER' ? 400
                    : 500;
                return sendError(req, res, status, error.message, error.code || 'AI_TURN_FAILED');
            }
            if (!res.writableEnded) {
                res.end();
            }
        }
    }

    static async apiCancelTurn(req, res) {
        try {
            const gated = await this._gate(req, res);
            if (!gated) {
                return;
            }
            const { actor } = gated;
            logReq(req, 'aiCore.apiCancelTurn', actor);
            const thread = await this._ownedThread(req, actor, req.params.id);
            if (thread == null) {
                return sendError(req, res, 404, 'Thread not found', 'AI_THREAD_NOT_FOUND');
            }
            if (thread === false) {
                return sendError(req, res, 403, 'Not your thread', 'AI_THREAD_FORBIDDEN');
            }
            await broadcastCancel(String(thread._id));
            const turns = await AiTurnModel.listByThread(thread._id);
            const running = [...turns].reverse().find((row) => row.status === 'running');
            if (running) {
                await AiTurnModel.requestCancel(running._id);
            }
            res.json({ success: true, data: { canceled: true } });
            logOk(req, 'aiCore.apiCancelTurn', actor, String(thread._id));
        } catch (error) {
            logErr(req, 'aiCore.apiCancelTurn', actorFromRequest(req), error);
            return sendError(req, res, 500, 'Failed to cancel turn', 'AI_CANCEL_FAILED');
        }
    }

    static async apiTurnApplied(req, res) {
        try {
            const gated = await this._gate(req, res);
            if (!gated) {
                return;
            }
            const { actor } = gated;
            logReq(req, 'aiCore.apiTurnApplied', actor);
            const turn = await this._ownedTurn(req, actor, req.params.id);
            if (turn == null) {
                return sendError(req, res, 404, 'Turn not found', 'AI_TURN_NOT_FOUND');
            }
            if (turn === false) {
                return sendError(req, res, 403, 'Not your turn', 'AI_TURN_FORBIDDEN');
            }
            const proposalId = typeof req.body?.proposalId === 'string' ? req.body.proposalId.trim() : '';
            const marked = await applyProposalRecord(AiTurnModel, turn, proposalId);
            if (!marked.ok) {
                return sendError(req, res, 404, 'Proposal not found', marked.code || 'AI_PROPOSAL_NOT_FOUND');
            }
            res.json({ success: true, data: marked.turn });
            logOk(req, 'aiCore.apiTurnApplied', actor, String(turn._id));
        } catch (error) {
            logErr(req, 'aiCore.apiTurnApplied', actorFromRequest(req), error);
            return sendError(req, res, 500, 'Failed to mark proposal applied', 'AI_TURN_APPLIED');
        }
    }

    static async apiTurnUndone(req, res) {
        try {
            const gated = await this._gate(req, res);
            if (!gated) {
                return;
            }
            const { actor } = gated;
            logReq(req, 'aiCore.apiTurnUndone', actor);
            const turn = await this._ownedTurn(req, actor, req.params.id);
            if (turn == null) {
                return sendError(req, res, 404, 'Turn not found', 'AI_TURN_NOT_FOUND');
            }
            if (turn === false) {
                return sendError(req, res, 403, 'Not your turn', 'AI_TURN_FORBIDDEN');
            }
            const proposalId = typeof req.body?.proposalId === 'string' ? req.body.proposalId.trim() : '';
            const marked = await undoProposalRecord(AiTurnModel, turn, proposalId);
            if (!marked.ok) {
                return sendError(req, res, 404, 'Proposal not found', marked.code || 'AI_PROPOSAL_NOT_FOUND');
            }
            res.json({ success: true, data: marked.turn });
            logOk(req, 'aiCore.apiTurnUndone', actor, String(turn._id));
        } catch (error) {
            logErr(req, 'aiCore.apiTurnUndone', actorFromRequest(req), error);
            return sendError(req, res, 500, 'Failed to mark proposal undone', 'AI_TURN_UNDONE');
        }
    }

    static async apiFetchSource(req, res) {
        const actorGuess = actorFromRequest(req);
        try {
            const gated = await this._gate(req, res);
            if (!gated) {
                return;
            }
            const { settings, actor } = gated;
            logReq(req, 'aiCore.apiFetchSource', actor);
            if (settings.sourcesEnabled === false || settings.urlIngestEnabled === false) {
                return sendError(req, res, 403, 'URL ingest is disabled', 'AI_SOURCES_DISABLED');
            }
            const url = String(req.body?.url || '').trim();
            if (!url) {
                return sendError(req, res, 400, 'url is required', 'AI_BAD_ARGS');
            }
            const UrlFetch = global.UrlFetch;
            if (!UrlFetch || typeof UrlFetch.fetch !== 'function') {
                return sendError(req, res, 500, 'URL fetch is not available', 'AI_NO_URL_FETCH');
            }
            const converters = await listConverters();
            const fetched = await UrlFetch.fetch(url, {
                as: 'text',
                maxBytes: Math.min(settings.urlMaxBytes || 5242880, 10485760),
                timeoutMs: settings.urlTimeoutMs || 15000,
                allowedHosts: settings.urlAllowedHosts,
                blockedHosts: settings.urlBlockedHosts,
                acceptContentTypes: fetchAcceptList(settings, converters),
                rateLimitKey: `ai-source-fetch:${threadOwner(actor)}`,
                req
            });
            if (!fetched.success) {
                return sendError(
                    req,
                    res,
                    fetched.code === 'RATE_LIMIT_EXCEEDED' ? 429 : 400,
                    clientFetchMessage(fetched),
                    fetched.code || 'AI_FETCH_FAILED'
                );
            }
            const ingested = ingestFetchedBody({
                ...fetched,
                sourceUrl: url
            }, settings);
            if (!ingested.ok) {
                return sendError(
                    req,
                    res,
                    400,
                    ingested.error || clientFetchMessage(ingested),
                    ingested.code || 'AI_FETCH_FAILED'
                );
            }
            res.json({
                success: true,
                data: {
                    text: ingested.text,
                    name: ingested.name,
                    mimeType: ingested.mimeType,
                    truncated: ingested.truncated,
                    provenance: ingested.provenance
                }
            });
            logOk(req, 'aiCore.apiFetchSource', actor, ingested.provenance.finalUrl || url);
        } catch (error) {
            logErr(req, 'aiCore.apiFetchSource', actorGuess, error);
            return sendError(req, res, 500, 'Failed to fetch URL', 'AI_FETCH_FAILED');
        }
    }

    static async apiConvertSource(req, res) {
        const actorGuess = actorFromRequest(req);
        try {
            const gated = await this._gate(req, res);
            if (!gated) {
                return;
            }
            const { settings, actor } = gated;
            logReq(req, 'aiCore.apiConvertSource', actor);
            if (settings.sourcesEnabled === false) {
                return sendError(req, res, 403, 'Sources are disabled', 'AI_SOURCES_DISABLED');
            }
            const bytes = await collectStreamBody(req, res, maxConvertBytesOf(settings));
            if (bytes == null) {
                return;
            }
            const mimeType = headerOrQuery(req, 'x-ai-mime-type') || req.headers['content-type'] || '';
            const name = headerOrQuery(req, 'x-ai-name') || 'Untitled';
            const converted = await convertDocument({
                bytes,
                mimeType,
                name,
                settings
            });
            if (!converted.ok) {
                return sendError(req, res, 400, converted.error, converted.code || 'AI_CONVERT_FAILED');
            }
            res.json({
                success: true,
                data: {
                    text: converted.text,
                    truncated: converted.truncated,
                    truncatedBy: converted.truncatedBy,
                    unit: converted.unit,
                    limit: converted.limit
                }
            });
            logOk(req, 'aiCore.apiConvertSource', actor, name);
        } catch (error) {
            logErr(req, 'aiCore.apiConvertSource', actorGuess, error);
            return sendError(req, res, 500, 'Failed to convert document', 'AI_CONVERT_FAILED');
        }
    }

    static async apiStageImage(req, res) {
        const actorGuess = actorFromRequest(req);
        try {
            const gated = await this._gate(req, res);
            if (!gated) {
                return;
            }
            const { settings, actor } = gated;
            logReq(req, 'aiCore.apiStageImage', actor);
            if (settings.imagesEnabled === false) {
                return sendError(req, res, 403, 'Images are disabled', 'AI_IMAGES_DISABLED');
            }
            if (!redisImagesAvailable()) {
                return sendError(req, res, 503, 'Image staging is not available', 'AI_NO_REDIS');
            }
            const cap = maxImageBytesOf(settings);
            const bytes = await collectStreamBody(req, res, cap);
            if (bytes == null) {
                return;
            }
            const mimeType = normalizeImageMime(
                headerOrQuery(req, 'x-ai-mime-type') || req.headers['content-type'] || ''
            );
            if (!isAllowedImageMime(mimeType, settings)) {
                return sendError(req, res, 400, `Unsupported image type ${mimeType || 'unknown'}`, 'AI_IMAGE_TYPE');
            }
            if (bytes.length > cap) {
                return sendError(req, res, 413, 'This image is over the size limit. You can contact a site admin for details.', 'PAYLOAD_TOO_LARGE');
            }
            const threadId = headerOrQuery(req, 'x-ai-thread-id');
            const imageId = headerOrQuery(req, 'x-ai-image-id')
                || `img-${Date.now().toString(16)}`;
            const name = headerOrQuery(req, 'x-ai-name') || 'image';
            if (!threadId) {
                return sendError(req, res, 400, 'Thread id is required', 'AI_BAD_ARGS');
            }
            const thread = await this._ownedThread(req, actor, threadId);
            if (thread == null) {
                return sendError(req, res, 404, 'Thread not found', 'AI_THREAD_NOT_FOUND');
            }
            if (thread === false) {
                return sendError(req, res, 403, 'Not your thread', 'AI_THREAD_FORBIDDEN');
            }
            await stageImage(threadOwner(actor), String(thread._id), imageId, {
                data: bytes.toString('base64'),
                mimeType,
                name,
                width: Number(headerOrQuery(req, 'x-ai-width')) || 0,
                height: Number(headerOrQuery(req, 'x-ai-height')) || 0
            }, settings);
            res.json({
                success: true,
                data: { id: imageId, bytes: bytes.length, mimeType }
            });
            logOk(req, 'aiCore.apiStageImage', actor, imageId);
        } catch (error) {
            logErr(req, 'aiCore.apiStageImage', actorGuess, error);
            const status = error.code === 'AI_NO_REDIS' ? 503 : 500;
            return sendError(req, res, status, error.message || 'Failed to stage image', error.code || 'AI_IMAGE_STAGE');
        }
    }

    static async apiDeleteStagedImage(req, res) {
        const actorGuess = actorFromRequest(req);
        try {
            const gated = await this._gate(req, res);
            if (!gated) {
                return;
            }
            const { actor } = gated;
            logReq(req, 'aiCore.apiDeleteStagedImage', actor);
            const threadId = req.params.id;
            const imageId = req.params.imageId;
            if (!threadId || !imageId) {
                return sendError(req, res, 400, 'Thread id and image id are required', 'AI_BAD_ARGS');
            }
            const thread = await this._ownedThread(req, actor, threadId);
            if (thread == null) {
                return sendError(req, res, 404, 'Thread not found', 'AI_THREAD_NOT_FOUND');
            }
            if (thread === false) {
                return sendError(req, res, 403, 'Not your thread', 'AI_THREAD_FORBIDDEN');
            }
            await deleteStagedImage(threadOwner(actor), String(thread._id), imageId);
            res.json({ success: true, data: { id: imageId } });
            logOk(req, 'aiCore.apiDeleteStagedImage', actor, imageId);
        } catch (error) {
            logErr(req, 'aiCore.apiDeleteStagedImage', actorGuess, error);
            return sendError(req, res, 500, error.message || 'Failed to delete image', 'AI_IMAGE_DELETE');
        }
    }

    static async apiDeleteStagedImages(req, res) {
        const actorGuess = actorFromRequest(req);
        try {
            const gated = await this._gate(req, res);
            if (!gated) {
                return;
            }
            const { actor } = gated;
            logReq(req, 'aiCore.apiDeleteStagedImages', actor);
            const threadId = req.params.id;
            if (!threadId) {
                return sendError(req, res, 400, 'Thread id is required', 'AI_BAD_ARGS');
            }
            const thread = await this._ownedThread(req, actor, threadId);
            if (thread == null) {
                return sendError(req, res, 404, 'Thread not found', 'AI_THREAD_NOT_FOUND');
            }
            if (thread === false) {
                return sendError(req, res, 403, 'Not your thread', 'AI_THREAD_FORBIDDEN');
            }
            const deleted = await deleteStagedThread(threadOwner(actor), String(thread._id));
            res.json({ success: true, data: { images: deleted } });
            logOk(req, 'aiCore.apiDeleteStagedImages', actor, `${deleted} images`);
        } catch (error) {
            logErr(req, 'aiCore.apiDeleteStagedImages', actorGuess, error);
            return sendError(req, res, 500, error.message || 'Failed to delete images', 'AI_IMAGE_DELETE');
        }
    }

    static _retentionTimer = null;

    static async purgeOldTurns() {
        const settings = await loadSettings();
        if (!(Number(settings.retentionDays) > 0)) {
            return 0;
        }
        const cutoff = new Date(Date.now() - settings.retentionDays * 86400000);
        try {
            const purged = await AiTurnModel.purgeOlderThan(cutoff);
            if (purged) {
                LogController?.logInfo?.(null, 'aiCore.retention', `success: purged ${purged} old turns`);
            }
            return purged;
        } catch (error) {
            LogController?.logError?.(null, 'aiCore.retention', `error: retention ${error.message}`);
            return 0;
        }
    }

    static startRetentionTimer() {
        this.stopRetentionTimer();
        const timer = setInterval(() => {
            this.purgeOldTurns();
        }, 24 * 60 * 60 * 1000);
        if (typeof timer.unref === 'function') {
            timer.unref();
        }
        this._retentionTimer = timer;
        return timer;
    }

    static stopRetentionTimer() {
        if (this._retentionTimer) {
            clearInterval(this._retentionTimer);
            this._retentionTimer = null;
        }
    }

    static async apiUsage(req, res) {
        const actor = actorFromRequest(req);
        try {
            logReq(req, 'aiCore.apiUsage', actor);
            const raw = req.query?.per;
            const per = raw == null || raw === '' ? 'day' : String(raw);
            if (per !== 'day' && per !== 'month') {
                return sendError(req, res, 400, 'per must be day or month', 'AI_BAD_ARGS');
            }
            const now = new Date();
            const range = periodRange(per, now);
            const settings = await loadSettings();
            const summary = await AiUsageModel.summarize(range);
            const historyRows = await AiUsageModel.history(historyRange(per, now), per);
            const turns = await AiTurnModel.usageWindow(range.fromDay, range.toDay);
            const named = [];
            try {
                if (global.HookManager?.execute) {
                    await global.HookManager.execute('onAiScopeTypes', { req, scopeTypes: named });
                }
            } catch (error) {
                logErr(req, 'aiCore.apiUsage', actor, error);
            }
            const labelByType = new Map();
            for (const row of named) {
                if (row?.scopeType && !labelByType.has(row.scopeType)) {
                    labelByType.set(row.scopeType, row.label || row.scopeType);
                }
            }
            const caps = (settings.caps || []).filter((cap) => cap.period === per);
            const totals = summary.totals || {};
            const data = {
                per,
                range,
                cards: {
                    requests: totals.requests || 0,
                    tokens: totals.tokens || 0,
                    cost: totals.cost || 0,
                    costUnknown: totals.costUnknown === true,
                    conversations: turns.conversations,
                    failedOrStalled: turns.failedOrStalled
                },
                byUser: (summary.byUser || []).map((row) => usageUser(row, caps)).sort(bySpend),
                byModel: (summary.byModel || []).map(usageModel).sort(bySpend),
                byScope: (summary.byScope || []).map((row) => usageScope(row, labelByType)).sort(bySpend),
                scopeTypes: [],
                history: historyRows.map(usageHistory).sort(byPeriod)
            };
            const present = [...new Set(data.byScope.map((row) => row.scopeType))];
            data.scopeTypes = present.map((scopeType) => ({
                scopeType,
                label: labelByType.get(scopeType) || scopeType
            }));
            res.json({ success: true, data });
            logOk(req, 'aiCore.apiUsage', actor,
                `${per}, ${data.byUser.length} users, ${data.byModel.length} models, ${data.byScope.length} scopes`);
        } catch (error) {
            logErr(req, 'aiCore.apiUsage', actor, error);
            return sendError(req, res, 500, 'Failed to read usage', 'AI_USAGE_FAILED');
        }
    }
}

function usageTotals(row) {
    return {
        requests: row.requests || 0,
        reservedRequests: row.reservedRequests || 0,
        tokens: row.tokens || 0,
        tokensIn: row.tokensIn || 0,
        tokensOut: row.tokensOut || 0,
        cost: row.cost || 0,
        costUnknown: row.costUnknown === true,
        lastUsed: row.lastUsed || null
    };
}

function bySpend(a, b) {
    const aKnown = a.costUnknown !== true;
    const bKnown = b.costUnknown !== true;
    if (aKnown && bKnown && a.cost !== b.cost) {
        return b.cost - a.cost;
    }
    return (b.tokens || 0) - (a.tokens || 0);
}

function byPeriod(a, b) {
    if (a.period !== b.period) {
        return a.period < b.period ? 1 : -1;
    }
    return String(a.username).localeCompare(String(b.username));
}

function usageUser(row, caps) {
    const totals = usageTotals(row);
    const doc = {
        requests: totals.requests + totals.reservedRequests,
        reservedRequests: 0,
        tokens: totals.tokens,
        cost: totals.cost,
        costUnknown: totals.costUnknown
    };
    return {
        username: row._id,
        ...totals,
        quota: {
            overQuota: !!firstExceededCap(doc, caps),
            rows: caps.map((cap) => ({
                dimension: cap.dimension,
                limit: cap.limit,
                used: cap.dimension === 'requests'
                    ? doc.requests
                    : (doc[cap.dimension] || 0)
            }))
        }
    };
}

function usageModel(row) {
    return {
        provider: row._id?.provider || '',
        model: row._id?.model || '',
        ...usageTotals(row)
    };
}

function usageScope(row, labelByType) {
    const scopeType = row._id?.scopeType || '';
    const scopeId = row._id?.scopeId || '';
    return {
        scopeType,
        scopeTypeLabel: labelByType.get(scopeType) || scopeType,
        scopeId,
        scopeLabel: row.scopeLabel || scopeId,
        ...usageTotals(row)
    };
}

function usageHistory(row) {
    return {
        period: row._id?.period || '',
        username: row._id?.username || '',
        requests: row.requests || 0,
        tokens: row.tokens || 0,
        cost: row.cost || 0,
        costUnknown: row.costUnknown === true
    };
}

export default AiCoreController;

// EOF plugins/ai-core/webapp/controller/aiCore.js
