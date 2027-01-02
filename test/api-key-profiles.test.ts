/**
 * A named API key profile is an account whose credential is the key itself.
 *
 * Anthropic bills API keys apart from a subscription, so the two must be able
 * to live side by side: same namespace, same `anthropic-<name>` alias, same
 * pool, same `/model` entry. What a key profile must never do is enter the
 * token machinery — it has no expiry, no rotation and no refresh token, and a
 * refresh attempt on one would fail the request rather than fix it.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const agentDir = mkdtempSync(join(tmpdir(), "pi-multi-account-apikey-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_MULTI_ACCOUNT_AUTO_IMPORT = "0";
process.env.PI_MULTI_ACCOUNT_BACKGROUND_REFRESH = "1";
process.env.PI_MULTI_ACCOUNT_LOG = "info";
process.env.PI_MULTI_ACCOUNT_LOG_FILE = join(agentDir, "pma.log");
process.env.PI_OFFLINE = "1";

import { normalizeApiKeyInput, wireCredential } from "../src/core/credentials.ts";
import { expandPoolAccounts } from "../src/pools-store.ts";
import { fingerprint } from "../src/core/storage.ts";

const { PmaEngine } = await import("../src/core/engine.ts");
const { RouteRouter } = await import("../src/core/routes.ts");
const { AccountStore } = await import("@narumitw/pi-accounts/src/account-store.ts");
const { acquireBackgroundRefreshLoop } = await import("../src/refresh.ts");
const { isCredentialSuspect, markCredentialSuspect, refreshAccountCredential, resetSuspectCredentialsForTesting } = await import("../src/refresh.ts");
const { updateBillingStatus } = await import("../src/session-state.ts");

const KEY = "sk-ant-usr-personal-key";
const OAUTH_ACCESS = "sk-ant-oat01-still-valid";

const accountsFile = join(agentDir, "pi-accounts.json");
const writeAccounts = (active: string) =>
	writeFileSync(
		accountsFile,
		`${JSON.stringify(
			{
				version: 1,
				providers: {
					anthropic: {
						active,
						accounts: {
							sub: { type: "oauth", access: OAUTH_ACCESS, refresh: "sk-ant-ort01-r", expires: 4102444800000 },
							personal: { type: "api_key", key: KEY },
						},
					},
				},
			},
			null,
			2,
		)}\n`,
		"utf8",
	);

// --- the two shapes -------------------------------------------------------

assert.deepEqual(wireCredential({ type: "api_key", key: KEY })["access"], KEY, "a key profile is its own wire credential");
{
	const oauth = { type: "oauth" as const, access: "a", refresh: "r", expires: 1 };
	assert.equal(wireCredential(oauth), oauth, "an OAuth credential is handed on untouched, expiry included");
}
assert.deepEqual(normalizeApiKeyInput("  sk-ant-api\n"), { type: "api_key", key: "sk-ant-api" }, "a pasted newline is dropped");
assert.deepEqual(normalizeApiKeyInput('"sk-ant-api"'), { type: "api_key", key: "sk-ant-api" }, "surrounding quotes are dropped");
assert.throws(() => normalizeApiKeyInput("   "), /non-empty/);
assert.throws(() => normalizeApiKeyInput("sk-ant api"), /whitespace/);

// --- the store -------------------------------------------------------------

const store = new AccountStore();
writeAccounts("personal");
{
	const state = await store.readProviderAsync("anthropic");
	assert.equal(state.accounts.personal.type, "api_key");
	assert.equal((state.accounts.personal as { key: string }).key, KEY);
}
// A key profile carries no OAuth field; a mixed record is a mistake, not a variant.
writeFileSync(
	accountsFile,
	JSON.stringify({ version: 1, providers: { anthropic: { accounts: { mixed: { type: "api_key", key: KEY, access: "x" } } } } }),
	"utf8",
);
assert.throws(() => store.read(), /must not contain OAuth fields/);
writeAccounts("personal");

// --- aliases, the active override and the catalogue fallback ----------------

resetSuspectCredentialsForTesting();
const engine = new PmaEngine(agentDir, { store });
await engine.initialize({ network: false });

const ids = engine.accountProviders.map((provider) => provider.id);
assert.ok(ids.includes("anthropic-personal"), `a key profile gets its own pinned provider (${ids.join(", ")})`);
assert.ok(ids.includes("anthropic"), "an active key profile also answers as the canonical provider");

const alias = engine.accountProviders.find((provider) => provider.id === "anthropic-personal")!;
const resolved = await alias.auth.apiKey!.resolve!({ signal: new AbortController().signal } as never);
assert.deepEqual(resolved?.auth, { apiKey: KEY }, "the alias sends the key itself");
// No catalogue of its own: exactly the built-in list, extras included, so a
// regression that falls back to another provider's models cannot pass.
{
	const { builtinProviders } = await import("@earendil-works/pi-ai/providers/all");
	const { withExtraModels } = await import("../src/models.ts");
	const builtin = builtinProviders().find((provider) => provider.id === "anthropic")!.getModels();
	assert.deepEqual(
		alias.getModels().map((entry) => entry.id),
		withExtraModels(builtin as never).map((entry: { id: string }) => entry.id),
	);
	// The same for pi's own login, while nobody has read its list.
	assert.deepEqual(
		new PmaEngine(mkdtempSync(join(tmpdir(), "pma-own-login-"))).models.getModels("anthropic").map((entry) => entry.id),
		withExtraModels(builtin as never).map((entry: { id: string }) => entry.id),
	);
}

// The session.account line is what an operator greps after a surprise 401: it
// has to fingerprint the key instead of logging an empty credential.
await updateBillingStatus(store, {
	model: { provider: "anthropic-personal", id: "claude-haiku-5-5" },
	ui: { notify: () => undefined, setStatus: () => undefined },
} as never);
{
	const logged = readFileSync(join(agentDir, "pma.log"), "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as { event?: string; resolvedAccount?: string; credential?: { access?: string } })
		.filter((entry) => entry.event === "session.account" && entry.resolvedAccount === "personal");
	assert.equal(logged.at(-1)?.credential?.access, fingerprint(KEY), "the log names the key, not undefined");
}

// A 401 on the key is attributed to that account, as it is for a token.
await engine.rejected("anthropic", KEY);
assert.equal(isCredentialSuspect("anthropic", "personal"), true);
await engine.rejected("anthropic", "sk-ant-usr-other");
assert.equal(isCredentialSuspect("anthropic", "sub"), false, "another secret does not mark the OAuth account");

// --- pools and routes reach key profiles too --------------------------------

{
	const state = await store.readProviderAsync("anthropic");
	assert.deepEqual(
		expandPoolAccounts({ name: "p", accounts: "all" }, Object.keys(state.accounts), state.active),
		["personal", "sub"],
		"an all-account pool visits the active key profile first",
	);
	const candidates = await new RouteRouter(engine).candidates({ id: "r", mode: "order", targets: [{ provider: "anthropic", model: "m", account: "*" }] });
	assert.deepEqual(
		candidates.map((target) => target.account),
		["personal", "sub"],
		"an account wildcard expands to both kinds",
	);
}

// --- the refresh sweep leaves it alone --------------------------------------

{
	let refreshes = 0;
	const adapter = {
		id: "anthropic",
		displayName: "Anthropic",
		oauth: {
			refresh: async () => {
				refreshes += 1;
				return { type: "oauth", access: "rotated", refresh: "r2", expires: Date.now() + 3600_000 };
			},
		},
	} as never;

	writeFileSync(
		accountsFile,
		JSON.stringify({ version: 1, providers: { anthropic: { accounts: { personal: { type: "api_key", key: KEY } } } } }),
		"utf8",
	);
	await acquireBackgroundRefreshLoop(store, [adapter]).refreshNow();
	assert.equal(refreshes, 0, "a key profile has nothing to rotate");

	// Nothing rotates a key, so the sweep is the only thing that can clear a mark.
	markCredentialSuspect("anthropic", "personal", "provider answered 401");
	await acquireBackgroundRefreshLoop(store, [adapter]).refreshNow();
	assert.equal(isCredentialSuspect("anthropic", "personal"), false, "the sweep clears a key profile's health mark");

	writeFileSync(
		accountsFile,
		JSON.stringify({
			version: 1,
			providers: {
				anthropic: {
					accounts: {
						personal: { type: "api_key", key: KEY },
						sub: { type: "oauth", access: "old", refresh: "r", expires: Date.now() + 60_000 },
					},
				},
			},
		}),
		"utf8",
	);
	await acquireBackgroundRefreshLoop(store, [adapter]).refreshNow();
	assert.equal(refreshes, 1, "an expiring OAuth account is still swept beside it");
	assert.match(readFileSync(accountsFile, "utf8"), /rotated/);
	assert.match(readFileSync(accountsFile, "utf8"), /sk-ant-usr-personal-key/, "the key profile survives the sweep untouched");
}

// --- a key pasted while a refresh is in flight ------------------------------
// The rotated token is not automatically the newer credential: the key is.
{
	const KEY2 = "sk-ant-usr-pasted-mid-flight";
	writeFileSync(
		accountsFile,
		JSON.stringify({
			version: 1,
			providers: { anthropic: { active: "sub", accounts: { sub: { type: "oauth", access: "old", refresh: "r", expires: Date.now() + 60_000 } } } },
		}),
		"utf8",
	);
	let release = () => undefined;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const adapter = {
		id: "anthropic",
		displayName: "Anthropic",
		oauth: {
			refresh: async () => {
				await gate;
				return { type: "oauth", access: "rotated", refresh: "r2", expires: Date.now() + 3600_000 };
			},
		},
	} as never;

	const inFlight = refreshAccountCredential(store, adapter, "sub", { type: "oauth", access: "old", refresh: "r", expires: Date.now() + 60_000 });
	await new Promise((resolve) => setTimeout(resolve, 20));
	await store.updateProvider("anthropic", (current) => ({ ...current, accounts: { sub: { type: "api_key", key: KEY2 } } }));
	release();
	await inFlight;

	const after = (await store.readProviderAsync("anthropic")).accounts.sub;
	assert.equal(after.type, "api_key", "the pasted key survives the refresh that was already in flight");
	assert.equal((after as { key: string }).key, KEY2);
}

rmSync(agentDir, { recursive: true, force: true });
console.log("api key profiles: alias, active override, pool, wildcard and sweep skip the token machinery");

// --- the CLI path -----------------------------------------------------------

{
	const cliDir = mkdtempSync(join(tmpdir(), "pi-multi-account-apikey-cli-"));
	const run = (argv: string[], stdin?: string) =>
		execFileSync(process.execPath, ["bin/pi-multi-account.mjs", ...argv, "--agent-dir", cliDir], {
			encoding: "utf8",
			...(stdin === undefined ? {} : { input: stdin }),
		});
	const stored = () =>
		JSON.parse(readFileSync(join(cliDir, "pi-accounts.json"), "utf8")).providers.anthropic;

	assert.match(run(["account", "add-key", "auto"], `${KEY}\n`), /saved anthropic api key profile auto/);
	assert.equal(stored().accounts.auto.type, "api_key", "the key arrives on stdin, trimmed");
	assert.equal(stored().active, "auto", "a new profile becomes the active account");
	assert.match(run(["account", "add-key", "inline", "anthropic", KEY]), /saved anthropic api key profile inline/);
	assert.equal(stored().accounts.inline.key, KEY, "and as an argument");

	const listed = run(["account", "list"]);
	assert.match(listed, /"kind": "api_key"/);
	assert.equal(listed.includes(KEY), false, "list prints a fingerprint, never the key");

	assert.match(run(["account", "remove", "anthropic", "auto"]), /removed anthropic auto/);
	assert.equal(stored().accounts.auto, undefined);
	assert.equal(stored().active, "inline", "removing another account leaves the selection alone");
	assert.match(run(["account", "remove", "anthropic", "inline"]), /removed anthropic inline/);
	assert.equal(stored().active, undefined, "removing the active account clears the selection");
	assert.throws(() => run(["account", "remove", "anthropic", "inline"]), /no anthropic account "inline"/);
	assert.throws(() => run(["account", "add-key", "x", "anthropic", "two words"]), /whitespace/);

	// A Google Antigravity account left by 1.6 can be listed and forgotten: the provider is gone, so
	// nothing else takes its id, but its entries must stay readable.
	const file = join(cliDir, "pi-accounts.json");
	const data = JSON.parse(readFileSync(file, "utf8"));
	data.providers["google-antigravity"] = { accounts: { home: { type: "oauth", access: "a", refresh: "r", expires: 9, project: "p" } }, active: "home" };
	writeFileSync(file, JSON.stringify(data));
	// Listing a leftover provider works (you need the name to remove it); only a new key is refused.
	assert.match(run(["account", "list", "google-antigravity"]), /"accounts"/);
	assert.throws(() => run(["account", "add-key", "x", "google-antigravity", KEY]), /Unknown provider "google-antigravity"/);
	assert.match(run(["account", "remove", "google-antigravity", "home"]), /removed google-antigravity home/);
	const after = JSON.parse(readFileSync(file, "utf8")).providers;
	assert.deepEqual(after["google-antigravity"]?.accounts, {});
	assert.equal(after["google-antigravity"]?.active, undefined);
	rmSync(cliDir, { recursive: true, force: true });
}
