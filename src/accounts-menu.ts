/**
 * The `/accounts` menu: login, re-login, switch, rename, remove, pool membership.
 *
 * This replaces pi-accounts' own command so re-login and rename can be offered
 * explicitly instead of forcing a same-name replace flow.
 */
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { addAccountToPool, checkPoolName, readPools, upsertPool } from "./pools-store.ts";
import type { OAuthCredential } from "@earendil-works/pi-ai";
import { AccountStore, DEFAULT_PI_LOGIN_LABEL, parseAccountName } from "@narumitw/pi-accounts/src/accounts.ts";
import { defineOwn, defineOwnMap, getOwnCredential, normalizeStoredCredential, type StoredCredential } from "@narumitw/pi-accounts/src/account-store.ts";
import { isApiKeyCredential, normalizeApiKeyInput } from "./core/credentials.ts";
import { loginWithOAuthUI, type AccountProviderAdapter, type AccountProviderId } from "@narumitw/pi-accounts/src/oauth.ts";
import { redactTokenText } from "@narumitw/pi-accounts/src/runtime-auth.ts";
import { preserveCredentialMetadata } from "./adapters.ts";
import { ALIAS_PREFIX, aliasAccountName, type AliasRegistry } from "./aliases.ts";
import { errorMessage } from "./errors.ts";
import { isDefaultPiLoginName } from "./names.ts";
import { REFRESH_SKEW_MS, refreshAccountCredential, type BackgroundRefreshLoop } from "./refresh.ts";
import { updateBillingStatus } from "./session-state.ts";

export function registerAccountsCommandOverride(
	pi: ExtensionAPI,
	store: AccountStore,
	providers: readonly AccountProviderAdapter[],
	aliases: AliasRegistry,
	refreshLoop: Pick<BackgroundRefreshLoop, "refreshNow">,
	/** Re-register pools after the menu changed them, so the picker sees it at once. */
	onPoolsChanged: () => void,
): void {
	const adapterMap = new Map<AccountProviderId, AccountProviderAdapter>(
		providers.map((provider) => [provider.id, provider]),
	);

	pi.registerCommand("accounts", {
		description: "Manage provider OAuth accounts, including re-login for existing accounts",
		handler: async (_args, ctx) => {
			if (!ctx.hasUI) {
				ctx.ui.notify("/accounts requires interactive UI (TUI or RPC mode).", "error");
				return;
			}

			const states = await readProviderStates(store, providers);
			const hasAnyStoredAccount = states.some((state) => Object.keys(state.accounts).length > 0);
			const actions = [
				"Login new account",
				"Add API key profile",
				...(hasAnyStoredAccount
					? [
						"Re-login / replace account",
						"Switch active account",
						"Add account to a pool",
						"Rename account",
						"Remove account",
					]
					: []),
			];
			const action = await ctx.ui.select(formatAccountsOverview(ctx, states), actions);
			if (!action) return;

			switch (action) {
				case "Login new account":
					await loginNewAccount(ctx, store, adapterMap, states, aliases, refreshLoop);
					return;
				case "Add API key profile":
					await addApiKeyProfile(ctx, store, adapterMap, states, aliases, refreshLoop);
					return;
				case "Re-login / replace account":
					await reloginExistingAccount(ctx, store, adapterMap, states, aliases, refreshLoop);
					return;
				case "Switch active account":
					await switchStoredAccount(ctx, store, adapterMap, states, aliases, refreshLoop);
					return;
				case "Add account to a pool":
					await addAccountToExistingPool(ctx, states, onPoolsChanged);
					return;
				case "Rename account":
					await renameStoredAccount(pi, ctx, store, adapterMap, states, aliases, refreshLoop);
					return;
				case "Remove account":
					await removeStoredAccount(ctx, store, adapterMap, states, aliases, refreshLoop);
					return;
			}
		},
	});
}

type ProviderState = {
	adapter: AccountProviderAdapter;
	active?: string;
	/** OAuth accounts and named API key profiles alike. */
	accounts: Record<string, StoredCredential>;
};

async function readProviderStates(
	store: AccountStore,
	providers: readonly AccountProviderAdapter[],
): Promise<ProviderState[]> {
	const states: ProviderState[] = [];
	for (const provider of providers) {
		const state = await store.readProviderAsync(provider.id);
		states.push({ adapter: provider, active: state.active, accounts: state.accounts });
	}
	return states;
}

function formatAccountsOverview(ctx: ExtensionCommandContext, states: readonly ProviderState[]): string {
	const lines = [
		"Accounts",
		"",
		`Current model: ${formatCurrentModel(ctx)}`,
		"",
		"Active accounts:",
		...states.map((state) => `  ${state.adapter.displayName}: ${state.active ?? "default"}`),
		"",
		"Saved accounts:",
		...states.flatMap((state) => {
			const names = Object.keys(state.accounts).sort();
			return names.length > 0
				? names.map(
						(name) =>
							`  ${state.adapter.displayName}: ${name}${isApiKeyCredential(state.accounts[name]) ? " (api key)" : ""}${state.active === name ? " (active)" : ""}`,
					)
				: [`  ${state.adapter.displayName}: (none)`];
		}),
		"",
		"Choose an action:",
	];
	return lines.join("\n");
}

function formatCurrentModel(ctx: ExtensionCommandContext): string {
	if (!ctx.model) return "(none)";
	return `${ctx.model.provider} / ${ctx.model.id}`;
}

async function selectProviderState(
	ctx: ExtensionCommandContext,
	states: readonly ProviderState[],
	title: string,
	filter: (state: ProviderState) => boolean = () => true,
): Promise<ProviderState | undefined> {
	const options = states.filter(filter);
	if (options.length === 0) return undefined;
	const labels = options.map((state) => {
		const count = Object.keys(state.accounts).length;
		return `${state.adapter.displayName} · active ${state.active ?? "default"} · ${count} saved`;
	});
	const selected = await ctx.ui.select(title, labels);
	if (!selected) return undefined;
	return options[labels.indexOf(selected)];
}

async function selectStoredAccountName(
	ctx: ExtensionCommandContext,
	state: ProviderState,
	title: string,
	includeDefault = false,
): Promise<string | undefined> {
	const names = Object.keys(state.accounts).sort();
	const labels = [
		...(includeDefault ? [`${DEFAULT_PI_LOGIN_LABEL}${state.active ? "" : " (active)"}`] : []),
		...names.map(
			(name) => `${name}${isApiKeyCredential(state.accounts[name]) ? " (api key)" : ""}${state.active === name ? " (active)" : ""}`,
		),
	];
	if (labels.length === 0) return undefined;
	const selected = await ctx.ui.select(title, labels);
	if (!selected) return undefined;
	if (selected.startsWith(DEFAULT_PI_LOGIN_LABEL)) return DEFAULT_PI_LOGIN_LABEL;
	return selected.replace(/ \(active\)$/, "").replace(/ \(api key\)$/, "");
}

async function loginNewAccount(
	ctx: ExtensionCommandContext,
	store: AccountStore,
	adapterMap: ReadonlyMap<AccountProviderId, AccountProviderAdapter>,
	states: readonly ProviderState[],
	aliases: AliasRegistry,
	refreshLoop: Pick<BackgroundRefreshLoop, "refreshNow">,
): Promise<void> {
	const state = await selectProviderState(ctx, states, "Select provider for new login");
	if (!state) return;
	const name = await ctx.ui.input(`Name this ${state.adapter.displayName} account:`, "work");
	if (name === undefined) return;
	await runOauthLogin(ctx, store, adapterMap, state.adapter.id, name, aliases, refreshLoop, false);
}

/**
 * Store a pasted API key as a named account.
 *
 * The key is the whole credential, so there is no login flow behind it: name,
 * paste, done. Same namespace and same alias rule as an OAuth account, which is
 * what lets a pool, a route and `/model` treat the two interchangeably.
 */
async function addApiKeyProfile(
	ctx: ExtensionCommandContext,
	store: AccountStore,
	adapterMap: ReadonlyMap<AccountProviderId, AccountProviderAdapter>,
	states: readonly ProviderState[],
	aliases: AliasRegistry,
	refreshLoop: Pick<BackgroundRefreshLoop, "refreshNow">,
	preset?: { providerId: AccountProviderId; name: string },
): Promise<void> {
	const state = preset
		? states.find((candidate) => candidate.adapter.id === preset.providerId)
		: await selectProviderState(
				ctx,
				states,
				"Select provider for the API key profile",
				(candidate) => candidate.adapter.id !== "openai-codex",
			);
	if (!state) return;
	const nameArg = preset
		? preset.name
		: await ctx.ui.input(`Name this ${state.adapter.displayName} API key profile:`, `${state.adapter.id}-api`);
	if (nameArg === undefined) return;
	const parsed = parseAccountName(nameArg);
	if (!parsed.ok) {
		ctx.ui.notify(parsed.error, "warning");
		return;
	}
	if (isDefaultPiLoginName(parsed.name)) {
		ctx.ui.notify('"default" is reserved for Pi\'s built-in login.', "warning");
		return;
	}
	const existing = getOwnCredential((await store.readProviderAsync(state.adapter.id)).accounts, parsed.name);
	if (existing && !isApiKeyCredential(existing)) {
		ctx.ui.notify(`"${parsed.name}" already holds an OAuth account. Pick another name or remove it first.`, "warning");
		return;
	}
	const answer = await ctx.ui.input(
		`Paste the ${state.adapter.displayName} API key for "${parsed.name}"`,
		"sk-ant-...",
	);
	if (answer === undefined) return;
	let credential: StoredCredential;
	try {
		credential = normalizeApiKeyInput(answer);
	} catch (error) {
		ctx.ui.notify(errorMessage(error), "warning");
		return;
	}
	await store.updateProvider(state.adapter.id, (current) => ({
		active: parsed.name,
		accounts: defineOwn(current.accounts, parsed.name, credential),
	}));
	await afterAccountMutation(ctx, store, adapterMap, aliases, refreshLoop);
	ctx.ui.notify(
		`${existing ? "Replaced" : "Saved"} ${state.adapter.displayName} API key profile "${parsed.name}" and made it active.`,
		"info",
	);
}

async function reloginExistingAccount(
	ctx: ExtensionCommandContext,
	store: AccountStore,
	adapterMap: ReadonlyMap<AccountProviderId, AccountProviderAdapter>,
	states: readonly ProviderState[],
	aliases: AliasRegistry,
	refreshLoop: Pick<BackgroundRefreshLoop, "refreshNow">,
): Promise<void> {
	const state = await selectProviderState(
		ctx,
		states,
		"Select provider to re-login",
		(candidate) => Object.keys(candidate.accounts).length > 0,
	);
	if (!state) {
		ctx.ui.notify("No saved accounts to re-login.", "info");
		return;
	}
	const accountName = await selectStoredAccountName(
		ctx,
		state,
		`Select ${state.adapter.displayName} account to re-login`,
	);
	if (!accountName) return;
	// A key profile has no OAuth flow; "re-login" means pasting a new key.
	if (isApiKeyCredential(getOwnCredential(state.accounts, accountName))) {
		await addApiKeyProfile(ctx, store, adapterMap, states, aliases, refreshLoop, {
			providerId: state.adapter.id,
			name: accountName,
		});
		return;
	}
	await runOauthLogin(ctx, store, adapterMap, state.adapter.id, accountName, aliases, refreshLoop, true);
}

async function runOauthLogin(
	ctx: ExtensionCommandContext,
	store: AccountStore,
	adapterMap: ReadonlyMap<AccountProviderId, AccountProviderAdapter>,
	providerId: AccountProviderId,
	nameArg: string,
	aliases: AliasRegistry,
	refreshLoop: Pick<BackgroundRefreshLoop, "refreshNow">,
	replaceExpected: boolean,
): Promise<void> {
	const adapter = adapterMap.get(providerId);
	if (!adapter) throw new Error(`Unsupported account provider: ${providerId}`);
	const parsed = parseAccountName(nameArg);
	if (!parsed.ok) {
		ctx.ui.notify(parsed.error, "warning");
		return;
	}
	if (isDefaultPiLoginName(parsed.name)) {
		ctx.ui.notify('"default" is reserved for Pi\'s built-in login.', "warning");
		return;
	}
	const existingState = await store.readProviderAsync(providerId);
	const exists = !!getOwnCredential(existingState.accounts, parsed.name);
	if (exists) {
		const confirmed = await ctx.ui.confirm(
			replaceExpected ? "Re-login account" : "Replace account",
			replaceExpected
				? `${adapter.displayName} account "${parsed.name}" will re-run OAuth and replace the saved tokens. Continue?`
				: `${adapter.displayName} account "${parsed.name}" already exists. Replace it?`,
		);
		if (!confirmed) return;
	} else if (replaceExpected) {
		ctx.ui.notify(`${adapter.displayName} account "${parsed.name}" was not found.`, "warning");
		return;
	}

	ctx.ui.notify(
		`${replaceExpected ? "Re-running" : "Starting"} ${adapter.displayName} login for "${parsed.name}".`,
		"info",
	);
	try {
		// Only an OAuth credential's metadata carries over. An API key profile
		// replaced by an OAuth login must not leave its key in the new account.
		const previous = existingState.accounts[parsed.name];
		const credential = preserveCredentialMetadata(
			previous?.type === "oauth"
				? previous
				: ({ type: "oauth", access: "", refresh: "", expires: 0 } as OAuthCredential),
			normalizeStoredCredential(
				await loginWithOAuthUI(ctx, adapter, new AbortController().signal),
				parsed.name,
			),
		);
		await store.updateProvider(providerId, (state) => ({
			active: parsed.name,
			accounts: defineOwn(state.accounts, parsed.name, credential),
		}));
		await afterAccountMutation(ctx, store, adapterMap, aliases, refreshLoop);
		ctx.ui.notify(
			`${replaceExpected ? "Re-logged in" : "Logged in"} ${adapter.displayName} account "${parsed.name}".`,
			"info",
		);
	} catch (error) {
		ctx.ui.notify(`${adapter.displayName} login failed: ${redactTokenText(errorMessage(error))}`, "error");
	}
}

async function switchStoredAccount(
	ctx: ExtensionCommandContext,
	store: AccountStore,
	adapterMap: ReadonlyMap<AccountProviderId, AccountProviderAdapter>,
	states: readonly ProviderState[],
	aliases: AliasRegistry,
	refreshLoop: Pick<BackgroundRefreshLoop, "refreshNow">,
): Promise<void> {
	const state = await selectProviderState(
		ctx,
		states,
		"Select provider to switch",
		(candidate) => Object.keys(candidate.accounts).length > 0,
	);
	if (!state) {
		ctx.ui.notify("No saved accounts to switch.", "info");
		return;
	}
	const target = await selectStoredAccountName(
		ctx,
		state,
		`Select active ${state.adapter.displayName} account`,
		true,
	);
	if (!target) return;
	const adapter = adapterMap.get(state.adapter.id);
	if (!adapter) throw new Error(`Unsupported account provider: ${state.adapter.id}`);
	if (target === DEFAULT_PI_LOGIN_LABEL) {
		await store.updateProvider(adapter.id, (current) => ({ ...current, active: undefined }));
		await afterAccountMutation(ctx, store, adapterMap, aliases, refreshLoop);
		ctx.ui.notify(`Using default Pi ${adapter.displayName} login now.`, "info");
		return;
	}
	let switched = false;
	await store.updateProvider(adapter.id, (current) => {
		if (!getOwnCredential(current.accounts, target)) return current;
		switched = true;
		return { ...current, active: target };
	});
	if (!switched) {
		ctx.ui.notify(`${adapter.displayName} account "${target}" was not found.`, "warning");
		return;
	}
	await afterAccountMutation(ctx, store, adapterMap, aliases, refreshLoop);
	ctx.ui.notify(`Activated ${adapter.displayName} account "${target}" now.`, "info");
}

/**
 * Rename a stored account, e.g. an auto-imported `cc-max` to `work`. The
 * `anthropic-<name>` alias follows the new name after the alias re-sync, and a
 * session currently pinned to the old alias is moved to the new one.
 */
async function renameStoredAccount(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	store: AccountStore,
	adapterMap: ReadonlyMap<AccountProviderId, AccountProviderAdapter>,
	states: readonly ProviderState[],
	aliases: AliasRegistry,
	refreshLoop: Pick<BackgroundRefreshLoop, "refreshNow">,
): Promise<void> {
	const state = await selectProviderState(
		ctx,
		states,
		"Select provider to rename in",
		(candidate) => Object.keys(candidate.accounts).length > 0,
	);
	if (!state) {
		ctx.ui.notify("No saved accounts to rename.", "info");
		return;
	}
	const accountName = await selectStoredAccountName(
		ctx,
		state,
		`Select ${state.adapter.displayName} account to rename`,
	);
	if (!accountName) return;
	const adapter = adapterMap.get(state.adapter.id);
	if (!adapter) throw new Error(`Unsupported account provider: ${state.adapter.id}`);

	const answer = await ctx.ui.input(`New name for "${accountName}":`, accountName);
	const requested = (answer ?? "").trim();
	if (requested.length === 0 || requested === accountName) return;
	const parsed = parseAccountName(requested);
	if (!parsed.ok) {
		ctx.ui.notify(parsed.error, "warning");
		return;
	}
	if (isDefaultPiLoginName(parsed.name)) {
		ctx.ui.notify('"default" is reserved for Pi\'s built-in login.', "warning");
		return;
	}

	let failure: string | undefined;
	await store.updateProvider(adapter.id, (current) => {
		const credential = getOwnCredential(current.accounts, accountName);
		if (!credential) {
			failure = `${adapter.displayName} account "${accountName}" was not found.`;
			return current;
		}
		if (getOwnCredential(current.accounts, parsed.name)) {
			failure = `${adapter.displayName} account "${parsed.name}" already exists.`;
			return current;
		}
		const accounts = defineOwnMap(current.accounts);
		delete accounts[accountName];
		return {
			active: current.active === accountName ? parsed.name : current.active,
			accounts: defineOwn(accounts, parsed.name, credential),
		};
	});
	if (failure) {
		ctx.ui.notify(failure, "warning");
		return;
	}

	// Keep a session that is pinned to the old alias working by moving it to the
	// renamed one; the old alias id is about to be unregistered.
	const pinned = aliasAccountName(ctx.model?.provider);
	const movedModelId = adapter.id === "anthropic" && pinned === accountName ? ctx.model?.id : undefined;

	await afterAccountMutation(ctx, store, adapterMap, aliases, refreshLoop);

	if (movedModelId) {
		const renamedModel = ctx.modelRegistry.find(`${ALIAS_PREFIX}${parsed.name}`, movedModelId);
		if (renamedModel) await pi.setModel(renamedModel);
	}
	ctx.ui.notify(`Renamed ${adapter.displayName} account "${accountName}" to "${parsed.name}".`, "info");
}

async function removeStoredAccount(
	ctx: ExtensionCommandContext,
	store: AccountStore,
	adapterMap: ReadonlyMap<AccountProviderId, AccountProviderAdapter>,
	states: readonly ProviderState[],
	aliases: AliasRegistry,
	refreshLoop: Pick<BackgroundRefreshLoop, "refreshNow">,
): Promise<void> {
	const state = await selectProviderState(
		ctx,
		states,
		"Select provider to remove from",
		(candidate) => Object.keys(candidate.accounts).length > 0,
	);
	if (!state) {
		ctx.ui.notify("No saved accounts to remove.", "info");
		return;
	}
	const accountName = await selectStoredAccountName(
		ctx,
		state,
		`Select ${state.adapter.displayName} account to remove`,
	);
	if (!accountName) return;
	const adapter = adapterMap.get(state.adapter.id);
	if (!adapter) throw new Error(`Unsupported account provider: ${state.adapter.id}`);
	const confirmed = await ctx.ui.confirm(
		"Remove account",
		`Remove ${adapter.displayName} account "${accountName}"?`,
	);
	if (!confirmed) return;
	let removed = false;
	await store.updateProvider(adapter.id, (current) => {
		if (!getOwnCredential(current.accounts, accountName)) return current;
		removed = true;
		const accounts = defineOwnMap(current.accounts);
		delete accounts[accountName];
		return { active: current.active === accountName ? undefined : current.active, accounts };
	});
	if (!removed) {
		ctx.ui.notify(`${adapter.displayName} account "${accountName}" was not found.`, "warning");
		return;
	}
	await afterAccountMutation(ctx, store, adapterMap, aliases, refreshLoop);
	ctx.ui.notify(`Removed ${adapter.displayName} account "${accountName}".`, "info");
}

async function afterAccountMutation(
	ctx: ExtensionCommandContext,
	store: AccountStore,
	adapterMap: ReadonlyMap<AccountProviderId, AccountProviderAdapter>,
	aliases: AliasRegistry,
	refreshLoop: Pick<BackgroundRefreshLoop, "refreshNow">,
): Promise<void> {
	await refreshLoop.refreshNow();
	try {
		await aliases.sync(ctx);
	} catch (error) {
		ctx.ui.notify(`Account providers were not loaded: ${errorMessage(error)}`, "warning");
	}
	await syncCurrentProviderRuntimeIfPossible(ctx, store, adapterMap);
	await updateBillingStatus(store, ctx);
}

async function syncCurrentProviderRuntimeIfPossible(
	ctx: ExtensionCommandContext,
	store: AccountStore,
	adapterMap: ReadonlyMap<AccountProviderId, AccountProviderAdapter>,
): Promise<void> {
	const providerId = toSupportedProviderId(ctx.model?.provider);
	if (!providerId) return;
	const adapter = adapterMap.get(providerId);
	if (!adapter) return;
	const runtime = (ctx.modelRegistry as unknown as {
		runtime?: {
			setRuntimeApiKey?: (providerId: string, apiKey: string) => Promise<void>;
			removeRuntimeApiKey?: (providerId: string) => Promise<void>;
		};
	}).runtime;
	if (!runtime) return;

	// Provider state such as Anthropic message threads belongs to the login
	// that built it. A mutation can change the login this session uses, so
	// drop that state, as pi-accounts does when it applies another account.
	// Menu commands run between turns, so no request is in flight.
	await adapter.invalidateConnections?.(ctx.sessionManager.getSessionId());

	const state = await store.readProviderAsync(providerId);
	if (!state.active) {
		await runtime.removeRuntimeApiKey?.(providerId);
		return;
	}
	const credential = state.accounts[state.active];
	if (!credential) return;
	// An API key profile is its own runtime key, as pi-accounts applies it; it never rotates.
	if (isApiKeyCredential(credential)) {
		await runtime.setRuntimeApiKey?.(providerId, credential.key);
		return;
	}
	const current =
		credential.expires <= Date.now() + REFRESH_SKEW_MS
			? await refreshAccountCredential(store, adapter, state.active, credential)
			: credential;
	const auth = await adapter.oauth.toAuth(current);
	if (auth.apiKey) {
		await runtime.setRuntimeApiKey?.(providerId, auth.apiKey);
	}
}

function toSupportedProviderId(value: string | undefined): AccountProviderId | undefined {
	return value === "anthropic" || value === "github-copilot" || value === "openai-codex"
		? value
		: undefined;
}

/**
 * Aggregation from the account list: the pool feature had no way in except `/pool-create`
 * typed by hand, so an account saved here could not be aggregated without leaving the menu.
 */
async function addAccountToExistingPool(
	ctx: ExtensionCommandContext,
	states: readonly ProviderState[],
	onPoolsChanged: () => void,
): Promise<void> {
	// Pools are anthropic-only today; the provider pick still lists them all so the menu
	// reads uniformly, and a non-anthropic choice says so.
	const state = await selectProviderState(ctx, states, "Add which provider's account to a pool?", (candidate) =>
		Object.keys(candidate.accounts).length > 0,
	);
	if (!state) return;
	if (state.adapter.id !== "anthropic") {
		ctx.ui.notify("Pools hold Anthropic accounts only for now.", "warning");
		return;
	}
	const accountName = await selectStoredAccountName(ctx, state, "Which account goes into the pool?");
	if (!accountName) return;

	const pools = readPools();
	let selected: string | undefined;
	if (pools.length > 0) {
		selected = await ctx.ui.select("Add \"" + accountName + "\" to which pool?", [...pools.map((pool) => pool.name), "New pool…"]);
		if (!selected) return;
	}
	if (pools.length === 0 || selected === "New pool…") {
		const created = await createPoolFromAccount(ctx, accountName, onPoolsChanged);
		if (created) ctx.ui.notify(`Created pool "${created}" with "${accountName}".`, "info");
		return;
	}

	const pool = selected!;
	const result = addAccountToPool(pool, accountName);
	switch (result) {
		case "added":
			onPoolsChanged();
			ctx.ui.notify(`"${accountName}" added to pool "${pool}". The pool tries its accounts in order.`, "info");
			return;
		case "present":
			ctx.ui.notify(`"${accountName}" is already in pool "${pool}".`, "info");
			return;
		case "all":
			ctx.ui.notify(`Pool "${pool}" already follows every account, so nothing changed.`, "info");
			return;
		default:
			ctx.ui.notify(`Pool "${pool}" disappeared while the menu was open.`, "warning");
	}
}

/** Ask for a name, refuse reserved ones, and write a pool holding just this account. */
export async function createPoolFromAccount(
	ctx: ExtensionCommandContext,
	accountName: string,
	onPoolsChanged: () => void,
): Promise<string | undefined> {
	// Ask again on an empty, refused or taken name; cancelling the dialog is the way out.
	let requested: string;
	for (;;) {
		const answer = await ctx.ui.input("Name for the new pool:", `${accountName}-pool`.slice(0, 64));
		if (answer === undefined) return undefined;
		requested = answer.trim();
		if (requested.length === 0) {
			ctx.ui.notify("A pool needs a name.", "warning");
			continue;
		}
		const checked = checkPoolName(requested);
		if (!checked.ok) {
			ctx.ui.notify(checked.error, "warning");
			continue;
		}
		if (readPools().some((pool) => pool.name === requested)) {
			ctx.ui.notify(`Pool "${requested}" already exists.`, "warning");
			continue;
		}
		break;
	}
	upsertPool({ name: requested, accounts: [accountName] });
	onPoolsChanged();
	return requested;
}
