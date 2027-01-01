/**
 * Aggregate account pools with automatic failover.
 *
 * A pool is user-defined (`/pool-create`): it binds a provider id the user
 * chose to a set of Anthropic accounts, and every request through it walks the
 * accounts in order, starting where the last request left off — until
 * one answers. Per-account `anthropic-<name>` aliases are untouched: they
 * keep talking to exactly their own account.
 *
 * Pool definitions come from pools-store.ts. The one special case is a pool
 * literally named `anthropic`, which overrides the native provider (an
 * explicit user choice); any other name registers a fresh provider whose
 * catalogue and request surface mirror the native one.
 *
 * Why retrying inside the stream override is safe:
 *
 * - pi-ai's Anthropic `stream` performs the HTTP request inside its async body
 *   and only pushes `{type: "start"}` once the response headers are back. Every
 *   request-level failure (401/429/5xx…) surfaces as an `error` event with no
 *   other event having been emitted, so an attempt that failed before any
 *   content was forwarded can be retried with the next account's credential
 *   without any risk of duplicated output. An error after content started is
 *   forwarded as-is: retrying then could duplicate or diverge partial output.
 *   A 2xx response that fails on the stream is the exception: pi-ai has already
 *   emitted `start` once the headers are back, so the pool holds `start` for the
 *   whole attempt, drops it on failure and forwards it only when an attempt
 *   produces real output — that is what keeps "nothing was streamed yet" true
 *   for the next account.
 * - The registration replaces the native provider object wholesale (the string
 *   form of `registerProvider` cannot override `stream`); every field except
 *   the request entry points is inherited, so auth, /login, the catalogue and
 *   filterModels behave exactly as before.
 * - pi-accounts marks the Anthropic adapter `requiresApiKeyBridge: false` and
 *   drives credentials through the runtime api-key override, so it does not
 *   own a config overlay that our re-registration could disturb.
 *
 * The credential pi resolved for the turn arrives in `options.apiKey` and is
 * ignored: the pool picks and refreshes credentials itself, per attempt, under
 * the shared account-store lock. A dead active account therefore fails over
 * instead of failing the turn.
 *
 *   PI_MULTI_ACCOUNT_FAILOVER=0      disable pool registration entirely
 *   PI_MULTI_ACCOUNT_POOLS_FILE=...  move the pool definitions file
 */
import type { ExtensionAPI, ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import type { OAuthCredential, Provider } from "@earendil-works/pi-ai";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import type { AccountStore } from "@narumitw/pi-accounts/src/accounts.ts";
import {
	cleanupSessionResources,
	createAssistantMessageEventStream,
	type AssistantMessageEvent,
	type AssistantMessageEventStream,
} from "@earendil-works/pi-ai";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { anthropicAdapter } from "./adapters.ts";
import { builtinAnthropicModels } from "./aliases.ts";
import { activeAnthropicToken, stripRefusedBoundsInMessages } from "./provider-schema.ts";
import { applyUserAgentOverride, attachShaping, buildUserAgent } from "./billing.ts";
import { credentialSummary, logDebug, logError, logInfo } from "./debug-log.ts";
import { errorMessage, isEndpointTrouble } from "./errors.ts";
import { currentPool, expandPoolAccounts, NATIVE_POOL_NAME, readPools, type PoolDefinition } from "./pools-store.ts";
import { isCredentialSuspect, markCredentialSuspect, REFRESH_SKEW_MS, refreshAccountCredential, refreshBlockedUntil, refreshFailureDetail, refreshFailurePermanent } from "./refresh.ts";
import { wireCredential } from "./core/credentials.ts";
import { SPENT_WORDS, spentAccount, type Spent } from "./core/spent.ts";
import { storeObserver } from "./store-watch.ts";

type ProviderModel = ProviderModelConfig & Record<string, unknown>;
type StreamKind = "stream" | "streamSimple";
type ProviderState = Awaited<ReturnType<AccountStore["readProviderAsync"]>>;

/** Statuses that are worth trying a different account for. */
const FAILOVER_STATUSES = new Set([401, 402, 403, 408, 429]);

/**
 * How many times the account list is walked before the request is reported failed.
 *
 * The gateway's client-fingerprint block arrives as a 200 whose stream dies before any
 * content, and it hit *both* pool accounts inside one request - the block tracks the
 * request (its content), not the credential - so one pass can end a turn that a plain
 * resend fixes: 5 blocks in 68 requests, and the resend right after succeeded. A second
 * pass costs one more request and is only taken while nothing has streamed.
 */
const MAX_PASSES = 2;

export interface PoolNotice {
	message: string;
	level: "info" | "warning" | "error";
	/** What the request was made to: a pool, a chain, or `pma`. */
	provider: string;
	/** The session whose request it was, when that one is open. Otherwise a session on the same provider is told. */
	session?: string;
}

/**
 * What the pools did last, for the footer, the activity log and the notices.
 *
 * Held by the process, not by this module: PI WEB registers providers from one copy of this package
 * and runs its sessions from another, so a pool's findings stayed in the copy no session could read.
 */
interface PoolFindings {
	/**
	 * Failover notices nobody has shown the user yet.
	 *
	 * The pool runs inside the agent loop where no UI context exists, so findings
	 * are parked here and drained by the next `after_provider_response`.
	 */
	notices: PoolNotice[];
	/** The account each pool last resolved a credential for. */
	lastAccount: Map<string, string>;
	/** Session id → pool → the account its last request went out with; see `useAccountForSession`. */
	sessionAccounts: Map<string, Map<string, string>>;
	/** Where each pool starts its next request; see `setPoolCursor`. */
	cursor: Map<string, { account: string; members: string }>;
	/** The providers registered as pools. */
	names: Set<string>;
	/** The open sessions, each with the notice it was given last. */
	sessions: Map<string, { message: string; at: number } | undefined>;
}
const findings = ((globalThis as Record<symbol, unknown>)[Symbol.for("pi-multi-account.pool-findings.v1")] ??= {
	notices: [],
	lastAccount: new Map(),
	sessionAccounts: new Map(),
	cursor: new Map(),
	names: new Set(),
	sessions: new Map(),
} satisfies PoolFindings) as PoolFindings;
const pendingNotices = findings.notices;

export function sessionOpened(session: string): void {
	findings.sessions.set(session, findings.sessions.get(session));
}
export function sessionClosed(session: string): void {
	findings.sessions.delete(session);
	for (const notice of pendingNotices.filter((parked) => parked.session === session)) pendingNotices.splice(pendingNotices.indexOf(notice), 1);
}

/**
 * Kept until a session takes it; the oldest go when none does. Not every request is a session's: PI WEB
 * asks for a title with none, and pi names a compaction after an id nobody has open.
 */
function park({ session, ...notice }: PoolNotice): void {
	pendingNotices.push({ ...notice, ...(session !== undefined && findings.sessions.has(session) ? { session } : {}) });
	if (pendingNotices.length > 200) pendingNotices.shift();
}

/** A spent account that a chain or a route moved past, reported the way a pool's is. */
export function noteSpentAccount(message: string, session: string | undefined, provider: string): void {
	park({ message, level: "warning", session, provider });
}

/** Take the failover notices for a session that now uses this provider, or all of them. */
export function drainPoolNotices(session?: string, provider?: string): PoolNotice[] {
	const taken = pendingNotices.filter((notice) => session === undefined || (notice.session === undefined ? notice.provider === provider : notice.session === session));
	for (const notice of taken) pendingNotices.splice(pendingNotices.indexOf(notice), 1);
	if (session === undefined) return taken;
	// A session's first request and the one for its title find the same account spent, moments apart.
	return taken.filter(({ message }) => {
		const last = findings.sessions.get(session);
		if (last?.message === message && Date.now() - last.at < 60_000) return false;
		findings.sessions.set(session, { message, at: Date.now() });
		return true;
	});
}

/**
 * The account each pool last resolved a credential for, plus the most recent
 * across all pools.
 *
 * A response handler sees only the provider id, not which account served the
 * request — failover may have moved it off the first pick. Tracking it per
 * pool keeps two pools in one process from reporting each other's account.
 */
let lastResolvedAccount: string | undefined;
const lastAccountByPool = findings.lastAccount;

/** A session's own request decides for it: two sessions on one pool can be served by different accounts. */
export function lastPoolAccount(poolName?: string, session?: string): string | undefined {
	if (poolName === undefined) return lastResolvedAccount;
	return (session === undefined ? undefined : findings.sessionAccounts.get(session)?.get(poolName)) ?? lastAccountByPool.get(poolName);
}

/**
 * Where each pool starts its next request.
 *
 * Rotation, not scheduling: a pool keeps using the account that last worked,
 * and an error moves it to the next one, one account at a time. There is no
 * cooldown clock and no retry-after bookkeeping — a failing account simply
 * stops being the starting point. The only pacing is `poolStalls`, which slows
 * a pool down once every account has failed several calls in a row.
 */
const poolCursor = findings.cursor;

/**
 * Pacing bound for a pool that keeps failing everywhere.
 *
 * pi retries a failed turn on its own, and every retry is a fresh pool call, so a
 * provider-side condition that hits all accounts becomes a retry storm: the measured
 * incident made 334 attempts over five hours, 216 of them after the pool had already
 * run out of accounts, at 2-5s apart.
 *
 * The pool owns no scheduler and cannot stop pi's retry loop, so the one lever it has
 * is to slow the next call down and say so. A call that streams anything clears the
 * streak, and a call long after the last failure does not count as one - returning to
 * a session an hour later must not make the user wait.
 */
const GOVERNOR_STALL_CALLS = 3;
const GOVERNOR_MAX_PAUSE_MS = 30_000;
const GOVERNOR_IDLE_GAP_MS = 60_000;

interface PoolStall {
	/** Consecutive calls in which every account failed. */
	calls: number;
	/** When the last of those calls finished. */
	at: number;
}

const poolStalls = new Map<string, PoolStall>();

/** Record one pool call that failed on every account. */
function notePoolFailure(poolName: string): void {
	const previous = poolStalls.get(poolName);
	const stale = previous === undefined || Date.now() - previous.at > GOVERNOR_IDLE_GAP_MS;
	poolStalls.set(poolName, { calls: stale ? 1 : previous.calls + 1, at: Date.now() });
}

/** Record one pool call that streamed an answer. */
function notePoolSuccess(poolName: string): void {
	poolStalls.delete(poolName);
}

/** Consecutive all-account failures behind this pool, for the notice and the pause. */
export function poolStallCount(poolName: string): number {
	return poolStalls.get(poolName)?.calls ?? 0;
}

/** How long the next call to this pool waits before its first attempt. */
export function poolStallPauseMs(poolName: string): number {
	const stall = poolStalls.get(poolName);
	// A streak nobody has added to for a while no longer describes this moment:
	// coming back to a session an hour later must not make the user sit through a
	// pause sized for a storm that has since stopped.
	if (!stall || Date.now() - stall.at > GOVERNOR_IDLE_GAP_MS) return 0;
	if (stall.calls < GOVERNOR_STALL_CALLS) return 0;
	return Math.min(GOVERNOR_MAX_PAUSE_MS, 1000 * 2 ** Math.min(stall.calls - GOVERNOR_STALL_CALLS, 5));
}

function stallPause(ms: number, signal: AbortSignal | undefined): Promise<void> {
	// An already-aborted signal never fires its listener, so a caller that stopped
	// before the pause began would otherwise wait it out.
	if (ms <= 0 || signal?.aborted) return Promise.resolve();
	return new Promise((resolve) => {
		const done = (): void => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", done);
			resolve();
		};
		const timer = setTimeout(done, ms);
		signal?.addEventListener("abort", done, { once: true });
	});
}

/**
 * The account each pool last sent a session's request with.
 *
 * pi keeps per-session provider state that belongs to the account that
 * created it, most notably Anthropic message threads: a request continues
 * the server-side thread of the previous reply. Every account of a pool
 * streams under the same provider id, so pi cannot tell the accounts apart
 * and would continue one account's thread with another's token. When the
 * account serving a session changes, that state is dropped first, as
 * pi-accounts does when a session's login changes.
 *
 * The record is per session, because the cleaner is: pi drops a session's
 * resources in one call, so two pools in one session share the fate of the
 * first switch and the next request from the other pool rebuilds its own.
 */
const sessionAccounts = findings.sessionAccounts;
const MAX_SESSION_ACCOUNTS = 1_000;

/** Drop a session's provider state if this pool now serves it with another account. */
export function useAccountForSession(poolName: string, sessionId: string | undefined, accountName: string): void {
	if (!sessionId) return;
	let pools = sessionAccounts.get(sessionId);
	if (pools === undefined) {
		pools = new Map();
		sessionAccounts.set(sessionId, pools);
		if (sessionAccounts.size > MAX_SESSION_ACCOUNTS) sessionAccounts.delete(sessionAccounts.keys().next().value!);
	}
	const previous = pools.get(poolName);
	pools.delete(poolName);
	pools.set(poolName, accountName);
	if (previous === undefined || previous === accountName) return;
	cleanupSessionResources(sessionId);
	logDebug("pool.session_resources_reset", { pool: poolName, from: previous, to: accountName });
}

/** Point a pool at the account that just served it. A list that is edited afterwards starts from its own first again. */
function setPoolCursor(poolName: string, accountName: string, members: readonly string[]): void {
	if (poolStart(poolName, members) === accountName) return;
	poolCursor.set(poolName, { account: accountName, members: members.join() });
	logDebug("pool.cursor", { pool: poolName, account: accountName });
}

function poolStart(poolName: string, members: readonly string[]): string | undefined {
	const cursor = poolCursor.get(poolName);
	return cursor?.members === members.join() ? cursor.account : undefined;
}

/** Reset rotation state and notices. Tests only. */
export function resetPoolStateForTesting(): void {
	pendingNotices.length = 0;
	findings.sessions.clear();
	lastResolvedAccount = undefined;
	lastAccountByPool.clear();
	poolCursor.clear();
	poolStalls.clear();
	sessionAccounts.clear();
}

/**
 * Why a failed attempt is worth another account, or `undefined` when it is not.
 *
 * `no-status` - the request never produced one: a timeout, or a stream that threw.
 * `transient-status` - the provider answered with a status that says "later".
 * `stream-error` - the request resolved without a 4xx/5xx status and the stream then failed. This is
 * how the Anthropic gateway delivers its client-fingerprint block: an `event: error`
 * inside a 200 response, so no 4xx/5xx status ever exists to match. The observed
 * incident: a pool sat on one account while every retry hit the same block.
 */
export type FailoverReason = "no-status" | "transient-status" | "stream-error" | Spent;

/**
 * The sentence that keeps "credential validation failed" from reading as a bad account.
 *
 * That 503 is the gateway's own check falling over under load, not a rejected token: measured
 * 2026-11-13, 31 in a row across both accounts, everything fine again 35s later. Without the
 * hint the wording sends people to `/accounts` for tokens that never expired.
 */
export function validationHint(body: string): string {
	if (!/credential validation failed/i.test(body)) return "";
	return "\n\npi-multi-account: the gateway could not validate the credential this time; the stored tokens are usually fine, so retry before reaching for /accounts.";
}

export function failoverReason(status: number | undefined, message = ""): FailoverReason | undefined {
	const spent = spentAccount(message);
	if (spent !== undefined) return spent;
	if (status === undefined || status === 0) return "no-status";
	if (FAILOVER_STATUSES.has(status) || status >= 500) return "transient-status";
	return status < 400 ? "stream-error" : undefined;
}

/**
 * Whether a status should move the pool to the next account.
 *
 * The caller still guards on "nothing was streamed yet", so a mid-stream break
 * with a partial answer is not silently replayed on top of what the user has.
 */
export function isFailoverEligible(status: number | undefined, message = ""): boolean {
	return failoverReason(status, message) !== undefined;
}

/** How a failure reads to the user, so a 200-with-error is not "failed (200)". */
export function describeFailureText(reason: FailoverReason, status: number | undefined): string {
	return reason === "no-status"
		? "failed before answering"
		: reason === "stream-error"
			? `answered ${status} then failed on the stream`
			: reason === "transient-status"
				? `failed (${status})`
				: SPENT_WORDS[reason];
}

/**
 * Order the pool's accounts for one request.
 *
 * The definition fixes the order; the rotation cursor fixes the starting
 * point. Accounts before the cursor are still tried — after the ones behind
 * it — so a request only fails when every account failed.
 */
export function planAccountOrder(accounts: string[], startAt?: string): string[] {
	if (startAt === undefined) return [...accounts];
	const index = accounts.indexOf(startAt);
	if (index <= 0) return [...accounts];
	return [...accounts.slice(index), ...accounts.slice(0, index)];
}

/**
 * The account a pool would try first right now, without making a request.
 *
 * The footer needs something to show before the first request of a session:
 * until the pool resolves a credential there is no "current" account, and
 * showing nothing at all hides both the pool and the subscription-billing
 * status. The rotation cursor is honored, so this is the account that will
 * actually serve the next request.
 */
export function poolFirstPick(
	poolName: string,
	state: Pick<ProviderState, "active" | "accounts">,
): string | undefined {
	const definition = readPools().find((pool) => pool.name === poolName);
	if (!definition) return undefined;
	const accounts = expandPoolAccounts(definition, Object.keys(state.accounts), state.active);
	return planAccountOrder(accounts, poolStart(poolName, accounts))[0];
}

/** The surface of the built-in provider the pool delegates to (narrowed for tests). */
export interface BaseStreamHost {
	stream: (model: never, context: never, options: never) => AssistantMessageEventStream;
	streamSimple: (model: never, context: never, options: never) => AssistantMessageEventStream;
}

export interface PoolRuntimeOptions {
	/** Test seam: the provider whose stream functions the pool wraps. Defaults to Pi's built-in Anthropic provider. */
	baseProvider?: BaseStreamHost;
	/** Test seam: the adapter used to refresh credentials. Defaults to the patched Anthropic adapter. */
	refreshAdapter?: Parameters<typeof refreshAccountCredential>[1];
}

export interface PoolRuntime {
	/** Register (or re-register) one user-defined pool as a provider. */
	registerPool(definition: PoolDefinition, models?: ProviderModel[]): void;
	/** Drop a pool's provider registration. */
	unregisterPool(name: string): void;
	/** Provider ids currently registered for pools. */
	registeredPoolNames(): string[];
}

/** Whether pool registration is enabled (PI_MULTI_ACCOUNT_FAILOVER=0 disables). */
export function poolsEnabled(): boolean {
	return process.env.PI_MULTI_ACCOUNT_FAILOVER !== "0";
}

/** Provider ids currently registered for pools in this process. */
const poolProviderNames = findings.names;

/** Whether this provider id was registered as a pool in this process. */
export function isPoolProvider(providerId: string | undefined): boolean {
	return providerId !== undefined && poolProviderNames.has(providerId);
}

/** Footer label for a pool provider: which pool, which account answered. */
export function poolLabel(providerId: string | undefined, account: string): string {
	return providerId !== undefined
		? `${providerId} pool: ${account}`
		: `pool: ${account}`;
}

function errorEvent(message: string, reason: "error" | "aborted" = "error"): AssistantMessageEvent {
	return {
		type: "error",
		reason,
		error: {
			role: "assistant",
			content: [],
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: reason,
			errorMessage: message,
			timestamp: Date.now(),
		},
	} as unknown as AssistantMessageEvent;
}

/**
 * A stream's own failure as pi's "aborted" ending, keeping what it already
 * streamed. The caller stopped the request, so pi must see an abort whatever
 * the inner provider called it: re-reported as an error, a Stop read as a
 * provider failure (PI WEB: "The model provider returned an error").
 */
function asAborted(failure: AssistantMessageEvent): AssistantMessageEvent {
	const error = (failure as { error?: Record<string, unknown> }).error ?? {};
	return { ...failure, type: "error", reason: "aborted", error: { ...error, stopReason: "aborted" } } as unknown as AssistantMessageEvent;
}

export function createPoolRuntime(
	pi: ExtensionAPI,
	store: AccountStore,
	options: PoolRuntimeOptions = {},
): PoolRuntime {
	// The names are every copy's, so only those of deleted pools go: a file that cannot be read deletes none.
	for (const name of poolProviderNames) if (currentPool({ name, accounts: "all" }) === undefined) poolProviderNames.delete(name);
	if (!poolsEnabled()) {
		logInfo("pool.disabled", { reason: "PI_MULTI_ACCOUNT_FAILOVER=0" });
		return {
			registerPool: () => undefined,
			unregisterPool: () => undefined,
			registeredPoolNames: () => [],
		};
	}

	const native = builtinProviders().find((provider) => provider.id === "anthropic");
	if (!native) throw new Error("pi-multi-account: Pi's built-in Anthropic provider is unavailable.");
	const baseProvider = options.baseProvider ?? native;
	const refreshAdapter = options.refreshAdapter ?? anthropicAdapter();

	/**
	 * One request attempt against one account.
	 *
	 * The fetch wrapper is what makes the failure legible: the Anthropic SDK
	 * raises its own error for non-2xx responses, but the status and
	 * `retry-after` are read here, before the SDK wraps the response, so the
	 * failover loop never has to parse error message text.
	 */
	const attempt = (
		kind: StreamKind,
		model: ProviderModel,
		context: unknown,
		options_: Record<string, unknown> | undefined,
		accountName: string,
		credential: OAuthCredential,
	): { events: AssistantMessageEventStream; captured: () => number | undefined } => {
		let seen: number | undefined;
		const realFetch = typeof options_?.fetch === "function" ? (options_.fetch as typeof fetch) : undefined;
		const captureFetch: typeof fetch = async (input, init) => {
			// The SDK has fully merged its headers by now (including its built-in
			// bare `claude-cli/<version>` UA) — the last point where the wire UA
			// can be synced with the billing header's cc_version.
			const fixedInit = init
				? { ...init, headers: new Headers(init.headers ?? undefined) }
				: { headers: new Headers() };
			const requestHeaders = fixedInit.headers as Headers;
			const uaBefore = requestHeaders.get("user-agent") ?? undefined;
			applyUserAgentOverride(requestHeaders);
			const uaAfter = requestHeaders.get("user-agent") ?? undefined;
			if (uaAfter !== uaBefore) {
				logDebug("request.user_agent", { account: accountName, before: uaBefore, after: uaAfter });
			}
			const response = await (realFetch ?? globalThis.fetch)(input, fixedInit as RequestInit);
			seen = response.status;
			return response;
		};
		// A pool call can arrive with no payload hook at all, so the pool adds its own
		// on top of whatever the runtime already attached.
		const streamOptions = attachShaping({
			...(options_ ?? {}),
			apiKey: credential.access,
			fetch: captureFetch,
		});
		const events =
			kind === "stream"
				? baseProvider.stream(model as never, context as never, streamOptions as never)
				: baseProvider.streamSimple(model as never, context as never, streamOptions as never);
		return { events, captured: () => seen };
	};

	/**
	 * Resolve one account's access token, refreshing suspect/expiring
	 * credentials under the shared store lock. Returns undefined when the
	 * account cannot produce a credential right now (gone, or a lapsed token
	 * whose refresh keeps failing) — the pool just moves on to the next
	 * account. A token that still has life is served through a recorded backoff.
	 */
	const resolveAccount = async (
		accountName: string,
		signal: AbortSignal | undefined,
		poolName?: string,
		failures?: Map<string, string>,
	): Promise<OAuthCredential | undefined> => {
		try {
			const state = await store.readProviderAsync("anthropic");
			storeObserver("anthropic").observe(state, `pool.resolve:${accountName}`);
			let credential = state.accounts[accountName];
			if (!credential) {
				logDebug("pool.account_unavailable", { account: accountName, reason: "no stored credential" });
				return undefined;
			}
			// Both credential shapes exit through `served`, so the 401 handler's
			// `lastPoolAccount` attribution (src/index.ts) and the credential log
			// see a key profile too.
			const served = (resolved: OAuthCredential): OAuthCredential => {
				logDebug("pool.request_credential", {
					account: accountName,
					storedActive: state.active,
					credential: credentialSummary(resolved),
				});
				lastResolvedAccount = accountName;
				if (poolName !== undefined) lastAccountByPool.set(poolName, accountName);
				return resolved;
			};
			if (credential.type === "api_key") return served(wireCredential(credential));
			const expired = credential.expires <= Date.now() + REFRESH_SKEW_MS;
			const suspect = isCredentialSuspect("anthropic", accountName);
			// A refresh inside its recorded backoff is not attempted again: a token endpoint that
			// keeps failing would otherwise be paid for on every request. The reason is passed on
			// instead, so the breakdown still names the account. Only a permanent failure
			// (`invalid_grant`: the refresh token is expired or revoked) gets the re-login advice,
			// because that alone is what a retry cannot fix; a re-login writes a new token, which no
			// longer matches the failed fingerprint and lifts the backoff by itself. The sweep reads
			// the same backoff on the same terms.
			const blockedUntil = refreshBlockedUntil("anthropic", accountName, credential, Date.now());
			if (blockedUntil !== undefined) {
				const detail = refreshFailureDetail("anthropic", accountName, credential) ?? "credential refresh keeps failing";
				logDebug("pool.credential_blocked", { account: accountName, detail, retryAt: new Date(blockedUntil).toISOString() });
				failures?.set(
					accountName,
					refreshFailurePermanent("anthropic", accountName, credential) ? `${detail} (re-login this account in /accounts)` : detail,
				);
				// The stored token still has life: serve it rather than leave the account out of the pool for
				// the whole backoff. A token the provider really killed only costs one more 401, which fails
				// over, and the record above still says what is wrong.
				if (credential.expires > Date.now()) return served(wireCredential(credential));
				return undefined;
			}
			if (suspect || expired) {
				credential = await refreshAccountCredential(
					store,
					refreshAdapter,
					accountName,
					credential,
					Date.now(),
					{ force: suspect },
				);
			}
			signal?.throwIfAborted();
			return served(credential);
		} catch (error) {
			if (signal?.aborted) return undefined;
			const detail = errorMessage(error);
			logError("pool.resolve_failed", { account: accountName, detail });
			failures?.set(accountName, detail);
			return undefined;
		}
	};

	/** Read on every use: PI WEB keeps the provider it was given at startup, while pools are edited and accounts renamed. A deleted pool has no members. */
	const current = (registered: PoolDefinition): PoolDefinition => currentPool(registered) ?? { ...registered, accounts: [] };

	const runPool = (
		registered: PoolDefinition,
		kind: StreamKind,
		model: ProviderModel,
		context: unknown,
		options_: Record<string, unknown> | undefined,
	): AssistantMessageEventStream => {
		const definition = current(registered);
		const outer = createAssistantMessageEventStream();
		void (async () => {
			const signal = options_?.signal as AbortSignal | undefined;
			let state: ProviderState;
			try {
				state = await store.readProviderAsync("anthropic");
			} catch (error) {
				// No store, no pool: surface a clear failure instead of a hang.
				outer.push(errorEvent(`pi-multi-account: account store unreadable: ${errorMessage(error)}`));
				outer.end();
				return;
			}
			const members = expandPoolAccounts(definition, Object.keys(state.accounts), state.active);
			const accounts = planAccountOrder(members, poolStart(definition.name, members));
			if (accounts.length === 0) {
				outer.push(
					errorEvent(
						`pi-multi-account: pool "${definition.name}" has no usable accounts. ` +
							"Add accounts with /accounts, or edit the pool with /pool-add.",
					),
				);
				outer.end();
				return;
			}

			// Slow a retry storm down before adding to it. pi retries the failed turn
			// itself, so this is the only point where a streak is still visible.
			const pause = poolStallPauseMs(definition.name);
			if (pause > 0) {
				logInfo("pool.stall_pause", { pool: definition.name, calls: poolStallCount(definition.name), ms: pause });
				await stallPause(pause, signal);
				if (signal?.aborted) {
					outer.push(errorEvent("Request was aborted", "aborted"));
					outer.end();
					return;
				}
			}

			let lastFailure: AssistantMessageEvent | undefined;
			// What the loop tried and what each account answered. This is the only
			// place this context exists: the surfaced error is a bare provider
			// message like `503 {"message":"Upstream timeout"}`, which cannot
			// answer "which account, why" without it.
			const tried: Array<{ account: string; status: number | undefined; detail: string }> = [];
			// Why each account could not even be resolved, so an unreachable
			// endpoint does not read as "your accounts need a re-login".
			const resolveFailures = new Map<string, string>();
			// The session is asked once per request, not once per attempt.
			const sessionId = typeof options_?.sessionId === "string" ? options_.sessionId : undefined;
			let lastReason: FailoverReason | undefined;
			let passes = 0;
			for (;;) {
				passes += 1;
				for (let index = 0; index < accounts.length; index += 1) {
				const accountName = accounts[index]!;
				if (signal?.aborted) break;
				const credential = await resolveAccount(accountName, signal, definition.name, resolveFailures);
				if (!credential) continue;

				useAccountForSession(definition.name, sessionId, accountName);
				const { events, captured } = attempt(kind, model, context, options_, accountName, credential);
				let sawContent = false;
				let heldStart: AssistantMessageEvent | undefined;
				let failure: AssistantMessageEvent | undefined;
				/**
				 * Forward one event, holding the engine's synthetic `start` back.
				 *
				 * pi-ai emits `start` as soon as the response headers arrive, before the body
				 * can still fail, so an attempt that dies on the first SSE event would look
				 * like it had already streamed - and its `start` would be followed by a second
				 * one after the retry. Holding it makes "nothing was streamed yet" mean what
				 * it says: the next account starts the answer, not continues one.
				 */
				const forward = (event: AssistantMessageEvent): void => {
					if (event.type === "start") {
						heldStart = event;
						return;
					}
					if (heldStart) {
						outer.push(heldStart);
						heldStart = undefined;
					}
					sawContent = true;
					outer.push(event);
				};
				try {
					for await (const event of events) {
						if (event.type === "error") {
							failure = event;
							break;
						}
						forward(event);
					}
				} catch (error) {
					// The inner stream itself threw (unexpected): treat as a failure
					// with no captured status, so it only fails over while untouched.
					failure = errorEvent(errorMessage(error), signal?.aborted ? "aborted" : "error");
				}

				if (!failure) {
					// The iteration forwarded every event including the completing
					// `done`, which has already resolved the outer stream's result.
					// The account that worked becomes the next request's starting
					// point: rotation only moves on failure.
					setPoolCursor(definition.name, accountName, members);
					notePoolSuccess(definition.name);
					const responded = sawContent || heldStart !== undefined;
					if (heldStart) outer.push(heldStart);
					if (!responded) {
						// Defensive: a stream that ended without any event at all.
						outer.push(errorEvent(`pi-multi-account: account "${accountName}" produced no response.`));
					}
					outer.end();
					return;
				}

				// Anything that streamed means the provider really answered, so the
				// "nothing works anywhere" streak is over even though this attempt
				// still failed. Set by `forward`, so it is false for a response that
				// died on its very first event.
				if (sawContent) notePoolSuccess(definition.name);

				const capturedStatus = captured();
				const errorBody = (failure as { error?: { errorMessage?: string } }).error;
				const errorStatus = capturedStatus ?? statusFromMessage(errorBody?.errorMessage ?? "");
				const failureMessage = errorBody?.errorMessage ?? "";
				tried.push({ account: accountName, status: errorStatus, detail: failureMessage });
				const aborted = signal?.aborted === true || (failure as { reason?: string }).reason === "aborted";
				if (aborted) {
					// The caller stopped the request (pi's Stop). That is not this
					// account failing, so it ends as pi's own abort, keeping the text
					// already streamed, instead of being re-reported as an error.
					outer.push(asAborted(failure));
					outer.end();
					return;
				}
				const eligible = !sawContent && isFailoverEligible(errorStatus, failureMessage);
				if (!eligible) {
					// Non-failover errors are pushed verbatim elsewhere, but the
					// account attribution must still reach the user: a bare 400 or
					// 503 says nothing about which credential produced it.
					// Logged with both conditions, because "it did not fail over" alone
					// cannot be told apart from "the pool never tried".
					logInfo("pool.rejected", {
						pool: definition.name,
						account: accountName,
						status: errorStatus,
						reason: failoverReason(errorStatus, failureMessage),
						sawContent,
						accounts: accounts.length,
						detail: failureMessage.slice(0, 160) || undefined,
					});
					outer.push(errorEvent(`${failureMessage}\n\npi-multi-account: pool "${definition.name}", account "${accountName}".`));
					outer.end();
					return;
				}

				// A rejected token still gets marked for refresh: that is credential
				// health, not rotation policy — it is what lets the account come
				// back on its own the next time the rotation reaches it.
				const reason = failoverReason(errorStatus, failureMessage)!;
				if (errorStatus === 401 || errorStatus === 403) {
					markCredentialSuspect("anthropic", accountName, `provider answered ${errorStatus}`);
				} else if (reason === "out-of-credit") {
					// Billing health, like a rejected token: the account comes back on its
					// own once it is topped up, and until then the rotation skips it.
					markCredentialSuspect("anthropic", accountName, "out of credit");
				}
				lastFailure = failure;
				lastReason = reason;
				const next = accounts[index + 1];
				// Move the rotation on, so the next request starts at the account
				// this one is about to try instead of failing here again.
				if (next !== undefined) setPoolCursor(definition.name, next, members);
				logInfo("pool.failover", {
					pool: definition.name,
					from: accountName,
					to: next ?? "(none)",
					status: errorStatus,
					reason,
					attempt: index + 1,
					of: accounts.length,
					detail: failureMessage.slice(0, 200) || undefined,
				});
				// A failover that has somewhere to go is routine - the whole point of
				// the pool is that a 429 moves to the next account, and announcing each
				// one buried the notices that mattered. A spent account is not routine:
				// another one pays from here on, and this one waits for its reset (#16).
				// Neither is running out of accounts.
				park({
					message: `Pool "${definition.name}": account "${accountName}" ${describeFailureText(reason, errorStatus)}; ${next === undefined ? "no other account available" : `trying "${next}" next`}.`,
					level: next !== undefined && spentAccount(failureMessage) === undefined ? "info" : "warning",
					provider: definition.name,
					session: sessionId,
				});
			}

			if (signal?.aborted) break;
			if (passes >= MAX_PASSES || lastReason !== "stream-error" || lastFailure === undefined) break;
			logInfo("pool.retry_pass", { pool: definition.name, pass: passes + 1, accounts: accounts.length });
		}

			// Every account failed (or none could resolve). Report the last real
			// provider error, or an honest summary when none ever got that far.
			// An aborted loop reports the abort, not a pool-wide failure, even
			// when an account failed over before the caller stopped it.
			if (signal?.aborted) {
				outer.push(errorEvent("Request was aborted", "aborted"));
				outer.end();
				return;
			}
			if (lastFailure) {
				// Append the per-account breakdown: the raw provider error alone
				// ("503 Upstream timeout") cannot show whether one account or the
				// whole pool is down, which is the first question anyone asks.
				// One line per account with the last thing it answered: a second pass
				// must not read as twice the accounts.
				const perAccount = [...new Map(tried.map((t) => [t.account, t])).values()];
				// Accounts that never produced a credential are part of the story: a trace
				// listing only the ones that reached the provider understates the pool.
				for (const [account, detail] of resolveFailures) {
					if (!perAccount.some((entry) => entry.account === account)) {
						perAccount.push({ account, status: undefined, detail: `no credential: ${detail}` });
					}
				}
				const trace = perAccount
					.map((t) => `"${t.account}" → ${t.status ?? "error"}${t.detail ? `: ${t.detail.slice(0, 120)}` : ""}`)
					.join("; ");
				const body = (lastFailure as { error?: { errorMessage?: string } }).error?.errorMessage ?? "";
				const walked = passes > 1 ? ` in ${passes} passes` : "";
				notePoolFailure(definition.name);
				const stall = poolStallCount(definition.name);
				const pause = poolStallPauseMs(definition.name);
				const stallNote =
					pause > 0
						? `\n\npi-multi-account: ${stall} consecutive requests failed on every account; waiting ${Math.round(pause / 1000)}s before the next.`
						: "";
				const validationNote = validationHint(body);
				outer.push(
					errorEvent(
						`${body}${validationNote}\n\npi-multi-account: pool "${definition.name}" tried ${perAccount.length} account(s)${walked}: ${trace}.${stallNote}`,
					),
				);
				outer.end();
				return;
			}
			// Counted like any other all-account failure: to the user this is the same
			// "the pool is not answering" as a provider error, and it must not be the
			// one failure shape that never opens the pace valve.
			notePoolFailure(definition.name);
			const resolveDetails = [...resolveFailures.values()];
			const unreachable =
				resolveDetails.length > 0 &&
				resolveDetails.length === accounts.length &&
				resolveDetails.every(isEndpointTrouble);
			outer.push(
				errorEvent(
					unreachable
						? `pi-multi-account: could not refresh any of the ${accounts.length} account(s) in pool "${definition.name}" past the Anthropic token endpoint: ${resolveDetails[0]?.slice(0, 160) ?? "endpoint error"}. The stored tokens are not the problem: check the connection or the endpoint, and /accounts only if it persists.`
						: `pi-multi-account: every account in pool "${definition.name}" failed to resolve a credential. Check /accounts.`,
				),
			);
			outer.end();
		})();
		return outer;
	};



	/** Credential resolution for a custom-named pool provider. */
	const poolApiKeyAuth = (definition: PoolDefinition) => ({
		name: `${definition.name} pool account`,
		async check({ signal }: { signal: AbortSignal }) {
			signal.throwIfAborted();
			const state = await store.readProviderAsync("anthropic");
			return expandPoolAccounts(current(definition), Object.keys(state.accounts), state.active).length > 0
				? { type: "api_key" as const, source: `pi-accounts:${definition.name}` }
				: undefined;
		},
		async resolve({ signal }: { signal: AbortSignal }) {
			const t0 = Date.now();
			const abortReason = () => String((signal.reason as { message?: string })?.message ?? signal.reason).slice(0, 120);
			logInfo("diag.auth_resolve_entered", { pool: definition.name, alreadyAborted: signal.aborted, reason: signal.aborted ? abortReason() : undefined });
			try {
				signal.throwIfAborted();
				// The stream wrapper picks the account per request; this resolution
				// only tells pi the provider is configured, and hands the turn the
				// first pick for anything that inspects the key before streaming.
				const state = await store.readProviderAsync("anthropic");
				logInfo("diag.auth_resolve_store_read", { pool: definition.name, elapsedMs: Date.now() - t0 });
				const accounts = expandPoolAccounts(current(definition), Object.keys(state.accounts), state.active);
				for (const accountName of accounts) {
					const credential = await resolveAccount(accountName, signal, definition.name);
					logInfo("diag.auth_resolve_account", { pool: definition.name, account: accountName, ok: credential !== undefined, elapsedMs: Date.now() - t0 });
					if (credential) return { auth: { apiKey: credential.access }, source: `pi-accounts:${accountName}` };
				}
				logError("pool.unresolved", { pool: definition.name, reason: "no usable account credential" });
				return undefined;
			} catch (error) {
				logError("diag.auth_resolve_threw", { pool: definition.name, elapsedMs: Date.now() - t0, aborted: signal.aborted, reason: signal.aborted ? abortReason() : errorMessage(error) });
				throw error;
			}
		},
	});

	/**
	 * The active account's access token, read straight from the store file.
	 *
	 * pi 0.87 composes a native override through the built-in provider's auth: it
	 * reads the extension's own `apiKey` as a *config value* - a string - and an
	 * extension-supplied `auth.apiKey` method is no longer consulted on that
	 * path. Without a key here the aggregate is "not configured" the moment the
	 * native `/login anthropic` credential leaves auth.json, and every pooled
	 * request dies with `Provider is not configured: anthropic` even though the
	 * accounts are healthy.
	 *
	 * A synchronous peek keeps registration synchronous, which is what lets
	 * `pi -p --model anthropic/...` resolve before the first session starts. The
	 * store's own async read stays authoritative for resolution; this only seeds
	 * the key pi checks, and the pool swaps accounts per request regardless.
	 */




	const registerProviderFor = (definition: PoolDefinition, models: ProviderModel[]): void => {
		const isNativeOverride = definition.name === NATIVE_POOL_NAME;
		const stream = (kind: StreamKind) => (model: unknown, context: unknown, opts: unknown) => {
			// Every provider here is an Anthropic one, and Anthropic's validator
			// refuses integer bounds that everyone else accepts; see
			// provider-schema.ts. This runs before the base stream converts the
			// request, which is the last point the schemas can still be changed.
			const diagRemoved = stripRefusedBoundsInMessages((context as { messages?: unknown } | undefined)?.messages);
			if (diagRemoved > 0) logInfo("schema.bounds_stripped", { pool: definition.name, kind, removed: diagRemoved });
			// Forensics: proves whether the composer actually routed the turn to
			// the pool. Its absence in a failing turn is the binary answer to
			// "was the pool even in the loop".
			const sig = (opts as { signal?: AbortSignal } | undefined)?.signal;
			logInfo("diag.pool_stream_entered", {
				pool: definition.name,
				kind,
				model: (model as ProviderModel)?.id,
				hasSignal: sig !== undefined,
				alreadyAborted: sig?.aborted ?? null,
				abortReason: sig?.aborted ? String((sig.reason as { message?: string })?.message ?? sig.reason).slice(0, 120) : undefined,
				optKeys: Object.keys((opts ?? {}) as object),
			});
			if (sig && !sig.aborted) {
				const at = Date.now();
				sig.addEventListener("abort", () => {
					logInfo("diag.pool_signal_aborted", {
						pool: definition.name,
						elapsedMs: Date.now() - at,
						reason: String((sig.reason as { message?: string })?.message ?? sig.reason).slice(0, 120),
						stack: (new Error().stack ?? "").split("\n").slice(1, 9).join(" | ").slice(0, 600),
					});
				}, { once: true });
			}
			return runPool(definition, kind, model as ProviderModel, context as never, (opts ?? {}) as Record<string, unknown>);
		};
		if (isNativeOverride) {
			// The user explicitly chose the native id: inherit everything,
			// replace only the request entry points — except the OAuth auth
			// method, which is deliberately dropped.
			//
			// Why: pi resolves a provider's credential before it ever calls
			// stream, and resolveProviderAuth prefers a *stored* credential over
			// everything else:
			//
			//   const stored = await readCredential(credentials, provider.id);
			//   if (stored?.type === "oauth" && provider.auth.oauth) return resolveStoredOAuth(...)
			//
			// pi-accounts normally shadows that with a runtime api key, but the
			// override is only installed once its session hooks have run. In the
			// window before that — and whenever pi-accounts itself fails — the
			// stored credential wins. On a machine whose native `/login anthropic`
			// credential has gone stale, that path throws
			// `invalid_grant: Refresh token not found or invalid` and takes the
			// whole provider down, pool included: three healthy pooled accounts
			// never get a chance, because resolution failed before stream.
			//
			// The pool does not need that credential — it resolves and refreshes
			// its own accounts per request — so it must not advertise the auth
			// method that makes the dead one reachable. `/login anthropic` moves
			// to `/accounts`, which is where account management belongs once this
			// extension is installed.
			//
			pi.unregisterProvider(NATIVE_POOL_NAME);
			// Registered under the pool's own name, never as an object form: that form
			// routes to pi's `registerNativeProvider`, which composes auth from the
			// built-in provider and never consults this extension's. The named form is
			// the one pi's configuration layer and its API routing read, and `api` is
			// required on it once a custom stream is supplied.
			pi.registerProvider(definition.name, {
				api: "anthropic-messages",
				...(native as Provider),
				// Visible marker: if the model picker shows "anthropic (pool)",
				// this registration is the live provider; plain "anthropic" means
				// the built-in survived and the pool never took over.
				name: "anthropic (pool)",
				apiKey: activeAnthropicToken() ?? "pi-accounts",				auth: { apiKey: poolApiKeyAuth(definition) },
				stream: stream("stream"),
				streamSimple: stream("streamSimple"),
			} as unknown as Parameters<typeof pi.registerProvider>[1]);
			// The built-in object is patched as well, and this is the part that matters for `pi -p`.
			//
			// A named registration is composed against this object, so the composer takes the
			// built-in's `auth.apiKey` as the method it resolves through (`inherited`) and reads the
			// built-in's stream as the request entry point. Left alone, the extension's own account
			// resolution is never called: the CLI prepared the request, opened no connection and
			// printed nothing, while the alias providers - which have no built-in to compose against -
			// worked. Patching the object the composer reads is what puts the pool's accounts back
			// in the path, on every host, without a second registration to fight over the id.
			Object.assign(native, { auth: { apiKey: poolApiKeyAuth(definition) } });
			// The streams are NOT patched onto it: `runPool` reaches the real API by
			// calling the base provider's stream, and that base is this very object,
			// so patching it made the pool call itself - thousands of times per
			// request, and the command never returned.
		} else {
			const aliasModels = models.map((model) => ({
				...model,
				api: model.api!,
				provider: definition.name,
				baseUrl: "https://api.anthropic.com",
			}));
			pi.unregisterProvider(definition.name);
			// The provider object, like an account alias or a chain. The named form
			// takes a `models` array and knows nothing of `getModels` or `auth`, so
			// a pool registered that way listed no model and could not be chosen.
			pi.registerProvider({
				id: definition.name,
				name: definition.name,
				baseUrl: "https://api.anthropic.com",
				headers: { "user-agent": buildUserAgent() },
				auth: { apiKey: poolApiKeyAuth(definition) },
				// A deleted pool lists nothing, also where its registration cannot be taken back.
				getModels: () => (currentPool(definition) === undefined ? [] : aliasModels),
				stream: stream("stream"),
				streamSimple: stream("streamSimple"),
			} as unknown as Provider);
		}

		poolProviderNames.add(definition.name);
		logInfo("pool.registered", { name: definition.name, accounts: definition.accounts, nativeOverride: isNativeOverride });
	};

	return {
		registerPool(definition, models) {
			registerProviderFor(definition, models ?? (builtinAnthropicModels() as unknown as ProviderModel[]));
		},
		unregisterPool(name) {
			pi.unregisterProvider(name);
			poolProviderNames.delete(name);
		},
		registeredPoolNames() {
			return [...poolProviderNames];
		},
	};
}

/** Last-resort status extraction from an SDK error message ("429 {…}"). */
function statusFromMessage(message: string): number | undefined {
	const match = message.match(/^\s*(\d{3})\b/);
	if (!match) return undefined;
	const status = Number.parseInt(match[1]!, 10);
	return Number.isFinite(status) ? status : undefined;
}
