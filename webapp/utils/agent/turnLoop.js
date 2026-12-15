/**
 * @name            jPulse Framework / Plugins / AI Core / WebApp / Agent / Turn Loop
 * @tagline         Provider-neutral turn loop
 * @description     Reserve, lease, rounds, live emit, array tool calls; no propose/apply
 * @file            plugins/ai-core/webapp/utils/agent/turnLoop.js
 * @version         1.0.23
 * @release         2026-12-14
 * @repository      https://github.com/jpulse-net/plugin-ai-core
 * @author          Peter Thoeny, https://twiki.org & https://github.com/peterthoeny/
 * @copyright       2026 Peter Thoeny, https://twiki.org & https://github.com/peterthoeny/
 * @license         BUSL-1.1 -- see LICENSE file; for commercial use: team@jpulse.net
 * @genai           80%, Cursor 3.21, Grok 4.7
 */

import { createBudgetState, executeTool, resolveTools, stripMedia } from '../tools/index.js';
import { onBehalfOfLogSuffix, threadOwner } from '../tools/actor.js';
import { broadcastCancel, clearCancel, isCancelRequested } from './cancel.js';
import { acquireLease, releaseLease } from './lease.js';
import { followFromResult, openUserContent, refsForTurn, turnExtras } from './inputs.js';
import { assemblePrompt, historyToMessages } from './prompt.js';
import {
    chooseProviderModel,
    computeCost,
    filterAllowedModels,
    listProviders,
    priceForModel
} from './providers.js';
import { DEFAULT_RETRY_AFTER_CAP_MS, DEFAULT_RETRY_WAIT_MS } from './settings.js';

export const RETRYABLE_WAIT_MS = DEFAULT_RETRY_WAIT_MS;
const DEBUG_PRIOR_MAX = 1500;
const DEBUG_TEXT_MAX = 400;
const AUTO_TITLE_MAX = 60;

// A verbose record (several fields plus a title) is about 150 output tokens.
// Leave 1000 tokens for the form bubble and the tool wrapper. Cap at 40 so a
// large output setting still stays inside one proposal card's comfortable size.
export function formRecordBudget(maxTokens) {
    const cap = Number.isFinite(maxTokens) && maxTokens > 0 ? maxTokens : 4096;
    const n = Math.floor((cap - 1000) / 150);
    if (n < 8) return 8;
    if (n > 40) return 40;
    return n;
}

function formBatchLine(maxTokens) {
    const n = formRecordBudget(maxTokens);
    return 'An attached CSV or spreadsheet is copied by the page, not written by you. '
        + 'propose_subtree takes the form in tree, or [] when the form is already on the map, and records: { sourceId, columns }. '
        + 'columns maps each field key to the header text, such as { "sku": "SKU", "name": "Name" }. '
        + 'Read only the header and two sample rows with get_source. Do not write formData for those rows. '
        + 'Do not set records.count. If they asked for all the rows, that means every row. '
        + 'One call copies every data row, up to 500 on the card. '
        + 'For a workbook with more than one sheet, set records.sheet. '
        + 'Only when the sheet is longer than 500 does the reply give the next records.start. '
        + 'A table pasted in the message is not a source. The 20-record limit is only for that pasted table. '
        + 'That pasted call can include the form and at most ' + n
        + ' records, even if more rows were asked for. Each of those pasted records is formRef and formData only. '
        + 'Do not set a title, icon, notes, or children on a pasted record. '
        + 'titleFormat is a formula. One line of chosen fields is = JOIN(B($name, $sku), ", "). '
        + 'Do not use {{ }} or any other template syntax. '
        + 'The separator in that JOIN is a comma and a space, not a space alone. '
        + 'A column whose values are dates, such as 12/10/2017, is a date field. The page stores 2017-12-10. Do not mark that column as text. '
        + 'A column whose values are ISO date-times, such as 2017-12-10T15:30:00Z, is a datetime field. The page stores that string as written. '
        + 'Further pasted rows wait until they Apply and ask for the next batch. '
        + 'A longer pasted call is cut off and does not become a card. '
        + 'A search table is a propose_subtree node with searchQuery only, such as form:#inventory-form. '
        + 'Do not use TABLE() or in:self for it. The page builds that report.';
}

/**
 * @param {{ waits?: number[], capMs?: number }} [retry] - from settings
 *     `retryWaitMs` / `retryAfterCapMs`; missing values use the defaults
 * @returns {{ waits: number[], capMs: number }}
 */
function retryPolicy(retry = {}) {
    return {
        waits: Array.isArray(retry.waits) ? retry.waits : RETRYABLE_WAIT_MS,
        capMs: Number.isFinite(retry.capMs) && retry.capMs > 0 ? retry.capMs : DEFAULT_RETRY_AFTER_CAP_MS
    };
}

export function retryWaitMs(attempt, retryAfterMs, retry) {
    const policy = retryPolicy(retry);
    const scheduled = policy.waits[attempt] || 0;
    const hinted = Number(retryAfterMs);
    if (!Number.isFinite(hinted) || hinted <= 0) {
        return scheduled;
    }
    return Math.min(scheduled, hinted, policy.capMs);
}

export function formatRetryLog(attempt, code, message, retryAfterMs, retry) {
    const waitMs = retryWaitMs(attempt, retryAfterMs, retry);
    const total = retryPolicy(retry).waits.length + 1;
    return `retry: ${code || 'AI_PROVIDER_ERROR'} attempt ${attempt + 1} of ${total}: ${message || 'provider error'} (wait ${waitMs}ms)`;
}

function sleep(ms, sleeper, abortSignal) {
    if (typeof sleeper === 'function') {
        return sleeper(ms);
    }
    return new Promise(resolve => {
        const timer = setTimeout(resolve, ms);
        if (!abortSignal) {
            return;
        }
        if (abortSignal.aborted) {
            clearTimeout(timer);
            resolve();
            return;
        }
        abortSignal.addEventListener('abort', () => {
            clearTimeout(timer);
            resolve();
        }, { once: true });
    });
}

function turnStopped(threadId, abortSignal) {
    return isCancelRequested(threadId) || abortSignal?.aborted === true;
}

export function deriveThreadLabel(text) {
    const cleaned = String(text || '').replace(/\[mock:[^\]]+\]/gi, '').replace(/\s+/g, ' ').trim();
    if (!cleaned) {
        return '';
    }
    return cleaned.length > AUTO_TITLE_MAX ? `${cleaned.slice(0, AUTO_TITLE_MAX).trim()}…` : cleaned;
}

function formatPromptDebugLine(turnId, tools, system, userText, messages, withheld) {
    const toolNames = (tools || []).map(t => t.name).join(', ');
    let line = `prompt: turn=${turnId}; tools=[ ${toolNames} ]; user=${JSON.stringify(userText || '')};`;
    const reserved = (withheld || []).filter((row) => row.reason === 'reserved');
    if (reserved.length) {
        line += ` reserved=[ ${reserved.map((row) => `${row.owner || '?'}:${row.name}`).join(', ')} ];`;
    }
    const prior = Array.isArray(messages) && messages.length ? messages.slice(0, -1) : [];
    if (prior.length) {
        const packed = JSON.stringify(prior);
        line += packed.length <= DEBUG_PRIOR_MAX
            ? ` prior=${packed};`
            : ` priorCount=${prior.length};`;
    }
    line += ` system=${JSON.stringify(system || '')};`;
    return line.replace(/[\r\n]+/g, ' ');
}

function formatResponseDebugLine(info) {
    const text = String(info.text || '');
    const clipped = text.length > DEBUG_TEXT_MAX ? `${text.slice(0, DEBUG_TEXT_MAX)}...` : text;
    return (
        `response: turn=${info.turnId || ''}; round=${info.round || 0}; stop=${info.stopReason || '-'}`
        + `; textLen=${text.length}; tokensIn=${info.tokensIn || 0}; tokensOut=${info.tokensOut || 0}`
        + `; text=${JSON.stringify(clipped)}`
    ).replace(/[\r\n]+/g, ' ');
}

function turnTimeoutMessage() {
    return 'This turn timed out before it finished. You can contact a site admin for details.';
}

function logLine(req, method, message, actor) {
    const suffix = onBehalfOfLogSuffix(actor);
    const logger = global.LogController;
    if (logger?.logInfo) {
        logger.logInfo(req, method, `${message}${suffix}`);
    }
}

function logDebug(req, method, message, actor) {
    const suffix = onBehalfOfLogSuffix(actor);
    const logger = global.LogController;
    if (logger?.logDebug) {
        logger.logDebug(req, method, `${message}${suffix}`);
    }
}

function logError(req, method, message, actor) {
    const suffix = onBehalfOfLogSuffix(actor);
    const logger = global.LogController;
    if (logger?.logError) {
        logger.logError(req, method, `${message}${suffix}`);
    }
}

function emptyUsage() {
    return { tokensIn: 0, tokensOut: 0, cacheWrite: 0, cacheRead: 0, toolCalls: 0 };
}

function addUsage(total, delta) {
    if (!delta) {
        return;
    }
    total.tokensIn += delta.tokensIn || delta.input || 0;
    total.tokensOut += delta.tokensOut || delta.output || 0;
    total.cacheWrite += delta.cacheWrite || 0;
    total.cacheRead += delta.cacheRead || 0;
}

/**
 * @param {object} params
 * @returns {Promise<object>}
 */
export async function runTurn(params) {
    const actor = params.actor;
    const req = actor?.req || params.req || null;
    const settings = params.settings || {};
    const hookManager = params.hookManager || global.HookManager;
    const threadModel = params.threadModel;
    const turnModel = params.turnModel;
    const sink = typeof params.sink === 'function' ? params.sink : () => {};
    const now = params.now || new Date();
    const holderId = params.holderId || `turn-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const timeoutMs = settings.turnTimeoutMs || 120000;
    const maxRounds = settings.maxRoundsPerTurn || 8;
    const retry = retryPolicy({ waits: settings.retryWaitMs, capMs: settings.retryAfterCapMs });
    const startedAt = Date.now();

    let thread = params.thread || await threadModel.findById(params.threadId);
    if (!thread) {
        const error = new Error('Thread not found');
        error.code = 'AI_THREAD_NOT_FOUND';
        throw error;
    }

    if (hookManager?.execute) {
        await hookManager.execute('onAiTurnBefore', {
            actor,
            thread,
            userText: params.userText
        });
    }

    let quota = null;
    let reserved = false;
    let chosen = null;
    let providers = [];
    try {
        providers = await listProviders(hookManager);
        const menu = filterAllowedModels(providers, settings);
        chosen = chooseProviderModel(menu, settings, params, thread);
        if (!chosen) {
            const error = new Error('No provider is available');
            error.code = 'AI_NO_PROVIDER';
            throw error;
        }
        if (hookManager?.executeFirst) {
            const quotaCtx = {
                actor,
                settings,
                now,
                usageModel: params.usageModel,
                thread,
                provider: chosen.provider,
                model: chosen.model
            };
            quota = await hookManager.executeFirst('onAiQuotaCheck', quotaCtx);
            if (!quota && quotaCtx.quota) {
                quota = quotaCtx.quota;
            }
            reserved = true;
        }
    } catch (error) {
        logError(req, 'aiCore.runTurn', `error: quota ${error.message}`, actor);
        sink({ type: 'error', code: error.code || 'AI_QUOTA_FAILED', message: error.message });
        error.emitted = true;
        throw error;
    }

    const leased = await acquireLease(String(thread._id), holderId, timeoutMs + 5000, {
        redisManager: params.redisManager
    });
    if (!leased) {
        if (reserved && hookManager?.execute) {
            await hookManager.execute('onAiQuotaSettle', {
                actor,
                quota,
                usage: emptyUsage(),
                started: false,
                usageModel: params.usageModel,
                thread,
                provider: chosen.provider,
                model: chosen.model
            });
        }
        const error = new Error('A turn is already running on this thread');
        error.code = 'AI_LEASE_HELD';
        sink({ type: 'error', code: error.code, message: error.message });
        error.emitted = true;
        throw error;
    }

    clearCancel(String(thread._id));
    const budgetState = params.budgetState || createBudgetState();
    const moduleDataCache = params.moduleDataCache || new Map();
    const usage = emptyUsage();
    let turn = null;
    let status = 'failed';
    let agentText = '';
    const toolCalls = [];
    let costUnknown = false;
    let emittedError = false;
    let lastScope = null;

    try {
        const provider = providers.find(p => p.plugin === chosen.provider) || {
            plugin: chosen.provider,
            priceTable: {},
            maxTokens: 4096
        };

        if (thread.provider !== chosen.provider || thread.model !== chosen.model) {
            const persisted = await threadModel.setProviderModel(
                thread._id,
                chosen.provider,
                chosen.model
            );
            if (persisted) {
                thread = persisted;
            }
        }

        const seq = await turnModel.nextSeq(thread._id);
        turn = await turnModel.create({
            threadId: String(thread._id),
            seq,
            userText: params.userText || '',
            provider: chosen.provider,
            model: chosen.model,
            createdBy: threadOwner(actor),
            onBehalfOf: actor.onBehalfOf,
            now,
            ...refsForTurn(params)
        });

        const history = await turnModel.listByThread(thread._id, 40);
        const prior = history.filter(row => String(row._id) !== String(turn._id));
        const messages = historyToMessages(prior, settings.maxContextChars);
        const userContent = await openUserContent(params, settings, chosen);
        messages.push({ role: 'user', content: userContent });

        sink({ type: 'turn_start', turnId: String(turn._id), threadId: String(thread._id) });

        let round = 0;
        let stop = false;
        let truncatedRetries = 0;
        while (!stop && round < maxRounds) {
            if (Date.now() - startedAt > timeoutMs) {
                status = 'failed';
                throw Object.assign(new Error(turnTimeoutMessage()), { code: 'AI_TIMEOUT' });
            }
            if (turnStopped(String(thread._id), params.abortSignal)) {
                status = 'canceled';
                break;
            }

            const extras = turnExtras(params);
            const resolved = await resolveTools(actor, {
                hookManager,
                policy: settings.policy,
                settings,
                scope: params.scope,
                ...extras.resolve
            });
            lastScope = resolved.scope || lastScope;
            const siteInstructions = [settings.siteInstructions, formBatchLine(provider.maxTokens)]
                .filter(text => text && String(text).trim())
                .join('\n\n');
            const prompt = await assemblePrompt({
                actor,
                scope: resolved.scope,
                tools: resolved.tools,
                withheld: resolved.withheld,
                siteInstructions,
                context: params.context,
                target: params.target,
                hookManager,
                ...extras.prompt
            });
            if (settings.debugDumps && global.LogController?.debugEnabled?.('aiCore')) {
                logDebug(req, 'aiCore.runTurn', formatPromptDebugLine(
                    String(turn._id),
                    resolved.tools,
                    prompt.system,
                    params.userText,
                    messages,
                    resolved.withheld
                ), actor);
            }

            const roundEvents = [];
            let toolUse = null;
            let stopReason = 'end';
            let providerError = null;
            let attempts = 0;
            const emit = (event) => {
                if (!event || typeof event !== 'object') {
                    return;
                }
                const retryLater = event.type === 'error'
                    && event.retryable
                    && attempts < retry.waits.length;
                if (retryLater) {
                    logLine(
                        req,
                        'aiCore.runTurn',
                        formatRetryLog(attempts, event.code, event.message, event.retryAfterMs, retry),
                        actor
                    );
                } else {
                    sink(event);
                    roundEvents.push(event);
                }
                if (event.type === 'text_delta' && event.text) {
                    agentText += event.text;
                }
                if (event.type === 'tool_use') {
                    toolUse = event;
                }
                if (event.type === 'usage') {
                    addUsage(usage, event);
                }
                if (event.type === 'done') {
                    stopReason = event.stopReason || 'end';
                }
                if (event.type === 'error') {
                    providerError = event;
                    if (!retryLater) {
                        emittedError = true;
                    }
                }
            };

            while (true) {
                providerError = null;
                toolUse = null;
                const completeCtx = {
                    threadId: String(thread._id),
                    turnId: String(turn._id),
                    model: chosen.model,
                    system: prompt.system,
                    messages,
                    tools: resolved.publicTools,
                    emit,
                    abortSignal: params.abortSignal,
                    round,
                    attempt: attempts,
                    script: params.script
                };
                try {
                    await hookManager.executeForPlugin('onAiComplete', chosen.provider, completeCtx);
                } catch (error) {
                    providerError = {
                        type: 'error',
                        code: error.code || 'AI_PROVIDER_THROW',
                        message: error.message || 'Provider threw',
                        retryable: false
                    };
                    emit(providerError);
                }
                if (completeCtx.model && completeCtx.model !== chosen.model) {
                    chosen.model = completeCtx.model;
                }
                if (providerError && providerError.retryable && attempts < retry.waits.length) {
                    await sleep(retryWaitMs(attempts, providerError.retryAfterMs, retry), params.sleep, params.abortSignal);
                    if (turnStopped(String(thread._id), params.abortSignal)) {
                        break;
                    }
                    attempts += 1;
                    continue;
                }
                break;
            }

            if (providerError && !providerError.retryable) {
                throw Object.assign(new Error(providerError.message || 'Provider error'), {
                    code: providerError.code || 'AI_PROVIDER_ERROR'
                });
            }
            if (providerError && providerError.retryable) {
                throw Object.assign(new Error(providerError.message || 'Provider retry exhausted'), {
                    code: providerError.code || 'AI_PROVIDER_ERROR'
                });
            }

            if (Date.now() - startedAt > timeoutMs) {
                status = 'failed';
                throw Object.assign(new Error(turnTimeoutMessage()), { code: 'AI_TIMEOUT' });
            }
            if (turnStopped(String(thread._id), params.abortSignal)) {
                status = 'canceled';
                break;
            }
            if (settings.debugDumps && global.LogController?.debugEnabled?.('aiCore')) {
                logDebug(req, 'aiCore.runTurn', formatResponseDebugLine({
                    turnId: String(turn._id),
                    round,
                    stopReason,
                    text: agentText,
                    tokensIn: usage.tokensIn,
                    tokensOut: usage.tokensOut
                }), actor);
            }

            const truncatedEvents = roundEvents.filter(event => event && event.type === 'tool_use_truncated');
            const hasCalls = toolUse && Array.isArray(toolUse.calls) && toolUse.calls.length;
            if (truncatedEvents.length && !hasCalls) {
                const cutName = truncatedEvents.map(event => event.name).filter(Boolean).join(', ') || 'the tool';
                const batchLine = formBatchLine(provider.maxTokens);
                if (truncatedRetries < 1 && round + 1 < maxRounds) {
                    truncatedRetries += 1;
                    const nudge = 'The call to ' + cutName + ' was cut off before it finished, so it did not run. '
                        + batchLine;
                    const lastMsg = messages[messages.length - 1];
                    if (lastMsg && lastMsg.role === 'user' && typeof lastMsg.content === 'string') {
                        lastMsg.content += '\n\n' + nudge;
                    } else {
                        messages.push({ role: 'user', content: nudge });
                    }
                    round += 1;
                    continue;
                }
                const note = 'The reply was cut off before the change could be proposed. '
                    + batchLine;
                agentText = agentText ? (agentText + '\n' + note) : note;
                status = 'completed';
                stop = true;
                break;
            }

            if (toolUse && Array.isArray(toolUse.calls) && toolUse.calls.length) {
                const results = [];
                const extras = [];
                let stalled = false;
                for (const call of toolUse.calls) {
                    if (stalled) {
                        results.push({
                            id: call.id,
                            name: call.name,
                            result: {
                                ok: false,
                                code: 'AI_SKIPPED_AFTER_STALL',
                                error: 'Not executed because an earlier call stalled.',
                                hint: 'Retry the turn when the connection is back.'
                            }
                        });
                        continue;
                    }
                    const result = await executeTool({
                        name: call.name,
                        args: call.args || {},
                        callId: call.id,
                        tool: resolved.tools.find(t => t.name === call.name),
                        actor,
                        scope: resolved.scope,
                        policy: settings.policy,
                        budgetState,
                        settings,
                        hookManager,
                        clientExecutor: params.clientExecutor,
                        moduleDataCache
                    });
                    usage.toolCalls += 1;
                    const extra = followFromResult(result);
                    if (extra) {
                        extras.push(extra);
                    }
                    const stored = stripMedia(result);
                    results.push({ id: call.id, name: call.name, args: call.args || {}, result: stored });
                    sink({ type: 'tool_result', id: call.id, name: call.name, result: stored });
                    if (result.stall) {
                        stalled = true;
                        status = 'stalled';
                    }
                }
                toolCalls.push(...results);
                messages.push({
                    role: 'assistant',
                    content: '',
                    toolCalls: toolUse.calls
                });
                results.forEach((row) => {
                    messages.push({
                        role: 'tool',
                        toolCallId: row.id,
                        id: row.id,
                        name: row.name,
                        content: {
                            ok: row.result.ok,
                            error: row.result.error,
                            hint: row.result.hint,
                            data: row.result.data,
                            summary: row.result.summary
                        }
                    });
                });
                extras.forEach((row) => {
                    messages.push(row);
                });
                if (stalled) {
                    stop = true;
                    break;
                }
                round += 1;
                continue;
            }

            status = 'completed';
            stop = true;
            if (stopReason === 'length') {
                status = 'completed';
            }
        }

        if (status !== 'completed' && status !== 'canceled' && status !== 'stalled') {
            status = 'failed';
            sink({
                type: 'error',
                code: 'AI_MAX_ROUNDS',
                message: `Stopped after ${maxRounds} rounds. The agent used every tool round before it finished. You can contact a site admin for details.`
            });
        }

        const price = priceForModel(provider, chosen.model);
        const cost = computeCost(usage, price);
        costUnknown = cost == null && (usage.tokensIn + usage.tokensOut) > 0;
        usage.cost = cost;

        await turnModel.finalize(turn._id, {
            agentText,
            toolCalls,
            usage,
            cost,
            costUnknown,
            status: status === 'failed' ? 'failed' : status,
            cancelRequested: status === 'canceled',
            provider: chosen.provider,
            model: chosen.model
        });

        if (status === 'canceled') {
            sink({ type: 'canceled', turnId: String(turn._id) });
        } else if (status === 'stalled') {
            sink({ type: 'stalled', turnId: String(turn._id) });
        } else if (status === 'completed') {
            sink({ type: 'completed', turnId: String(turn._id), text: agentText });
        }
        await threadModel.touch(thread._id);

        if (status === 'completed' && settings.autoTitle !== false && turn.seq === 1 && !thread.label) {
            const label = deriveThreadLabel(params.userText) || deriveThreadLabel(agentText);
            if (label) {
                const renamed = await threadModel.rename(thread._id, label);
                if (renamed) {
                    thread = renamed;
                }
            }
        }

        logLine(req, 'aiCore.runTurn', `success: turn ${turn._id} ${status}`, actor);
        return {
            thread,
            turn: await turnModel.findById(turn._id),
            status,
            usage,
            cost,
            costUnknown,
            quota
        };
    } catch (error) {
        status = status === 'canceled' ? 'canceled' : 'failed';
        if (turn) {
            await turnModel.finalize(turn._id, {
                agentText,
                toolCalls,
                usage,
                status,
                cancelRequested: status === 'canceled',
                error: error.message
            });
        }
        if (!emittedError) {
            sink({ type: 'error', code: error.code || 'AI_TURN_FAILED', message: error.message });
        }
        error.emitted = true;
        logError(req, 'aiCore.runTurn', `error: ${error.message}`, actor);
        throw error;
    } finally {
        await releaseLease(String(thread._id), holderId, { redisManager: params.redisManager });
        if (reserved && hookManager?.execute) {
            try {
                await hookManager.execute('onAiQuotaSettle', {
                    actor,
                    quota,
                    usage,
                    started: true,
                    costUnknown,
                    usageModel: params.usageModel,
                    thread,
                    provider: chosen?.provider || '',
                    model: chosen?.model || '',
                    scope: lastScope
                });
            } catch (error) {
                logError(req, 'aiCore.runTurn', `error: quota settle ${error.message}`, actor);
            }
        }
        if (hookManager?.execute) {
            try {
                await hookManager.execute('onAiTurnAfter', {
                    actor,
                    thread,
                    turn,
                    status,
                    usage
                });
            } catch (error) {
                logError(req, 'aiCore.runTurn', `error: turn after ${error.message}`, actor);
            }
        }
        clearCancel(String(thread._id));
    }
}

export { broadcastCancel };

// EOF plugins/ai-core/webapp/utils/agent/turnLoop.js
