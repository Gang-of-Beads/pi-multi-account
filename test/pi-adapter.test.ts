import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerPiProviders } from "../src/pi-adapter.ts";
import { resetLogConfigForTesting } from "../src/debug-log.ts";

const logFile = join(mkdtempSync(join(tmpdir(), "pma-adapter-log-")), "adapter.log");
process.env.PI_MULTI_ACCOUNT_LOG_FILE = logFile;
const commands = new Map<string, { handler: (args: string, ctx: never) => Promise<void> }>();
const notices: { message: string; level: string }[] = [];
const calls: string[] = [];
const imported: string[] = [];
const published: { id: string }[] = [];
let errors: string[] = [];
const engine = {
	agentDir: mkdtempSync(join(tmpdir(), "pma-adapter-")),
	dynamicProviders: [],
	accountProviders: [],
	definedProviders: [{ id: "relay" }],
	importProvider: (p: { id: string }) => {
		imported.push(p.id);
	},
	canonicalProvider: (id: string) => id,
	reloadDefinitions: () => {
		calls.push("reloadDefinitions");
	},
	syncAccounts: async () => {
		calls.push("syncAccounts");
	},
	refresh: async (options: { force?: boolean }) => {
		assert.deepEqual(options, { force: true });
		calls.push("refresh");
		return { errors };
	},
};
const binding = registerPiProviders(
	{
		registerCommand: (name: string, command: { handler: (args: string, ctx: never) => Promise<void> }) => commands.set(name, command),
		registerProvider: (provider: { id: string }) => {
			published.push(provider);
		},
		unregisterProvider: () => undefined,
	} as never,
	engine as never,
);
const ctx = {
	modelRegistry: {
		getRegisteredProviderIds: () => ["relay", "unrelated"],
		getProvider: (id: string) => ({ id }),
		registerProvider: () => undefined,
		unregisterProvider: () => undefined,
	},
	ui: { notify: (message: string, level: string) => notices.push({ message, level }) },
} as never;
for (const name of ["anthropic-account-providers", "codex-account-providers"]) {
	for (const failed of [true, false]) {
		errors = failed ? ["fixture-account: catalog unavailable; retained last good or built-in metadata"] : [];
		calls.length = 0;
		imported.length = 0;
		notices.length = 0;
		await commands.get(name)!.handler("", ctx);
		assert.deepEqual(calls, ["syncAccounts", "refresh", "syncAccounts", "reloadDefinitions"]);
		assert.deepEqual(imported, ["unrelated"], "a definition's id is not imported as a foreign provider");
		assert.deepEqual(notices, [{ message: failed ? errors[0] : "Account providers refreshed.", level: failed ? "warning" : "info" }]);
	}
}
// A definition written during a sync is live before that sync publishes, in place of the stale object.
const edited = { id: "relay" };
engine.reloadDefinitions = () => {
	engine.definedProviders = [edited];
};
const before = published.length;
await binding.sync(ctx);
const republished = published.slice(before).filter((provider) => provider.id === "relay");
assert.equal(republished.at(-1), edited, "the definition reloaded by the sync is published, not the stale object");
await binding.stop(ctx);
console.log("ok: Pi adapter compatibility refresh commands report discovery errors");

// A login landing while the process already runs must go live on its own: the account set is
// polled, so no restart (and no reliance on a single filesystem event) is needed.
{
	const dir = mkdtempSync(join(tmpdir(), "pma-adapter-accounts-"));
	const storeFile = join(dir, "pi-accounts.json");
	const live = new Set<string>();
	let syncs = 0;
	const accountEngine = {
		agentDir: dir,
		dynamicProviders: [],
		accountProviders: [{ id: "anthropic-work" }],
		definedProviders: [],
		importProvider: () => undefined,
		canonicalProvider: (id: string) => (id.startsWith("anthropic-") ? "anthropic" : id),
		pinnedAccount: (id: string) => ({ provider: "anthropic", account: id.replace("anthropic-", "") }),
		reloadDefinitions: () => undefined,
		syncAccounts: async () => {
			syncs++;
		},
		refresh: async () => ({ errors: [] }),
	};
	const accountBinding = registerPiProviders(
		{
			registerCommand: () => undefined,
			registerProvider: (provider: { id: string }) => live.add(provider.id),
			unregisterProvider: (id: string) => live.delete(id),
		} as never,
		accountEngine as never,
		{ families: ["anthropic"], skipNativeAnthropic: () => true, commands: false },
	);
	const accountCtx = {
		modelRegistry: {
			getRegisteredProviderIds: () => [...live],
			getProvider: () => undefined,
			registerProvider: (provider: { id: string }) => live.add(provider.id),
			unregisterProvider: (id: string) => live.delete(id),
		},
	} as never;
	// The store is written so that its stat (inode, mtime, size) never changes: only the account
	// ids in it differ, so only the poll can notice.
	const body = (names: string[]) =>
		JSON.stringify({ version: 1, providers: { anthropic: { accounts: Object.fromEntries(names.map((name) => [name, { type: "oauth" }])) } } });
	const padded = Math.max(body(["work"]).length, body(["work", "personal"]).length);
	const writeStore = (names: string[]) => {
		const previous = existsSync(storeFile) ? statSync(storeFile).mtimeMs : undefined;
		writeFileSync(storeFile, body(names).padEnd(padded, " "));
		if (previous !== undefined) utimesSync(storeFile, previous / 1000, previous / 1000); // seconds keep the sub-ms part a Date drops
	};
	assert.equal(accountEngine.accountProviders.some((provider) => provider.id === "anthropic-personal"), false);
	// The login lands in the window between the session's own sync and this watcher: the store
	// already holds it here, so only the first tick can pick it up.
	accountEngine.accountProviders.push({ id: "anthropic-personal" });
	writeStore(["work", "personal"]);
	accountBinding.watchStore(accountCtx, { watch: false }); // the poll alone must carry it
	await new Promise((resolve) => setTimeout(resolve, 1200));
	assert.equal(live.has("anthropic-personal"), true, "an account stored before the watcher starts goes live on the first tick");
	assert.equal(syncs, 2, "the first tick reconciles once, before and after the catalogues");
	await new Promise((resolve) => setTimeout(resolve, 1200));
	assert.equal(syncs, 2, "an unchanged account set then schedules nothing");
	// And a removal takes it away again.
	accountEngine.accountProviders = [{ id: "anthropic-work" }];
	writeStore(["work"]);
	await new Promise((resolve) => setTimeout(resolve, 1400));
	assert.equal(live.has("anthropic-personal"), false, "a removed account disappears without a restart");
	// A real login moves the store's stat too, which this fixture otherwise freezes: the one tick that
	// reconciles it must not leave the change for the next tick to notice a second time.
	const before = syncs;
	accountEngine.accountProviders.push({ id: "anthropic-personal" });
	writeFileSync(storeFile, body(["work", "personal"]));
	await new Promise((resolve) => setTimeout(resolve, 1200));
	assert.equal(live.has("anthropic-personal"), true, "an account added while running goes live");
	assert.equal(syncs, before + 2, "one login costs exactly one pass: before and after the catalogues");
	// A pass that read the store before the login ends after it, and must not take the alias out again.
	accountEngine.accountProviders = [{ id: "anthropic-work" }];
	await accountBinding.sync(accountCtx);
	assert.equal(live.has("anthropic-personal"), true, "an account that is stored keeps its alias");
	await accountBinding.stop(accountCtx);
	rmSync(dir, { recursive: true, force: true });
	console.log("ok: an account added or removed while running goes live without a restart");
}

// A daemon runs every session in one process with one extension instance: one session ending must
// not switch the follower off for the sessions still open. That first shutdown is what left a newly
// added account invisible until the process restarted.
{
	const dir = mkdtempSync(join(tmpdir(), "pma-adapter-sessions-"));
	const storeFile = join(dir, "pi-accounts.json");
	writeFileSync(storeFile, JSON.stringify({ version: 1, providers: { anthropic: { accounts: { work: { type: "oauth" } } } } }));
	const apiRegistered = new Set<string>();
	let syncs = 0;
	const sharedEngine = {
		agentDir: dir,
		dynamicProviders: [],
		accountProviders: [{ id: "anthropic-work" }],
		definedProviders: [],
		importProvider: () => undefined,
		canonicalProvider: (id: string) => (id.startsWith("anthropic-") ? "anthropic" : id),
		reloadDefinitions: () => undefined,
		syncAccounts: async () => { syncs += 1; },
		refresh: async () => ({ errors: [] }),
	};
	const binding = registerPiProviders(
		{
			registerCommand: () => undefined,
			registerProvider: (provider: { id: string }) => apiRegistered.add(provider.id),
			unregisterProvider: (id: string) => apiRegistered.delete(id),
		} as never,
		sharedEngine as never,
		{ families: ["anthropic"], skipNativeAnthropic: () => true, commands: false },
	);
	// Two sessions of this one instance, exactly as the daemon has them: each owns its own registry,
	// which is the only way to tell a publish that reached both from one that reached the last seen.
	const sessionOf = () => {
		const ids = new Set<string>();
		const ctx = { modelRegistry: { getRegisteredProviderIds: () => [...ids], getProvider: () => undefined, registerProvider: (provider: { id: string }) => ids.add(provider.id), unregisterProvider: (id: string) => ids.delete(id) } } as never;
		return { ids, ctx };
	};
	const { ids: idsA, ctx: sessionA } = sessionOf();
	const { ids: idsB, ctx: sessionB } = sessionOf();
	binding.watchStore(sessionA, { watch: false });
	binding.watchStore(sessionB, { watch: false });
	binding.watchStore(sessionA, { watch: false }); // a reload re-registers the same session
	await new Promise((resolve) => setTimeout(resolve, 1200));
	sharedEngine.accountProviders.push({ id: "anthropic-personal" });
	writeFileSync(storeFile, JSON.stringify({ version: 1, providers: { anthropic: { accounts: { work: { type: "oauth" }, personal: { type: "oauth" } } } } }));
	await new Promise((resolve) => setTimeout(resolve, 1400));
	assert.equal(apiRegistered.has("anthropic-personal"), true, "the process-wide registration still happens");
	assert.equal(idsA.has("anthropic-personal"), true, "the session that was not seen last is reached too");
	assert.equal(idsB.has("anthropic-personal"), true);
	await binding.stop(sessionA); // session A closes, session B stays
	// A session that comes back must count again, or its next stop steals B's slot.
	binding.watchStore(sessionA, { watch: false });
	await new Promise((resolve) => setTimeout(resolve, 1200));
	await binding.stop(sessionA);
	const afterFirstStop = syncs;
	sharedEngine.accountProviders.push({ id: "anthropic-later" });
	writeFileSync(storeFile, JSON.stringify({ version: 1, providers: { anthropic: { accounts: { work: { type: "oauth" }, personal: { type: "oauth" }, later: { type: "oauth" } } } } }));
	await new Promise((resolve) => setTimeout(resolve, 1400));
	assert.ok(syncs > afterFirstStop, "the remaining session still follows the store");
	assert.equal(idsB.has("anthropic-later"), true, "the account goes live in the session still open");
	assert.equal(idsA.has("anthropic-personal"), true, "the closed session keeps what it had");
	assert.equal(idsA.has("anthropic-later"), false, "and is not written to any more");
	// The last session leaving does stop it: nothing follows the store any more.
	await binding.stop(sessionB);
	const afterLastStop = syncs;
	writeFileSync(storeFile, JSON.stringify({ version: 1, providers: { anthropic: { accounts: { work: { type: "oauth" } } } } }));
	await new Promise((resolve) => setTimeout(resolve, 1400));
	assert.equal(syncs, afterLastStop, "the follower is gone with the last session");
	rmSync(dir, { recursive: true, force: true });
	console.log("ok: a closing session leaves the store follower running for the others");
}

// A registration that silently does not stick, and a host without fs events, must both be diagnosable.
{
	resetLogConfigForTesting();
	const live = new Set(["anthropic-work"]);
	const drop = new Set(["anthropic-personal"]);
	const stub = {
		agentDir: mkdtempSync(join(tmpdir(), "pma-adapter-missing-")),
		dynamicProviders: [],
		accountProviders: [{ id: "anthropic-work" }, { id: "anthropic-personal" }],
		definedProviders: [],
		importProvider: () => undefined,
		canonicalProvider: (id: string) => (id.startsWith("anthropic-") ? "anthropic" : id),
		reloadDefinitions: () => undefined,
		syncAccounts: async () => undefined,
		refresh: async () => ({ errors: [] }),
	};
	const binding = registerPiProviders(
		{
			registerCommand: () => undefined,
			registerProvider: (provider: { id: string }) => {
				if (!drop.has(provider.id)) live.add(provider.id);
			},
			unregisterProvider: (id: string) => live.delete(id),
		} as never,
		stub as never,
		{ families: ["anthropic"], skipNativeAnthropic: () => true, commands: false },
	);
	// The registry refuses the id too, not only the API: a registration that does not stick.
	const ctx = { modelRegistry: { getRegisteredProviderIds: () => [...live], getProvider: () => undefined, registerProvider: (provider: { id: string }) => { if (!drop.has(provider.id)) live.add(provider.id); }, unregisterProvider: (id: string) => live.delete(id) } } as never;
	await binding.sync(ctx);
	const events = () =>
		readFileSync(logFile, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { event: string; provider?: string; detail?: string });
	assert.deepEqual(
		events().filter((e) => e.event === "provider.register_missing").map((e) => e.provider),
		["anthropic-personal"],
		"a registration that does not stick is logged",
	);
	rmSync(stub.agentDir, { recursive: true, force: true });
	binding.watchStore(ctx, { watch: true });
	assert.match(events().filter((e) => e.event === "watch.unavailable").at(-1)?.detail ?? "", /ENOENT/);
	await binding.stop(ctx);
}
console.log("ok: a missing registration and an unavailable watcher are logged");

// Each PI WEB session owns a model runtime: registering only through the API left an alias in the
// one session that happened to be active, so a new account stayed invisible in the session on screen.
{
	const dir = mkdtempSync(join(tmpdir(), "pma-adapter-registries-"));
	const live = new Set<string>();
	const apiRegistered = new Set<string>();
	const engineUnderTest = {
		agentDir: dir,
		dynamicProviders: [],
		accountProviders: [{ id: "anthropic-work" }, { id: "anthropic-personal" }],
		definedProviders: [],
		importProvider: () => undefined,
		canonicalProvider: (id: string) => (id.startsWith("anthropic-") ? "anthropic" : id),
		reloadDefinitions: () => undefined,
		syncAccounts: async () => undefined,
		refresh: async () => ({ errors: [] }),
	};
	const registryBinding = registerPiProviders(
		{
			registerCommand: () => undefined,
			registerProvider: (provider: { id: string }) => apiRegistered.add(provider.id),
			unregisterProvider: (id: string) => apiRegistered.delete(id),
		} as never,
		engineUnderTest as never,
		{ families: ["anthropic"], skipNativeAnthropic: () => true, commands: false },
	);
	// A second session's own registry, which is what its /model list reads.
	const laterSession = {
		modelRegistry: {
			getRegisteredProviderIds: () => [...live],
			getProvider: () => undefined,
			registerProvider: (provider: { id: string }) => live.add(provider.id),
			unregisterProvider: (id: string) => live.delete(id),
		},
	} as never;
	await registryBinding.sync(laterSession);
	assert.equal(live.has("anthropic-personal"), true, "the session asking for the sync gets the alias in its own registry");
	assert.equal(apiRegistered.has("anthropic-personal"), true, "and the process-wide registration still happens");
	await registryBinding.stop(laterSession);
	rmSync(dir, { recursive: true, force: true });
	console.log("ok: an alias lands in the registry of the session that asked");
}
