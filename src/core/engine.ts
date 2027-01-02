import { createHash } from "node:crypto";
import { statSync } from "node:fs";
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
import { accountProviderId, activeProviderId } from "./account-ids.ts";
import { ModelCatalog, catalogKey, clientVersion, chatgptAccountId, tokenClaims } from "./catalog.ts";
import { isApiKeyCredential, wireCredential } from "./credentials.ts";
import type { AccountsData, StoredCredential } from "@narumitw/pi-accounts/src/account-store.ts";
import { readCachedCatalogs, applyContextWindows } from "../codex-catalog.ts";
import { chainsPathFrom, readChains, type ChainDefinition } from "../chains-store.ts";
import { definitionToProvider, readProviderDefs, type ProviderDefinition } from "./provider-defs.ts";
import { currentName, readRenames } from "./renames.ts";
import { nativeCredentials, offline, readJson } from "./storage.ts";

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

/** Pi's own providers this package wraps with live catalogues and request shaping. */
const WRAPPED: readonly string[] = ["anthropic", "openai-codex", "xai", "github-copilot"];

/**
 * Providers of other extensions, by agent directory and id, as any copy of this package in the process
 * saw them in pi. PI WEB keeps the routes of the copy it loaded at startup, which no session ever tells.
 * An id that is or was a definition of ours is held as such: pi may still offer the object it was first
 * given for it, with the address and the key from before an edit.
 */
const imported = ((globalThis as Record<symbol, unknown>)[Symbol.for("pi-multi-account.imported-providers.v1")] ??= new Map()) as Map<string, Provider | "defined">;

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
	/** What pi is given for each: one object as long as the engine lives, which looks the definition up on use. */
	private readonly offeredDefinitions = new Map<string, Provider>();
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
		this.reloadChains();
		for (const p of this.baseline.values()) {
			const wrapped: Provider = {
				...p,
				getModels: () => (this.nativeSnapshot(p.id) ?? this.baseModels(p.id)).map((m) => ({ ...withModelLimits(m, this.catalog.metadata(p.id)[m.id]), headers: this.headers(p.id, m.headers) })),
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
	/** A malformed file keeps the last chains, and never takes the provider list down with it. */
	private reloadChains(): void {
		try {
			this.chains = new Map(readChains().map((chain) => [chain.name, chain]));
		} catch {
			/* The last good list stands. */
		}
	}
	reloadDefinitions(): void {
		this.reloadChains();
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
			imported.set(this.importKey(definition.id), "defined");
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
	 * Providers a definition owns, as pi is to hold them. PI WEB keeps the object it was given at startup, so
	 * an edit reaches a session only through what that object reads, and its model as well: the session holds
	 * the one it selected, with the address from before the edit.
	 */
	get definedProviders(): Provider[] {
		return [...this.definitionProviders.keys()].filter((id) => !this.owned.has(id)).map((id) => this.offered(id));
	}
	private offered(id: string): Provider {
		const held = this.offeredDefinitions.get(id);
		if (held !== undefined) return held;
		const first = this.definitionProviders.get(id)!.provider;
		const now = (): Provider | undefined => {
			this.catchUp();
			return this.definitionProviders.get(id)?.provider;
		};
		const current = <T extends Model<Api>>(model: T): [Provider, T] => {
			const provider = now();
			if (provider === first) return [provider, model]; // never edited: with whatever pi's own settings changed about it
			const found = provider?.getModels().find((candidate) => candidate.id === model.id);
			if (provider === undefined || found === undefined) throw new Error(`${id}/${model.id} is no longer defined`);
			return [provider, found as T];
		};
		const provider: Provider = {
			...first,
			auth: { apiKey: { ...first.auth.apiKey!, check: async (input) => now()?.auth.apiKey?.check?.(input), resolve: async (input) => now()?.auth.apiKey?.resolve(input) } },
			getModels: () => now()?.getModels() ?? [],
			stream: (model, context, options) => {
				const [provider, found] = current(model);
				return provider.stream(found, context, options);
			},
			streamSimple: (model, context, options) => {
				const [provider, found] = current(model);
				return provider.streamSimple(found, context, options);
			},
		};
		this.offeredDefinitions.set(id, provider);
		return provider;
	}
	private nativeSnapshot(id: string): Model<Api>[] | undefined {
		if (!WRAPPED.includes(id)) return undefined;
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
	/** Every account id seen while this engine lives, gone ones included. */
	private readonly pins = new Map<string, { provider: string; account: string }>();
	/**
	 * The account a session on this provider id was pinned to. Only an id known to have been an account's
	 * counts: `anthropic-proxy` may as well be a provider of the user's own.
	 */
	pinnedAccount(id: string): { provider: string; account: string } | undefined {
		return this.pins.get(id);
	}
	/** The vendor an account answers for, by its alias or as the active one: replies are recorded under it. */
	vendorOf(id: string): string | undefined {
		return (this.aliases.get(id) ?? this.pins.get(id))?.provider;
	}
	/** Whether a provider id is one this package answers under: a chain, the routes, or a provider's active account. */
	answersAs(id: string): boolean {
		return id === "pma" || this.chains.has(id) || (this.aliases.has(id) && !this.pins.has(id));
	}
	private importKey(id: string): string {
		return `${this.agentDir}\0${id}`;
	}
	private importedAs(id: string): Provider | "defined" | undefined {
		return imported.get(this.importKey(id));
	}
	importProvider(provider: Provider): void {
		if (provider.id === "pma" || this.owned.has(provider.id) || this.importedAs(provider.id) === "defined") return;
		this.models.setProvider(provider);
		if (!WRAPPED.includes(provider.id)) imported.set(this.importKey(provider.id), provider);
	}
	get dynamicProviders(): Provider[] {
		return [...this.nativeProviders.values()].filter(
			(p) => WRAPPED.includes(p.id) && !this.owned.has(p.id),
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
		this.adopt(await this.store.readAsync());
	}
	private caughtUp = "";
	/**
	 * Adopt what the files say now, when they changed since the last look. For whoever answers pi from an
	 * engine nobody keeps in step: PI WEB holds the chains and routes of the copy it loaded at startup.
	 */
	catchUp(): void {
		const inDir = ["pi-accounts.json", "pi-multi-account-renames.json", "pi-multi-account-providers.json"].map((name) => join(this.agentDir, name));
		const stamp = [...inDir, chainsPathFrom(this.agentDir)]
			.map((path) => {
				const stat = statSync(path, { throwIfNoEntry: false });
				return stat && `${stat.ino}:${stat.mtimeMs}:${stat.size}`;
			})
			.join("|");
		if (stamp === this.caughtUp) return;
		try {
			this.adopt(this.store.read());
			this.reloadDefinitions();
			this.caughtUp = stamp;
		} catch {
			/* Mid-write or malformed: what was read last stands, and the next use looks again. */
		}
	}
	private adopt(all: AccountsData): void {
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
				const id = activeProviderId(canonical);
				wanted.add(id);
				this.install(id, canonical);
			}
		}
		// A renamed account answers to its old names as well: a session in the middle of a run asks for its next
		// reply under the one it knows. Such an alias lists no models, so nobody can choose it again.
		for (const [canonical, names] of Object.entries(readRenames(this.agentDir)))
			for (const old of Object.keys(names)) {
				const accounts = all.providers[canonical as never]?.accounts ?? {};
				if (Object.hasOwn(accounts, old) || currentName(this.agentDir, canonical, old, accounts) === undefined || !this.baseline.has(canonical)) continue;
				const id = accountProviderId(canonical, old);
				wanted.add(id);
				this.install(id, canonical, old);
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
		if (pinned !== undefined) this.pins.set(id, { provider: canonical, account: pinned });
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
		const name = pinned === undefined ? state.active : currentName(this.agentDir, provider, pinned, state.accounts);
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
		const sub = tokenClaims(access)?.sub;
		// Opaque tokens are keyed by their fingerprint instead.
		return `${name}:${chatgptAccountId(access) ?? (typeof sub === "string" ? sub : createHash("sha256").update(access).digest("hex"))}`;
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
		const other = this.owned.has(id) ? undefined : this.importedAs(id);
		if (other !== undefined && other !== "defined") this.models.setProvider(other);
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
