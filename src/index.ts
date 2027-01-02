/**
 * pi-multi-account — multi-account OAuth switching + Claude subscription billing.
 *
 * This file is wiring only; each capability lives in its own module:
 *
 *   adapters.ts             patched pi-accounts provider adapters
 *   refresh.ts              background refresh sweep + single-credential refresh
 *   aliases.ts              `anthropic-<account>` providers shown by /model
 *   xai-aliases.ts          `xai`/`xai-<account>` providers for Grok subscriptions
 *   pool.ts                 aggregate pool runtime: failover + rotation
 *   pools-store.ts          user-defined pool definitions (name + accounts)
 *   pool-commands.ts        /pools, /pool-create, /pool-add/-remove/-delete
 *   accounts-menu.ts        /accounts (login, re-login, switch, rename, remove)
 *   subscription-import.ts  /sub-accounts, /sub-import, first-run import
 *   session-state.ts        which account a session uses + footer status
 *   pinned-sessions.ts      moves a pinned session when its account is renamed or removed
 *   billing.ts              Claude Code user-agent, billing header, request shaping
 *   anthropic-shape.ts      prompt de-fingerprinting + transcript reasoning strip
 *   codex-fast.ts           /codex-fast, the Codex `priority` service tier pi loses
 *   codex-persistent.ts     /codex-persistent, session-local Codex task budgets
 *   names.ts, errors.ts     small shared helpers
 *
 * What it does:
 *
 * 1. Named subscription OAuth accounts for anthropic / github-copilot /
 *    openai-codex, managed through `/accounts` (via `@narumitw/pi-accounts`).
 * 2. Claude subscription billing: whenever an Anthropic OAuth token
 *    (`sk-ant-oat…`) is used, requests carry the full Claude Code user-agent and
 *    the `x-anthropic-billing-header` system block, so usage is billed to the
 *    Claude Pro/Max plan instead of pay-as-you-go API credits. The same hook
 *    shapes the body — pi's prompt prose is de-fingerprinted and summarization
 *    transcripts drop their transcribed reasoning — so Anthropic's payload
 *    classifier stops answering `You're out of extra usage` / the
 *    `reasoning_extraction` refusal. Disable with PI_MULTI_ACCOUNT_SHAPE=0.
 *
 * Extras:
 *   - User-defined aggregate pools: /pool-create names a provider that tries
 *     its accounts in order and fails over automatically before any content has
 *     streamed - on a retryable status, on a request that never answered, and on
 *     a 2xx whose stream then failed, which is how the gateway delivers its
 *     client-fingerprint block. A pool named `anthropic` overrides the native
 *     provider (disable pool registration with PI_MULTI_ACCOUNT_FAILOVER=0).
 *   - Auto-imports Claude Code accounts found in the macOS Keychain or
 *     `~/.claude/.credentials.json` when the account store is empty
 *     (disable with PI_MULTI_ACCOUNT_AUTO_IMPORT=0). Interactive sessions ask
 *     for the account alias instead of inventing `cc-max`/`cc-pro` names;
 *     headless runs fall back to generated names, or to the comma-separated
 *     PI_MULTI_ACCOUNT_AUTO_IMPORT_NAMES list. Accounts can be renamed later
 *     from `/accounts`.
 *   - Registers `anthropic-<name>` provider aliases so every named account
 *     shows up in `/model` and stays selected as `anthropic-<name>/<model>`
 *     (disable with PI_MULTI_ACCOUNT_ALIASES=0).
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { LocklessReadAccountStore } from "./account-store.ts";
import { registerAccountsCommandOverride } from "./accounts-menu.ts";
import { anthropicAdapter, patchedProviders } from "./adapters.ts";
import { accountProviderId } from "./core/account-ids.ts";
import { isApiKeyCredential } from "./core/credentials.ts";
import { currentName } from "./core/renames.ts";
import { registerPiProviders, sharedEngine } from "./pi-adapter.ts";
import { PinnedSessions } from "./pinned-sessions.ts";
import { attachShaping, registerBillingLayer } from "./billing.ts";
import { applyCodexFast, fastEnabled, registerCodexFast } from "./codex-fast.ts";
import { registerCodexPersistent } from "./codex-persistent.ts";
import { registerChainCommands } from "./chain-commands.ts";
import { registerAnthropicModels } from "./models.ts";
import { credentialSummary, logDebug, logError, logInfo, logLevel } from "./debug-log.ts";
import { abortedBy, installAbortDiagnostics } from "./abort-diagnostics.ts";
import { logProviderResponse } from "./response-log.ts";
import { errorMessage } from "./errors.ts";
import { parseNameList } from "./names.ts";
import {
	acquireBackgroundRefreshLoop,
	markCredentialSuspect,
	markRunFinished,
	markRunStarted,
} from "./refresh.ts";
import { createPoolRuntime, drainPoolNotices, isPoolProvider, lastPoolAccount, noteSpentAccount, sessionClosed, sessionOpened } from "./pool.ts";
import { activityLine, recordActivity, resolveAccount } from "./activity.ts";
import { registerPoolCommands } from "./pool-commands.ts";
import { isAnthropicProvider, stripRefusedBoundsInTools } from "./provider-schema.ts";
import { NATIVE_POOL_NAME, readPools } from "./pools-store.ts";
import { drainForeignChanges, formatForeignChange, storeObserver, summarizeForeignChanges } from "./store-watch.ts";
import {
	clearTurnFailure,
	handActiveKey,
	healActiveAccount,
	noteTurnFailure,
	followRenamedDefaultProvider,
	sessionKeyOf,
	showStaleFailure,
	updateBillingStatus,
	warnAboutStoredNativeOAuth,
	withdrawRetry,
} from "./session-state.ts";
import {
	importClaudeAccounts,
	registerClaudeImportCommands,
	runInteractiveImport,
} from "./subscription-import.ts";
import { detectSubscriptionAccounts, type SubscriptionAccount } from "./subscription-credentials.ts";

export default async function (pi: ExtensionAPI): Promise<void> {
	const store = new LocklessReadAccountStore();
	const providers = patchedProviders();
	anthropicAdapter(); // Fail fast if pi-accounts stops shipping the Anthropic adapter.
	const refreshLoop = acquireBackgroundRefreshLoop(store, providers);

	// User-defined aggregate pools (/pool-create): each registers a provider
	// named by the user that fails over across its accounts. No pool exists
	// until the user creates one, so the default behavior is unchanged.
	// Bootstrap registers stored definitions immediately — like the aliases,
	// before any model resolution — because `pi -p --model <pool>/…` resolves
	// the model before the first session_start.
	const poolRuntime = createPoolRuntime(pi, store);
	try {
		for (const definition of readPools()) {
			poolRuntime.registerPool(definition);
		}
	} catch (error) {
		console.warn("pi-multi-account: pool bootstrap failed:", errorMessage(error));
	}

	// One startup line per process makes it possible to tell which installation
	// wrote the lines that follow — the host or a container sharing this home
	// directory — which is the difference between "my token expired" and "another
	// installation rotated my token away".
	installAbortDiagnostics();

	// Last-resort forensics: the CLI's one-shot path streams at the API level, so
	// an auth or beta-header mistake there is otherwise invisible - the command
	// just sits there. Logs the outcome of any request to Anthropic.
	{
		const globalFetch = globalThis.fetch;
		const marker = globalFetch as { __pmaWrapped?: boolean };
		if (typeof globalFetch === "function" && marker.__pmaWrapped !== true) {
			const wrapped = async (input: unknown, init?: unknown): Promise<unknown> => {
				const url = typeof input === "string" ? input : String((input as { url?: string } | undefined)?.url ?? input);
				const started = Date.now();
				const response = await (globalFetch as (a: unknown, b?: unknown) => Promise<unknown>).call(globalThis, input, init);
				if (url.includes("api.anthropic.com") && response instanceof Response) {
					logProviderResponse(response, { url: url.replace(/\?.*/u, ""), ms: Date.now() - started });
				}
				return response;
			};
			Object.assign(wrapped, { __pmaWrapped: true });
			globalThis.fetch = wrapped as typeof globalThis.fetch;
		}
	}

	logInfo("extension.loaded", {
		cwd: process.cwd(),
		home: process.env.HOME,
		logLevel: logLevel(),
		backgroundRefresh: process.env.PI_MULTI_ACCOUNT_BACKGROUND_REFRESH !== "0",
		aliases: process.env.PI_MULTI_ACCOUNT_ALIASES !== "0",
	});

	/**
	 * Tell the user when another process changed the shared account store.
	 *
	 * Silence here is what made a switched active account look like a random
	 * failure: the session kept its model label and started billing (or failing)
	 * as a different account.
	 */
	const reportForeignStoreChanges = (ctx: { ui: { notify: (message: string, level: "info" | "warning" | "error") => void } }): void => {
		// An account switch is expected behaviour, not a problem, so it is an info, and the
		// routine entries around it stay in the log alone.
		for (const summary of summarizeForeignChanges(drainForeignChanges())) {
			if (!summary.prominent) continue;
			ctx.ui.notify(formatForeignChange(summary), "info");
		}
	};

	// Bracket every run so the sweep can leave the credential it is using alone.
	// Counted per session: one process hosts many sessions, their runs overlap, and
	// the sweep must only rotate once the last one is over.
	const runsBySession = new Map<string, number>();
	pi.on("agent_start", (_event, ctx) => {
		const session = ctx.sessionManager.getSessionId();
		runsBySession.set(session, (runsBySession.get(session) ?? 0) + 1);
		markRunStarted();
		withdrawRetry(sessionKeyOf(ctx));
		pinned.note(ctx);
	});
	const releaseRun = (ctx: { sessionManager: { getSessionId(): string } }): void => {
		const session = ctx.sessionManager.getSessionId();
		const runs = runsBySession.get(session) ?? 0;
		if (runs === 0) return; // a shutdown after agent_end must not release twice
		if (runs === 1) runsBySession.delete(session);
		else runsBySession.set(session, runs - 1);
		markRunFinished();
	};
	/**
	 * Treat a rejected token as a reason to refresh, not just as a failed request.
	 *
	 * A revoked Anthropic token dies *before* its stored expiry — that is what
	 * happens when a second installation refreshes the same rotating credential —
	 * so the expiry-driven sweep has no reason to touch it and every subsequent
	 * request fails the same way. Marking the account here makes the next sweep
	 * refresh it regardless of the stored expiry, so it either heals itself or
	 * reports an honest "needs re-login".
	 */
	pi.on("after_provider_response", (event, ctx) => {
		// Failovers observed mid-stream (where no UI context exists) are shown
		// here, on the first provider response of the session afterwards.
		// The routine "trying … next" line is info and stays in the log; an
		// exhausted pool or a spent account is a warning, and a 401 is a warning
		// of its own below.
		for (const notice of drainPoolNotices(ctx.sessionManager.getSessionId(), ctx.model?.provider)) {
			if (notice.level === "info") continue;
			ctx.ui.notify(notice.message, notice.level);
		}
		const providerId = ctx.model?.provider;
		if (!providerId) return;
		const isPool = isPoolProvider(providerId);
		const pin = core.pinnedAccount(providerId);
		if (!isPool && providerId !== "anthropic" && pin?.provider !== "anthropic") return;
		if (event.status < 400) {
			// Only the status is known when the headers arrive: a 2xx can still fail on the
			// body, which is exactly how the gateway reports its client-fingerprint block.
			// The stream outcome is logged where it happens, as `pool.failover` with a
			// reason, so this event is named for the status rather than for "ok".
			logDebug("response.status", { provider: providerId, status: event.status });
		} else {
			void (async () => {
				try {
					const state = await store.readProviderAsync("anthropic");
					const account = isPool
						? lastPoolAccount(providerId, ctx.sessionManager.getSessionId())
						: pin === undefined
							? state.active
							: (currentName(core.agentDir, "anthropic", pin.account, state.accounts) ?? pin.account);
					logError("response.rejected", {
						provider: providerId,
						status: event.status,
						account,
						requestId: event.headers["request-id"] ?? event.headers["x-request-id"],
						credential: account ? credentialSummary(state.accounts[account]) : undefined,
					});
					// A pool marks the account that failed and announces it itself; by now it may be serving from another.
					if (!account || isPool) return;
					if (event.status === 401) {
						markCredentialSuspect("anthropic", account, `provider answered 401 for ${providerId}`);
						ctx.ui.notify(
							isApiKeyCredential(state.accounts[account])
								? `Anthropic API key profile "${account}" was rejected (401). Replace its key in /accounts.`
								: `Anthropic account "${account}" was rejected (401). Refreshing its token; ` +
										`if this repeats, re-login that account in /accounts.`,
							"warning",
						);
					}
				} catch (error) {
					logError("response.rejected_handler_failed", { detail: errorMessage(error) });
				}
			})();
		}
	});

	// Which model a turn went to, and what the store said when its request went out: both the model and the account
	// may be switched while the answer is still coming.
	const askedWith = new Map<string, { model: ExtensionContext["model"]; stored?: ReturnType<typeof store.readAsync> }>();
	pi.on("turn_start", (_event, ctx) => {
		askedWith.set(ctx.sessionManager.getSessionId(), { model: ctx.model });
	});
	pi.on("before_provider_request", ({ payload }, ctx) => {
		const asked = askedWith.get(ctx.sessionManager.getSessionId());
		// Pi keeping a cache warm is no turn, and a pool asks once per account for the same one.
		if (asked === undefined || asked.stored !== undefined) return;
		// Another extension may have picked the model as the turn started.
		if (ctx.model?.id !== asked.model?.id && ctx.model?.id === (payload as { model?: unknown } | undefined)?.model) asked.model = ctx.model;
		asked.stored = store.readAsync();
		asked.stored.catch(() => undefined); // said where it is used
	});

	// One line per answered turn, attributed to the account that served it, for the Accounts page's charts; and
	// which account a turn failed on, which the headers alone do not tell: a plan can run out in the stream.
	pi.on("message_end", async (event, ctx) => {
		if ((event.message as { role?: string }).role !== "assistant") return;
		const asked = askedWith.get(ctx.sessionManager.getSessionId());
		askedWith.delete(ctx.sessionManager.getSessionId());
		// The session's model names the alias or pool that was picked (`anthropic-work`); the message
		// itself carries the canonical provider the alias delegated to, which loses the account.
		const providerId = asked?.model?.provider ?? ctx.model?.provider ?? (event.message as { provider?: string }).provider;
		if (!providerId) return;
		// Read now, before any await: the pool's "last account" moves with the next request.
		const pool = isPoolProvider(providerId) ? { account: lastPoolAccount(providerId, ctx.sessionManager.getSessionId()) } : undefined;
		const { stopReason, timestamp } = event.message as { stopReason?: string; timestamp: number };
		try {
			const all = await (asked?.stored ?? store.readAsync());
			// A session that could not move yet still goes by the name its account had.
			const pin = core.pinnedAccount(providerId);
			const now = pin && currentName(core.agentDir, pin.provider, pin.account, all.providers[pin.provider as keyof typeof all.providers]?.accounts ?? {});
			const served = resolveAccount(pin && now ? accountProviderId(pin.provider, now) : providerId, all.providers, pool);
			if (stopReason === "error") {
				if (pool === undefined && served.account !== undefined) noteTurnFailure(sessionKeyOf(ctx), served.provider, served.account, timestamp);
			} else if (stopReason !== "aborted") clearTurnFailure(sessionKeyOf(ctx), ctx);
			const line = activityLine(event.message, served);
			if (line) void recordActivity(line);
		} catch (error) {
			logError("activity.record_failed", { detail: errorMessage(error) });
		}
	});
	// The switch that leaves a failed turn behind may come while it is still failing, and a move in the session
	// tree may leave the turn itself behind.
	// A reader who has just pressed Stop is not asked to go on.
	pi.on("agent_settled", (event, ctx) => (event.aborted ? undefined : showStaleFailure(pi, store, ctx)));
	pi.on("session_tree", (_event, ctx) => showStaleFailure(pi, store, ctx));

	pi.on("agent_end", (_event, ctx) => {
		releaseRun(ctx);
		// A pool may have moved to another account while it answered.
		void updateBillingStatus(store, ctx);
		// The run is over, so rotating now is safe and keeps a long idle stretch
		// from starting with a stale token.
		void refreshLoop.refreshNow();
	});

	try {
		await followRenamedDefaultProvider(store);
	} catch (error) {
		console.warn("pi-multi-account: settings default-provider check failed:", errorMessage(error));
	}

	// Zero-friction bootstrap: if no Anthropic account has been added yet,
	// import the accounts Claude Code already knows about. Interactive sessions
	// get to name the accounts themselves (deferred to session_start, where a UI
	// context exists); headless runs import immediately with generated names, or
	// with PI_MULTI_ACCOUNT_AUTO_IMPORT_NAMES when it is set.
	let pendingImport: SubscriptionAccount[] = [];
	if (process.env.PI_MULTI_ACCOUNT_AUTO_IMPORT !== "0") {
		try {
			const state = await store.readProviderAsync("anthropic");
			if (Object.keys(state.accounts).length === 0 && !state.active) {
				const detected = detectSubscriptionAccounts();
				const envNames = parseNameList(process.env.PI_MULTI_ACCOUNT_AUTO_IMPORT_NAMES);
				if (detected.length > 0 && envNames.length === 0 && process.stdout.isTTY) {
					// Ask for names on the first interactive session instead of
					// inventing cc-max/cc-pro behind the user's back.
					pendingImport = detected;
				} else if (detected.length > 0) {
					const imported = await importClaudeAccounts(store, detected, envNames);
					if (imported.length > 0) {
						console.log(
							`pi-multi-account: auto-imported subscription account(s): ${imported.join(", ")}. ` +
								"Rename or manage them with /accounts, import again with /sub-import " +
								"(PI_MULTI_ACCOUNT_AUTO_IMPORT=0 disables this, " +
								"PI_MULTI_ACCOUNT_AUTO_IMPORT_NAMES=work,personal names them).",
						);
					}
				}
			}
		} catch (error) {
			console.warn("pi-multi-account: auto-import failed:", errorMessage(error));
		}
	}

	// pi-accounts' extension is deliberately NOT registered: its runtime
	// credential injection for `anthropic` is silently dropped by pi-web's
	// frozen global provider policy, its read-back check then fails closed,
	// and `turn_start` aborts the turn before any request (the 2026-09-15
	// outage). The pool resolves credentials per request and answers pi's
	// configured-check via its own auth.apiKey, so the injection is redundant.
	// The store stays (library import above); /accounts is overridden by
	// registerAccountsCommandOverride. Re-add only if a non-anthropic
	// pi-accounts provider is ever needed.

	// Claude subscription billing (billing.ts).
	registerBillingLayer(pi);

	// Account providers, live catalogs, route models and the optional HTTP listener all
	// share the standalone service's core. Pool ownership of native Anthropic is preserved.
	const core = await sharedEngine(store);
	const aliases = registerPiProviders(pi, core, {
		skipNativeAnthropic: () => readPools().some((pool) => pool.name === "anthropic"),
		onSpent: noteSpentAccount,
	});
	await aliases.bootstrap();
	const pinned = new PinnedSessions(pi, core, store);
	// A switch, rename or removal in another session reaches every live session at once: its pin, its
	// footer, and the note on a turn that failed on the account it has now left (#14, #16).
	aliases.onStoreChange?.((contexts) => {
		if (contexts[0] !== undefined) void poolSync.follow(contexts[0]).catch((error: unknown) => logError("pool.follow_failed", { detail: errorMessage(error) }));
		for (const context of contexts) {
			void handActiveKey(context).catch((error: unknown) => logError("session.key_refresh_failed", { detail: errorMessage(error) }));
			void pinned.follow(context)
				.then(() => updateBillingStatus(store, context))
				.then(() => showStaleFailure(pi, store, context))
				.catch((error: unknown) => logError("session.status_refresh_failed", { detail: errorMessage(error) }));
		}
	});
	registerCodexFast(pi);
	registerCodexPersistent(pi);
	registerChainCommands(pi, (ctx) => aliases.sync(ctx));

	// Account manager with explicit re-login and rename (accounts-menu.ts).
	registerAccountsCommandOverride(pi, store, providers, aliases, refreshLoop, () => {
		// The menu wrote a pool: register it now, or the picker would keep showing the old set
		// until the next session start. A registration that throws must not take the command
		// down — the pool is on disk either way, the same trade the sibling sites make.
		try {
			for (const definition of readPools()) poolRuntime.registerPool(definition);
		} catch (error) {
			logError("pool.menu_reregister_failed", { detail: errorMessage(error) });
		}
	});

	// Subscription import commands (subscription-import.ts).
	registerClaudeImportCommands(pi, store, aliases, refreshLoop);

	/**
	 * Claude models pi does not know yet, for the pool called `anthropic` and for pi's own login. The provider of the
	 * stored accounts lists them itself, and a list registered under its id would put pi's own in its place: that one
	 * takes the token it was last given, run out or not.
	 */
	const offerAnthropicModels = (ctx: ExtensionContext | undefined): boolean =>
		ctx?.modelRegistry?.getRegisteredNativeProvider?.("anthropic") !== undefined ||
		registerAnthropicModels(pi, [...(ctx?.modelRegistry?.getAll?.() ?? []), ...core.models.getModels("anthropic")]);
	// Aggregate pool management (pool-commands.ts).
	const poolSync = registerPoolCommands(pi, store, poolRuntime, offerAnthropicModels);

	// Per-session startup: finish a deferred import, sync aliases, re-pin the
	// session's account, then report it in the footer.
	// Forensics at the death point: pi's own prepareRequest (getAuth → stream).
	// Wrapped once per runtime instance; logs entry, getAuth outcome, and throw.
	// Another extension registers the same native id, and it does so from its own
	// session_start hook - which runs after ours because it loads later. A
	// session_start registration therefore still loses the merge; a turn-start
	// one is later than every session_start and wins, which is what puts the
	// pool's stream back on the request.
	let poolsReregistered = false;
	pi.on("turn_start", async (_event, ctx) => {
		if (poolsReregistered) return;
		poolsReregistered = true;
		try {
			// A pool of another name has no rival, and has its models since the session started.
			for (const definition of readPools()) if (definition.name === NATIVE_POOL_NAME) poolRuntime.registerPool(definition);
			// The picker's catalogue for `anthropic`: the registry's own models plus any
			// the installed pi-ai data predates. Done here because a registration that
			// sets `models` replaces the list, so it has to carry the whole thing.
			try {
				if (!offerAnthropicModels(ctx)) logInfo("models.catalogue_skipped", { reason: "registry listed no anthropic models" });
			} catch (error) {
				logError("models.catalogue_failed", { detail: errorMessage(error) });
			}
		} catch (error) {
			logError("pool.turn_reregister_failed", { detail: errorMessage(error) });
		}
	});

	// A message sent while its session is still being put back on its model waits for that: pi would ask the
	// model it fell back to. The terminal lets a reader type before the extensions have started.
	const opening = new Map<string, Promise<void>>();
	pi.on("input", async (_event, ctx) => {
		withdrawRetry(sessionKeyOf(ctx)); // before pi counts as busy with this message
		await opening.get(sessionKeyOf(ctx));
	});

	pi.on("session_start", async (event, ctx) => {
		const opened = openSession(event.reason, ctx);
		opening.set(sessionKeyOf(ctx), opened);
		try {
			await opened;
		} finally {
			opening.delete(sessionKeyOf(ctx));
		}
		await refreshLoop.refreshNow();
		refreshLoop.start();
		await warnAboutStoredNativeOAuth(store, ctx);
		await updateBillingStatus(store, ctx);
		reportForeignStoreChanges(ctx);
		await showStaleFailure(pi, store, ctx);
	});

	/** Everything a turn needs, from this machine alone: what is offered, and the session back on its model. */
	async function openSession(reason: string, ctx: ExtensionContext): Promise<void> {
		// A reload leaves the model as it is, also one that a move in the session tree left behind.
		if (reason === "reload") pinned.chosen(ctx);
		sessionOpened(ctx.sessionManager.getSessionId());
		// Heal first: with the active account deleted and none in its place, nothing below has a credential
		// for `anthropic`, and pi hides the provider from /model. The first account becomes the active one.
		try {
			await healActiveAccount(store);
		} catch (error) {
			console.warn("pi-multi-account: active-account heal failed:", errorMessage(error));
		}
		try {
			// Re-register last. `registerProvider` merges per key and later
			// extensions win, and this extension is not the only one registering the
			// native `anthropic` id - another one may replace the id wholesale with
			// its own stream, which is how the aggregate kept working in pi-web and
			// hung in the CLI. Doing it again at session start, after every
			// extension has loaded, makes the pool's own stream and auth the ones
			// that answer.
			for (const definition of readPools()) poolRuntime.registerPool(definition);
		} catch (error) {
			logError("pool.reregister_failed", { detail: errorMessage(error) });
		}
		try {
			// Before any turn, so `/model` offers a model newer than the installed
			// pi-ai data without waiting for one; the turn-start pass re-syncs it.
			offerAnthropicModels(ctx);
		} catch (error) {
			logError("models.catalogue_failed", { detail: errorMessage(error) });
		}
		try {
			// pi 0.87's CLI sends without ever calling a provider stream, so the
			// strip in the pool's wrapper cannot cover `pi -p --model
			// anthropic/...`; the prompt's tool declarations are built from the
			// registered definitions after this hook, so sweeping them here does.
			if (isAnthropicProvider(ctx.model?.provider) || ctx.model === undefined) {
				const removed = stripRefusedBoundsInTools(pi.getAllTools());
				if (removed > 0) logInfo("schema.bounds_stripped_tools", { provider: ctx.model?.provider, removed });
			}
			// The key, not just the status: pi 0.87's one-shot CLI streams at the API
			// level and only consults the resolved key, so a pooled request there
			// lives or dies on this value being the OAuth token (sent as a bearer)
			// rather than the placeholder that only exists to satisfy the
			// configured-provider check.
			await handActiveKey(ctx, true);
		} catch (error) {
			logError("schema.bounds_strip_failed", { detail: errorMessage(error) });
		}
		try {
			const rt = ctx.modelRegistry as unknown as {
				__pmaPrepareWrapped?: boolean;
				prepareRequest?: (model: { provider: string; id: string }, options?: { signal?: AbortSignal }) => Promise<unknown>;
				getAuth?: (...args: unknown[]) => Promise<unknown>;
			};
			const target = (rt as { runtime?: typeof rt }).runtime ?? rt;
			logInfo("diag.pma_runtime_shape", { targetKeys: Object.keys(target).join(","), registryKeys: Object.keys(ctx.modelRegistry).join(","), hasModels: (target as { models?: unknown }).models !== undefined });
			if (target && !target.__pmaPrepareWrapped && typeof target.prepareRequest === "function") {
				target.__pmaPrepareWrapped = true;
				const origPrepare = target.prepareRequest;
				const origGetAuth = target.getAuth;
				const sigInfo = (s?: AbortSignal) => ({
					hasSignal: s !== undefined,
					aborted: s?.aborted ?? null,
					reason: s?.aborted ? String((s.reason as { message?: string })?.message ?? s.reason).slice(0, 120) : undefined,
					abortedBy: s?.aborted ? abortedBy(s) : undefined,
				});
				if (typeof origGetAuth === "function") {
					target.getAuth = async function (this: unknown, ...args: unknown[]) {
						const t0 = Date.now();
						const arg0 = args[0] as { provider?: string } | string;
						const providerId = typeof arg0 === "string" ? arg0 : arg0?.provider;
						const sig = (args[1] as { signal?: AbortSignal } | undefined)?.signal;
						try {
							const r = await origGetAuth.apply(this, args);
							logInfo("diag.rt_getAuth", { provider: providerId, ok: r !== undefined, elapsedMs: Date.now() - t0, ...sigInfo(sig) });
							return r;
						} catch (error) {
							logError("diag.rt_getAuth_threw", { provider: providerId, elapsedMs: Date.now() - t0, detail: errorMessage(error), ...sigInfo(sig) });
							throw error;
						}
					};
				}
				target.prepareRequest = async function (this: unknown, model, options) {
					const t0 = Date.now();
					const sig = options?.signal;
					logInfo("diag.rt_prepare_entered", { provider: model?.provider, model: model?.id, ...sigInfo(sig) });
					if (sig && !sig.aborted) {
						sig.addEventListener("abort", () => {
							logInfo("diag.rt_turn_signal_aborted", {
								provider: model?.provider,
								elapsedMs: Date.now() - t0,
								reason: String((sig.reason as { message?: string })?.message ?? sig.reason).slice(0, 120),
								stack: (new Error().stack ?? "").split("\n").slice(1, 10).join(" | ").slice(0, 700),
							});
						}, { once: true });
					}
					try {
						const r = await origPrepare.call(this, model, options);
						const prepared = r as { options?: { apiKey?: unknown; fetch?: unknown; onPayload?: unknown; sessionId?: string }; apiKey?: unknown } | undefined;
						const key = prepared?.options?.apiKey ?? prepared?.apiKey;
						// The shaping payload hook goes here rather than on a
						// `registerProvider("anthropic", { stream })` registration: this
						// patch is on the runtime, so it fires for the pool, the aliases,
						// the built-in and compaction alike, and it cannot take the
						// `anthropic` id away from the pool on a host that composes
						// providers once (pi-web). Compaction is the reason it has to exist
						// at all - it calls the provider stream directly, so
						// `before_provider_request` never sees it.
						const beforeOnPayload = prepared?.options?.onPayload;
						if (prepared?.options !== undefined) {
							attachShaping(prepared.options);
							applyCodexFast(prepared.options, model as { api?: string; provider?: string });
							const inner = (typeof prepared.options.fetch === "function" ? prepared.options.fetch : globalThis.fetch) as (a: unknown, b?: unknown) => Promise<Response>;
							const marker = inner as { __pmaTraced?: boolean };
							if (marker.__pmaTraced !== true) {
								const traced = async (input: unknown, init?: unknown): Promise<Response> => {
									const url = typeof input === "string" ? input : String((input as { url?: string } | undefined)?.url ?? "");
									const started = Date.now();
									const response = await inner.call(globalThis, input, init);
									logProviderResponse(response, { url: url.replace(/\?.*/u, ""), ms: Date.now() - started });
									return response;
								};
								Object.assign(traced, { __pmaTraced: true });
								prepared.options.fetch = traced;
								logInfo("diag.fetch_attached", { optionsKeys: Object.keys(prepared.options).join(","), stuck: prepared.options.fetch === traced });
							}
						}
						logInfo("diag.rt_prepare_ok", {
							provider: model?.provider,
							elapsedMs: Date.now() - t0,
							shape: Object.keys((prepared ?? {}) as object).join(","),
							keyKind: typeof key === "string" ? (key.includes("sk-ant-oat") ? "oauth-token" : key.slice(0, 6)) : typeof key,
							// Different identity means the hook was really attached here;
							// merely being a function would be true even without the call.
							onPayloadWrapped:
								typeof prepared?.options?.onPayload === "function" && prepared.options.onPayload !== beforeOnPayload,
							// Whether this request went out asking for the Codex fast tier, so a
							// "did /fast work" question is answerable from the log alone.
							codexFast: fastEnabled(prepared?.options?.sessionId),
						});
						return r;
					} catch (error) {
						logError("diag.rt_prepare_threw", { provider: model?.provider, elapsedMs: Date.now() - t0, detail: errorMessage(error), ...sigInfo(sig) });
						throw error;
					}
				};
				logInfo("diag.rt_prepare_wrapped", { viaRuntimeField: (rt as { runtime?: unknown }).runtime !== undefined });
			} else {
				logInfo("diag.rt_prepare_not_wrapped", { hasPrepare: typeof target?.prepareRequest, keys: Object.getOwnPropertyNames(Object.getPrototypeOf(rt ?? {})).slice(0, 25) });
			}
		} catch (error) {
			logError("diag.rt_prepare_wrap_failed", { detail: errorMessage(error) });
		}
		if (pendingImport.length > 0) {
			const detected = pendingImport;
			pendingImport = [];
			try {
				await runInteractiveImport(store, ctx, detected);
			} catch (error) {
				console.warn("pi-multi-account: interactive import failed:", errorMessage(error));
			}
		}
		try {
			await aliases.sync(ctx);
		} catch (error) {
			console.error(`pi-multi-account: account providers were not loaded: ${errorMessage(error)}`);
			ctx.ui.notify(`Account providers were not loaded: ${errorMessage(error)}`, "warning");
		}
		// Follow the store from here on: a /accounts login in another session, or a sweep
		// rotation, must reach /model without a /reload.
		aliases.watchStore(ctx);
		try {
			await poolSync.sync(ctx);
		} catch (error) {
			console.error(`pi-multi-account: aggregate pools were not loaded: ${errorMessage(error)}`);
			ctx.ui.notify(`Aggregate pools were not loaded: ${errorMessage(error)}`, "warning");
		}
		await pinned.restore(ctx);
		await pinned.follow(ctx);
	}

	// Every turn re-reads the store, so this is where a session finds out that
	// something outside it changed which account it is about to talk to.
	pi.on("before_agent_start", async (_event, ctx) => {
		try {
			storeObserver("anthropic").observe(await store.readProviderAsync("anthropic"), "turn.start");
		} catch (error) {
			logError("turn.store_read_failed", { detail: errorMessage(error) });
		}
		// Forensics: what pi itself sees for this turn's provider, in this
		// session's runtime, right before it resolves auth and calls stream.
		try {
			const providerId = ctx.model?.provider;
			if (providerId) {
				const reg = ctx.modelRegistry;
				const provider = reg.getProvider(providerId);
				const native = reg.getRegisteredNativeProvider(providerId);
				const config = reg.getRegisteredProviderConfig(providerId);
				let authResult: unknown;
				let authError: string | undefined;
				try {
					const a = await reg.getProviderAuth(providerId);
					authResult = a ? { type: (a as { type?: string }).type, source: (a as { source?: string }).source, hasKey: Boolean((a as { auth?: { apiKey?: string } }).auth?.apiKey) } : null;
				} catch (error) {
					authError = errorMessage(error);
				}
				logInfo("diag.turn_provider_view", {
					provider: providerId,
					model: ctx.model?.id,
					modelFound: reg.find(providerId, ctx.model?.id ?? "") !== undefined,
					hasConfiguredAuth: ctx.model ? reg.hasConfiguredAuth(ctx.model) : null,
					authStatus: reg.getProviderAuthStatus(providerId),
					providerName: provider?.name,
					providerAuthKeys: provider ? Object.keys((provider as { auth?: object }).auth ?? {}) : null,
					providerHasStream: typeof (provider as { stream?: unknown })?.stream === "function",
					providerHasStreamSimple: typeof (provider as { streamSimple?: unknown })?.streamSimple === "function",
					nativeRegistered: native !== undefined,
					nativeName: native?.name,
					configRegistered: config !== undefined,
					configKeys: config ? Object.keys(config) : null,
					authResult,
					authError,
				});
			}
		} catch (error) {
			logError("diag.turn_provider_view_failed", { detail: errorMessage(error) });
		}
		await updateBillingStatus(store, ctx);
		reportForeignStoreChanges(ctx);
		return undefined;
	});

	// Selecting `anthropic-<account>/<model>` stays selected: the alias resolves
	// its own account credential per request, so the session keeps talking to the
	// account the user picked and /model plus the footer keep showing which one.
	// The stored active account is still pointed at it so the canonical
	// `anthropic` provider and /accounts agree with the last explicit choice.
	pi.on("model_select", async (event, ctx) => {
		logInfo("model.selected", {
			model: `${event.model.provider}/${event.model.id}`,
			previous: event.previousModel ? `${event.previousModel.provider}/${event.previousModel.id}` : undefined,
			source: event.source,
		});
		if (event.source !== "restore") pinned.chosen(ctx);
		await pinned.follow(ctx);
		await updateBillingStatus(store, ctx);
		await showStaleFailure(pi, store, ctx);
		reportForeignStoreChanges(ctx);
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		// A session torn down mid-run must not leave the sweep permanently
		// convinced that a run is still in flight.
		releaseRun(ctx);
		withdrawRetry(sessionKeyOf(ctx));
		askedWith.delete(ctx.sessionManager.getSessionId());
		sessionClosed(ctx.sessionManager.getSessionId());
		refreshLoop.stop();
		pinned.stop(ctx);
		await aliases.stop(ctx);
	});
}
