import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Provider } from "@earendil-works/pi-ai";
import { readFileSync, watch, statSync, type FSWatcher } from "node:fs";
import type { AccountStore } from "@narumitw/pi-accounts/src/accounts.ts";
import { PmaEngine } from "./core/engine.ts";
import { chainProvider } from "./core/chains.ts";
import { readRoutes, RouteRouter, saveRoute, parseTarget } from "./core/routes.ts";
import { createCallerKey } from "./gateway/access.ts";
import { startGateway, type GatewayHandle } from "./gateway/server.ts";
import { logError } from "./debug-log.ts";

/** Files whose change needs a re-sync: accounts, routes, and the provider definitions. */
const WATCHED_FILES: ReadonlySet<string> = new Set([
	"pi-accounts.json",
	"pi-multi-account-routes.json",
	"pi-multi-account-providers.json",
	"pi-multi-account-chains.json",
]);

// Pi-web can retain registered provider objects across sessions. Their shared core must outlive
// any one session; only watchers/listeners below belong to the extension instance.
const engines = new Map<string, PmaEngine>();
export function sharedEngine(store?: AccountStore): PmaEngine {
	const dir = getAgentDir();
	let engine = engines.get(dir);
	if (!engine) {
		engine = new PmaEngine(dir, { store });
		engines.set(dir, engine);
	}
	return engine;
}
export function registerPiProviders(
	pi: ExtensionAPI,
	engine: PmaEngine,
	options: { families?: string[]; skipNativeAnthropic?: () => boolean; commands?: boolean; networkOnBootstrap?: boolean } = {},
) {
	const router = new RouteRouter(engine);
	let registered = new Set<string>();
	let watcher: FSWatcher | undefined;
	let timer: ReturnType<typeof setInterval> | undefined;
	let gateway: GatewayHandle | undefined;
	let starting: Promise<GatewayHandle> | undefined;
	let lifecycle = 0;
	let debounce: ReturnType<typeof setTimeout> | undefined;
	let syncing: Promise<void> | undefined;
	let stopped = false;
	let lastRefresh = Date.now();
	let snapshot = "";
	/**
	 * The live sessions, by session id, each with the context of its own model registry.
	 *
	 * A daemon runs every session in one process and the host mints a **fresh context object for
	 * every event**, so a count keyed by the object never matched its own stop. Keyed by the session
	 * id it does, one session ending no longer switches the follower off for the others, and a
	 * publish reaches the registry of every session still open instead of whichever was last seen.
	 */
	const sessions = new Map<string, ExtensionContext>();
	/**
	 * A store change re-runs this for every live session: a switch, rename or removal made in another
	 * session must reach this one's footer without a turn and without `/reload` (#16).
	 */
	let onStoreChange: ((contexts: readonly ExtensionContext[]) => void) | undefined;
	let fanoutTimer: ReturnType<typeof setTimeout> | undefined;

	/** A stable key for a context: the session id, or the object itself where a host gives none. */
	const fallbackIds = new WeakMap<object, string>();
	let fallbackSeq = 0;
	function sessionIdOf(ctx: ExtensionContext | undefined): string {
		const id = ctx?.sessionManager?.getSessionId?.();
		if (typeof id === "string" && id !== "") return id;
		if (ctx === undefined) return "process";
		let made = fallbackIds.get(ctx);
		if (made === undefined) {
			made = `ctx-${String(++fallbackSeq)}`;
			fallbackIds.set(ctx, made);
		}
		return made;
	}

	/** What a publish must target: every live session. */
	function liveContexts(): ExtensionContext[] {
		return [...sessions.values()];
	}
	const fileSnapshot = () =>
		["pi-accounts.json", "pi-multi-account-routes.json", "pi-multi-account-providers.json", "pi-multi-account-chains.json"]
			.map((name) => {
				try {
					const s = statSync(`${engine.agentDir}/${name}`);
					return `${s.ino}:${s.mtimeMs}:${s.size}`;
				} catch {
					return "missing";
				}
			})
			.join("|");
	function enabled(id: string): boolean {
		const family = engine.canonicalProvider(id);
		return (
			process.env.PI_MULTI_ACCOUNT_ALIASES !== "0" &&
			(!options.families || options.families.includes(family)) &&
			!(family === "xai" && process.env.PI_MULTI_ACCOUNT_XAI_ALIASES === "0") &&
			!(id === "anthropic" && options.skipNativeAnthropic?.())
		);
	}
	/**
	 * Register on the session's own registry when there is one.
	 *
	 * Each PI WEB session owns a model runtime, while `pi.registerProvider` lands on whichever
	 * context is active: in a daemon that serves many sessions the alias then existed only for the
	 * one that happened to be active when it was registered — a new account stayed invisible in the
	 * session you were looking at, and only a restart (which made that session the first) fixed it.
	 */
	function registerOn(ctx: ExtensionContext | undefined, provider: Provider): void {
		// A host older than the per-session registry only has the API.
		(ctx?.modelRegistry as { registerProvider?: (provider: Provider) => void } | undefined)?.registerProvider?.(provider);
		pi.registerProvider(provider);
	}

	function unregisterOn(ctx: ExtensionContext | undefined, id: string): void {
		(ctx?.modelRegistry as { unregisterProvider?: (id: string) => void } | undefined)?.unregisterProvider?.(id);
		pi.unregisterProvider(id);
	}

	function publish(one?: ExtensionContext): void {
		// With no session open (bootstrap) the process-wide API is all there is to publish to.
		const targets: (ExtensionContext | undefined)[] = one === undefined ? (sessions.size === 0 ? [undefined] : liveContexts()) : [one];
		const wanted = new Set<string>();
		/** Register once per live session: the process-wide API alone cannot reach their registries. */
		const add = (provider: Provider): void => {
			for (const target of targets) registerOn(target, provider);
		};
		const drop = (id: string): void => {
			for (const target of targets) unregisterOn(target, id);
		};
		if (!options.families)
			for (const provider of engine.dynamicProviders) {
				if (provider.id === "anthropic" && options.skipNativeAnthropic?.()) continue;
				wanted.add(provider.id);
				add(provider);
			}
		for (const provider of engine.accountProviders)
			if (enabled(provider.id)) {
				wanted.add(provider.id);
				add(provider);
			}
		// User-defined providers are Pi providers of their own: `relay/model` becomes selectable. They
		// come from the engine cached, so a publish never re-registers a new object for the same id.
		for (const chain of engine.chains?.values() ?? []) {
			if (!enabled(chain.name)) continue;
			wanted.add(chain.name);
			add(chainProvider(engine, chain));
		}
		for (const provider of engine.definedProviders) {
			if (!enabled(provider.id)) continue;
			wanted.add(provider.id);
			add(provider);
		}
		for (const id of registered) if (!wanted.has(id) && !(id === "anthropic" && options.skipNativeAnthropic?.())) drop(id);
		for (const ctx of targets)
			if (ctx)
				for (const id of ctx.modelRegistry.getRegisteredProviderIds()) {
				const family = ["anthropic", "codex", "xai", "copilot"].find((prefix) => id.startsWith(`${prefix}-`));
				if (
					family &&
					(!options.families ||
						options.families.includes(family === "codex" ? "openai-codex" : family === "copilot" ? "github-copilot" : family)) &&
					!wanted.has(id)
				)
					drop(id);
			}
		registered = wanted;
		// Say so when a registration did not stick: otherwise the alias is silently absent from
		// /model and nothing but a process restart brings it back.
		for (const ctx of targets) {
			if (ctx === undefined) continue;
			const live = new Set(ctx.modelRegistry.getRegisteredProviderIds());
			for (const id of wanted) if (!live.has(id)) logError("provider.register_missing", { provider: id });
		}
		if (options.commands !== false) {
			const routes = readRoutes(engine.agentDir).routes;
			pi.registerProvider(router.provider(routes));
		}
	}
	async function sync(ctx?: ExtensionContext, refresh = false): Promise<void> {
		if (ctx) sessions.set(sessionIdOf(ctx), ctx);
		if (syncing) return syncing;
		return (syncing = (async () => {
			await engine.syncAccounts();
			for (const live of liveContexts())
				for (const id of live.modelRegistry.getRegisteredProviderIds()) {
					// Ours: the router, chains, the account providers, the definitions. Only the rest are imported.
					if (id === "pma" || id === "anthropic" || engine.chains?.has(id) || engine.accountProviders.some((p) => p.id === id)) continue;
					if (engine.definedProviders.some((p) => p.id === id)) continue;
					if (engine.chains?.has(id)) continue;
					const provider = live.modelRegistry.getProvider?.(id);
					if (provider) engine.importProvider(provider);
				}
			// A definition written while this runs is live before the next publish, and before the refresh.
			try {
				engine.reloadDefinitions();
			} catch (error) {
				logError("provider_defs.invalid", { detail: error instanceof Error ? error.message : String(error) });
			}
			if (refresh) {
				await engine.refresh();
				lastRefresh = Date.now();
			}
			if (!stopped) publish();
		})().finally(() => {
			syncing = undefined;
		}));
	}
	/**
	 * The account ids the store holds right now, read synchronously and cheaply.
	 *
	 * The file watcher alone is not enough to keep registrations true: a login can land in the
	 * window between a session's own sync and its watcher starting, and on a host whose events are
	 * unreliable (or coalesced into a bootstrap that already read the old file) the alias would then
	 * stay missing until the process restarts. Comparing this list every second costs one small
	 * read and catches exactly that: a new or removed account, whatever wrote it.
	 */
	function accountIds(): string {
		try {
			const data = JSON.parse(readFileSync(`${engine.agentDir}/pi-accounts.json`, "utf8")) as {
				providers?: Record<string, { accounts?: Record<string, unknown> }>;
			};
			const ids: string[] = [];
			// Providers are registered per kind by the engine itself; the id set is what counts here,
			// so every stored account is listed whatever its credential type.
			for (const [canonical, state] of Object.entries(data.providers ?? {}))
				for (const name of Object.keys(state.accounts ?? {})) ids.push(`${canonical}/${name}`);
			return ids.sort().join(",");
		} catch {
			return ""; // no store yet, or mid-write: the next tick reads it again
		}
	}

	/** `watch: false` leaves the poll alone in place, which is what a host without fs events has. */
	function watchStore(ctx: ExtensionContext, watchOptions: { watch?: boolean } = {}): void {
		stopped = false;
		sessions.set(sessionIdOf(ctx), ctx);
		if (timer) return;
		// `watch: false` is the poll-only host, not a failing watcher.
		if (watchOptions.watch !== false) {
			try {
				watcher = watch(engine.agentDir, (_event, file) => {
					if (!file || !WATCHED_FILES.has(String(file))) return;
					if (debounce) clearTimeout(debounce);
					// The footer follows the store, coalesced: a login writes several events in a row and each
					// fan-out costs a store read per session.
					if (!stopped) {
						if (fanoutTimer) clearTimeout(fanoutTimer);
						fanoutTimer = setTimeout(() => { if (!stopped) onStoreChange?.([...sessions.values()]); }, 50);
						fanoutTimer.unref?.();
					}
					debounce = setTimeout(() => {
						if (!stopped)
							void sync(undefined, true).catch(() => logError("catalog.sync_failed", { detail: "Retained previous model registrations" }));
					}, 200);
				});
			} catch (error) {
				logError("watch.unavailable", { detail: error instanceof Error ? error.message : String(error) });
			}
		}
		snapshot = fileSnapshot();
		// Unset on purpose: the first tick must always reconcile, since a login can land between the
		// sync before this watcher and its first tick.
		let accountSnapshot: string | undefined;
		timer = setInterval(() => {
			if (stopped) return;
			// A changed account set is the one thing that must go live at once, without a restart.
			const accounts = accountIds();
			if (accounts !== accountSnapshot) {
				accountSnapshot = accounts;
				snapshot = fileSnapshot(); // the sync below already rereads the store; otherwise the next tick sees this login as an unsnapshotted stat change
				void sync(undefined, true).catch(() => logError("catalog.sync_failed", { detail: "Retained previous model registrations" }));
					onStoreChange?.([...sessions.values()]);
				return;
			}
			const next = fileSnapshot();
			if (next === snapshot && Date.now() - lastRefresh < 15 * 60_000) return;
			snapshot = next;
			void sync(undefined, true).catch(() => logError("catalog.sync_failed", { detail: "Retained previous model registrations" }));
		}, 1000);
		timer.unref?.();
	}
	async function closeGateway(): Promise<void> {
		lifecycle++;
		const pending = starting;
		const owned = gateway;
		gateway = undefined;
		await owned?.close();
		if (pending) await (await pending.catch(() => undefined))?.close();
	}
	async function stop(ctx: ExtensionContext): Promise<void> {
		// Only a session that registered gives its slot back; one that never reached watchStore (a
		// start that threw earlier) still tears the instance down for good.
		sessions.delete(sessionIdOf(ctx));
		if (sessions.size > 0) return;
		stopped = true;
		watcher?.close();
		watcher = undefined;
		if (timer) clearInterval(timer);
		timer = undefined;
		if (debounce) clearTimeout(debounce);
		debounce = undefined;
		await closeGateway();
	}
	if (options.commands !== false) {
		for (const name of ["anthropic-account-providers", "codex-account-providers"])
			pi.registerCommand(name, {
				description: "Refresh named-account providers (compatibility alias)",
				handler: async (_args, ctx) => {
					await engine.syncAccounts();
					const result = await engine.refresh({ force: true });
					await sync(ctx);
					ctx.ui.notify(
						result.errors.length ? result.errors.join("\n") : "Account providers refreshed.",
						result.errors.length ? "warning" : "info",
					);
				},
			});
		pi.registerCommand("pma-models", {
			description: "Refresh the live subscription model catalogs",
			handler: async (_args, ctx) => {
				await engine.syncAccounts();
				const result = await engine.refresh({ force: true });
				await sync(ctx);
				ctx.ui.notify(
					result.errors.length ? result.errors.join("\n") : "Model catalogs refreshed.",
					result.errors.length ? "warning" : "info",
				);
			},
		});
		pi.registerCommand("routes", {
			description: "List routes, or /routes add <id> <provider[@account]/model>...",
			handler: async (args, ctx) => {
				const [action, id, ...targets] = args.trim().split(/\s+/);
				if (action === "add") {
					const parsed = targets.map(parseTarget);
					await saveRoute(engine.agentDir, { id, mode: "order", targets: parsed, translate: true });
					await sync(ctx);
				}
				const routes = readRoutes(engine.agentDir).routes;
				ctx.ui.notify(
					routes.length
						? routes
								.map(
									(r) =>
										`${r.id} (${r.mode}): ${r.targets.map((t) => `${t.provider}${t.account ? `@${t.account}` : ""}/${t.model}`).join(" → ")}`,
								)
								.join("\n")
						: "No routes. Add one with /routes add daily codex/gpt-6.2-sol xai/grok-4.7",
					"info",
				);
			},
		});
		pi.registerCommand("gateway", {
			description: "Optional HTTP listener: /gateway start [port], stop, status, key <name> [routes...]",
			handler: async (args, ctx) => {
				const [action = "status", value, ...scopes] = args.trim().split(/\s+/);
				if (action === "start") {
					if (stopped) throw new Error("This Pi session has ended");
					if (!gateway) {
						const generation = lifecycle;
						starting ??= (async () => {
							await sync(ctx);
							if (stopped || generation !== lifecycle) throw new Error("Gateway startup cancelled by session shutdown or stop");
							const handle = await startGateway(engine, { port: value === undefined ? undefined : Number(value) }, router);
							if (stopped || generation !== lifecycle) {
								await handle.close();
								throw new Error("Gateway startup cancelled by session shutdown or stop");
							}
							gateway = handle;
							return handle;
						})().finally(() => {
							starting = undefined;
						});
						await starting;
					}
				} else if (action === "stop") {
					await closeGateway();
				} else if (action === "key") {
					if (!ctx.hasUI) throw new Error("Create keys with the standalone CLI when no private UI is available");
					const created = await createCallerKey(engine.agentDir, value ?? "client", { routes: scopes.length ? scopes : ["*"] });
					await ctx.ui.editor("Copy this gateway key now (not saved in chat)", created.secret);
					ctx.ui.notify(`Created key ${created.key.id}; only its hash is stored.`, "info");
					return;
				} else if (action !== "status" && action !== "")
					throw new Error("Use /gateway start [port], stop, status, or key <name> [routes...]");
				ctx.ui.notify(
					gateway
						? `Gateway: ${gateway.url} (this Pi session owns it)`
						: "This session has no HTTP listener. Pure extension operation is unchanged; standalone serve may run separately.",
					"info",
				);
			},
		});
	}
	return {
		engine,
		router,
		bootstrap: async () => {
			await engine.initialize({ network: options.networkOnBootstrap !== false && process.env.PI_OFFLINE !== "1" });
			publish();
		},
		sync: (ctx: ExtensionContext) => sync(ctx),
		watchStore,
		/** Install the store-change fan-out (one per runtime; the newest wins). */
		onStoreChange: (listener: ((contexts: readonly ExtensionContext[]) => void) | undefined) => { onStoreChange = listener; },
		stop,
	};
}
