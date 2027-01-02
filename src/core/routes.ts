import { join } from "node:path";
import {
	createAssistantMessageEventStream,
	type Api,
	type AssistantMessage,
	type AssistantMessageEvent,
	type Context,
	type Model,
	type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { accountProviderId, activeProviderId } from "./account-ids.ts";
import type { PmaEngine, ResolvedTarget, Target } from "./engine.ts";
import { PROVIDER_APIS, type ProviderApi } from "./provider-defs.ts";
import { SPENT_WORDS, spentAccount } from "./spent.ts";
import { positive, readJson, record, updateJson } from "./storage.ts";

export interface Route {
	id: string;
	mode: "order" | "rotate" | "weighted" | "usage";
	targets: Target[];
	/**
	 * false: a target must speak the caller's wire protocol. true (default): translate, and refuse what cannot be
	 * carried over exactly. "lossy": translate and drop what the other protocol has no place for (a provider's
	 * signature on its own thinking, vendor-only request fields), so a failover target can take over a conversation
	 * another vendor started. The reply is still complete; only the dropped inputs are lost.
	 */
	translate?: boolean | "lossy";
	/** Attempts on the same target after a 429 before the route moves on (0-5, default 0). */
	retry429?: number;
	/** Other model names this route answers to, e.g. a catalog name a client can only send (Letta: claude-opus-5-5). */
	aliases?: string[];
	/** Thinking level for every request on this route, whatever the caller asked: the operator tunes it here. */
	reasoning?: (typeof REASONING_LEVELS)[number];
}
export const REASONING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
/** The route a request names, by id or alias. */
export const findRoute = (routes: Route[], name: string): Route | undefined =>
	routes.find((r) => r.id === name) ?? routes.find((r) => r.aliases?.includes(name));
/** Base of the 429 backoff; an env override keeps the tests from sleeping for seconds. */
const RETRY_BASE_MS = (): number => {
	const v = Number(process.env.PI_MULTI_ACCOUNT_RETRY_BASE_MS);
	return Number.isFinite(v) && v >= 0 ? v : 1000;
};
/** Wait before retry number `attempt` (1-based) of a rate-limited target: the vendor's Retry-After, capped, or 1s/2s/4s… */
export const retry429Delay = (attempt: number, retryAfterSeconds?: number): number =>
	Math.min(15_000, retryAfterSeconds && retryAfterSeconds > 0 ? retryAfterSeconds * 1000 : RETRY_BASE_MS() * 2 ** (attempt - 1));
export const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
	new Promise((resolve, reject) => {
		if (signal?.aborted) return reject(signal.reason);
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", abort);
			resolve();
		}, ms);
		const abort = () => {
			clearTimeout(timer);
			reject(signal?.reason);
		};
		signal?.addEventListener("abort", abort, { once: true });
	});
export interface RoutesFile {
	version: 1;
	routes: Route[];
}
export const routesPath = (dir: string): string => join(dir, "pi-multi-account-routes.json");
export function parseTarget(reference: string): Target {
	const slash = reference.indexOf("/");
	if (slash < 1) throw new Error("Use provider[@account]/model for each target");
	const [provider, account, ...extra] = reference.slice(0, slash).split("@");
	if (extra.length) throw new Error("Use only one account qualifier per target");
	// `provider/model:api` pins the shape this target is served on, and only a known api counts:
	// a model id may carry colons of its own (`vendor/model:1m`), so the api is read from the tail.
	const referenceModel = reference.slice(slash + 1);
	const colon = referenceModel.lastIndexOf(":");
	const tail = colon < 0 ? "" : referenceModel.slice(colon + 1);
	// A tail shaped like a shape (`openai-completions`, `anthropic-messages`) but unknown is a typo,
	// not part of the id: silently absorbing it only surfaces later as "unknown model".
	if (/^(anthropic|openai)-[a-z-]+$/.test(tail) && !(PROVIDER_APIS as readonly string[]).includes(tail))
		throw new Error(`Unknown api "${tail}"; use one of ${PROVIDER_APIS.join(", ")}`);
	const pinned = (PROVIDER_APIS as readonly string[]).includes(tail) ? (tail as ProviderApi) : undefined;
	const model = pinned === undefined ? referenceModel : referenceModel.slice(0, colon);
	const target = { provider, ...(account === undefined ? {} : { account }), model, ...(pinned === undefined ? {} : { api: pinned }) };
	validateRoutes({ version: 1, routes: [{ id: "validate-target", mode: "order", targets: [target] }] });
	return target;
}
export function validateRoutes(value: unknown): RoutesFile {
	if (!record(value) || value.version !== 1 || !Array.isArray(value.routes))
		throw new Error("Invalid routes file: expected version 1 and routes[]");
	const names = new Set<string>();
	for (const r of value.routes) {
		if (
			!record(r) ||
			typeof r.id !== "string" ||
			!/^[a-zA-Z0-9._-]{1,64}$/.test(r.id) ||
			names.has(r.id) ||
			!["order", "rotate", "weighted", "usage"].includes(String(r.mode)) ||
			!Array.isArray(r.targets) ||
			!r.targets.length ||
			r.targets.length > 100 ||
			(r.translate !== undefined && typeof r.translate !== "boolean" && r.translate !== "lossy") ||
			(r.retry429 !== undefined && (!Number.isSafeInteger(r.retry429) || (r.retry429 as number) < 0 || (r.retry429 as number) > 5)) ||
			(r.reasoning !== undefined && !(REASONING_LEVELS as readonly unknown[]).includes(r.reasoning)) ||
			(r.aliases !== undefined &&
				(!Array.isArray(r.aliases) ||
					r.aliases.length > 20 ||
					new Set(r.aliases).size !== r.aliases.length ||
					r.aliases.some((a) => typeof a !== "string" || !/^[a-zA-Z0-9._-]{1,64}$/.test(a) || a === r.id || names.has(a))))
		)
			throw new Error("Invalid or duplicate route");
		names.add(r.id);
		for (const a of (r.aliases as string[] | undefined) ?? []) names.add(a);
		for (const t of r.targets)
			if (
				!record(t) ||
				typeof t.provider !== "string" ||
				!/^[a-zA-Z0-9._-]{1,100}$/.test(t.provider) ||
				typeof t.model !== "string" ||
				!t.model ||
				t.model.length > 200 ||
				/[\s\x00-\x1f]/.test(t.model) ||
				(t.account !== undefined && (typeof t.account !== "string" || !/^(\*|[a-zA-Z0-9._-]{1,64})$/.test(t.account))) ||
				(t.weight !== undefined && (!positive(t.weight) || t.weight > 1000)) ||
				(t.api !== undefined && !PROVIDER_APIS.includes(t.api as ProviderApi))
			)
				throw new Error(`Invalid target in route ${r.id}`);
	}
	return value as unknown as RoutesFile;
}
export function readRoutes(dir: string): RoutesFile {
	return validateRoutes(readJson(routesPath(dir), { version: 1, routes: [] }));
}
export async function saveRoute(dir: string, route: Route): Promise<void> {
	validateRoutes({ version: 1, routes: [route] });
	await updateJson<RoutesFile, void>(routesPath(dir), { version: 1, routes: [] }, async (raw) => {
		const file = validateRoutes(raw);
		const index = file.routes.findIndex((r) => r.id === route.id);
		if (index < 0) file.routes.push(route);
		else file.routes[index] = route;
		return { value: file, result: undefined };
	});
}
/** Every target that names an account by its old name, as `provider` and `account` or as the account's alias. */
export async function renameRouteAccount(dir: string, provider: string, from: string, to: string): Promise<void> {
	const ids = [provider, activeProviderId(provider)];
	const renamed = (t: Target): Target =>
		t.account === from && ids.includes(t.provider) ? { ...t, account: to }
			: t.provider === accountProviderId(provider, from) ? { ...t, provider: accountProviderId(provider, to) }
				: t;
	if (!readRoutes(dir).routes.some((r) => r.targets.some((t) => renamed(t) !== t))) return;
	await updateJson<RoutesFile, void>(routesPath(dir), { version: 1, routes: [] }, async (raw) => ({
		value: { version: 1, routes: validateRoutes(raw).routes.map((r) => ({ ...r, targets: r.targets.map(renamed) })) },
		result: undefined,
	}));
}
const describeTarget = (t: Target): string => (t.account === undefined ? t.provider : accountProviderId(t.provider, t.account));
/** Identity of one target: two entries differing only in shape are two entries, not one. */
export const targetId = (t: Target): string => `${t.provider}/${t.account ?? ""}/${t.model}${t.api === undefined ? "" : `:${t.api}`}`;
/** A failure that may pass by itself, which makes the same target worth another look later. */
export const passing = (status?: number): boolean =>
	status === undefined || status === 200 || [401, 403, 404, 408, 429].includes(status) || status >= 500;
/** A failure another target may not have: one that may pass, or an account that cannot pay. */
export const retryable = (status?: number, message = ""): boolean => passing(status) || status === 402 || spentAccount(message) !== undefined;
export function errorMessage(model: Model<Api>, message: string, aborted = false): AssistantMessage {
	return {
		role: "assistant",
		api: model.api,
		provider: model.provider,
		model: model.id,
		content: [],
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: aborted ? "aborted" : "error",
		errorMessage: message,
		timestamp: Date.now(),
	};
}

/** The same scheduler is used by Pi's route providers and by the HTTP transport. */
export class RouteRouter {
	private cursors = new Map<string, number>();
	private used = new Map<string, number>();
	private sticky = new Map<string, { order: string; target?: string; at: number }>();
	constructor(
		readonly engine: PmaEngine,
		/**
		 * Told when a spent account made a route move on, which another account pays for from here (#16), and of
		 * the session whose request it was. A request may have none, such as PI WEB asking for a title.
		 */
		private readonly onSpent?: (message: string, session: string | undefined) => void,
	) {}
	async candidates(route: Route, session?: string): Promise<Target[]> {
		const targets: Target[] = [];
		for (const target of route.targets) {
			if (target.account !== "*") targets.push(target);
			else {
				const state = await this.engine.store.readProviderAsync(target.provider as never);
				const names = Object.keys(state.accounts).filter((n) => state.accounts[n]?.type === "oauth" || state.accounts[n]?.type === "api_key");
				if (state.active && names.includes(state.active)) (names.splice(names.indexOf(state.active), 1), names.unshift(state.active));
				for (const account of names) targets.push({ ...target, account });
			}
		}
		if (!targets.length) throw new Error(`Route ${route.id} has no usable accounts`);
		let start = 0;
		const cursor = this.cursors.get(route.id) ?? 0;
		if (route.mode === "weighted") {
			const total = targets.reduce((s, t) => s + (t.weight ?? 1), 0);
			let n = cursor % total;
			for (let i = 0; i < targets.length; i++) {
				n -= targets[i].weight ?? 1;
				if (n < 0) {
					start = i;
					break;
				}
			}
		} else if (route.mode === "rotate") start = cursor % targets.length;
		else if (route.mode === "usage")
			start = targets.reduce(
				(best, t, i) => ((this.used.get(targetId(t)) ?? 0) < (this.used.get(targetId(targets[best])) ?? 0) ? i : best),
				0,
			);
		const key = `${route.id}\0${session}`;
		const order = targets.map(targetId).join("\0");
		const sticky = session ? this.sticky.get(key) : undefined;
		// Only among the targets it was chosen from: whoever changes their order means it from the next request on.
		if (sticky?.order === order) {
			const index = Date.now() - sticky.at < 3_600_000 ? targets.findIndex((t) => targetId(t) === sticky.target) : -1;
			if (index >= 0) start = index;
		} else if (session) this.remember(key, { order, at: 0 });
		this.cursors.set(route.id, (cursor + 1) % 1_000_000);
		return [...targets.slice(start), ...targets.slice(0, start)].filter(
			(t, i, all) => all.findIndex((a) => targetId(a) === targetId(t)) === i,
		);
	}
	succeeded(route: Route, target: Target, session: string | undefined, tokens = 1): void {
		this.used.set(targetId(target), (this.used.get(targetId(target)) ?? 0) + Math.max(1, tokens));
		if (session) {
			const key = `${route.id}\0${session}`;
			this.remember(key, { order: this.sticky.get(key)?.order ?? "", target: targetId(target), at: Date.now() });
		}
	}
	private remember(key: string, affinity: { order: string; target?: string; at: number }): void {
		this.sticky.delete(key);
		this.sticky.set(key, affinity);
		while (this.sticky.size > 10_000) this.sticky.delete(this.sticky.keys().next().value!);
	}
	stream(route: Route | undefined, context: Context, options: SimpleStreamOptions = {}) {
		const routeName = route?.id ?? "removed-route";
		const output = createAssistantMessageEventStream();
		let last: AssistantMessage | undefined;
		void (async () => {
			try {
				if (!route) throw new Error("The route was removed");
				this.engine.catchUp();
				const candidates = await this.candidates(route, options.sessionId);
				for (const [index, target] of candidates.entries()) {
					options.signal?.throwIfAborted();
					let resolved: ResolvedTarget;
					try {
						resolved = this.engine.resolve(target);
					} catch {
						continue;
					}
					for (let attempt = 0; ; attempt++) {
					let status: number | undefined;
					let committed = false;
					const held: AssistantMessageEvent[] = [];
					try {
						const stream = this.engine.stream(resolved, structuredClone(context), {
							...options,
							// Pi hands over the key it resolved for the route's own provider, a placeholder. An explicit key
							// wins over the account's, so passing it on sent "local-route" to the vendor.
							apiKey: undefined,
							maxRetries: 0,
							onResponse: async (r, m) => {
								status = r.status;
								await options.onResponse?.(r, m);
							},
						});
						for await (const event of stream) {
							if (event.type === "error") {
								last = event.error;
								if (committed || !retryable(status, event.error.errorMessage) || options.signal?.aborted) {
									output.push(event);
									output.end();
									return;
								}
								break;
							}
							if (event.type === "done") {
								if (!committed) for (const prior of held) output.push(prior);
								output.push(event);
								this.succeeded(route, target, options.sessionId, event.message.usage.totalTokens);
								output.end();
								return;
							}
							if (!committed) {
								held.push(event);
								if (event.type !== "start") {
									committed = true;
									for (const prior of held) output.push(prior);
									held.length = 0;
								}
							} else output.push(event);
						}
					} catch {
						last = errorMessage(resolved.model, "Provider request failed", options.signal?.aborted);
						if (committed || !retryable(status) || options.signal?.aborted) {
							output.push({ type: "error", reason: last.stopReason === "aborted" ? "aborted" : "error", error: last });
							output.end();
							return;
						}
					}
					// a rate limit is often a burst: the same target gets its retries before the route gives it up
					if (status !== 429 || attempt >= (route.retry429 ?? 0)) break;
					await sleep(retry429Delay(attempt + 1), options.signal);
					}
					const spent = spentAccount(last?.errorMessage ?? "");
					const next = candidates[index + 1];
					if (spent !== undefined && next !== undefined)
						this.onSpent?.(`${describeTarget(target)} ${SPENT_WORDS[spent]}; trying ${describeTarget(next)} next.`, options.sessionId);
				}
				throw new Error(last?.errorMessage ?? `Route ${route.id} exhausted its targets`);
			} catch {
				const model = { id: routeName, provider: "pma", api: "pma-route" } as Model<Api>;
				const error = errorMessage(
					model,
					`Route ${routeName} could not complete a request; check account availability and the route targets${last?.errorMessage ? `\n\n${last.errorMessage}` : ""}`,
					options.signal?.aborted,
				);
				output.push({ type: "error", reason: options.signal?.aborted ? "aborted" : "error", error });
				output.end();
			}
		})();
		return output;
	}
	private known: readonly Route[] = [];
	/** The routes as their file has them now; an invalid file keeps the last good ones. Pi may hold the provider below for as long as it runs. */
	private routes(): readonly Route[] {
		this.engine.catchUp();
		try {
			this.known = readRoutes(this.engine.agentDir).routes;
		} catch {
			/* The last good list stands. */
		}
		return this.known;
	}
	provider(): import("@earendil-works/pi-ai").Provider {
		return {
			id: "pma",
			name: "Multi-account routes",
			auth: { apiKey: { name: "Local routes", resolve: async () => ({ auth: { apiKey: "local-route" } }) } },
			getModels: () =>
				this.routes().map((route) => {
					const models = route.targets.flatMap((t) => {
						const names =
							t.account === "*" ? Object.keys(this.engine.store.read().providers[t.provider as never]?.accounts ?? {}) : [t.account];
						return names.flatMap((account) => {
							try {
								return [this.engine.resolve({ ...t, account }).model];
							} catch {
								return [];
							}
						});
					});
					return {
						id: route.id,
						name: route.id,
						provider: "pma",
						api: "pma-route",
						baseUrl: "local:",
						reasoning: models.some((m) => m.reasoning),
						input: ["text", "image"],
						contextWindow: models.length ? Math.min(...models.map((m) => m.contextWindow)) : 128_000,
						maxTokens: models.length ? Math.min(...models.map((m) => m.maxTokens)) : 8192,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					};
				}),
			stream: (model, context, options) => this.stream(this.routes().find((r) => r.id === model.id), context, options as SimpleStreamOptions),
			streamSimple: (model, context, options) => this.stream(this.routes().find((r) => r.id === model.id), context, options),
		};
	}
}
