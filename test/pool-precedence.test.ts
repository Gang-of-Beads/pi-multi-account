import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prioritizeAccount, readPools, setPoolOrder } from "../src/pools-store.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-multi-account-precedence-"));
process.env.PI_MULTI_ACCOUNT_POOLS_FILE = join(dir, "pools.json");
writeFileSync(
	process.env.PI_MULTI_ACCOUNT_POOLS_FILE,
	`${JSON.stringify({ version: 1, pools: [
		{ name: "anthropic", accounts: ["a", "b", "c"] },
		{ name: "fast", accounts: ["c", "a"] },
		{ name: "all", accounts: "all" },
		{ name: "loner", accounts: ["b", "d"] },
	] }, null, 2)}\n`,
);
prioritizeAccount("c");
assert.deepEqual(readPools().map((pool) => pool.accounts), [["c", "a", "b"], ["c", "a"], "all", ["b", "d"]], "every explicit pool leads with it, `all` needs nothing, an unused pool is untouched");
prioritizeAccount("c");
assert.deepEqual(readPools()[0]!.accounts, ["c", "a", "b"], "already first stays as it is");
prioritizeAccount("d");
assert.deepEqual(readPools()[3]!.accounts, ["d", "b"]);
// A written order is trusted as given (the page sends the whole list) and filtered to members.
assert.equal(setPoolOrder("fast", ["a", "c", "gone", "c"]), true);
assert.deepEqual(readPools()[1]!.accounts, ["a", "c", "c"]);
assert.equal(setPoolOrder("all", ["x"]), false, "an `all` pool derives its order");
assert.equal(setPoolOrder("missing", ["x"]), false);
assert.deepEqual(readPools()[0]!.accounts, ["c", "a", "b"], "a first account from another pool stays first");
console.log("ok: an account is moved to the front of every pool naming it");
