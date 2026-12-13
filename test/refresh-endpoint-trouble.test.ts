/**
 * An endpoint that will not renew a token is not a bad token.
 *
 * Reported from a Termux install travelling abroad: `getaddrinfo ENOTFOUND
 * platform.claude.com` on one request threw out of both accounts' refreshes, the
 * pool reported "every account failed to resolve a credential. Check /accounts.",
 * and the tokens in the store still had most of an hour of life. The same shape
 * appears with `403 Request not allowed`, which the token endpoint returns when it
 * dislikes the client rather than the credential.
 *
 * `refreshAccountCredential` now keeps serving a still-valid token through those,
 * and through a rejection (`invalid_grant`, `401`), keeping the token in hand;
 * only once it lapses does the rejection reach the caller. `invalid_grant` is
 * what marks the account for a re-login (the footer's warning); a 401 only marks
 * it suspect, so the next attempt is forced but the footer stays silent - even
 * after the lapse, until a refresh answers `invalid_grant`.
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The refresh-failure record is persisted under the agent dir, so both it and the log file are
// pointed at the temp dir: the run neither reads nor mutates the developer's ~/.pi/agent.
const dir = mkdtempSync(join(tmpdir(), "pi-multi-account-endpoint-"));
process.env.PI_MULTI_ACCOUNT_LOG = "0";
process.env.PI_CODING_AGENT_DIR = dir;
process.env.PI_MULTI_ACCOUNT_LOG_FILE = join(dir, "extension.log");

import { AccountStore } from "@narumitw/pi-accounts/src/account-store.ts";
import type { AccountProviderAdapter } from "@narumitw/pi-accounts/src/oauth.ts";
import { InMemoryAccountStorageBackend } from "@narumitw/pi-accounts/src/storage.ts";
import { PmaEngine } from "../src/core/engine.ts";
import { isEndpointTrouble } from "../src/errors.ts";
import {
	accountsNeedingRelogin,
	acquireBackgroundRefreshLoop,
	isCredentialSuspect,
	markCredentialSuspect,
	REFRESH_SKEW_MS,
	refreshAccountCredential,
	refreshBlockedUntil,
	refreshFailureDetail,
	resetRefreshFailuresForTesting,
	resetSuspectCredentialsForTesting,
} from "../src/refresh.ts";

const MINUTE = 60 * 1000;

/** The classifier, on the shapes actually seen in the reporters' logs. */
const trouble = [
	"anthropic account refresh failed: TypeError: fetch failed; cause=Error: getaddrinfo ENOTFOUND platform.claude.com; code=ENOTFOUND; errno=-3007.",
	"anthropic account refresh failed: Error: HTTP request failed. status=403; body={ \"error\": { \"type\": \"forbidden\", \"message\": \"Request not allowed\" } }.",
	"HTTP request failed. status=429",
	"HTTP request failed. status=503",
	"fetch failed",
];
for (const detail of trouble) assert.equal(isEndpointTrouble(detail), true, `endpoint trouble: ${detail.slice(0, 40)}`);

const credentialTrouble = [
	"body={ \"error\": \"invalid_grant\", \"error_description\": \"Refresh token not found or invalid\" }",
	"HTTP request failed. status=401",
];
for (const detail of credentialTrouble) assert.equal(isEndpointTrouble(detail), false, `credential: ${detail.slice(0, 40)}`);

function adapterThatFailsWith(message: string): AccountProviderAdapter {
	return {
		id: "anthropic",
		displayName: "Anthropic",
		oauth: {
			refresh: async () => {
				throw new Error(message);
			},
		},
	} as unknown as AccountProviderAdapter;
}

/** A store holding one token that expires at `expires` (absolute). */
async function storeExpiringAt(expires: number): Promise<{ store: AccountStore; held: { access: string; refresh: string; expires: number } }> {
	const store = new AccountStore(new InMemoryAccountStorageBackend());
	const held = { access: "access-held", refresh: "refresh-held", expires };
	await store.updateProviderAsync("anthropic", async () => ({
		active: "personal",
		accounts: { personal: { type: "oauth" as const, ...held } },
	}));
	return { store, held };
}

/** A store holding one token that expires in `expiresInMs`. */
async function storeWith(expiresInMs: number): Promise<{ store: AccountStore; held: { access: string; refresh: string; expires: number } }> {
	return storeExpiringAt(Date.now() + expiresInMs);
}

const NETWORK = "anthropic account refresh failed: TypeError: fetch failed; cause=Error: getaddrinfo ENOTFOUND platform.claude.com";

// --- a token with life left survives the outage -----------------------------

resetRefreshFailuresForTesting();
resetSuspectCredentialsForTesting();
let { store } = await storeWith(REFRESH_SKEW_MS - MINUTE); // inside the skew: a refresh is due
let resolved = await refreshAccountCredential(store, adapterThatFailsWith(NETWORK), "personal", {
	type: "oauth",
	access: "access-held",
	refresh: "refresh-held",
	expires: Date.now() + REFRESH_SKEW_MS - MINUTE,
});
assert.equal(resolved.access, "access-held", "the still-valid token is served through the outage");
assert.deepEqual(accountsNeedingRelogin("anthropic", ["personal"]), [], "an unreachable endpoint is not a re-login");
assert.match(refreshFailureDetail("anthropic", "personal") ?? "", /ENOTFOUND/, "but the outage is on record for the backoff and the row");
assert.deepEqual(accountsNeedingRelogin("anthropic", ["personal"]), [], "so the footer does not send the user to /accounts");

// A 403 from the endpoint is the same story: the token still works against the API.
resetRefreshFailuresForTesting();
({ store } = await storeWith(REFRESH_SKEW_MS - MINUTE));
resolved = await refreshAccountCredential(
	store,
	adapterThatFailsWith('HTTP request failed. status=403; body={ "error": { "type": "forbidden", "message": "Request not allowed" } }'),
	"personal",
	{ type: "oauth", access: "access-held", refresh: "refresh-held", expires: Date.now() + REFRESH_SKEW_MS - MINUTE },
);
assert.equal(resolved.access, "access-held");
assert.match(refreshFailureDetail("anthropic", "personal") ?? "", /status=403/, "and the 403 is on record for the backoff and the row");
assert.deepEqual(accountsNeedingRelogin("anthropic", ["personal"]), [], "and not a re-login either");

// A 5xx that answers with a bare OAuth code body still carries no verdict on the token.
resetRefreshFailuresForTesting();
({ store } = await storeWith(REFRESH_SKEW_MS - MINUTE));
resolved = await refreshAccountCredential(
	store,
	adapterThatFailsWith('HTTP request failed. status=500; body={"error":"server_error"}'),
	"personal",
	{ type: "oauth", access: "access-held", refresh: "refresh-held", expires: Date.now() + REFRESH_SKEW_MS - MINUTE },
);
assert.equal(resolved.access, "access-held");
assert.match(refreshFailureDetail("anthropic", "personal") ?? "", /server_error/, "and the 5xx is on record for the backoff and the row");
assert.deepEqual(accountsNeedingRelogin("anthropic", ["personal"]), [], "and not a re-login either");

// --- an expired token still fails, so the caller can fail over --------------

resetRefreshFailuresForTesting();
({ store } = await storeWith(-MINUTE));
await assert.rejects(
	refreshAccountCredential(store, adapterThatFailsWith(NETWORK), "personal", {
		type: "oauth",
		access: "access-held",
		refresh: "refresh-held",
		expires: Date.now() - MINUTE,
	}),
	/ENOTFOUND/,
	"an expired token nobody could renew is a failure",
);
assert.match(refreshFailureDetail("anthropic", "personal") ?? "", /ENOTFOUND/, "and it is reported");

// The defer/throw boundary is on the caller's clock, not the wall clock: a token
// expiring exactly now has nothing left to serve.
resetRefreshFailuresForTesting();
let boundaryNow = Date.now();
({ store } = await storeExpiringAt(boundaryNow));
await assert.rejects(
	refreshAccountCredential(store, adapterThatFailsWith(NETWORK), "personal", {
		type: "oauth",
		access: "access-held",
		refresh: "refresh-held",
		expires: boundaryNow,
	}, boundaryNow),
	/ENOTFOUND/,
	"a token expiring exactly at `now` is already gone",
);

// Same, for a caller whose clock lags the wall clock: the token is expired on
// the caller's clock even though a few seconds remain by the wall clock.
resetRefreshFailuresForTesting();
boundaryNow = Date.now() - MINUTE;
({ store } = await storeExpiringAt(boundaryNow - 30_000));
await assert.rejects(
	refreshAccountCredential(store, adapterThatFailsWith(NETWORK), "personal", {
		type: "oauth",
		access: "access-held",
		refresh: "refresh-held",
		expires: boundaryNow - 30_000,
	}, boundaryNow),
	/ENOTFOUND/,
	"a token expired on the caller's clock is a failure",
);

// One millisecond past `now` is still life: it is deferred, not failed.
resetRefreshFailuresForTesting();
boundaryNow = Date.now() - MINUTE;
({ store } = await storeExpiringAt(boundaryNow + 1));
resolved = await refreshAccountCredential(
	store,
	adapterThatFailsWith(NETWORK),
	"personal",
	{ type: "oauth", access: "access-held", refresh: "refresh-held", expires: boundaryNow + 1 },
	boundaryNow,
);
assert.equal(resolved.access, "access-held", "a token with life on the caller's clock is deferred");
assert.deepEqual(accountsNeedingRelogin("anthropic", ["personal"]), [], "and not a re-login either");

// --- a rejection keeps the access token, and still asks for a re-login ------

// `invalid_grant` says the pair died, not the token in hand: serving it keeps the account
// working until it lapses, and the mark is what asks for the re-login.
resetRefreshFailuresForTesting();
resetSuspectCredentialsForTesting();
const expires = Date.now() + REFRESH_SKEW_MS - MINUTE;
({ store } = await storeExpiringAt(expires));
const held = { type: "oauth" as const, access: "access-held", refresh: "refresh-held", expires };
const served = await refreshAccountCredential(
	store,
	adapterThatFailsWith('body={ "error": "invalid_grant", "error_description": "Refresh token not found or invalid" }'),
	"personal",
	held,
);
assert.equal(served.access, "access-held", "the token that still has life is served through the rejection");
assert.equal(served.expires, held.expires);
assert.equal(isCredentialSuspect("anthropic", "personal"), true, "and the account is marked for a re-login");
assert.deepEqual(accountsNeedingRelogin("anthropic", ["personal"]), ["personal"], "which is what the footer's re-login warning reads");

// Once the token has lapsed nothing can answer with it, so the rejection is raised.
resetRefreshFailuresForTesting();
resetSuspectCredentialsForTesting();
({ store } = await storeWith(-MINUTE));
await assert.rejects(
	refreshAccountCredential(
		store,
		adapterThatFailsWith('body={ "error": "invalid_grant" }'),
		"personal",
		{ type: "oauth", access: "access-held", refresh: "refresh-held", expires: Date.now() - MINUTE },
	),
	/invalid_grant/,
	"an expired token has nothing left to serve",
);
assert.deepEqual(accountsNeedingRelogin("anthropic", ["personal"]), ["personal"]);
assert.match(refreshFailureDetail("anthropic", "personal") ?? "", /invalid_grant/);

// A lapsed token under a 401 still leaves the footer dark: isPermanentFailure does not know 401.
resetRefreshFailuresForTesting();
resetSuspectCredentialsForTesting();
({ store } = await storeWith(-MINUTE));
await assert.rejects(
	refreshAccountCredential(
		store,
		adapterThatFailsWith("HTTP request failed. status=401"),
		"personal",
		{ type: "oauth", access: "access-held", refresh: "refresh-held", expires: Date.now() - MINUTE },
	),
	/401/,
	"a lapsed token under a 401 is a failure",
);
assert.deepEqual(accountsNeedingRelogin("anthropic", ["personal"]), [], "but the footer stays dark, as the header promises");
assert.match(refreshFailureDetail("anthropic", "personal") ?? "", /401/, "and the 401 is what is on record");

// A forced refresh follows a 401 and a rejected refresh: the token is still served, the account
// stays marked, and the next request is what proves the token dead.
resetRefreshFailuresForTesting();
resetSuspectCredentialsForTesting();
({ store } = await storeWith(60 * MINUTE));
const far = { ...held, expires: Date.now() + 60 * MINUTE };
let unforcedAttempts = 0;
const countedRejection = {
	...adapterThatFailsWith('body={ "error": "invalid_grant" }'),
	oauth: {
		refresh: async () => {
			unforcedAttempts += 1;
			throw new Error('body={ "error": "invalid_grant" }');
		},
	},
} as unknown as AccountProviderAdapter;
await refreshAccountCredential(store, countedRejection, "personal", far);
assert.equal(unforcedAttempts, 0, "a token outside the skew is not refreshed unforced");
assert.equal(refreshFailureDetail("anthropic", "personal"), undefined, "and nothing is recorded for it");
const forced = await refreshAccountCredential(store, adapterThatFailsWith('body={ "error": "invalid_grant" }'), "personal", far, Date.now(), { force: true });
assert.equal(forced.access, "access-held", "a forced refresh is deferred, not fatal");
assert.equal(isCredentialSuspect("anthropic", "personal"), true, "and the account still needs a re-login");
assert.deepEqual(accountsNeedingRelogin("anthropic", ["personal"]), ["personal"], "a rejected refresh is a re-login even while the token is still served");

// The 401 shape is deferred the same way, but `isPermanentFailure` does not know it, so today the
// footer stays silent. Pinning that keeps the header's promise from drifting silently.
resetRefreshFailuresForTesting();
resetSuspectCredentialsForTesting();
({ store } = await storeWith(60 * MINUTE));
resolved = await refreshAccountCredential(store, adapterThatFailsWith("HTTP request failed. status=401"), "personal", { ...held, expires: Date.now() + 60 * MINUTE }, Date.now(), { force: true });
assert.equal(resolved.access, "access-held", "a 401 is deferred like a rejection while the token has life");
assert.equal(isCredentialSuspect("anthropic", "personal"), true, "and the account is marked for a forced refresh");
assert.deepEqual(accountsNeedingRelogin("anthropic", ["personal"]), [], "but the 401 alone still does not light the footer");

// A token the provider already rejected (suspect, so a forced refresh) that also
// cannot be renewed keeps its mark: the sweep clears it before the attempt, so a
// silent deferral would let the next request trust the dead token again.
resetRefreshFailuresForTesting();
resetSuspectCredentialsForTesting();
({ store } = await storeWith(REFRESH_SKEW_MS - MINUTE));
markCredentialSuspect("anthropic", "personal", "provider answered 401");
resolved = await refreshAccountCredential(
	store,
	adapterThatFailsWith(NETWORK),
	"personal",
	{ type: "oauth", access: "access-held", refresh: "refresh-held", expires: Date.now() + REFRESH_SKEW_MS - MINUTE },
	Date.now(),
	{ force: true },
);
assert.equal(resolved.access, "access-held", "a forced refresh is deferred, not fatal");
assert.equal(isCredentialSuspect("anthropic", "personal"), true, "and the rejection stays on record");
assert.deepEqual(accountsNeedingRelogin("anthropic", ["personal"]), [], "while an endpoint outage is still not a re-login");

// The next sweep ticks a still-suspect account, clears the mark before its attempt and a
// success does not re-mark it: the mark cannot outlive the outage. The failure is left on
// record and a re-login replaces the token so the backoff does not skip the sweep - otherwise
// an empty failure map would make the backoff assert below pass whatever the sweep does.
resetRefreshFailuresForTesting();
resetSuspectCredentialsForTesting();
markCredentialSuspect("anthropic", "personal", "provider answered 401");
await refreshAccountCredential(store, adapterThatFailsWith(NETWORK), "personal", { type: "oauth", ...held }, Date.now(), { force: true });
await store.updateProviderAsync("anthropic", async (state) => ({ ...state, accounts: { ...state.accounts, personal: { type: "oauth" as const, ...held, access: "access-relogin" } } }));
assert.notEqual(refreshBlockedUntil("anthropic", "personal", held, Date.now()), undefined, "precondition: the failed token is still on the backoff");
const recovered = acquireBackgroundRefreshLoop(store, [
	{
		id: "anthropic",
		displayName: "Anthropic",
		oauth: { refresh: async () => ({ ...held, access: "access-rotated", refresh: "refresh-rotated", expires: Date.now() + 60 * MINUTE }) },
	} as unknown as AccountProviderAdapter,
]);
await recovered.refreshNow();
recovered.stop();
assert.equal(isCredentialSuspect("anthropic", "personal"), false, "a successful refresh drops the mark");
assert.equal(refreshBlockedUntil("anthropic", "personal", held, Date.now()), undefined, "and the backoff with it");

// The sweep defers on the same terms, and its tick must not delete the backoff the deferral just
// recorded: that is what keeps a dead endpoint from being asked once a minute per account.
resetRefreshFailuresForTesting();
resetSuspectCredentialsForTesting();
({ store } = await storeWith(REFRESH_SKEW_MS - MINUTE));
let attempts = 0;
const counted = {
	...adapterThatFailsWith(NETWORK),
	oauth: {
		refresh: async () => {
			attempts += 1;
			throw new Error(NETWORK);
		},
	},
} as unknown as AccountProviderAdapter;
const sweep = acquireBackgroundRefreshLoop(store, [counted]);
await sweep.refreshNow();
assert.equal(refreshBlockedUntil("anthropic", "personal", held, Date.now()) !== undefined, true, "the sweep's own deferred attempt stays on the backoff");
assert.equal(isCredentialSuspect("anthropic", "personal"), false, "an endpoint outage is not a rejection, but the token is still deferred");
await sweep.refreshNow();
sweep.stop();
assert.equal(attempts, 1, "the tick after a deferred attempt does not ask the dead endpoint again");

// A re-login — a different, fresh credential from another writer — is a recovery: the record and
// the mark from the rejected pair cannot outlive it. The mark still forces this tick to refresh
// (which is what clears them), so the re-login's own token is rotated once.
resetRefreshFailuresForTesting();
resetSuspectCredentialsForTesting();
({ store } = await storeWith(REFRESH_SKEW_MS - MINUTE));
const armed = (await store.readProviderAsync("anthropic")).accounts.personal!;
await refreshAccountCredential(store, adapterThatFailsWith(NETWORK), "personal", armed);
markCredentialSuspect("anthropic", "personal", "provider answered 401");
assert.match(refreshFailureDetail("anthropic", "personal") ?? "", /ENOTFOUND/, "the failure is on record");
await store.updateProviderAsync("anthropic", async (state) => ({
	...state,
	accounts: { personal: { type: "oauth" as const, access: "access-relogin", refresh: "refresh-relogin", expires: Date.now() + 4 * 3_600_000 } },
}));
let rotations = 0;
const reloginSweep = acquireBackgroundRefreshLoop(store, [
	{
		...adapterThatFailsWith(NETWORK),
		oauth: {
			refresh: async () => {
				rotations += 1;
				return { type: "oauth" as const, access: "access-after", refresh: "refresh-after", expires: Date.now() + 4 * 3_600_000 };
			},
		},
	} as unknown as AccountProviderAdapter,
]);
await reloginSweep.refreshNow();
reloginSweep.stop();
assert.equal(rotations, 1, "a still-suspect account is force-refreshed, so the re-login token is rotated once");
assert.equal((await store.readProviderAsync("anthropic")).accounts.personal!.access, "access-after", "the op that clears the marks did rotate the re-login token");
assert.equal(refreshFailureDetail("anthropic", "personal"), undefined, "the outage record cannot outlive a healed account");
assert.equal(isCredentialSuspect("anthropic", "personal"), false, "nor the mark");

// The request path takes the same backoff: the engine refreshes a suspect account on every
// request and has no rule of its own, so without it a deferred sweep turns each turn into a 30 s
// stall against the dead endpoint. Once the token lapses the request retries and reports.
const engineDir = mkdtempSync(join(tmpdir(), "pi-multi-account-endpoint-engine-"));
const originalFetch = globalThis.fetch;
const tokenCalls: string[] = [];
globalThis.fetch = (async (input: RequestInfo | URL) => {
	tokenCalls.push(String(input));
	throw new Error("TypeError: fetch failed; cause=Error: getaddrinfo ENOTFOUND platform.claude.com");
}) as typeof fetch;
const { signal } = new AbortController();
const resolveFor = async (accountStore: AccountStore) => {
	const engine = new PmaEngine(engineDir, { store: accountStore });
	await engine.syncAccounts();
	return engine.models.getProvider("anthropic")!.auth.apiKey!.resolve!({ signal } as never);
};

resetRefreshFailuresForTesting();
resetSuspectCredentialsForTesting();
({ store } = await storeWith(REFRESH_SKEW_MS - MINUTE));
// The deferral is what arms the backoff, so the request path is driven against the real record.
await refreshAccountCredential(store, adapterThatFailsWith(NETWORK), "personal", held);
const before = tokenCalls.length;
const servedByRequest = await resolveFor(store);
assert.equal(servedByRequest?.auth.apiKey, "access-held", "an armed backoff serves the token in hand on the request path too");
assert.equal(tokenCalls.length, before, "so a dead endpoint is not asked again on every turn");

resetRefreshFailuresForTesting();
resetSuspectCredentialsForTesting();
const lapsed = await storeExpiringAt(Date.now() - MINUTE);
await assert.rejects(
	refreshAccountCredential(lapsed.store, adapterThatFailsWith(NETWORK), "personal", { ...held, expires: Date.now() - MINUTE }),
	/ENOTFOUND/,
	"an expired token has nothing left to serve",
);
await assert.rejects(resolveFor(lapsed.store), /ENOTFOUND/, "and the request path retries once the token has lapsed");
assert.equal(tokenCalls.length, 1, "that retry is what reaches the endpoint");

// A suspect account outside the skew is refreshed *because* the engine derives `force` from the
// mark: without it the request path would serve the rejected token without asking the endpoint.
// The backoff is cleared afterwards, because an armed one would skip the refresh and mask it.
resetRefreshFailuresForTesting();
resetSuspectCredentialsForTesting();
markCredentialSuspect("anthropic", "personal", "provider answered 401");
({ store } = await storeWith(60 * MINUTE));
await refreshAccountCredential(
	store,
	adapterThatFailsWith("HTTP request failed. status=401"),
	"personal",
	{ ...held, expires: Date.now() + 60 * MINUTE },
	Date.now(),
	{ force: true },
);
resetRefreshFailuresForTesting();
const suspectCalls = tokenCalls.length;
const servedSuspect = await resolveFor(store);
assert.equal(tokenCalls.length, suspectCalls + 1, "a suspect token outside the skew is refreshed on the request path, not served");
assert.equal(servedSuspect?.auth.apiKey, "access-held", "and the still-live token is what the caller gets");
assert.equal(isCredentialSuspect("anthropic", "personal"), true, "while the failed attempt keeps the mark");
globalThis.fetch = originalFetch;
console.log("refresh-endpoint-trouble.test.ts ok");
