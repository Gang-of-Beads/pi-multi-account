/** What an account's name is tied to outside the store: the record of its former names, pi's settings, and the ids of other providers. */
import assert from "node:assert/strict";
import { lstatSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileAccountStorageBackend } from "@narumitw/pi-accounts/src/storage.ts";
import lockfile from "proper-lockfile";

const dir = mkdtempSync(join(tmpdir(), "pma-rename-"));
Object.assign(process.env, { PI_CODING_AGENT_DIR: dir, PI_OFFLINE: "1", PI_MULTI_ACCOUNT_LOG_FILE: join(dir, "pma.log") });
const { LocklessReadAccountStore } = await import("../src/account-store.ts");
const { renameAccount } = await import("../src/account-rename.ts");
const { PmaEngine } = await import("../src/core/engine.ts");
const { readRenames, recordRename } = await import("../src/core/renames.ts");
const { chainModels } = await import("../src/core/chains.ts");
const read = (name: string): any => JSON.parse(readFileSync(join(dir, name), "utf8"));
const account = (name: string) => ({ type: "oauth" as const, access: name, refresh: name, expires: 4102444800000 });
const store = new LocklessReadAccountStore();
await store.updateProviderAsync("anthropic", async () => ({ active: "work", accounts: { cc: account("cc"), work: account("work") } }));
await store.updateProviderAsync("openai", async () => ({ active: "codex", accounts: { codex: account("openai") } }));

// Pi locks the path of its settings as it stands, whatever that links to.
const elsewhere = join(mkdtempSync(join(tmpdir(), "pma-dotfiles-")), "settings.json");
writeFileSync(elsewhere, JSON.stringify({ defaultProvider: "anthropic-cc", enabledModels: ["openai-codex/gpt"] }));
symlinkSync(elsewhere, join(dir, "settings.json"));
const release = await lockfile.lock(join(dir, "settings.json"), { realpath: false });
const renaming = renameAccount(store, "anthropic", "cc", "personal");
await new Promise((resolve) => setTimeout(resolve, 300));
assert.equal(read("settings.json").defaultProvider, "anthropic-cc", "not while pi writes");
await release();
assert.deepEqual(await renaming, { kind: "renamed", stale: [] });
assert.equal(read("settings.json").defaultProvider, "anthropic-personal");
assert.ok(lstatSync(join(dir, "settings.json")).isSymbolicLink());
assert.deepEqual(readRenames(dir), { anthropic: { cc: "personal" } });
console.log("ok: pi's settings are changed under pi's own lock, also through a link");

// A change of the store that cannot be written changes no record of a name either.
let renamedElsewhere = false;
const locked = FileAccountStorageBackend.prototype.withLockAsync;
FileAccountStorageBackend.prototype.withLockAsync = function (this: { filePath: string }, work: never, signal: never) {
	return locked.call(this as never, async (raw: string | undefined) => {
		const outcome = await (work as (raw: string | undefined) => Promise<{ result: unknown; next?: string }>)(raw);
		if (this.filePath.endsWith("pi-accounts.json")) {
			if (renamedElsewhere) await recordRename(dir, "xai", "a", "b"); // another process, as soon as the store's lock is free
			throw new Error("No space left on device");
		}
		return outcome as never;
	}, signal);
} as never;
await assert.rejects(renameAccount(store, "anthropic", "work", "job"), /No space/);
await assert.rejects(store.updateProviderAsync("anthropic", async ({ accounts: { personal: _removed, ...accounts } }) => ({ active: "work", accounts })), /No space/);
assert.deepEqual(readRenames(dir), { anthropic: { cc: "personal" } });
renamedElsewhere = true;
await assert.rejects(renameAccount(store, "anthropic", "work", "job"), /No space/);
FileAccountStorageBackend.prototype.withLockAsync = locked;
assert.deepEqual(readRenames(dir).xai, { a: "b" }, "what another process recorded meanwhile stays");
assert.equal(read("settings.json").defaultProvider, "anthropic-personal");
console.log("ok: a store that cannot be written keeps the names as they are");

// `openai-codex` is Codex's own id, also when an OpenAI account is called `codex`.
const engine = new PmaEngine(dir);
await engine.syncAccounts();
assert.ok(engine.accountProviders.some(({ id }) => id === "openai-codex-account"));
assert.ok(engine.dynamicProviders.some(({ id }) => id === "openai-codex"), "Codex is still there");
assert.equal(engine.pinnedAccount("openai-codex"), undefined);
const ids = (provider: string) => engine.models.getModels(provider).map(({ id }) => id).sort();
assert.notDeepEqual(ids("openai"), ids("openai-codex"));
assert.deepEqual(chainModels(engine, { name: "c", targets: [{ provider: "openai", accounts: ["codex"] }], models: [] }).map(({ id }) => id).sort(), ids("openai"), "nor in a chain");
await renameAccount(store, "openai", "codex", "main");
assert.deepEqual(read("settings.json").enabledModels, ["openai-codex/gpt"], "what names Codex still does");
console.log("ok: an OpenAI account called codex does not stand in for Codex");
