# jPulse Framework / Plugins / AI Core Plugin v1.0.23

AI agent for a jPulse site: tools, turns, quota, HTTP/SSE or WebSocket, `jPulse.ai.panel`, attachments, and propose/apply. Ships as `@jpulse-net/plugin-ai-core` together with `ai-mock` and the `hello-ai` sample.

Requires jPulse Framework >= 2.0.8 (`logDebug` for prompt/response dumps; `jPulse.ws` queues a send until the socket is open).

## Install

```bash
npx jpulse plugin install @jpulse-net/plugin-ai-core
```

That one command installs `ai-core`, `ai-mock`, and `hello-ai`. All three have `autoEnable: true`. Set the master switch, roles, and quota on [Site Configuration → AI Agent](/admin/config.shtml#ai-tab). Usage is Admin → AI usage. Plugin-local settings (including debug dumps, off by default) are on Admin → Plugins → ai-core. Prompt/response dumps print only when that setting is on **and** the host `aiCore` debug area is enabled. Live capability is `/jpulse-plugins/ai-core.shtml`. Open `/hello-ai/` to confirm the install (no API key). Disable the Hello AI plugin to hide that demo without turning off AI. The panel remembers the last-open thread per user; it does not reopen another person's conversation from a shared browser.

`ai-core` is the **primary**. It names `ai-mock` and `hello-ai` in `bundle.members`. All three share `@jpulse-net/plugin-ai-core`. The bump-version file list lives only here. Companions have no `webapp/bump-version.conf`, and their `package.json` is a publish guard only — staging strips it from the packaged copy.

This `package.json` is wired for a plain `npm publish`: `"files": ["plugins"]` plus `prepack`/`postpack` scripts that stage and unstage the bundle members.

## Bump and publish

From this directory only:

```bash
cd plugins/ai-core
node ../../bin/bump-version.js 1.0.1
npx jpulse plugin publish ai-core --dry-run
npx jpulse plugin publish ai-core --pack-to ./tmp/plugin-ai-core
```

A bump or publish run from `plugins/ai-mock/` or `plugins/hello-ai/` is refused and names `ai-core`.

Plain `npm pack` from this directory (same shape as `npm publish`):

```bash
cd plugins/ai-core
npm pack
tar -tzf jpulse-net-plugin-ai-core-1.0.1.tgz
rm jpulse-net-plugin-ai-core-1.0.1.tgz
```

The listing must show `package/package.json`, `package/plugins/ai-core/`, `package/plugins/ai-mock/`, and `package/plugins/hello-ai/`, with no `package/plugin.json` and no companion `package.json`. Afterwards this directory must have no `plugins/` subdirectory.

## What a site writes

One controller and one line in the view:

```js
jPulse.ai.panel.create({ scopeType: 'doc', scopeId: docId });
```

The namespace is `jPulse.ai`. A site with no client-host tool stays on HTTP. Cancel is `POST /api/1/ai/thread/:id/cancel`. The bundled Hello AI plugin serves `/hello-ai/` (no API key). Drop a file or paste an image on the panel to attach a source or try vision. Copy that pattern; do not import the sample tools. Walkthrough: [Hello AI guide](/jpulse-docs/installed-plugins/hello-ai/README).

The panel accepts site `regions` at named anchors and a complete `commands` list (`jPulse.ai.commands.defaults` is the spread). `/help` command names and examples may be clickable `[[label]]` rows; text after the brackets is a note. `adapter.contextOptions()` shows a context row; `handle.context` keeps it in sync with the page. Sites that implemented `describeScope` on the adapter can delete it — scope labels live on `onAiScopeResolve`. Chips are `handle.attachments()` (`kind: 'source' | 'image'`); `handle.attachmentFile(id)` returns the original file. A chip ⋯ **Attach** appears only when `adapter.attach` exists; `canAttach` may disable it. That write is not a proposal. A deleted object is `AiCore.deleteByScope({ scopeType, scopeId })`. `create({ title })` sets the toolbar label; `handle.setTitle` restamps it. `storageKey`, `cascade`, `group`, `mobile`, `defaults`, `minWidth`, and `minHeight` are forwarded to the float panel (`group` is `mobile.exclusive` only). Double-click the toolbar to restore the default size and corner (`resetOnTitleDblclick: false` opts out). `create()` returns `destroy()`, which cancels a running turn, unregisters the float panel, closes the per-thread WebSocket, and removes the body node. Cancel (button or `/cancel`) returns the compose row to Send. The conversation picker omits an archived conversation whose turns have aged out. A trash button beside rename and (+) deletes the conversation currently open (not a row inside the picker). `/delete` does the same; both confirm with `jPulse.UI.confirmDialog` and name the title. Empty conversations and a running turn are no-ops. A second tab discovers a deleted conversation on its next list or open. A conversation whose oldest surviving turn is past seq 1 shows “Older messages were removed after N days.” The “kept for N days” policy is a one-shot info toast when the user opens or uses the panel, not on page load and not a standing banner. `/new` and a conversation switch confirm when chips are attached (switch uses its own title and primary). Compose Enter does not bubble. Compose paste of text stays in the box; only clipboard files and images become chips. Send queues until the socket is open.

See [docs/README.md](docs/README.md).

## Hooks defined

`onAiProviderRegister`, `onAiComplete`, `onAiToolRegister`, `onAiToolExecute`, `onAiToolData`, `onAiScopeResolve`, `onAiScopeTypes`, `onAiPromptFragment`, `onAiQuotaCheck`, `onAiQuotaSettle`, `onAiTurnBefore`, `onAiTurnAfter`.

`onAiQuotaCheck` returns `{ username, caps }`. A handler that charges a pool returns that pool's name as `username`. `onAiScopeTypes` pushes `{ scopeType, label }` for each type the plugin or site owns; plain text, or translated with `ctx.req`. First handler wins.

## Upgrade to 1.0.19

Stop the app first. In mongosh, on the site database:

```js
db.aiUsage.drop()
db.configs.updateMany({}, { $rename: {
    'data.ai.maxRequestsPerDay': 'data.ai.maxUserRequestsPerDay',
    'data.ai.maxTokensPerDay': 'data.ai.maxUserTokensPerDay'
} })
```

Then start 1.0.19. Skipping the drop leaves the old unique index on `key`, and the second new usage record fails, so every AI turn fails at the quota check. Skipping the rename leaves the daily caps at their defaults (200 requests, 400000 tokens). Usage numbers are kept; conversation turns older than `retentionDays` (default 90, `0` keeps them) are deleted once a day.

Caps are per user. `0` means no cap on all three (`maxUserRequestsPerDay`, `maxUserTokensPerDay`, `maxUserCostPerMonth`). The cost cap is whole US dollars for the calendar month in server time. While it is set, a user whose month includes a model with no price entry cannot start new turns. Admin → AI usage has a Day/Month switch (`?per=day|month`).

## Tests

Unit tests live in `webapp/tests/unit/` and use the framework Jest config (Babel, global setup, `.jpulse/app.json`). This tree has to sit at `plugins/ai-core` inside a jPulse checkout.

From **this directory**:

```bash
npm test
```

Or the same `npx jest plugins/ai-core/webapp/tests/unit plugins/hello-ai/webapp/tests/unit --runInBand` from here or from the **framework repo root**. A bare `npx jest` against these files without that config treats them as CommonJS and fails on `import`.

One file:

```bash
npx jest plugins/ai-core/webapp/tests/unit/turn-loop.test.js --runInBand
```

`--runInBand` matches the framework `test:unit` script. The suite covers the tools layer (plain actor, no Express request), the tools/agent/transport import boundary, the turn loop (multi-call `tool_use`, retry/fatal, cancel, timeout, lease rollback, persist provider/model), SSE streaming (a text delta before the provider hook resolves), quota, `onBehalfOf` logging, the active-thread unique index, MCP-origin filtering, usage upsert, plugin-config `debugDumps`, the `configured` menu filter, vision gating, and attachments (sources, ingest mapping, convert path, Redis mailbox, `data.media`, loop purity).

`ai-mock` has no separate test tree; the loop and SSE tests drive it through `onAiComplete`.

## Plugin releases

- **1.0.23**, W-289, 2026-12-14: License rewritten as canonical BUSL 1.1: each bundle member ships its own LICENSE file with the verbatim MariaDB Business Source License 1.1 text, a per-plugin Licensed Work parameter, Change Date 2030-01-01 converting to AGPL v3.0 (per version, with the canonical 4-year backstop), and the usage-reporting addendum as additional terms. `package.json` carries SPDX `BUSL-1.1`; `@license` source headers updated. No product change. `ai-mock` and `hello-ai` lockstep.
- **1.0.22**, W-268, 2026-10-16: A proposal preview taller than 8rem scrolls inside the card; the kind label and Apply/Undo stay outside it. A pasted user message keeps its line breaks. `handle.sourceText(id)` returns one attached source's text; `attachments()` stays metadata. A tool call cut off before it finishes is retried once, then the turn completes with a note. The prompt says an attached spreadsheet is copied by the page, and a table pasted in the message is at most 20 records at the default output cap. `ai-mock` and `hello-ai` lockstep.
- **1.0.21**, W-267, 2026-10-15: A failed turn that stores no error stays on screen until the user switches conversations or reloads. A limit message names what was hit and says to contact a site admin. A disallowed host names the host. When Max rounds per turn is not saved, `app.conf` `controller.aiAgent.maxRoundsPerTurn` is used if it is a positive number; a saved number, including 8, wins; otherwise the default is 8. `ai-mock` and `hello-ai` lockstep.
- **1.0.20**, W-264, 2026-10-08: Links to Site Configuration → AI Agent open that tab (`/admin/config.shtml#ai-tab`). The usage page Day/Month switch lines up with the settings button. The empty-usage sentence above the cards is gone; empty tables still say so. A host that is not allowed names that same address. Requires jPulse Framework >= 2.0.12. `ai-mock` and `hello-ai` lockstep.
- **1.0.19**, W-258, 2026-10-01: Usage is one record per day, user, model, and scope. The usage page has a Day/Month switch, cards, and breakdowns by user, model, and scope. Cap settings are `maxUserRequestsPerDay`, `maxUserTokensPerDay`, and `maxUserCostPerMonth` (`0` means no cap). A long conversation keeps the newest turns. A page with one article per section is read whole. A page with almost no text says the content loads dynamically; a failed fetch from the prompt shows that message and does not send the turn. Drop `aiUsage` and rename the two daily cap keys before starting (see Upgrade). `ai-mock` and `hello-ai` lockstep.
- **1.0.18**, W-253, 2026-09-30: Model rows in `/model` and on the AI Core page show the provider's icon from its `plugin.json`, with the AI Core icon as fallback. `/help`, examples, `/model`, and `/conversations` render as aligned lists; examples get a bullet. Retry waits and the Retry-After cap are Site Configuration → AI Agent settings (defaults unchanged). `ai-mock` and `hello-ai` lockstep.
- **1.0.17**, W-252, 2026-09-30: A retryable provider error is logged and not shown until the last attempt fails. A success after a retry shows no error. The WebSocket handler does not send that error a second time. Waits are 2s, 4s, and 10s; a Retry-After header can only shorten a wait. `ai-mock` and `hello-ai` lockstep.
- **1.0.16**, W-248, 2026-09-22: Hello AI adds Code Examples and Architecture beside the scratch pad. No ai-core product change. `ai-mock` lockstep.
- **1.0.15**, W-247, 2026-09-21: The Trash button or `/delete` removes the open conversation after a confirm, then binds the newest remaining conversation or a new empty one. A partially purged transcript shows that older messages were removed after N days. The keep-for-N-days policy is shown as an info toast. `ai-mock` and `hello-ai` lockstep.
- **1.0.14**, W-245, 2026-09-20: Prompt and response debug dumps use `logDebug` and need both the plugin `debugDumps` setting and the host `aiCore` debug area. The panel remembers the last-open thread per user. Requires jPulse Framework >= 2.0.8. `ai-mock` and `hello-ai` lockstep.
- **1.0.13**, W-241, 2026-09-19: Cancel (button or `/cancel`) returns Send after a successful POST, even when no `canceled` event arrives. Double-click the toolbar to restore the default size and corner (`resetOnTitleDblclick: false` opts out). Site Configuration tab is **AI Agent**. The conversation picker omits an archived conversation with no surviving turns.
- **1.0.12**, W-239, 2026-09-19: `/sources` footer names how many sources are used of the maximum, then the image count. The source cap does not include images. A listed PNG is not missing from the count.
- **1.0.11**, W-238, 2026-09-19: Blocked chip Attach uses `jp-tooltip`, not `title`. Enabling Attach (or a new reason) unbinds that tooltip. A conversation switch confirm says Switch, not New conversation. Compose Enter does not bubble to the host page. The AI WebSocket pattern registers on the host `WebSocketController`, so a `plugins/ai-core` symlink still serves `/api/1/ws/ai/:threadId`.
- **1.0.10**, W-237, 2026-09-19: Chip ⋯ Attach when `adapter.attach` exists. `create()` forwards `mobile`, `defaults`, `minWidth`, and `minHeight`. Compose pads `safe-area-inset-bottom`. `destroy()` cancels a running turn. `/new` and a chip-dropping thread switch confirm. `handle.setTitle`. WebSocket turns carry `session.user`. Send queues until the socket is open; requires jPulse `>=2.0.5`.
- **1.0.9**, W-234, 2026-09-19: Image chips stay on Send, same as text and URL chips. The Redis mailbox peeks and is deleted only on ✕, `/new`, thread switch, or reload.
- **1.0.8**, W-233, 2026-09-19: `create({ title })` sets the toolbar label. `storageKey`, `cascade`, and `group` are forwarded to the float panel. `create()` returns `destroy()` that removes the body node and closes the per-thread WebSocket. Compose paste of text stays in the box; only clipboard files and images become chips. This turn's source/image list is on the user message; earlier filenames are stale. The (+) attach menu flips to stay inside the panel. Enter on rename does not bubble.
- **1.0.7**, W-232, 2026-09-18: Convert and image uploads honor Site Configuration → AI Agent (`maxConvertBytes` default 25 MB under a 25mb route ceiling). `AiCore.deleteByScope` wipes a deleted object's conversations. Site-wide `defaultToolTimeoutMs` (10000). Reserved `list_sources` / `get_source` refused with a warning. `handle.attachments()` replaces `sources` / `images` / `sourceFile`.
- **1.0.6**, W-231, 2026-09-17: Hello AI extracted as a bundled companion plugin. `bundle.members` is `ai-mock` + `hello-ai`. Disable Hello AI to hide the demo without turning off AI.
- **1.0.5**, W-230, 2026-09-17: Site-owned panel regions and slash commands — named anchors, a complete `commands` list, ten gated defaults, clickable `[[label]]` rows, and a context row gated on `adapter.contextOptions()`. `describeScope` removed from the adapter.
- **1.0.4**, W-228, 2026-09-17: Attachments, URL ingest, document conversion path, and vision — tab-local sources, Redis-staged images, `list_sources` / `get_source`, streaming convert and image-stage routes. No converter ships.
- **1.0.3**, W-227, 2026-09-17: Propose and apply — proposal records on the turn, Apply cards, apply/undo endpoints, and a site-configured false-claim guard. `hello-ai` adds `propose_draft_rewrite` beside the direct write.
- **1.0.2**, W-226, 2026-09-17: Chat panel (`jPulse.ai.panel`), client-host tools over a per-thread WebSocket, shared `utils/ai-tools/` modules, and the `/hello-ai/` scratch-pad demo. Requires framework >= 2.0.3.
- **1.0.1**, W-224, 2026-09-17: Model-selection surface — omit a provider with `configured: false`, persist the thread pair, accept `provider`/`model` on `PUT /api/1/ai/thread/:id`, grey non-vision rows when `?hasImages=1`, provider-only site default, and the live capability probe on `/jpulse-plugins/ai-core.shtml`.
- **1.0.0**, W-223, 2026-09-17: First release: tools layer, agent layer, mock-ready provider contract, HTTP/SSE, admin AI Agent tab, usage page.
