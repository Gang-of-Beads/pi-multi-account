import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const dir = mkdtempSync(join(tmpdir(), "pma-account-activate-cli-"));
const emptyDir = mkdtempSync(join(tmpdir(), "pma-account-activate-empty-"));
const run = (args: string[], inDir = dir) =>
	execFileSync(process.execPath, ["bin/pi-multi-account.mjs", ...args, "--agent-dir", inDir], { encoding: "utf8" });

test("account activate <provider> default switches back to pi's own login", () => {
	run(["account", "add-key", "work", "anthropic", "sk-ant-abcdefghijklmnop"]);
	assert.equal(JSON.parse(run(["account", "list", "anthropic"])).active, "work");
	assert.equal(run(["account", "activate", "anthropic", "default"]), "active anthropic default\n");
	const listed = JSON.parse(run(["account", "list", "anthropic"]));
	assert.equal(listed.active, undefined, "pi's own login is no active account");
	assert.deepEqual(listed.accounts.map((account: { name: string }) => account.name), ["work"], "the account survives");
	assert.throws(() => run(["account", "remove", "anthropic", "default"]), /no anthropic account "default"/);
	assert.equal(JSON.parse(run(["account", "list", "anthropic"])).accounts[0].name, "work");
});

test("activating the login works before any account exists", () => {
	assert.equal(run(["account", "activate", "anthropic", "default"], emptyDir), "active anthropic default\n");
});

test.after(() => {
	rmSync(dir, { recursive: true, force: true });
	rmSync(emptyDir, { recursive: true, force: true });
});
