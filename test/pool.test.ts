/**
 * Pool behavior: ordering, cooldowns, definition expansion, and end-to-end
 * failover through a stub provider whose requests go through the fetch the
 * pool injects — the same channel the real Anthropic SDK would use, so status
 * capture is exercised too. Pool definitions are user-created
 * (/pool-create), so registration is driven by explicit definitions here.
 */
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "pi-multi-account-pool-home-"));
process.env.HOME = home;
delete process.env.PI_CODING_AGENT_DIR;
const logFile = join(home, "pool.log");
process.env.PI_MULTI_ACCOUNT_LOG = "info";
process.env.PI_MULTI_ACCOUNT_LOG_FILE = logFile;

import assert from "node:assert/strict";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { AccountStore } from "@narumitw/pi-accounts/src/account-store.ts";
import type { AccountProviderAdapter } from "@narumitw/pi-accounts/src/oauth.ts";
import { InMemoryAccountStorageBackend } from "@narumitw/pi-accounts/src/storage.ts";
import {
	createAssistantMessageEventStream,
	registerSessionResourceCleanup,
	type AssistantMessageEvent,
	type AssistantMessageEventStream,
} from "@earendil-works/pi-ai";
import { sendPoolBack } from "../src/core/pool-start.ts";
import { isCredentialSuspect, markCredentialSuspect as markSuspect, refreshAccountCredential, refreshBlockedUntil, resetRefreshFailuresForTesting, resetSuspectCredentialsForTesting } from "../src/refresh.ts";
import {
	createPoolRuntime,
	drainPoolNotices,
	failoverReason,
	isFailoverEligible,
	isPoolProvider,
	lastPoolAccount,
	planAccountOrder,
	poolFirstPick,
	poolsEnabled,
	poolStallCount,
	poolStallPauseMs,
	resetPoolStateForTesting,
	sessionOpened,
	useAccountForSession,
	validationHint,
	type BaseStreamHost,
} from "../src/pool.ts";
import {
	addAccountToPool,
	checkPoolName,
	deletePool,
	expandPoolAccounts,
	NATIVE_POOL_NAME,
	readPools,
	resetPoolsFileForTesting,
	upsertPool,
} from "../src/pools-store.ts";

/** Log entries of one kind, read back from the file the extension actually writes. */
function logEvents(event: string): Record<string, unknown>[] {
	let raw: string;
	try {
		raw = readFileSync(logFile, "utf8");
	} catch {
		return [];
	}
	return raw
		.split("\n")
		.filter((line) => line.trim().length > 0)
		.map((line) => JSON.parse(line) as Record<string, unknown>)
		.filter((entry) => entry.event === event);
}

const HOUR = 60 * 60 * 1000;

/** A refresh adapter no test expects to reach: every runtime gets one injected. */
let unexpectedRefreshes = 0;
const testAdapter = {
	id: "anthropic",
	displayName: "Anthropic",
	oauth: {
		refresh: async () => {
			unexpectedRefreshes += 1;
			throw new Error("unexpected refresh in test");
		},
	},
} as unknown as AccountProviderAdapter;

async function makeStore(active: string, names: string[]): Promise<AccountStore> {
	const store = new AccountStore(new InMemoryAccountStorageBackend());
	const accounts: Record<string, { type: "oauth"; access: string; refresh: string; expires: number }> = {};
	for (const [index, name] of names.entries()) {
		accounts[name] = { type: "oauth", access: `access-${name}`, refresh: `refresh-${name}`, expires: Date.now() + 4 * HOUR + index };
	}
	await store.updateProviderAsync("anthropic", async () => ({ active, accounts }));
	return store;
}

// ---------------------------------------------------------------------------
// Pool definitions (pools-store.ts)
// ---------------------------------------------------------------------------

resetPoolsFileForTesting();
assert.deepEqual(readPools(), [], "a missing file means no pools");

// Name rules: pool ids are user-chosen provider ids, so they must stay clear
// of the per-account alias prefix and be sane provider-id material.
assert.equal(checkPoolName("claude-pool").ok, true);
assert.equal(checkPoolName("Anthropic_All.1").ok, true);
assert.equal(checkPoolName("anthropic-work").ok, false, "the anthropic- prefix belongs to per-account aliases");
assert.equal(checkPoolName("anthropic").ok, true, "the native override is an explicit, allowed choice");
assert.equal(checkPoolName("").ok, false);
assert.equal(checkPoolName("a/b").ok, false);
assert.equal(NATIVE_POOL_NAME, "anthropic");

// Definitions persist and replace by name.
upsertPool({ name: "work-pool", accounts: ["work", "personal"] });
upsertPool({ name: "everything", accounts: "all" });
assert.deepEqual(readPools().map((pool) => pool.name), ["work-pool", "everything"]);
upsertPool({ name: "work-pool", accounts: ["personal"] });
assert.deepEqual(readPools(), [{ name: "work-pool", accounts: ["personal"] }, { name: "everything", accounts: "all" }]);
assert.equal(deletePool("work-pool"), true);
assert.equal(deletePool("work-pool"), false);
assert.deepEqual(readPools().map((pool) => pool.name), ["everything"]);

// Adding from /accounts: appends, keeps order, and reports the two no-ops instead of
// rewriting a pool that already covers the account.
upsertPool({ name: "chain", accounts: ["work"] });
assert.equal(addAccountToPool("chain", "personal"), "added");
assert.deepEqual(readPools().find((pool) => pool.name === "chain")?.accounts, ["work", "personal"], "appended, order kept");
assert.equal(addAccountToPool("chain", "personal"), "present", "a second add is a no-op");
assert.equal(addAccountToPool("everything", "personal"), "all", "an \"all\" pool already follows every account");
assert.deepEqual(readPools().find((pool) => pool.name === "everything")?.accounts, "all", "and is not frozen into a list");
assert.equal(addAccountToPool("gone", "personal"), "unknown");
resetPoolsFileForTesting();

// Expansion: "all" follows the store (active first), explicit lists keep
// their order and silently drop accounts that have vanished.
{
	const store = await makeStore("b", ["a", "b", "c"]);
	const state = await store.readProviderAsync("anthropic");
	assert.deepEqual(
		expandPoolAccounts({ name: "p", accounts: "all" }, Object.keys(state.accounts), state.active),
		["b", "a", "c"],
	);
	assert.deepEqual(
		expandPoolAccounts({ name: "p", accounts: ["c", "a", "gone"] }, Object.keys(state.accounts), state.active),
		["c", "a"],
	);
}
resetPoolsFileForTesting();

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

// Order: the definition fixes the order, the rotation cursor fixes the start.
// Accounts before the cursor still get tried, after the ones behind it, so a
// request only fails when every account failed.
resetPoolStateForTesting();
assert.deepEqual(planAccountOrder(["a", "b", "c"]), ["a", "b", "c"], "no cursor keeps the definition order");
assert.deepEqual(planAccountOrder(["a", "b", "c"], "b"), ["b", "c", "a"], "the cursor rotates the list");
assert.deepEqual(planAccountOrder(["a", "b", "c"], "a"), ["a", "b", "c"], "a cursor on the first entry is a no-op");
assert.deepEqual(planAccountOrder(["a", "b", "c"], "gone"), ["a", "b", "c"], "an unknown cursor is ignored");
assert.deepEqual(planAccountOrder([], "a"), [], "an empty pool stays empty");

// Status classification.
assert.equal(failoverReason(undefined), "no-status");
assert.equal(failoverReason(429), "transient-status");
assert.equal(failoverReason(522), "transient-status", "every 5xx, a proxy's own ones included");
assert.equal(
	failoverReason(200),
	"stream-error",
	"a 2xx that then failed on the stream is how the gateway delivers its client-fingerprint block",
);
assert.equal(failoverReason(400), undefined, "a request problem is not an account problem");
// Anthropic answers an exhausted key balance with a 400, which is an account problem.
const OUT_OF_CREDIT_BODY =
	'400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits."}}';
assert.equal(failoverReason(400, OUT_OF_CREDIT_BODY), "out-of-credit", "an empty balance must move the pool on");
assert.equal(failoverReason(400, "messages: field required"), undefined, "another 400 stays a request problem");
assert.equal(isFailoverEligible(400, OUT_OF_CREDIT_BODY), true);
assert.equal(failoverReason(402, "payment required"), "transient-status", "a bare payment-required answer is account-level on its own");
assert.equal(failoverReason(402, "insufficient_quota"), "out-of-credit", "the OpenAI wording counts too");
assert.equal(failoverReason(400, "You're out of extra usage. Add more at claude.ai/settings/usage"), "out-of-quota", "a spent plan is the account's, whatever status says so (#16)");
assert.equal(failoverReason(400, "unknown preset in request"), undefined, "a word that only contains \"reset in\" is not a spent window");
assert.equal(failoverReason(301), "stream-error", "a resolved 3xx that then failed is still a stream error");
assert.equal(failoverReason(0), "no-status", "a literal 0 means the request never answered");
assert.equal(isFailoverEligible(429), true);
assert.equal(isFailoverEligible(401), true);
assert.equal(isFailoverEligible(529), true);
assert.equal(
	isFailoverEligible(200),
	true,
	"a 200-with-error has no status in the 4xx/5xx family to match, so it must be eligible on its own",
);
assert.equal(isFailoverEligible(400), false, "a bad request is not worth another account");
assert.equal(
	isFailoverEligible(undefined),
	true,
	"no status means the request never answered - a timeout, or a stream that threw - which is exactly what a pool is for",
);

// ---------------------------------------------------------------------------
// Failover through a stub provider
// ---------------------------------------------------------------------------

interface FakeStep {
	status: number;
	/** Response body; the default is a rate-limit error. */
	body?: unknown;
	retryAfter?: string;
	/** Text streamed before the response completes; omitted = request-level failure. */
	text?: string;
	/** Fail *after* content was streamed: must not be retried. */
	errorAfterContent?: string;
	/** Fail on the stream from a 2xx *before* any content: the gateway's block shape. */
	errorOnStream?: string;
	/** The request itself throws (no response, so no status). */
	fetchError?: string;
}

interface FakeOptions {
	fetch: typeof fetch;
	signal?: AbortSignal;
	apiKey?: string;
}

/**
 * A provider stub that performs its "request" through the fetch the pool
 * injects, exactly like the Anthropic SDK does: the scripted responses are
 * what the injected fetch returns, and the stub reacts to their status the
 * way pi-ai reacts to the SDK result — non-2xx becomes an error event before
 * any content, 2xx streams the scripted text and completes.
 */
function makeFakeProvider(script: FakeStep[]): BaseStreamHost & { requests: FakeOptions[] } {
	const requests: FakeOptions[] = [];
	const responseFor = (step: FakeStep): Response => {
		const headers = new Headers({ "content-type": "application/json" });
		if (step.retryAfter !== undefined) headers.set("retry-after", step.retryAfter);
		const body = step.body ?? { type: "error", error: { type: "rate_limit_error", message: "slow down" } };
		return new Response(JSON.stringify(body), {
			status: step.status,
			headers,
		});
	};
	const runStep = (options: FakeOptions): AssistantMessageEventStream => {
		const step = script[Math.min(requests.length - 1, script.length - 1)]!;
		const stream = createAssistantMessageEventStream();
		void (async () => {
			// The pool wraps the caller's fetch; this call is the "HTTP request",
			// served from the script — never from the network.
			let response: Response;
			try {
				response = await options.fetch("https://api.anthropic.com/v1/messages", { method: "POST", body: "{}" });
			} catch (error) {
				// pi-ai catches a failed request and reports it as one error event.
				stream.push({
					type: "error",
					reason: "error",
					error: {
						role: "assistant",
						content: [],
						usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
						stopReason: "error",
						errorMessage: (error as Error).message,
						timestamp: Date.now(),
					},
				} as unknown as AssistantMessageEvent);
				stream.end();
				return;
			}
			void options.signal;
			if (response.status >= 400) {
				stream.push({
					type: "error",
					reason: "error",
					error: {
						role: "assistant",
						content: [],
						usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
						stopReason: "error",
						errorMessage: `${response.status} {"type":"error","error":{"type":"rate_limit_error"}}`,
						timestamp: Date.now(),
					},
				} as unknown as AssistantMessageEvent);
				stream.end();
				return;
			}
			const message = {
				role: "assistant",
				content: [{ type: "text", text: step.text ?? "" }],
				usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				stopReason: "stop",
				timestamp: Date.now(),
			};
			if (step.errorOnStream !== undefined) {
				// Exactly what pi-ai does with an `event: error` SSE line: `start` once
				// the headers arrive, then one error event and no content.
				stream.push({ type: "start", partial: message } as unknown as AssistantMessageEvent);
				stream.push({
					type: "error",
					reason: "error",
					error: { ...message, stopReason: "error", errorMessage: step.errorOnStream },
				} as unknown as AssistantMessageEvent);
				stream.end();
				return;
			}
			if (step.errorAfterContent !== undefined) {
				stream.push({ type: "start", partial: message } as unknown as AssistantMessageEvent);
				stream.push({ type: "text_start", contentIndex: 0, partial: message } as unknown as AssistantMessageEvent);
				stream.push({
					type: "error",
					reason: "error",
					error: { ...message, stopReason: "error", errorMessage: step.errorAfterContent },
				} as unknown as AssistantMessageEvent);
				stream.end();
				return;
			}
			stream.push({ type: "start", partial: message } as unknown as AssistantMessageEvent);
			stream.push({ type: "text_start", contentIndex: 0, partial: message } as unknown as AssistantMessageEvent);
			stream.push({ type: "done", reason: "stop", message } as unknown as AssistantMessageEvent);
			stream.end();
		})();
		return stream;
	};
	return {
		// A minimal but well-formed provider object: the pool spreads it into
		// the registration, so the id must be present.
		id: "anthropic",
		name: "Anthropic (stub)",
		auth: {},
		getModels: () => [],
		// The scripted transport: tests pass this as the caller's fetch, so the
		// pool's capture wrapper wraps it and the stub never touches the network.
		fetch: (async (_input: unknown, _init?: unknown) => {
			const step = script[Math.min(requests.length - 1, script.length - 1)]!;
			if (step.fetchError !== undefined) throw new Error(step.fetchError);
			return responseFor(step);
		}) as typeof fetch,
		requests,
		stream: (_model: never, _context: never, options: never) => {
			requests.push(options as unknown as FakeOptions);
			return runStep(options as unknown as FakeOptions);
		},
		streamSimple: (_model: never, _context: never, options: never) => {
			requests.push(options as unknown as FakeOptions);
			return runStep(options as unknown as FakeOptions);
		},
	} as unknown as BaseStreamHost & { requests: FakeOptions[] };
}

function stubPi(): { pi: ExtensionAPI; providers: Record<string, Record<string, unknown>>; unregistered: string[] } {
	const providers: Record<string, Record<string, unknown>> = {};
	const unregistered: string[] = [];
	const pi = {
		// Handles both registration forms: a full provider object and the
		// string + config pair.
		registerProvider: (idOrProvider: string | Record<string, unknown>, config?: Record<string, unknown>) => {
			if (typeof idOrProvider === "string") {
				providers[idOrProvider] = { ...(providers[idOrProvider] ?? {}), ...config };
			} else {
				const id = String(idOrProvider.id);
				providers[id] = { ...(providers[id] ?? {}), ...idOrProvider };
			}
		},
		unregisterProvider: (name: string) => {
			unregistered.push(name);
			delete providers[name];
		},
	} as unknown as ExtensionAPI;
	return { pi, providers, unregistered };
}

async function collect(stream: AssistantMessageEventStream): Promise<{ events: AssistantMessageEvent[]; result: unknown }> {
	const events: AssistantMessageEvent[] = [];
	for await (const event of stream) events.push(event);
	return { events, result: await stream.result() };
}

function modelName(): never {
	return { id: "claude-opus-5", api: "anthropic-messages", provider: "anthropic", baseUrl: "https://api.anthropic.com" } as never;
}

// The cleanup record is per session: another pool in the same session keeps its own account,
// and only a change for the same pool drops the session's state. The eviction bound keeps the
// map from growing with every session the process ever saw.
{
	const cleaned: string[] = [];
	const unregister = registerSessionResourceCleanup((sessionId) => cleaned.push(sessionId));
	try {
		useAccountForSession("a", "s1", "personal");
		useAccountForSession("b", "s1", "work");
		assert.deepEqual(cleaned, [], "first records clean nothing");
		useAccountForSession("a", "s1", "personal");
		assert.deepEqual(cleaned, [], "the same account again cleans nothing");
		useAccountForSession("b", "s1", "work");
		assert.deepEqual(cleaned, [], "another pool's repeat cleans nothing either");
		useAccountForSession("a", "s1", "work");
		assert.deepEqual(cleaned, ["s1"], "a switch in one pool drops the session's state once");
		for (let index = 0; index < 1_001; index += 1) useAccountForSession("a", `bulk-${index}`, "personal");
		assert.deepEqual(cleaned, ["s1"], "bounded: the bulk sessions only record");
	} finally {
		unregister();
	}
}

resetSuspectCredentialsForTesting();
resetPoolStateForTesting();
resetPoolsFileForTesting();
{
	// A user-defined pool named anything (not "anthropic") registers a fresh
	// provider under that name.
	const store = await makeStore("personal", ["personal", "work"]);
	const fake = makeFakeProvider([
		{ status: 429, retryAfter: "1" },
		{ status: 200, text: "hello from work" },
	]);
	const { pi, providers } = stubPi();
	const runtime = createPoolRuntime(pi, store, { baseProvider: fake, refreshAdapter: testAdapter });
	// Persist then register, the way /pool-create does: poolFirstPick reads the
	// stored definition to answer "who serves the next request".
	upsertPool({ name: "team", accounts: ["personal", "work"] });
	runtime.registerPool({ name: "team", accounts: ["personal", "work"] });

	// Without explicit models the pool falls back to the plugin's own catalogue, so
	// a model missing there is a model no `/pool-*` entry can reach.
	const poolIds = (providers["team"]!.getModels as () => Array<{ id: string }>)().map((model) => model.id);
	assert.ok(poolIds.includes("claude-fable-5-2"), "the pool catalogue carries the extras too");

	const registered = providers["team"]!;
	assert.ok(registered, "the pool registers a provider under the user's name");
	assert.equal(typeof registered.streamSimple, "function", "with a streamSimple override (string-form registration)");
	assert.equal(isPoolProvider("team"), true, "the pool provider id is discoverable");

	sessionOpened("s1");
	const { events, result } = await collect((registered.streamSimple as BaseStreamHost["stream"])(modelName(), {}, { fetch: fake.fetch, sessionId: "s1" }));
	const done = events.at(-1) as { type: string; message?: { content: Array<{ text?: string }> } };
	assert.equal(done.type, "done");
	assert.equal(done.message?.content[0]?.text, "hello from work");
	assert.deepEqual(
		events.map((event) => event.type),
		["start", "text_start", "done"],
		"the failed attempt's error event never reaches the caller",
	);
	assert.equal((result as { content: Array<{ text?: string }> }).content[0]?.text, "hello from work");
	assert.equal(lastPoolAccount(), "work", "the pool reports which account served the request");
	assert.equal(lastPoolAccount("team"), "work", "…and reports it per pool, so two pools cannot cross-report");
	assert.equal(lastPoolAccount("other-pool"), undefined, "a pool that never ran reports nothing");

	assert.deepEqual(drainPoolNotices("s2", "team"), [], "another session is not told");
	const notices = drainPoolNotices("s1", "team");
	assert.equal(notices.length, 1);
	assert.match(notices[0]!.message, /Pool "team": account "personal" failed \(429\); trying "work" next/);
	// Routine failover: the notice is queued as info so the session can keep quiet
	// about it, while running out of accounts stays a warning.
	assert.equal(notices[0]!.level, "info");
	// The rotation moved to the account that answered; nothing is scheduled,
	// nothing expires.
	assert.equal(poolFirstPick("team", await store.readProviderAsync("anthropic")), "work", "rotation now starts at work");

	// The next request starts there instead of retrying the failed account.
	await collect((registered.streamSimple as BaseStreamHost["stream"])(modelName(), {}, { fetch: fake.fetch }));
	assert.equal(fake.requests[0]?.apiKey, "access-personal", "the first attempt used the first pool account");
	assert.equal(fake.requests[1]?.apiKey, "access-work", "failover used the second pool account");
	assert.equal(fake.requests[2]?.apiKey, "access-work", "the next request starts with the account that worked");
	assert.equal(fake.requests.length, 3, "and does not re-try the failed account first");

	// Unregistration removes the provider and the pool-provider marking.
	runtime.unregisterPool("team");
	assert.deepEqual(providers["team"], undefined);
	assert.equal(isPoolProvider("team"), false);
}
resetSuspectCredentialsForTesting();
resetPoolStateForTesting();
resetPoolsFileForTesting();

{
	// Nothing could be refreshed and nothing got a request out: the message must
	// name the endpoint, because "Check /accounts" sends the user to re-login for
	// tokens that are merely unable to renew (reported from a Termux install).
	const store = await makeStore("personal", ["personal", "work"]);
	await store.updateProviderAsync("anthropic", async (state) => ({
		...state,
		accounts: Object.fromEntries(
			Object.entries(state.accounts).map(([name, credential]) => [
				name,
				{ ...(credential as { type: "oauth" }), expires: Date.now() - 60_000 },
			]),
		) as Record<string, { type: "oauth"; access: string; refresh: string; expires: number }>,
	}));
	const fake = makeFakeProvider([{ status: 200, text: "never reached" }]);
	const { pi, providers } = stubPi();
	let offlineRefreshes = 0;
	const networkAdapter = {
		id: "anthropic",
		displayName: "Anthropic",
		oauth: {
			refresh: async () => {
				offlineRefreshes += 1;
				throw new Error("fetch failed; cause=Error: getaddrinfo ENOTFOUND platform.claude.com");
			},
		},
	} as unknown as AccountProviderAdapter;
	const runtime = createPoolRuntime(pi, store, { baseProvider: fake, refreshAdapter: networkAdapter });
	runtime.registerPool({ name: "offline", accounts: ["personal", "work"] });
	const registered = providers.offline!;

	const { events } = await collect((registered.streamSimple as BaseStreamHost["stream"])(modelName(), {}, { fetch: fake.fetch }));
	const errorEvent = events.find((event) => event.type === "error") as { error?: { errorMessage?: string } } | undefined;
	const message = errorEvent?.error?.errorMessage ?? "";
	assert.match(message, /could not refresh any of the 2 account\(s\)/, "the count is named");
	assert.match(message, /ENOTFOUND|getaddrinfo/, "the endpoint error is quoted");
	assert.match(message, /not the problem/, "and the accounts are cleared");
	assert.doesNotMatch(message, /Check \/accounts/, "so the re-login advice stays out of it");
	assert.equal(fake.requests.length, 0, "no request could be attempted");

	// A second request inside the backoff: the failure is quoted again, but a transient
	// endpoint failure must not claim a re-login that would not help.
	const replay = await collect((registered.streamSimple as BaseStreamHost["stream"])(modelName(), {}, { fetch: fake.fetch }));
	const replayEvent = replay.events.find((event) => event.type === "error") as { error?: { errorMessage?: string } } | undefined;
	const second = replayEvent?.error?.errorMessage ?? "";
	assert.equal(offlineRefreshes, 2, "the backoff skipped both refreshes");
	assert.match(second, /ENOTFOUND|getaddrinfo/, "the recorded endpoint error is still quoted");
	assert.doesNotMatch(second, /re-login this account/, "a transient backoff must not claim a re-login");
	assert.equal(fake.requests.length, 0, "still no request could be attempted");
}
resetSuspectCredentialsForTesting();
resetRefreshFailuresForTesting();
resetPoolStateForTesting();
resetPoolsFileForTesting();

{
	// An account whose refresh token is dead (`invalid_grant`: expired or revoked) cannot be
	// fixed by asking again. Inside the backoff the failure records, the pool must not spend a
	// token round trip on it: the request goes straight to the next account, and the surfaced
	// message still names it with the only action that helps.
	const store = await makeStore("personal", ["personal", "work"]);
	const state = await store.readProviderAsync("anthropic");
	await store.updateProviderAsync("anthropic", async (current) => ({
		...current,
		accounts: {
			...current.accounts,
			personal: { ...state.accounts.personal!, access: "access-dead", expires: Date.now() - 60_000 },
		},
	}));
	let refreshes = 0;
	const deadAdapter = {
		id: "anthropic",
		displayName: "Anthropic",
		oauth: {
			refresh: async () => {
				refreshes += 1;
				throw new Error('HTTP 400: { "error": "invalid_grant", "error_description": "Refresh token expired" }');
			},
		},
	} as unknown as AccountProviderAdapter;
	// The failure is recorded the way the sweep or a first request would: an expired token has
	// nothing left to serve, so the rejection is raised and becomes the recorded reason.
	await assert.rejects(
		refreshAccountCredential(store, deadAdapter, "personal", (await store.readProviderAsync("anthropic")).accounts.personal!, Date.now(), { force: true }),
		/invalid_grant/,
	);
	assert.equal(refreshes, 1, "the setup made one attempt");

	const fake = makeFakeProvider([{ status: 200, text: "ok" }]);
	const { pi, providers } = stubPi();
	const runtime = createPoolRuntime(pi, store, { baseProvider: fake, refreshAdapter: deadAdapter });
	runtime.registerPool({ name: "team", accounts: ["personal", "work"] });
	const { events } = await collect((providers.team!.streamSimple as BaseStreamHost["stream"])(modelName(), {}, { fetch: fake.fetch }));
	assert.equal(refreshes, 1, "the dead refresh token is not asked again inside the backoff");
	assert.equal(fake.requests[0]?.apiKey, "access-work", "the next account serves the request instead");
	assert.equal((events.at(-1) as { message?: { content: Array<{ text?: string }> } }).message?.content[0]?.text, "ok");
	runtime.unregisterPool("team");

	// Second run on the same store: the blocked account is the only one left to skip, so
	// the all-accounts error is the only place its reason can appear.
	const deadFake = makeFakeProvider([{ status: 503 }]);
	const { pi: secondPi, providers: secondProviders } = stubPi();
	const second = createPoolRuntime(secondPi, store, { baseProvider: deadFake, refreshAdapter: deadAdapter });
	second.registerPool({ name: "team-dead", accounts: ["personal", "work"] });
	const { events: deadEvents } = await collect((secondProviders["team-dead"]!.streamSimple as BaseStreamHost["stream"])(modelName(), {}, { fetch: deadFake.fetch }));
	const deadMessage = (deadEvents.find((event) => event.type === "error") as { error?: { errorMessage?: string } } | undefined)?.error?.errorMessage ?? "";
	assert.match(deadMessage, /"personal" → error: no credential: .*invalid_grant/, "the skipped account is named with its reason");
	// The trace clips each detail at 120 chars, so the tail of the hint is not in the text.
	assert.match(deadMessage, /\(re-login this accou/, "and with the only action that helps");
	assert.equal(deadMessage.match(/"personal"/g)?.length, 1, "named once, not twice");
	assert.equal(refreshes, 1, "and still no token round trip for it");
	second.unregisterPool("team-dead");

	// A token the provider already rejected (suspect) keeps its hours of life, so an expiry-only
	// gate would still refresh it on every request; the backoff is read for it too.
	resetRefreshFailuresForTesting();
	resetSuspectCredentialsForTesting();
	await store.updateProviderAsync("anthropic", async (current) => ({
		...current,
		accounts: {
			...current.accounts,
			personal: { ...current.accounts.personal!, access: "access-dead", expires: Date.now() + 4 * HOUR },
		},
	}));
	// The provider rejected this very token, so the account is suspect while it still has life.
	markSuspect("anthropic", "personal", "provider answered 401");
	// A rejected refresh with life left is served, so this no longer throws: take the failure the
	// recorded backoff is made of, the way the sweep would leave one.
	const heldSuspect = (await store.readProviderAsync("anthropic")).accounts.personal!;
	const servedSuspect = await refreshAccountCredential(store, deadAdapter, "personal", heldSuspect, Date.now(), { force: true });
	assert.equal(servedSuspect.access, "access-dead", "the still-valid token is served through the rejection");
	assert.ok(servedSuspect.expires > Date.now() + HOUR, "with the hours it already carried");
	assert.ok(refreshBlockedUntil("anthropic", "personal", heldSuspect, Date.now()) !== undefined, "the failure is on record");
	const beforeSuspect = refreshes;
	const { pi: suspectPi, providers: suspectProviders } = stubPi();
	const suspectRuntime = createPoolRuntime(suspectPi, store, { baseProvider: fake, refreshAdapter: deadAdapter });
	suspectRuntime.registerPool({ name: "team-suspect", accounts: ["personal", "work"] });
	await collect((suspectProviders["team-suspect"]!.streamSimple as BaseStreamHost["stream"])(modelName(), {}, { fetch: fake.fetch }));
	assert.equal(refreshes, beforeSuspect, "a suspect account inside its backoff is not refreshed either");
	assert.equal(fake.requests.at(-1)?.apiKey, "access-dead", "and its still-valid token is served instead of being skipped");
	suspectRuntime.unregisterPool("team-suspect");

	// A re-login is a new token: it does not match the failed fingerprint, so the backoff lifts and
	// the account is tried again instead of being skipped for six hours.
	await store.updateProviderAsync("anthropic", async (current) => ({
		...current,
		accounts: { ...current.accounts, personal: { ...current.accounts.personal!, access: "access-reborn", expires: Date.now() + 4 * HOUR } },
	}));
	let rebornRefreshes = 0;
	const rebornAdapter = {
		id: "anthropic",
		displayName: "Anthropic",
		oauth: {
			refresh: async () => {
				rebornRefreshes += 1;
				return { access: "access-reborn-2", refresh: "refresh-reborn", expires: Date.now() + 4 * HOUR, type: "oauth" };
			},
		},
	} as unknown as AccountProviderAdapter;
	markSuspect("anthropic", "personal", "provider answered 401");
	assert.equal(isCredentialSuspect("anthropic", "personal"), true, "the mark is live before the request");
	const { pi: rebornPi, providers: rebornProviders } = stubPi();
	const rebornRuntime = createPoolRuntime(rebornPi, store, { baseProvider: fake, refreshAdapter: rebornAdapter });
	rebornRuntime.registerPool({ name: "team-reborn", accounts: ["personal"] });
	await collect((rebornProviders["team-reborn"]!.streamSimple as BaseStreamHost["stream"])(modelName(), {}, { fetch: fake.fetch }));
	assert.equal(rebornRefreshes, 1, "a new token lifts the backoff and is refreshed as usual");
	rebornRuntime.unregisterPool("team-reborn");
}
resetSuspectCredentialsForTesting();
resetRefreshFailuresForTesting();
resetPoolStateForTesting();
resetPoolsFileForTesting();

{
	// When every account fails, the surfaced error must carry the per-account
	// trace. A bare provider message ("503 Upstream timeout") cannot answer
	// "which account, why" — the first question anyone asks when a pool dies.
	const store = await makeStore("personal", ["personal", "work"]);
	const fake = makeFakeProvider([{ status: 503 }, { status: 503 }]);
	const { pi, providers } = stubPi();
	const runtime = createPoolRuntime(pi, store, { baseProvider: fake, refreshAdapter: testAdapter });
	runtime.registerPool({ name: "team", accounts: ["personal", "work"] });
	const registered = providers["team"]!;

	const { events } = await collect((registered.streamSimple as BaseStreamHost["stream"])(modelName(), {}, { fetch: fake.fetch }));
	const errorEvent = events.find((event) => event.type === "error") as { error?: { errorMessage?: string } } | undefined;
	assert.ok(errorEvent, "an exhausted pool surfaces an error");
	const message = errorEvent.error?.errorMessage ?? "";
	assert.match(message, /503/, "the provider's own error stays visible");
	assert.match(message, /pool "team" tried 2 account/, "with the account attribution added");
	assert.match(message, /"personal" → 503/, "first account's failure recorded");
	assert.match(message, /"work" → 503/, "last account's failure recorded");
}
resetSuspectCredentialsForTesting();
resetPoolStateForTesting();
resetPoolsFileForTesting();

{
	// The pool only tries its own accounts, in definition order — an "all"
	// pool follows the store with the active account leading.
	const store = await makeStore("personal", ["personal", "work", "spare"]);
	const fake = makeFakeProvider([{ status: 200, text: "ok" }]);
	const { pi, providers } = stubPi();
	const runtime = createPoolRuntime(pi, store, { baseProvider: fake, refreshAdapter: testAdapter });
	runtime.registerPool({ name: "only-work", accounts: ["work", "personal"] });
	const registered = providers["only-work"]!;
	await collect((registered.streamSimple as BaseStreamHost["stream"])(modelName(), {}, { fetch: fake.fetch }));
	assert.equal(fake.requests[0]?.apiKey, "access-work", "an explicit list keeps its order, whatever the active account");
	assert.equal(fake.requests.length, 1, "success on the first pick ends the request");

	runtime.registerPool({ name: "everything", accounts: "all" });
	const everything = providers["everything"]!;
	await collect((everything.streamSimple as BaseStreamHost["stream"])(modelName(), {}, { fetch: fake.fetch }));
	assert.equal(fake.requests[1]?.apiKey, "access-personal", "an all-pool starts with the stored active account");
}
resetPoolStateForTesting();
resetPoolsFileForTesting();

{
	// A 401 marks the credential suspect, so the next resolution refreshes it.
	const store = await makeStore("personal", ["personal", "work"]);
	const refreshCalls: string[] = [];
	const adapter = {
		id: "anthropic",
		displayName: "Anthropic",
		oauth: {
			refresh: async (credential: { access: string }) => {
				refreshCalls.push(credential.access);
				return { type: "oauth" as const, access: `${credential.access}-r`, refresh: "r2", expires: Date.now() + 8 * HOUR };
			},
		},
	} as unknown as AccountProviderAdapter;
	// Both accounts fail: the pool reports the last provider error honestly.
	const fake = makeFakeProvider([
		{ status: 401 },
		{ status: 429 },
	]);
	const { pi, providers } = stubPi();
	const runtime = createPoolRuntime(pi, store, { baseProvider: fake, refreshAdapter: adapter });
	runtime.registerPool({ name: "team", accounts: "all" });
	const registered = providers["team"]!;

	const { events } = await collect((registered.streamSimple as BaseStreamHost["stream"])(modelName(), {}, { fetch: fake.fetch }));
	const error = events.at(-1) as { type: string; error: { errorMessage: string } };
	assert.equal(error.type, "error");
	assert.match(error.error.errorMessage, /^429 /, "the last provider error is forwarded");
	// Nobody has this request's session open, as with a title or a compaction: a session on the same pool is told, once.
	assert.deepEqual(drainPoolNotices("s1", "other"), []);
	assert.deepEqual(drainPoolNotices("s1", "team").map((notice) => notice.level), ["info", "warning"]);
	assert.deepEqual(drainPoolNotices("s1", "team"), []);

	assert.equal(isCredentialSuspect("anthropic", "personal"), true, "a 401 marks the credential for refresh");

	// Rotation moved past the 401'd account, so the next request would start at
	// "work". Reset the cursor to prove the other half of the contract: when the
	// rotation does come back around, the suspect credential is refreshed first
	// rather than replayed.
	resetPoolStateForTesting();
	const secondFake = makeFakeProvider([{ status: 200, text: "recovered" }]);
	const { pi: pi2, providers: providers2 } = stubPi();
	const runtime2 = createPoolRuntime(pi2, store, { baseProvider: secondFake, refreshAdapter: adapter });
	runtime2.registerPool({ name: "team", accounts: "all" });
	const registered2 = providers2["team"]!;
	const { result } = await collect((registered2.streamSimple as BaseStreamHost["stream"])(modelName(), {}, { fetch: secondFake.fetch }));
	assert.equal((result as { content: Array<{ text?: string }> }).content[0]?.text, "recovered");
	assert.deepEqual(refreshCalls, ["access-personal"], "the suspect credential was refreshed before use");
	assert.equal(lastPoolAccount(), "personal", "the refreshed account served the request");
}
resetSuspectCredentialsForTesting();
resetPoolStateForTesting();
resetPoolsFileForTesting();

{
	// A key profile has nothing to refresh, but the pool must still record which
	// account answered: the 401 handler attributes a rejection through it.
	const store = new AccountStore(new InMemoryAccountStorageBackend());
	await store.updateProviderAsync("anthropic", async () => ({
		active: "personal",
		accounts: { personal: { type: "api_key", key: "sk-ant-usr-personal" } },
	}));
	const fake = makeFakeProvider([{ status: 200, text: "hello from the key" }]);
	const { pi, providers } = stubPi();
	// `testAdapter` throws on any refresh, so reaching it would fail the test.
	const runtime = createPoolRuntime(pi, store, { baseProvider: fake, refreshAdapter: testAdapter });
	runtime.registerPool({ name: "keys", accounts: ["personal"] });
	const registered = providers["keys"]!;

	const { result } = await collect((registered.streamSimple as BaseStreamHost["stream"])(modelName(), {}, { fetch: fake.fetch }));
	assert.equal((result as { content: Array<{ text?: string }> }).content[0]?.text, "hello from the key");
	assert.equal(fake.requests[0]?.apiKey, "sk-ant-usr-personal", "the key itself is the wire credential");
	assert.equal(lastPoolAccount("keys"), "personal", "the key profile is recorded as the account that served");

	// A 401 is attributed through the same record: it is what the 401 handler in
	// src/index.ts marks suspect and words its notice from. The record from the
	// successful request above is cleared first, or the assertion below would
	// hold without the rejection path writing anything.
	resetPoolStateForTesting();
	const rejected = makeFakeProvider([{ status: 401 }]);
	const { pi: rejectedPi, providers: rejectedProviders } = stubPi();
	const rejectedRuntime = createPoolRuntime(rejectedPi, store, { baseProvider: rejected, refreshAdapter: testAdapter });
	rejectedRuntime.registerPool({ name: "keys", accounts: ["personal"] });
	const { events } = await collect(
		(rejectedProviders["keys"]!.streamSimple as BaseStreamHost["stream"])(modelName(), {}, { fetch: rejected.fetch }),
	);
	assert.equal((events.at(-1) as { type: string }).type, "error", "a rejected key surfaces as an error");
	assert.equal(lastPoolAccount("keys"), "personal", "and the rejection names the key profile, not an earlier account");
	assert.equal(isCredentialSuspect("anthropic", "personal"), true, "which is the account the 401 handler marks");
}
resetSuspectCredentialsForTesting();
resetPoolStateForTesting();
resetPoolsFileForTesting();

{
	// An error after content was streamed is forwarded as-is: retrying could
	// duplicate or diverge partial output.
	const store = await makeStore("personal", ["personal", "work"]);
	const fake = makeFakeProvider([{ status: 200, text: "partial", errorAfterContent: "connection reset" }]);
	const { pi, providers } = stubPi();
	const runtime = createPoolRuntime(pi, store, { baseProvider: fake, refreshAdapter: testAdapter });
	runtime.registerPool({ name: "team", accounts: "all" });
	const registered = providers["team"]!;

	const { events } = await collect((registered.streamSimple as BaseStreamHost["stream"])(modelName(), {}, { fetch: fake.fetch }));
	assert.deepEqual(events.map((event) => event.type), ["start", "text_start", "error"]);
	assert.equal(fake.requests.length, 1, "no second attempt after content was forwarded");
	assert.deepEqual(drainPoolNotices(), [], "no failover happened, so nothing is queued");
}
resetPoolStateForTesting();
resetPoolsFileForTesting();

{
	// An edited order takes effect with the next request, not once the account in use fails.
	const store = await makeStore("personal", ["personal", "work"]);
	const fake = makeFakeProvider([{ status: 200, text: "one" }, { status: 200, text: "two" }]);
	const { pi, providers } = stubPi();
	const runtime = createPoolRuntime(pi, store, { baseProvider: fake, refreshAdapter: testAdapter });
	upsertPool({ name: "team", accounts: ["personal", "work"] });
	runtime.registerPool({ name: "team", accounts: ["personal", "work"] });
	const ask = () => collect((providers["team"]!.streamSimple as BaseStreamHost["stream"])(modelName(), {}, { fetch: fake.fetch }));
	await ask();
	upsertPool({ name: "team", accounts: ["work", "personal"] });
	assert.equal(poolFirstPick("team", await store.readProviderAsync("anthropic")), "work");
	await ask();
	assert.deepEqual(fake.requests.map((request) => request.apiKey), ["access-personal", "access-work"]);
}
resetPoolStateForTesting();
resetPoolsFileForTesting();

{
	// A 2xx whose stream fails before any event is how the Anthropic gateway
	// reports its client-fingerprint block: `event: error` inside a 200 response,
	// so no status in FAILOVER_STATUSES ever matches. The pool used to stay on the
	// blocked account and repeat the block on every manual retry.
	const store = await makeStore("personal", ["personal", "work"]);
	const fake = makeFakeProvider([
		{ status: 200, errorOnStream: "This request was blocked as it seems to violate Anthropic's Terms of Service restrictions" },
		{ status: 200, text: "hello from work" },
	]);
	const { pi, providers } = stubPi();
	const runtime = createPoolRuntime(pi, store, { baseProvider: fake, refreshAdapter: testAdapter });
	upsertPool({ name: "team", accounts: ["personal", "work"] });
	runtime.registerPool({ name: "team", accounts: ["personal", "work"] });
	const registered = providers["team"]!;

	const { events, result } = await collect((registered.streamSimple as BaseStreamHost["stream"])(modelName(), {}, { fetch: fake.fetch, sessionId: "s1" }));
	// The blocked attempt's `start` is held back, so the caller sees one answer
	// rather than a start followed by a second start after the retry.
	assert.deepEqual(
		events.map((event) => event.type),
		["start", "text_start", "done"],
		"exactly one start reaches the caller",
	);
	assert.equal((result as { content: Array<{ text?: string }> }).content[0]?.text, "hello from work", "the block never reaches the caller");
	assert.equal(fake.requests[0]?.apiKey, "access-personal", "the first attempt used the first pool account");
	assert.equal(fake.requests[1]?.apiKey, "access-work", "a 200-with-error fails over to the next account");
	assert.equal(
		poolFirstPick("team", await store.readProviderAsync("anthropic")),
		"work",
		"rotation moved off the account that answered with an error",
	);

	const notices = drainPoolNotices();
	assert.equal(notices.length, 1);
	assert.match(
		notices[0]!.message,
		/account "personal" answered 200 then failed on the stream; trying "work" next/,
		"the notice does not read as a 200 failure",
	);
	assert.equal(notices[0]!.level, "info");
}
resetSuspectCredentialsForTesting();
resetPoolStateForTesting();
resetPoolsFileForTesting();

{
	// A request that never got a response has no status to show.
	const store = await makeStore("personal", ["personal", "work"]);
	const fake = makeFakeProvider([{ status: 0, fetchError: "Connection error." }, { status: 200, text: "hello from work" }]);
	const { pi, providers } = stubPi();
	const runtime = createPoolRuntime(pi, store, { baseProvider: fake, refreshAdapter: testAdapter });
	upsertPool({ name: "team", accounts: ["personal", "work"] });
	runtime.registerPool({ name: "team", accounts: ["personal", "work"] });
	const registered = providers["team"]!;

	const { result } = await collect((registered.streamSimple as BaseStreamHost["stream"])(modelName(), {}, { fetch: fake.fetch, sessionId: "s1" }));
	assert.equal((result as { content: Array<{ text?: string }> }).content[0]?.text, "hello from work");
	const notices = drainPoolNotices();
	assert.equal(notices.length, 1);
	assert.match(notices[0]!.message, /account "personal" failed before answering; trying "work" next/);
}
resetSuspectCredentialsForTesting();
resetPoolStateForTesting();
resetPoolsFileForTesting();

{
	// A 400 is a request problem, not an account problem: no failover.
	const store = await makeStore("personal", ["personal", "work"]);
	const fake = makeFakeProvider([{ status: 400 }]);
	const { pi, providers } = stubPi();
	const runtime = createPoolRuntime(pi, store, { baseProvider: fake, refreshAdapter: testAdapter });
	runtime.registerPool({ name: "team", accounts: "all" });
	const registered = providers["team"]!;
	const { events } = await collect((registered.streamSimple as BaseStreamHost["stream"])(modelName(), {}, { fetch: fake.fetch }));
	assert.equal(fake.requests.length, 1, "a bad request is not retried on another account");
	assert.equal((events.at(-1) as { type: string }).type, "error");
}
resetPoolStateForTesting();
resetPoolsFileForTesting();

{
	const store = await makeStore("personal", ["personal", "work"]);
	const fake = makeFakeProvider([429, 200, 200, 200, 200, 429, 200, 200].map((status) => ({ status, text: "answer" })));
	const { pi, providers } = stubPi();
	createPoolRuntime(pi, store, { baseProvider: fake, refreshAdapter: testAdapter }).registerPool({ name: "team", accounts: ["personal", "work"] });
	upsertPool({ name: "team", accounts: ["personal", "work"] });
	/** The accounts asked, in order; `meanwhile` happens while the first of them answers. */
	const ask = async (meanwhile = async (): Promise<unknown> => undefined): Promise<string> => {
		const before = fake.requests.length;
		const slow = async (...args: Parameters<typeof fetch>): Promise<Response> => {
			const answer = await (fake as unknown as { fetch: typeof fetch }).fetch(...args);
			await meanwhile();
			return answer;
		};
		await collect((providers["team"]!.streamSimple as BaseStreamHost["stream"])(modelName(), {}, { fetch: slow as typeof fetch }));
		return fake.requests.slice(before).map(({ apiKey }) => String(apiKey).replace("access-", "")).join();
	};
	assert.equal(await ask(), "personal,work");
	assert.equal(await ask(async () => sendPoolBack("team")), "work");
	assert.equal(await ask(), "personal", "a pool that was sent back is not moved by a reply to an earlier request");
	assert.equal(await ask(() => ask()), "personal,personal,work", "another request moves the pool on meanwhile");
	assert.equal(await ask(), "personal", "the account that answered last is where it goes on");
}
resetPoolStateForTesting();
resetPoolsFileForTesting();

{
	// PI WEB keeps the provider of a deleted pool. Under the vendor's own id it stands for the active account again.
	const store = await makeStore("personal", ["personal", "work"]);
	const fake = makeFakeProvider([{ status: 200, text: "pooled" }, { status: 200, text: "alone" }]);
	const { pi, providers } = stubPi();
	const runtime = createPoolRuntime(pi, store, { baseProvider: fake, refreshAdapter: testAdapter });
	for (const name of ["anthropic", "team"]) {
		upsertPool({ name, accounts: ["work"] });
		runtime.registerPool({ name, accounts: ["work"] });
	}
	const ask = (name: string) => collect((providers[name]!.streamSimple as BaseStreamHost["stream"])(modelName(), {}, { fetch: fake.fetch }));
	await ask("anthropic");
	for (const name of ["anthropic", "team"]) deletePool(name);
	await ask("anthropic");
	assert.match((((await ask("team")).events.at(-1)) as { error: { errorMessage: string } }).error.errorMessage, /no usable accounts/);
	assert.deepEqual(fake.requests.map(({ apiKey }) => apiKey), ["access-work", "access-personal"]);
}
resetPoolStateForTesting();
resetPoolsFileForTesting();

{
	// streamSimple is wrapped too, and an empty pool fails honestly.
	const store = await makeStore("personal", []);
	const fake = makeFakeProvider([{ status: 200, text: "simple" }]);
	const { pi, providers } = stubPi();
	const runtime = createPoolRuntime(pi, store, { baseProvider: fake, refreshAdapter: testAdapter });
	runtime.registerPool({ name: "team", accounts: "all" });
	const registered = providers["team"]!;
	const { events } = await collect((registered.streamSimple as BaseStreamHost["streamSimple"])(modelName(), {}, { fetch: fake.fetch }));
	const error = events.at(-1) as { type: string; error: { errorMessage: string } };
	assert.equal(error.type, "error");
	assert.match(error.error.errorMessage, /no usable accounts/);
	assert.equal(fake.requests.length, 0, "nothing to try, nothing was tried");
}
resetPoolStateForTesting();
resetPoolsFileForTesting();

{
	// REGRESSION: the native-override pool must NOT advertise OAuth auth.
	//
	// pi resolves a provider credential before it calls stream, and a stored
	// credential wins there. Inheriting the native provider's auth.oauth made a
	// stale `/login anthropic` credential reachable, and a dead one failed every
	// request with invalid_grant before a single pooled account was tried.
	const store = await makeStore("personal", ["personal"]);
	const fake = makeFakeProvider([{ status: 200, text: "native pool" }]);
	const { pi, providers } = stubPi();
	const runtime = createPoolRuntime(pi, store, { baseProvider: fake, refreshAdapter: testAdapter });
	runtime.registerPool({ name: NATIVE_POOL_NAME, accounts: "all" });
	// Object-form registration: the config carries the pool's own api-key
	// resolver and must not offer the oauth method it never uses.
	const reg = providers["anthropic"] as Record<string, unknown>;
	assert.equal("oauth" in reg, false, "the pool must not offer an auth method it never uses");
	assert.equal(typeof reg.streamSimple, "function", "…and registers its own stream handler");
}
resetPoolStateForTesting();
resetPoolsFileForTesting();

{
	// A pool literally named "anthropic" overrides the native provider object.
	const store = await makeStore("personal", ["personal"]);
	const fake = makeFakeProvider([{ status: 200, text: "native pool" }]);
	const { pi, providers } = stubPi();
	const runtime = createPoolRuntime(pi, store, { baseProvider: fake, refreshAdapter: testAdapter });
	runtime.registerPool({ name: NATIVE_POOL_NAME, accounts: "all" });
	const registered = providers["anthropic"]!;
	assert.ok(registered, "the native id is taken over by the pool");
	assert.equal(typeof registered.streamSimple, "function");
	await collect((registered.streamSimple as BaseStreamHost["stream"])(modelName(), {}, { fetch: fake.fetch }));
	assert.equal(fake.requests[0]?.apiKey, "access-personal");
	assert.equal(lastPoolAccount(), "personal");
}
resetPoolStateForTesting();
resetPoolsFileForTesting();

{
	// PI_MULTI_ACCOUNT_FAILOVER=0 disables pool registration entirely.
	process.env.PI_MULTI_ACCOUNT_FAILOVER = "0";
	try {
		assert.equal(poolsEnabled(), false);
		const store = await makeStore("personal", ["personal"]);
		const fake = makeFakeProvider([{ status: 200, text: "native" }]);
		const { pi, providers } = stubPi();
		const runtime = createPoolRuntime(pi, store, { baseProvider: fake, refreshAdapter: testAdapter });
		runtime.registerPool({ name: "team", accounts: "all" });
		assert.equal(providers["team"], undefined, "nothing is registered when pools are disabled");
		assert.deepEqual(runtime.registeredPoolNames(), []);
	} finally {
		delete process.env.PI_MULTI_ACCOUNT_FAILOVER;
	}
}
resetPoolStateForTesting();
resetPoolsFileForTesting();

// The footer needs an account to show before the first request of a session:
// poolFirstPick answers "who serves the next request" from the definition and
// the current cooldowns, without making one.
resetPoolStateForTesting();
resetPoolsFileForTesting();
{
	const store = await makeStore("merchant", ["personal", "merchant", "work"]);
	const state = await store.readProviderAsync("anthropic");
	assert.equal(poolFirstPick("nope", state), undefined, "an unknown pool has no pick");

	upsertPool({ name: "anthropic", accounts: "all" });
	assert.equal(poolFirstPick("anthropic", state), "merchant", "an all-pool leads with the stored active account");

	upsertPool({ name: "ordered", accounts: ["work", "personal"] });
	assert.equal(poolFirstPick("ordered", state), "work", "an explicit pool leads with its first entry");
}
resetPoolStateForTesting();
resetPoolsFileForTesting();

assert.equal(unexpectedRefreshes, 0, "no test scenario should reach for a token refresh");
console.log("ok: pool definitions, rotation order, failover, no-retry-after-content, disable switch");

// The block tracks the request, not the credential: it hit both accounts inside one
// request, so one pass ends a turn that a plain resend fixes. A second pass is taken.
{
	const store = await makeStore("personal", ["personal", "work"]);
	const fake = makeFakeProvider([
		{ status: 200, errorOnStream: "blocked" },
		{ status: 200, errorOnStream: "blocked" },
		{ status: 200, text: "hello from the second pass" },
	]);
	const { pi, providers } = stubPi();
	const runtime = createPoolRuntime(pi, store, { baseProvider: fake, refreshAdapter: testAdapter });
	runtime.registerPool({ name: "team", accounts: ["personal", "work"] });
	const registered = providers["team"]!;

	const { events, result } = await collect((registered.streamSimple as BaseStreamHost["stream"])(modelName(), {}, { fetch: fake.fetch }));
	assert.deepEqual(events.map((e) => e.type), ["start", "text_start", "done"]);
	assert.equal((result as { content: Array<{ text?: string }> }).content[0]?.text, "hello from the second pass");
	assert.equal(fake.requests.length, 3, "both accounts blocked, then one more pass answered");
}
resetSuspectCredentialsForTesting();
resetPoolStateForTesting();
resetPoolsFileForTesting();

// Both passes blocked: the error names each account once, and says it made two passes.
{
	const store = await makeStore("personal", ["personal", "work"]);
	const fake = makeFakeProvider([
		{ status: 200, errorOnStream: "blocked" },
		{ status: 200, errorOnStream: "blocked" },
		{ status: 200, errorOnStream: "blocked" },
		{ status: 200, errorOnStream: "blocked" },
	]);
	const { pi, providers } = stubPi();
	const runtime = createPoolRuntime(pi, store, { baseProvider: fake, refreshAdapter: testAdapter });
	runtime.registerPool({ name: "team", accounts: ["personal", "work"] });
	const registered = providers["team"]!;

	const { events } = await collect((registered.streamSimple as BaseStreamHost["stream"])(modelName(), {}, { fetch: fake.fetch }));
	const message = (events.find((e) => e.type === "error") as { error?: { errorMessage?: string } }).error?.errorMessage ?? "";
	assert.equal(fake.requests.length, 4, "two passes over two accounts, then it reports");
	assert.match(message, /tried 2 account\(s\) in 2 passes/, "two accounts, not four");
	assert.match(message, /"personal" → 200/);
	assert.match(message, /"work" → 200/);
}
resetSuspectCredentialsForTesting();
resetPoolStateForTesting();
resetPoolsFileForTesting();

// A 400 is a request problem, not an account one: it does not even fail over.
{
	const store = await makeStore("personal", ["personal", "work"]);
	const fake = makeFakeProvider([{ status: 400 }, { status: 400 }, { status: 200, text: "never used" }]);
	const { pi, providers } = stubPi();
	const runtime = createPoolRuntime(pi, store, { baseProvider: fake, refreshAdapter: testAdapter });
	runtime.registerPool({ name: "team", accounts: ["personal", "work"] });
	const registered = providers["team"]!;
	await collect((registered.streamSimple as BaseStreamHost["stream"])(modelName(), {}, { fetch: fake.fetch }));
	assert.equal(fake.requests.length, 1, "a 400 is not worth another account, so one pass and no retry");
}
resetSuspectCredentialsForTesting();
resetPoolStateForTesting();
resetPoolsFileForTesting();

// ---------------------------------------------------------------------------
// Stall pacing: a pool that failed on every account several calls in a row
// slows the next call down and says so. pi retries a failed turn itself, and
// every retry is a fresh pool call, so without this a provider-side condition
// that hits all accounts becomes a retry storm (measured: 334 attempts over
// five hours, at 2-5s apart).
// ---------------------------------------------------------------------------
resetSuspectCredentialsForTesting();
resetPoolStateForTesting();
resetPoolsFileForTesting();
{
	const store = await makeStore("personal", ["personal"]);
	const fake = makeFakeProvider([
		{ status: 503 },
		{ status: 503 },
		{ status: 503 },
		{ status: 503 },
		{ status: 503 },
		{ status: 200, text: "back" },
	]);
	const { pi, providers } = stubPi();
	const runtime = createPoolRuntime(pi, store, { baseProvider: fake, refreshAdapter: testAdapter });
	runtime.registerPool({ name: "stall", accounts: ["personal"] });
	const registered = providers["stall"]!;
	const call = () => collect((registered.streamSimple as BaseStreamHost["stream"])(modelName(), {}, { fetch: fake.fetch }));

	assert.equal(poolStallPauseMs("stall"), 0, "a pool that has not failed is not paced");

	let last: { events: AssistantMessageEvent[] } | undefined;
	for (let i = 0; i < 3; i += 1) last = await call();
	assert.equal(poolStallCount("stall"), 3, "consecutive all-account failures are counted");
	assert.equal(poolStallPauseMs("stall"), 1000, "the third failure arms a one-second pause");
	const message = (last!.events.find((event) => event.type === "error") as { error?: { errorMessage?: string } } | undefined)?.error?.errorMessage ?? "";
	assert.match(message, /3 consecutive requests failed on every account; waiting 1s/, "the error says why the next call waits");

	const t4 = Date.now();
	await call();
	assert.ok(Date.now() - t4 >= 950, `the fourth call actually waited (${Date.now() - t4}ms)`);
	assert.equal(poolStallCount("stall"), 4, "the streak keeps counting");
	assert.equal(poolStallPauseMs("stall"), 2000, "and the pause doubles");
	assert.ok(logEvents("pool.stall_pause").length >= 1, "the pause is logged");

	// A call long after the last failure restarts the streak instead of adding to
	// it, and the first call back is not paced at all: returning to a session an
	// hour later must not make the user wait for a storm that has since stopped.
	const realNow = Date.now;
	Date.now = () => realNow() + 61_000;
	const t5 = Date.now();
	await call();
	assert.ok(Date.now() - t5 < 950, "the first call after the idle gap is not paced");
	assert.equal(poolStallCount("stall"), 1, "a failure long after the last one starts a fresh streak");
	assert.equal(poolStallPauseMs("stall"), 0, "and is still not paced");
	Date.now = realNow;

	const { events } = await call();
	assert.equal((events.at(-1) as { message?: { content: Array<{ text?: string }> } }).message?.content[0]?.text, "back", "the pool recovers");
	assert.equal(poolStallCount("stall"), 0, "a call that streamed anything clears the streak");
	assert.equal(poolStallPauseMs("stall"), 0, "and the pacing with it");
}

// ---------------------------------------------------------------------------
// Aborting during the stall pause ends the call without touching a provider:
// the caller's Stop must not be answered by a wait (or an attempt) it cancelled.
// ---------------------------------------------------------------------------
resetSuspectCredentialsForTesting();
resetPoolStateForTesting();
resetPoolsFileForTesting();
{
	const store = await makeStore("personal", ["personal"]);
	const fake = makeFakeProvider([{ status: 503 }, { status: 503 }, { status: 503 }]);
	const { pi, providers } = stubPi();
	const runtime = createPoolRuntime(pi, store, { baseProvider: fake, refreshAdapter: testAdapter });
	runtime.registerPool({ name: "stall-abort", accounts: ["personal"] });
	const registered = providers["stall-abort"]!;
	const call = (signal?: AbortSignal) =>
		collect((registered.streamSimple as BaseStreamHost["stream"])(modelName(), {}, { fetch: fake.fetch, signal }));

	for (let i = 0; i < 3; i += 1) await call();
	assert.equal(poolStallPauseMs("stall-abort"), 1000, "three failures arm the pause");

	const before = fake.requests.length;
	const controller = new AbortController();
	const started = Date.now();
	const pending = call(controller.signal);
	setTimeout(() => controller.abort(), 50);
	const { events } = await pending;
	assert.ok(Date.now() - started < 950, "the abort ended the wait early");
	assert.equal((events.at(-1) as { reason?: string }).reason, "aborted", "the caller sees an abort, not a provider error");
	assert.equal(fake.requests.length, before, "no provider attempt was made during the pause");
}

{
	// "503 credential validation failed" is the gateway's check failing under load, not a
	// rejected token: it sent people to /accounts for tokens that were fine (2026-11-13).
	// Asserted on the helper, because pi-ai normalizes a fake response body differently
	// from the real gateway's, which is where this text comes from.
	const hint = validationHint("503 credential validation failed");
	assert.match(hint, /stored tokens are usually fine/, "the tokens are cleared");
	assert.match(hint, /retry before reaching for \/accounts/, "and the advice is retry first");
	const plainOverload = '503 {"type":"error","error":{"type":"rate_limit_error","message":"slow down"}}';
	assert.equal(validationHint(plainOverload), "", "a plain 503 body says nothing extra");
	assert.equal(validationHint("400 invalid_request_error"), "", "and neither does another status");
}

{
	const store = await makeStore("personal", ["personal", "work"]);
	const fake = makeFakeProvider([
		{ status: 200, errorOnStream: "503 credential validation failed" },
		{ status: 200, errorOnStream: "503 credential validation failed" },
	]);
	const { pi, providers } = stubPi();
	const runtime = createPoolRuntime(pi, store, { baseProvider: fake, refreshAdapter: testAdapter });
	runtime.registerPool({ name: "validate", accounts: ["personal", "work"] });
	const registered = providers.validate!;
	const { events } = await collect((registered.streamSimple as BaseStreamHost["stream"])(modelName(), {}, { fetch: fake.fetch }));
	const err = events.find((e) => e.type === "error") as { error?: { errorMessage?: string } } | undefined;
	assert.match(err?.error?.errorMessage ?? "", /stored tokens are usually fine/, "e2e hint");
}
resetSuspectCredentialsForTesting();
resetPoolStateForTesting();
resetPoolsFileForTesting();

{
	const store = await makeStore("personal", ["personal", "work"]);
	const fake = makeFakeProvider([{ status: 503 }, { status: 503 }]);
	const { pi, providers } = stubPi();
	const runtime = createPoolRuntime(pi, store, { baseProvider: fake, refreshAdapter: testAdapter });
	runtime.registerPool({ name: "validate2", accounts: ["personal", "work"] });
	const registered = providers.validate2!;
	const { events } = await collect((registered.streamSimple as BaseStreamHost["stream"])(modelName(), {}, { fetch: fake.fetch }));
	const err = events.find((e) => e.type === "error") as { error?: { errorMessage?: string } } | undefined;
	assert.doesNotMatch(err?.error?.errorMessage ?? "", /stored tokens are usually fine/, "plain 503 no hint");
}

resetSuspectCredentialsForTesting();
resetPoolStateForTesting();
resetPoolsFileForTesting();

// A session's provider state (Anthropic message threads) is dropped when the
// account serving it changes, and only then: every account of a pool streams
// under one provider id, so pi could not tell their threads apart.
{
	const store = await makeStore("personal", ["personal", "work"]);
	const fake = makeFakeProvider([{ status: 200 }, { status: 503 }, { status: 200 }, { status: 200 }]);
	const { pi, providers } = stubPi();
	const runtime = createPoolRuntime(pi, store, { baseProvider: fake, refreshAdapter: testAdapter });
	runtime.registerPool({ name: "threads", accounts: ["personal", "work"] });
	const registered = providers.threads!.streamSimple as BaseStreamHost["stream"];
	const order: string[] = [];
	const unregister = registerSessionResourceCleanup((sessionId) => order.push(`cleanup:${sessionId}`));
	const issuing = (async (input: unknown, init?: unknown) => {
		order.push(`request:${lastPoolAccount("threads")}`);
		return fake.fetch(input as never, init as never);
	}) as typeof fetch;
	try {
		await collect(registered(modelName(), {}, { fetch: issuing, sessionId: "s1" } as never));
		assert.deepEqual(order, ["request:personal"], "the first account of a session has nothing to drop");
		await collect(registered(modelName(), {}, { fetch: issuing, sessionId: "s1" } as never));
		assert.equal(lastPoolAccount("threads"), "work", "failed over to work");
		assert.deepEqual(
			order,
			["request:personal", "request:personal", "cleanup:s1", "request:work"],
			"the switch to work drops the session's state before work's request goes out",
		);
		await collect(registered(modelName(), {}, { fetch: issuing, sessionId: "s1" } as never));
		assert.deepEqual(
			order,
			["request:personal", "request:personal", "cleanup:s1", "request:work", "request:work"],
			"staying on work keeps the session's state",
		);
	} finally {
		unregister();
	}
}

resetSuspectCredentialsForTesting();
resetPoolStateForTesting();
resetPoolsFileForTesting();

// A spent plan window is not a spent balance: both fail over, they are fixed differently (#16).
{
	const { failoverReason, describeFailureText } = await import("../src/pool.ts");
	assert.equal(failoverReason(429, '{"error":{"message":"This request would exceed your account\'s rate limit."}}'), "transient-status");
	assert.equal(failoverReason(429, '{"error":{"message":"You have hit your weekly limit. Resets in 3 d."}}'), "out-of-quota", "a spent window is its own reason");
	assert.equal(failoverReason(400, '{"error":{"message":"Your credit balance is too low"}}'), "out-of-credit");
	assert.equal(describeFailureText("out-of-quota", 429), "hit its account limit", "and it does not send people to the billing page");
	assert.equal(describeFailureText("out-of-credit", 400), "is out of credit");
	console.log("ok: a spent plan window is told apart from a spent balance");
}
