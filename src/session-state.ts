/**
 * Session-level state: which account a session talks to, and what the footer
 * reports about it.
 */
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AccountStore } from "@narumitw/pi-accounts/src/accounts.ts";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ALIAS_PREFIX, aliasAccountName } from "./aliases.ts";
import { accountOf, accountProviderId, activeProviderId, type StoredProviders } from "./core/account-ids.ts";
import { currentName } from "./core/renames.ts";
import { record } from "./core/storage.ts";
import { credentialSummary, logError, logInfo } from "./debug-log.ts";
import { isApiKeyCredential, wireCredential } from "./core/credentials.ts";
import { errorMessage } from "./errors.ts";
import { changeDefaultProvider, readPiFile } from "./pi-settings.ts";
import { isPoolProvider, lastPoolAccount, poolFirstPick, poolLabel } from "./pool.ts";
import { activeAnthropicToken } from "./provider-schema.ts";
import { accountsNeedingRelogin } from "./refresh.ts";

const BILLING_STATUS_KEY = "pi-multi-account";

/** The stored account a provider id stands for now: the one it names, under the name that has today, or its provider's active one. */
function servedBy(id: string, stored: StoredProviders): { provider: string; account?: string } | undefined {
	return accountOf(id, stored) ?? Object.keys(stored).flatMap((provider) => {
		const prefix = accountProviderId(provider, "");
		const account = id.startsWith(prefix) ? currentName(getAgentDir(), provider, id.slice(prefix.length), stored[provider]?.accounts ?? {}) : undefined;
		return account === undefined ? [] : [{ provider, account }];
	})[0];
}

/** The account behind another vendor's provider id; nothing for a provider this package holds no account of. */
function accountLabel(id: string, stored: StoredProviders): string | undefined {
	const served = servedBy(id, stored);
	if (served?.account === undefined) return undefined;
	const credential = stored[served.provider]?.accounts?.[served.account] as { type?: string } | undefined;
	return `${activeProviderId(served.provider)}: ${served.account} · ${isApiKeyCredential(credential) ? "API key" : "subscription"}`;
}

export async function updateBillingStatus(store: AccountStore, ctx: ExtensionContext): Promise<void> {
	try {
		const selected = ctx.model?.provider;
		if (selected === "pma") { ctx.ui.setStatus(BILLING_STATUS_KEY, `route: ${ctx.model?.id}`); return; }
		if (selected && !isPoolProvider(selected) && selected !== "anthropic" && !selected.startsWith(ALIAS_PREFIX)) {
			ctx.ui.setStatus(BILLING_STATUS_KEY, accountLabel(selected, (await store.readAsync()).providers));
			return;
		}
		const state = await store.readProviderAsync("anthropic");
		const failedAccounts = accountsNeedingRelogin("anthropic", Object.keys(state.accounts), state.accounts);
		// Prefer the account bound to the selected alias: that is the account this
		// session actually authenticates as, regardless of the stored active one.
		const pinned = aliasAccountName(ctx.model?.provider);
		const sessionAccount = pinned && currentName(getAgentDir(), "anthropic", pinned, state.accounts);
		// Gone, or a provider of the user's own that only looks like an account's alias.
		if (pinned && !sessionAccount) return ctx.ui.setStatus(BILLING_STATUS_KEY, undefined);
		const poolName = !sessionAccount && isPoolProvider(ctx.model?.provider) ? ctx.model?.provider : undefined;
		// A pool picks its account per request, so before the first request of a
		// session there is no "current" account yet — fall back to the account it
		// would try next, so the footer never goes blank on a pool model.
		const poolAccount = poolName === undefined
			? undefined
			: (lastPoolAccount(poolName, sessionKeyOf(ctx)) ?? poolFirstPick(poolName, state));
		const account = sessionAccount ?? (poolName !== undefined ? poolAccount : state.active);
		if (account) {
			const warning = failedAccounts.length > 0
				? ` · ${failedAccounts.length} account${failedAccounts.length === 1 ? "" : "s"} need re-login`
				: "";
			// A pool provider serves whichever account answered; a pinned alias
			// reports its own account; the native provider names its first pick.
			// "pinned to" is the whole point of an alias: a switch elsewhere does not move it.
			const label = sessionAccount
				? `pinned to ${sessionAccount}`
				: poolName !== undefined
					? poolLabel(poolName, account)
					: `anthropic: ${account}`;
			ctx.ui.setStatus(BILLING_STATUS_KEY, `${label} · subscription billing${warning}`);
		} else {
			ctx.ui.setStatus(BILLING_STATUS_KEY, undefined);
		}
		// The account a session bills to is otherwise invisible once the footer
		// scrolls past, and it is the first thing to check after a surprise 401.
		logInfo("session.account", {
			model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
			pinnedAccount: sessionAccount,
			storedActive: state.active,
			resolvedAccount: account,
			needsRelogin: failedAccounts,
			credential: account ? credentialSummary(wireCredential(state.accounts[account])) : undefined,
		});
	} catch (error) {
		// Non-fatal; accounts may be mid-write.
		logError("session.account_status_failed", { detail: errorMessage(error) });
	}
}

/**
 * Warn when pi's own stored Anthropic OAuth credential is still around.
 *
 * pi resolves a provider's credential before it calls stream, and a *stored*
 * credential beats everything except pi-accounts' runtime api key — which is
 * only installed once the account extension's session hooks have run. In the
 * window before that, a stale `/login anthropic` credential is what pi tries,
 * and a dead one fails the request with
 * `invalid_grant: Refresh token not found or invalid` even though every pooled
 * account is healthy. Dropping `auth.oauth` from the pool provider stops that
 * from being a crash, but a stored credential pi cannot use still makes
 * resolution return "not configured" in the same window.
 *
 * So: say it once, name the file, and give the exact command. Deliberately
 * does not delete anything — credentials are the user's.
 */
let warnedAboutStoredNativeCredential = false;

export async function warnAboutStoredNativeOAuth(store: AccountStore, ctx: ExtensionContext): Promise<void> {
	if (warnedAboutStoredNativeCredential) return;
	try {
		const state = await store.readProviderAsync("anthropic");
		if (Object.keys(state.accounts).length === 0) return; // nothing of ours to shadow it with
		const authPath = join(getAgentDir(), "auth.json");
		const parsed = JSON.parse(await readFile(authPath, "utf8")) as Record<string, { type?: string; expires?: number }>;
		const native = parsed.anthropic;
		if (native?.type !== "oauth") return;
		warnedAboutStoredNativeCredential = true;
		const expiredForHours = typeof native.expires === "number"
			? Math.round((Date.now() - native.expires) / 3_600_000)
			: undefined;
		const age = expiredForHours !== undefined && expiredForHours > 0 ? ` (expired ${expiredForHours}h ago)` : "";
		logError("native_credential.stored", { expiredForHours, accounts: Object.keys(state.accounts).length });
		ctx.ui.notify(
			`pi still stores its own Anthropic OAuth login${age}, and pi resolves it before this extension's accounts. ` +
				"If it is stale, requests fail with invalid_grant before any pooled account is tried. " +
				"Remove it with /logout, then select Anthropic.",
			"warning",
		);
	} catch {
		// No auth.json, or unreadable: nothing to warn about.
	}
}

/**
 * Re-activate the first remaining account when the active one was deleted.
 *
 * pi-accounts clears `active` without picking a fallback, and with no active
 * account the runtime stops injecting an Anthropic credential, so pi hides the
 * whole provider from `/model`.
 */
export async function healActiveAccount(store: AccountStore): Promise<void> {
	await store.updateProviderAsync("anthropic", async (state) => {
		if (state.active || Object.keys(state.accounts).length === 0) return state;
		const first = Object.keys(state.accounts)[0];
		return { ...state, active: first };
	});
}

interface RuntimeKeys {
	setRuntimeApiKey?: (provider: string, key: string) => Promise<void>;
	removeRuntimeApiKey?: (provider: string) => Promise<void>;
}
/** The key each pi runtime holds from us, for every copy of this package: sessions in PI WEB share a runtime. */
const handed = ((globalThis as Record<symbol, unknown>)[Symbol.for("pi-multi-account.handed-keys.v1")] ??= new WeakMap()) as WeakMap<RuntimeKeys, string>;

/**
 * Give pi the active Anthropic account's key, which is all its one-shot CLI consults, and take it back
 * once no account is active: pi's own provider answers then, and went on with the removed account's token.
 * A key pi was given on its command line is not ours to take. A session that `starts` is given the key again:
 * a `/logout` since then has taken it.
 */
export async function handActiveKey(ctx: ExtensionContext, starts = false): Promise<void> {
	const runtime = (ctx.modelRegistry as unknown as { runtime?: RuntimeKeys }).runtime;
	if (runtime === undefined) return;
	const token = activeAnthropicToken();
	if (token === undefined) {
		if (handed.delete(runtime)) await runtime.removeRuntimeApiKey?.("anthropic");
	} else if (starts || handed.get(runtime) !== token) {
		handed.set(runtime, token);
		await runtime.setRuntimeApiKey?.("anthropic", token);
	}
}

/**
 * Let a persisted `anthropic-<account>` defaultProvider follow an account that was renamed while pi's settings
 * could not be written. Without a record of a rename the id may be another extension's own, and is left alone.
 */
export async function followRenamedDefaultProvider(store: AccountStore): Promise<void> {
	const provider = readPiFile("settings.json")?.defaultProvider;
	const accountName = typeof provider === "string" ? aliasAccountName(provider) : undefined;
	if (typeof provider !== "string" || accountName === undefined) return;
	const { accounts } = await store.readProviderAsync("anthropic");
	const now = currentName(getAgentDir(), "anthropic", accountName, accounts);
	if (now !== undefined && now !== accountName) await changeDefaultProvider(provider, accountProviderId("anthropic", now));
}

/**
 * A turn that failed on an account the session no longer uses.
 *
 * The switch that made it stale is exactly the fix, so the session says the last turn died on the old
 * account and whose it is now, and offers the turn again: silence there reads as "it failed for no
 * reason" (#16).
 */
const STALE_STATUS_KEY = "pma-stale";

/** The session id, or a stable per-context stand-in when the host has none. */
const contextIds = new WeakMap<object, string>();
let contextSeq = 0;
export function sessionKeyOf(ctx: ExtensionContext): string {
	const id = ctx.sessionManager?.getSessionId?.() ?? (ctx as unknown as { sessionId?: string }).sessionId;
	if (typeof id === "string" && id !== "") return id;
	let made = contextIds.get(ctx);
	if (made === undefined) {
		contextSeq += 1;
		made = `ctx-${String(contextSeq)}`;
		contextIds.set(ctx, made);
	}
	return made;
}
interface TurnFailure {
	readonly provider: string;
	readonly account: string;
	readonly at: number;
	/** The timestamp of the failed reply, by which it is known in the session. */
	readonly reply: number;
	/** The question on screen, and the account it names. */
	offer?: { readonly account: string; readonly withdraw: AbortController };
	/** The reader has said no. */
	declined?: boolean;
}
const failures = new Map<string, TurnFailure>();

export function noteTurnFailure(session: string, provider: string, account: string, reply: number): void {
	withdrawRetry(session);
	failures.set(session, { provider, account, at: Date.now(), reply });
}

/** The next answered turn proves the session is fine again. */
export function clearTurnFailure(session: string, ctx: ExtensionContext): void {
	withdrawRetry(session);
	if (failures.delete(session)) ctx.ui.setStatus(STALE_STATUS_KEY, undefined);
}

/** A turn under way, or an account that is back, answers the question by itself. */
export function withdrawRetry(session: string): void {
	const failure = failures.get(session);
	failure?.offer?.withdraw.abort();
	if (failure) failure.offer = undefined;
}

/** Whether the branch the reader is on still ends with that failed reply: a move in the session tree, or a turn on a pool, may have left it behind. */
function endsWith(ctx: ExtensionContext, { reply }: TurnFailure): boolean {
	const turns = ctx.sessionManager.getBranch().flatMap((entry) => (entry.type === "message" && (entry.message.role === "user" || entry.message.role === "assistant") ? [entry.message] : []));
	const last = turns.at(-1);
	return last?.role === "assistant" && last.timestamp === reply;
}

/** Say it when the account the turn failed on is no longer the one this session would use, and offer the turn again on that one. */
export async function showStaleFailure(pi: Pick<ExtensionAPI, "sendMessage">, store: AccountStore, ctx: ExtensionContext): Promise<void> {
	const session = sessionKeyOf(ctx);
	const failure = failures.get(session);
	if (failure === undefined) return;
	// Older than a session's attention span: a day later it is history, not a hint.
	if (Date.now() - failure.at > 24 * 3_600_000) return clearTurnFailure(session, ctx);
	const stored = (await store.readAsync()).providers as StoredProviders;
	if (failures.get(session) !== failure) return; // answered, or failed again, in the meantime
	const provider = ctx.model?.provider;
	// A pool picks an account per request and reports its own failures; another vendor's model has nothing to retry here.
	const now = provider === undefined || isPoolProvider(provider) ? undefined : servedBy(provider, stored);
	const failed = currentName(getAgentDir(), failure.provider, failure.account, stored[failure.provider]?.accounts ?? {}) ?? failure.account;
	if (now?.provider !== failure.provider || now.account === failed || !endsWith(ctx, failure)) {
		withdrawRetry(session);
		return ctx.ui.setStatus(STALE_STATUS_KEY, undefined);
	}
	ctx.ui.setStatus(STALE_STATUS_KEY, `last turn failed on ${failure.account}; now ${now.account ?? "no account"}${now.account === undefined ? "" : " — send again to retry on it"}`);
	// Nobody waits for the answer: it may take the reader a day.
	if (now.account !== undefined) void offerRetry(pi, ctx, failure, now.account).catch((error: unknown) => logError("session.retry_failed", { detail: errorMessage(error) }));
}

async function offerRetry(pi: Pick<ExtensionAPI, "sendMessage">, ctx: ExtensionContext, failure: TurnFailure, account: string): Promise<void> {
	if (!ctx.hasUI || failure.declined === true || failure.offer?.account === account || !ctx.isIdle()) return;
	failure.offer?.withdraw.abort();
	const withdraw = new AbortController();
	failure.offer = { account, withdraw };
	const again = await ctx.ui.confirm("Try the last turn again?", `It failed on "${failure.account}". This session now uses "${account}".`, { signal: withdraw.signal });
	if (withdraw.signal.aborted) return;
	failure.offer = undefined;
	failure.declined = !again;
	// Pi keeps the failed reply out of the model's context, so the turn goes on from what came before it.
	if (again && ctx.isIdle() && endsWith(ctx, failure)) pi.sendMessage({ customType: "pi-multi-account.retry", content: "The last turn ended in an error before it was finished. Go on with it.", display: false }, { triggerTurn: true });
}
