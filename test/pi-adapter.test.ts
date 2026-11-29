import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerPiProviders } from "../src/pi-adapter.ts";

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
	modelRegistry: { getRegisteredProviderIds: () => ["relay", "unrelated"], getProvider: (id: string) => ({ id }) },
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
await binding.stop();
console.log("ok: Pi adapter compatibility refresh commands report discovery errors");
