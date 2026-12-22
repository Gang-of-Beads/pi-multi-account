import { createHash } from "node:crypto";
import { join } from "node:path";
import {
	createModels,
	type Api,
	type Context,
	type Model,
	type ModelAuth,
	type Provider,
	type SimpleStreamOptions,
	type OAuthCredential,
} from "@earendil-works/pi-ai";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import type { AccountStore } from "@narumitw/pi-accounts/src/accounts.ts";
import { LocklessReadAccountStore } from "../account-store.ts";
import { patchedProviders } from "../adapters.ts";
import { attachShaping, applyUserAgentOverride } from "../billing.ts";
import { withExtraModels, type RegisteredModel } from "../models.ts";
import { withModelLimits } from "./model-limits.ts";
import {
	refreshAccountCredential,
	isCredentialSuspect,
	refreshBlockedUntil,
	REFRESH_SKEW_MS,
	markRunStarted,
	markRunFinished,
	markCredentialSuspect,
} from "../refresh.ts";
import { ModelCatalog, catalogKey, clientVersion, chatgptAccountId } from "./catalog.ts";
import { isApiKeyCredential, wireCredential } from "./credentials.ts";
import type { StoredCredential } from "@narumitw/pi-accounts/src/account-store.ts";
import { readCachedCatalogs, applyContextWindows } from "../codex-catalog.ts";
import { readChains, type ChainDefinition } from "../chains-store.ts";
import { definitionToProvider, readProviderDefs, type ProviderDefinition } from "./provider-defs.ts";
import { nativeCredentials, offline, readJson } from "./storage.ts";

/** Provider id of the active slot: `codex` for `openai-codex`, `anthropic` for `anthropic`. */
const ACTIVE: Record<string, string> = { anthropic: "anthropic", "openai-codex": "codex", xai: "xai", "github-copilot": "copilot" };
export const accountProviderId = (provider: string, account: string): string => `${ACTIVE[provider] ?? provider}-${account}`;
export interface Target {
	provider: string;
	model: string;
	account?: string;
	weight?: number;
	/** Serve this target on that protocol shape, whatever the provider speaks by default. */
	api?: Api;
}
export interface ResolvedTarget {
	model: Model<Api>;
	provider: string;
	account?: string;
}

/** No Pi session, agent loop, tools or ExtensionContext lives in the shared runtime. */
export class PmaEngine {
	readonly catalog: ModelCatalog;
	readonly store: AccountStore;
	readonly models;
	private aliases = new Map<string, { provider: string; account?: string }>();
	private owned = new Set<string>();
	private baseline: Map<string, Provider>;
	private nativeSnapshots = new Map<string, { identity: string; models: Model<Api>[] }>();
	/** Providers the user defined; handed to Pi by the adapter and served by the gateway as they are. */
	private definitions: readonly ProviderDefinition[] = [];
	/** Chain definitions by name, reloaded with the definitions file. */
	chains = new Map<string, ChainDefinition>();
	/** One provider object per definition, rebuilt only when its definition changes. */
	private readonly definitionProviders = new Map<string, { identity: string; provider: Provider }>();
	private nativeProviders = new Map<string, Provider>();
	constructor(
		readonly agentDir: string,
		options: { store?: AccountStore; fetch?: typeof fetch; providers?: Provider[] } = {},
	) {
		this.store = options.store ?? new LocklessReadAccountStore(join(agentDir, "pi-accounts.json"));
		this.catalog = new ModelCatalog(agentDir, options.fetch);
		this.models = createModels({ credentials: nativeCredentials(join(agentDir, "auth.json")) });
		this.baseline = new Map((options.providers ?? builtinProviders()).map((p) => [p.id, p]));
		// A malformed definitions file fails the engine here rather than silently routing elsewhere.
		this.definitions = readProviderDefs(agentDir).providers;
		for (const chain of this.readChains()) this.chains.set(chain.name, chain);
		for (const p of this.baseline.values()) {
			const wrapped: Provider = {
				...p,
				getModels: () => (this.nativeSnapshot(p.id) ?? [...p.getModels()]).map((m) => ({ ...withModelLimits(m, this.catalog.metadata(p.id)[m.id]), headers: this.headers(p.id, m.headers) })),
				getAllModels: () => [
					...wrapped.getModels(),
					...(p.getAllModels?.() ?? []).filter((m) => m.type !== undefined && m.type !== "chat"),
				],
				filterModels: (models, credential) =>
					this.nativeSnapshot(p.id) !== undefined ? models : (p.filterModels?.(models, credential) ?? models),
				stream: (model, context, options) => p.stream(model, context, this.options(p.id, options as SimpleStreamOptions) as never),
				streamSimple: (model, context, options) => p.streamSimple(model, context, this.options(p.id, options)),
			};
			this.nativeProviders.set(p.id, wrapped);
			this.models.setProvider(wrapped);
		}
		this.syncDefinitions();
	}

	/**
	 * Read the definitions file again, drop the providers it no longer describes and rebuild the ones
	 * it now describes differently. A malformed file throws, so a half-written edit never leaves half
	 * a provider list registered.
	 */
	/** A malformed chains file must not take the provider list down with it. */
	private readChains(): ChainDefinition[] {
		try {
			return readChains();
		} catch {
			return [];
		}
	}
	reloadDefinitions(): void {
		this.chains = new Map(this.readChains().map((chain) => [chain.name, chain]));
		const next = readProviderDefs(this.agentDir).providers;
		const ids = new Set(next.map((definition) => definition.id));
		for (const [id, cached] of this.definitionProviders) {
			if (ids.has(id)) continue;
			this.definitionProviders.delete(id);
			if (this.models.getProvider(id) === cached.provider) this.models.deleteProvider(id);
		}
		this.definitions = next;
		this.syncDefinitions();
	}

	/**
	 * Static providers: no discovery, no account store, nothing to wrap, one object each until its
	 * definition changes, so a publish never churns Pi's registration on its own. An account alias
	 * holding the id wins, so this runs after the account loop; the store refuses the alias-shaped
	 * ids already, and a later alias then overrides here.
	 */
	private syncDefinitions(): void {
		for (const definition of this.definitions) {
			if (this.owned.has(definition.id)) continue;
			// Parsed definitions keep a fixed key order, so the serialized form is a stable identity.
			const identity = JSON.stringify(definition);
			let cached = this.definitionProviders.get(definition.id);
			if (cached?.identity !== identity) {
				cached = { identity, provider: definitionToProvider(definition) };
				this.definitionProviders.set(definition.id, cached);
			}
			this.models.setProvider(cached.provider);
		}
	}

	/**
	 * Providers a definition owns, cached by content: a fresh object per publish would churn Pi's
	 * registration and lose any identity the host keeps.
	 */
	get definedProviders(): Provider[] {
		return [...this.definitionProviders.values()].map((cached) => cached.provider).filter((provider) => !this.owned.has(provider.id));
	}
	private nativeSnapshot(id: string): Model<Api>[] | undefined {
		if (!["anthropic", "openai-codex", "xai", "github-copilot"].includes(id)) return undefined;
		const stored = readJson<Record<string, { access?: string; key?: string }>>(join(this.agentDir, "auth.json"), {})[id];
		const env = (
			{ anthropic: "ANTHROPIC_API_KEY", xai: "XAI_API_KEY", "github-copilot": "COPILOT_GITHUB_TOKEN" } as Record<string, string>
		)[id];
		const token = stored?.access ?? stored?.key ?? (env ? process.env[env] : undefined);
		if (!token) return undefined;
		const identity = `native:${chatgptAccountId(token) ?? createHash("sha256").update(token).digest("hex")}`;
		const live = this.nativeSnapshots.get(id);
		if (live?.identity === identity) return live.models;
		return this.catalog.get(catalogKey(id, identity))?.models;
	}
	canonicalProvider(id: string): string {
		return this.aliases.get(id)?.provider ?? id;
	}
	importProvider(provider: Provider): void {
		if (provider.id !== "pma" && !this.owned.has(provider.id)) this.models.setProvider(provider);
	}
	get dynamicProviders(): Provider[] {
		return [...this.nativeProviders.values()].filter(
			(p) => ["anthropic", "openai-codex", "xai", "github-copilot"].includes(p.id) && !this.owned.has(p.id),
		);
	}
	get accountProviders(): Provider[] {
		return [...this.owned].map((id) => this.models.getProvider(id)!).filter(Boolean);
	}
	async initialize(options: { network?: boolean; timeoutMs?: number } = {}): Promise<void> {
		await this.syncAccounts();
		if (options.network !== false) {
			const configured =
				this.owned.size > 0 || (await Promise.all(this.dynamicProviders.map((p) => this.models.checkAuth(p.id)))).some(Boolean);
			if (configured) await this.refresh({ timeoutMs: options.timeoutMs ?? 3000, refreshTokens: false });
		}
	}
	async syncAccounts(): Promise<void> {
		const all = await this.store.readAsync();
		const wanted = new Set<string>();
		for (const [canonical, state] of Object.entries(all.providers)) {
			const base = this.baseline.get(canonical);
			if (!base?.auth.oauth) continue;
			for (const [name, credential] of Object.entries(state.accounts)) {
				if (credential.type !== "oauth" && !isApiKeyCredential(credential)) continue;
				const id = accountProviderId(canonical, name);
				wanted.add(id);
				this.install(id, canonical, name);
			}
			const active = state.active ? state.accounts[state.active] : undefined;
			if (state.active && active && (active.type === "oauth" || isApiKeyCredential(active))) {
				const id = ACTIVE[canonical] ?? canonical;
				wanted.add(id);
				this.install(id, canonical);
			}
		}
		for (const id of this.owned)
			if (!wanted.has(id)) {
				this.models.deleteProvider(id);
				this.aliases.delete(id);
				const native = this.nativeProviders.get(id);
				if (native) this.models.setProvider(native);
			}
		this.owned = wanted;
		this.syncDefinitions();
	}
	private install(id: string, canonical: string, pinned?: string): void {
		const base = this.baseline.get(canonical)!;
		this.aliases.set(id, { provider: canonical, account: pinned });
		const provider: Provider = {
			id,
			name: id,
			baseUrl: canonical === "xai" ? "https://cli-chat-proxy.grok.com/v1" : base.baseUrl,
			auth: {
				apiKey: {
					name: `${id} account token`,
					check: async ({ signal }) => {
						signal.throwIfAborted();
						const found = await this.account(canonical, pinned);
						return found ? { type: "api_key", source: `pi-accounts:${found.name}` } : undefined;
					},
					resolve: async ({ signal }) => {
						const found = await this.credential(canonical, pinned, signal);
						if (!found) return undefined;
						const auth = isApiKeyCredential(found.credential)
							? { apiKey: found.credential.key }
							: await base.auth.oauth!.toAuth(found.credential);
						return { auth, source: `pi-accounts:${found.name}` };
					},
				},
			},
			getModels: () =>
				this.accountModels(canonical, pinned).map((m) => ({
					...m,
					provider: id,
					...(canonical === "xai" ? { baseUrl: provider.baseUrl! } : {}),
					headers: this.headers(canonical, m.headers),
				})),
			refreshModels: async ({ signal, force, allowNetwork }) => {
				if (allowNetwork) await this.refreshAccount(canonical, pinned, signal, force);
			},
			stream: (model, context, options) =>
				base.stream({ ...model, provider: canonical }, context, this.options(canonical, options as SimpleStreamOptions) as never),
			streamSimple: (model, context, options) =>
				base.streamSimple({ ...model, provider: canonical }, context, this.options(canonical, options)),
		};
		this.models.setProvider(provider);
	}
	private headers(provider: string, previous?: Record<string, string>): Record<string, string> | undefined {
		if (provider === "openai-codex")
			return { ...previous, version: clientVersion(provider), "user-agent": `codex_cli_rs/${clientVersion(provider)}` };
		if (provider === "xai") return { ...previous, "x-grok-client-version": clientVersion(provider) };
		return previous;
	}
	private options(provider: string, options?: SimpleStreamOptions): SimpleStreamOptions {
		const result = { ...options };
		const priorResponse = result.onResponse;
		result.onResponse = async (response, model) => {
			if (response.status === 401 && result.apiKey) await this.rejected(provider, result.apiKey);
			await priorResponse?.(response, model);
		};
		if (provider !== "anthropic") return result;
		const shaped = attachShaping(result) as SimpleStreamOptions;
		const realFetch = shaped.fetch ?? globalThis.fetch;
		shaped.fetch = (input, init) => {
			const headers = new Headers(init?.headers);
			applyUserAgentOverride(headers);
			return realFetch(input, { ...init, headers });
		};
		return shaped;
	}
	async rejected(provider: string, access: string): Promise<void> {
		const state = await this.store.readProviderAsync(provider as never);
		for (const [name, credential] of Object.entries(state.accounts))
			if (wireCredential(credential).access === access)
				markCredentialSuspect(provider, name, "provider rejected the request token (401)");
	}
	private async account(
		provider: string,
		pinned?: string,
	): Promise<{ name: string; credential: StoredCredential } | undefined> {
		const state = await this.store.readProviderAsync(provider as never);
		const name = pinned ?? state.active;
		const credential = name ? state.accounts[name] : undefined;
		return name && credential ? { name, credential } : undefined;
	}
	private async credential(provider: string, pinned: string | undefined, signal: AbortSignal) {
		signal.throwIfAborted();
		const found = await this.account(provider, pinned);
		if (!found) return undefined;
		const adapter = patchedProviders().find((p) => p.id === provider);
		const suspect = isCredentialSuspect(provider, found.name);
		const credential = found.credential;
		// A recorded backoff is the answer the pool and the sweep already take: serve the live token
		// instead of paying a refresh round trip that just timed out. Once it lapses, retry anyway.
		if (adapter && credential.type === "oauth" && (suspect || credential.expires <= Date.now() + REFRESH_SKEW_MS)) {
			const blocked = refreshBlockedUntil(provider, found.name, credential, Date.now());
			if (blocked === undefined || credential.expires <= Date.now())
				found.credential = await refreshAccountCredential(this.store, adapter, found.name, credential, Date.now(), { force: suspect });
		}
		signal.throwIfAborted();
		return found;
	}
	private identity(name: string, credential: StoredCredential): string {
		const access = isApiKeyCredential(credential) ? credential.key : credential.access;
		let sub: string | undefined;
		try {
			const value = JSON.parse(Buffer.from(access.split(".")[1], "base64url").toString()).sub;
			if (typeof value === "string") sub = value;
		} catch {
			/* Opaque tokens are keyed by their fingerprint instead. */
		}
		return `${name}:${chatgptAccountId(access) ?? sub ?? createHash("sha256").update(access).digest("hex")}`;
	}
	private accountModels(provider: string, pinned?: string): Model<Api>[] {
		// AccountStore.read() is synchronous; use the lockless atomic snapshot when available.
		let state;
		try {
			state = this.store.read().providers[provider as never] ?? { accounts: {} };
		} catch {
			return this.baseModels(provider);
		}
		const name = pinned ?? state.active;
		const credential = name ? state.accounts[name] : undefined;
		if (!name || !credential) return [];
		const stored = wireCredential(credential);
		const cached = this.catalog.get(catalogKey(provider, this.identity(name, stored)));
		if (cached) return cached.models.map(withModelLimits);
		const base = this.baseModels(provider);
		if (provider === "openai-codex") {
			const accountId = chatgptAccountId(stored.access);
			const legacy = accountId ? readCachedCatalogs(join(this.agentDir, "pi-multi-account-codex-catalog.json")).get(accountId) : undefined;
			if (legacy) return applyContextWindows(base, legacy.windows).map(withModelLimits);
		}
		return base;
	}
	private baseModels(provider: string): Model<Api>[] {
		const base = [...(this.baseline.get(provider)?.getModels() ?? [])].map(withModelLimits);
		return provider === "anthropic" ? (withExtraModels(base as RegisteredModel[]) as Model<Api>[]) : base;
	}
	private async refreshAccount(provider: string, pinned: string | undefined, signal: AbortSignal, force?: boolean): Promise<void> {
		const found = await this.credential(provider, pinned, signal);
		if (!found) return;
		const auth = isApiKeyCredential(found.credential)
			? { apiKey: found.credential.key }
			: await this.baseline.get(provider)!.auth.oauth!.toAuth(found.credential);
		await this.catalog.discover(provider, this.identity(found.name, found.credential), auth, this.baseModels(provider), { signal, force });
	}
	async refresh(
		options: { signal?: AbortSignal; timeoutMs?: number; force?: boolean; refreshTokens?: boolean } = {},
	): Promise<{ errors: string[] }> {
		if (offline()) return { errors: [] };
		const signal = AbortSignal.any([...(options.signal ? [options.signal] : []), AbortSignal.timeout(options.timeoutMs ?? 8000)]);
		await this.catalog.refreshPublic(signal, options.force).catch(() => undefined);
		const errors: string[] = [];
		await Promise.all(
			[...this.aliases]
				.map(async ([id, a]) => {
					try {
						// The active account has no pin: `refreshAccount` then follows `state.active`, which is
						// what the plain anthropic/codex ids serve. Skipping it left the account in use with
						// the catalogue it had when the session opened. A key profile has no expiry.
						const held = a.account === undefined ? await this.account(a.provider) : await this.account(a.provider, a.account);
						if (options.refreshTokens === false && held && held.credential.type === "oauth" && held.credential.expires <= Date.now() + REFRESH_SKEW_MS) return;
						await this.refreshAccount(a.provider, a.account, signal, options.force);
					} catch {
						errors.push(`${id}: catalog unavailable; retained last good or built-in metadata`);
					}
				}),
		);
		const native = readJson<Record<string, OAuthCredential>>(join(this.agentDir, "auth.json"), {});
		await Promise.all(
			this.dynamicProviders.map(async (p) => {
				if (options.refreshTokens === false && native[p.id]?.type === "oauth" && native[p.id].expires <= Date.now() + REFRESH_SKEW_MS)
					return;
				try {
					const auth = await this.models.getAuth(p.id, { signal });
					if (!auth) return;
					const identity = `native:${
						chatgptAccountId(auth.auth.apiKey) ??
						createHash("sha256")
							.update(auth.auth.apiKey ?? auth.source ?? p.id)
							.digest("hex")
					}`;
					const resolved = {
						...auth.auth,
						...(p.id === "xai"
							? { baseUrl: native[p.id]?.type === "oauth" ? "https://cli-chat-proxy.grok.com/v1" : "https://api.x.ai/v1" }
							: {}),
					};
					const entry = await this.catalog.discover(p.id, identity, resolved, this.baseModels(p.id), { signal, force: options.force });
					this.nativeSnapshots.set(p.id, { identity, models: entry.models });
				} catch {
					errors.push(`${p.id}: native catalog unavailable; retained last good or built-in metadata`);
				}
			}),
		);
		return { errors };
	}
	resolve(target: Target): ResolvedTarget {
		let id = target.account ? accountProviderId(target.provider, target.account) : target.provider;
		const active = this.aliases.get(id);
		if (active && active.account === undefined) {
			const name = this.store.read().providers[active.provider as never]?.active;
			if (name) id = accountProviderId(active.provider, name);
		}
		const found = this.models.getModel(id, target.model);
		if (!found) throw new Error(`Unknown model: ${id}/${target.model}; refresh the catalog`);
		// A chosen shape is the whole point of the switch: the same upstream, asked another protocol.
		const model = target.api === undefined || target.api === found.api ? found : { ...found, api: target.api } as Model<Api>;
		const alias = this.aliases.get(id);
		return { model, provider: alias?.provider ?? id, account: alias?.account ?? target.account };
	}
	async auth(target: ResolvedTarget, signal?: AbortSignal): Promise<ModelAuth> {
		const resolved = await this.models.getAuth(target.model, { signal });
		if (!resolved) throw new Error(`No configured credential for ${target.model.provider}`);
		return resolved.auth;
	}
	stream(target: ResolvedTarget, context: Context, options: SimpleStreamOptions = {}) {
		markRunStarted();
		try {
			const stream = this.models.streamSimple(target.model, context, options);
			void stream
				.result()
				.finally(markRunFinished)
				.catch(() => undefined);
			return stream;
		} catch (error) {
			markRunFinished();
			throw error;
		}
	}
}
