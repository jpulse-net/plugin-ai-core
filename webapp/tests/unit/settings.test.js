/**
 * @name            jPulse Framework / Plugins / AI Core / WebApp / Tests / Unit / Settings
 * @tagline         mergeSettings and plugin-config debugDumps
 * @file            plugins/ai-core/webapp/tests/unit/settings.test.js
 * @version         1.0.23
 * @release         2026-12-14
 * @repository      https://github.com/jpulse-net/plugin-ai-core
 * @author          Peter Thoeny, https://twiki.org & https://github.com/peterthoeny/
 * @copyright       2026 Peter Thoeny, https://twiki.org & https://github.com/peterthoeny/
 * @license         BUSL-1.1 -- see LICENSE file; for commercial use: team@jpulse.net
 * @genai           80%, Cursor 3.21, Grok 4.7
 */

import { afterEach, describe, expect, test } from '@jest/globals';
import fs from 'fs';
import path from 'path';
import {
    appConfMaxRounds,
    cacheSettings,
    DEFAULT_RETRY_AFTER_CAP_MS,
    DEFAULT_RETRY_WAIT_MS,
    loadSettings,
    mergeSettings,
    parseRetryWaits
} from '../../utils/agent/settings.js';

afterEach(() => {
    delete global.PluginModel;
    delete global.ConfigModel;
    delete global.appConfig;
    cacheSettings(null);
});

describe('settings', () => {
    test('PluginModel import from settings.js resolves', () => {
        const dest = path.resolve(
            process.cwd(),
            'plugins/ai-core/webapp/utils/agent',
            '../../../../../webapp/model/plugin.js'
        );
        expect(fs.existsSync(dest)).toBe(true);
    });

    test('proposalClaimPhrases default to the shipped list and accept a textarea', () => {
        const defaults = mergeSettings({ site: { enabled: true } });
        expect(defaults.proposalClaimPhrases.length).toBeGreaterThan(0);
        expect(defaults.proposalClaimPhrases).toContain('click Apply');
        const custom = mergeSettings({
            site: { proposalClaimPhrases: 'Ready for review\n/please apply/i' }
        });
        expect(custom.proposalClaimPhrases).toEqual(['Ready for review', '/please apply/i']);
    });

    test('maxConvertBytes and defaultToolTimeoutMs ship at 25 MB and 10 s', () => {
        const settings = mergeSettings({ site: { enabled: true } });
        expect(settings.maxConvertBytes).toBe(26214400);
        expect(settings.defaultToolTimeoutMs).toBe(10000);
        const custom = mergeSettings({
            site: { maxConvertBytes: 1048576, defaultToolTimeoutMs: 35000 }
        });
        expect(custom.maxConvertBytes).toBe(1048576);
        expect(custom.defaultToolTimeoutMs).toBe(35000);
    });

    test('missing max rounds uses app.conf, and a saved number wins', () => {
        const prev = global.appConfig;
        global.appConfig = { controller: { aiAgent: { maxRoundsPerTurn: 16 } } };
        expect(appConfMaxRounds()).toBe(16);
        expect(mergeSettings({ site: {} }).maxRoundsPerTurn).toBe(16);
        expect(mergeSettings({ site: { maxRoundsPerTurn: 8 } }).maxRoundsPerTurn).toBe(8);
        global.appConfig = { controller: { aiAgent: {} } };
        expect(appConfMaxRounds()).toBeNull();
        expect(mergeSettings({ site: {} }).maxRoundsPerTurn).toBe(8);
        global.appConfig = prev;
    });

    test('app.conf ai section has no effect', () => {
        const settings = mergeSettings({
            site: { enabled: true },
            app: {
                debugDumps: true,
                defaultProvider: 'from-app',
                defaultModel: 'from-app',
                promptOverride: 'from-app',
                allowedModels: ['from-app']
            },
            plugin: {}
        });
        expect(settings.debugDumps).toBe(false);
        expect(settings.defaultProvider).toBe('');
        expect(settings.defaultModel).toBe('');
        expect(settings.siteInstructions).toBe('');
        expect(settings.allowedModels).toEqual([]);
    });

    test('per-user caps: missing, zero, negative, positive, and old keys', () => {
        const missing = mergeSettings({ site: {} });
        expect(missing.caps).toEqual([
            { dimension: 'requests', period: 'day', limit: 200 },
            { dimension: 'tokens', period: 'day', limit: 400000 }
        ]);
        const none = mergeSettings({
            site: { maxUserRequestsPerDay: 0, maxUserTokensPerDay: -1, maxUserCostPerMonth: 0 }
        });
        expect(none.caps).toEqual([]);
        const old = mergeSettings({
            site: { maxRequestsPerDay: 10, maxTokensPerDay: 10, maxUserCostPerMonth: 25 }
        });
        expect(old.caps).toEqual([
            { dimension: 'requests', period: 'day', limit: 200 },
            { dimension: 'tokens', period: 'day', limit: 400000 },
            { dimension: 'cost', period: 'month', limit: 25 }
        ]);
        const set = mergeSettings({
            site: { maxUserRequestsPerDay: 10, maxUserTokensPerDay: 20, maxUserCostPerMonth: 30 }
        });
        expect(set.caps).toEqual([
            { dimension: 'requests', period: 'day', limit: 10 },
            { dimension: 'tokens', period: 'day', limit: 20 },
            { dimension: 'cost', period: 'month', limit: 30 }
        ]);
    });

    test('debugDumps stays off without plugin or app.conf flag', () => {
        const settings = mergeSettings({ site: { enabled: true } });
        expect(settings.debugDumps).toBe(false);
    });

    test('debugDumps follows the plugin-config checkbox', () => {
        const settings = mergeSettings({
            plugin: { debugDumps: true }
        });
        expect(settings.debugDumps).toBe(true);
    });

    test('loadSettings reads PluginModel config, not only global.PluginModel', async () => {
        const pluginModel = {
            async getByName(name) {
                expect(name).toBe('ai-core');
                return { name, config: { debugDumps: true } };
            }
        };
        const settings = await loadSettings({ pluginModel, configModel: { findById: async () => null } });
        expect(settings.debugDumps).toBe(true);
    });

    test('config tabLabel is AI Agent / KI-Agent', () => {
        const en = fs.readFileSync(
            path.resolve(process.cwd(), 'plugins/ai-core/webapp/translations/en.conf'),
            'utf8'
        );
        const de = fs.readFileSync(
            path.resolve(process.cwd(), 'plugins/ai-core/webapp/translations/de.conf'),
            'utf8'
        );
        expect(en).toMatch(/tabLabel:\s*'AI Agent'/);
        expect(de).toMatch(/tabLabel:\s*'KI-Agent'/);
        expect(en).not.toMatch(/tabLabel:\s*'AI',/);
        expect(de).not.toMatch(/tabLabel:\s*'KI',/);
    });

    test('loadSettings leaves dumps off when plugin config is empty', async () => {
        const pluginModel = {
            async getByName() {
                return { name: 'ai-core', config: {} };
            }
        };
        const settings = await loadSettings({ pluginModel, configModel: { findById: async () => null } });
        expect(settings.debugDumps).toBe(false);
    });

    test('retry waits: unset is the default schedule, saved empty is no retries', () => {
        expect(DEFAULT_RETRY_WAIT_MS).toEqual([2000, 4000, 10000]);
        expect(mergeSettings({ site: {} }).retryWaitMs).toEqual([2000, 4000, 10000]);
        expect(mergeSettings({ site: { retryWaitMs: null } }).retryWaitMs).toEqual([2000, 4000, 10000]);
        expect(mergeSettings({ site: { retryWaitMs: '' } }).retryWaitMs).toEqual([]);
        expect(mergeSettings({ site: { retryWaitMs: '  ' } }).retryWaitMs).toEqual([]);
        expect(mergeSettings({ site: { retryWaitMs: '500, 1500' } }).retryWaitMs).toEqual([500, 1500]);
    });

    test('retry waits are clamped, capped at 5 entries, and drop non-numbers', () => {
        expect(parseRetryWaits('100, abc, -5, 90000, 250.6')).toEqual([100, 0, 60000, 251]);
        expect(parseRetryWaits('1 2 3 4 5 6 7')).toEqual([1, 2, 3, 4, 5]);
        expect(parseRetryWaits([3000, '4000'])).toEqual([3000, 4000]);
    });

    test('retryAfterCapMs defaults to 30 s and accepts a positive number', () => {
        expect(DEFAULT_RETRY_AFTER_CAP_MS).toBe(30000);
        expect(mergeSettings({ site: {} }).retryAfterCapMs).toBe(30000);
        expect(mergeSettings({ site: { retryAfterCapMs: 0 } }).retryAfterCapMs).toBe(30000);
        expect(mergeSettings({ site: { retryAfterCapMs: -1 } }).retryAfterCapMs).toBe(30000);
        expect(mergeSettings({ site: { retryAfterCapMs: 5000 } }).retryAfterCapMs).toBe(5000);
    });

    test('config schema and translations carry the retry settings', () => {
        const root = path.resolve(process.cwd(), 'plugins/ai-core/webapp');
        const controller = fs.readFileSync(path.join(root, 'controller/aiCore.js'), 'utf8');
        expect(controller).toMatch(/retryWaitMs: \{/);
        expect(controller).toMatch(/retryAfterCapMs: \{/);
        ['en.conf', 'de.conf'].forEach((file) => {
            const conf = fs.readFileSync(path.join(root, 'translations', file), 'utf8');
            expect(conf).toMatch(/retryWaitMs:\s+'/);
            expect(conf).toMatch(/retryWaitMsHelp:\s+'/);
            expect(conf).toMatch(/retryAfterCapMs:\s+'/);
            expect(conf).toMatch(/retryAfterCapMsHelp:\s+'/);
        });
    });
});

// EOF plugins/ai-core/webapp/tests/unit/settings.test.js
