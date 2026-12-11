import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The usage read renews a lapsed token only when allowed, and never sends a token it failed to renew.
const dir = mkdtempSync(join(tmpdir(), "pma-renew-"));
process.env.PI_CODING_AGENT_DIR = dir;
const lapsed = { type: "oauth" as const, access: "old-access", refresh: "old-refresh", expires: Date.now() - 60_000 };
writeFileSync(join(dir, "pi-accounts.json"), JSON.stringify({ version: 1, providers: { anthropic: { active: "w", accounts: { w: lapsed } } } }));
const { liveToken } = await import("../src/cli.ts");
const { LocklessReadAccountStore } = await import("../src/account-store.ts");
const store = new LocklessReadAccountStore();
let asked = 0;
const adapter = (answer: () => Promise<unknown>) => ({ id: "anthropic", oauth: { refresh: async () => { asked++; return answer(); } } }) as never;

assert.deepEqual(await liveToken(store, "anthropic", "w", lapsed, false, adapter(async () => { throw new Error("must not be asked"); })), { token: "old-access" });
assert.equal(asked, 0, "--no-renew (the unattended sampler) never renews");

process.env.PI_MULTI_ACCOUNT_BACKGROUND_REFRESH = "0";
assert.deepEqual(await liveToken(store, "anthropic", "w", lapsed, true, adapter(async () => { throw new Error("must not be asked"); })), { token: "old-access" });
assert.equal(asked, 0, "an install that opted out of refreshing does not renew from here either");
delete process.env.PI_MULTI_ACCOUNT_BACKGROUND_REFRESH;

const fresh = { ...lapsed, expires: Date.now() + 3_600_000 };
assert.deepEqual(await liveToken(store, "anthropic", "w", fresh, true, adapter(async () => { throw new Error("must not be asked"); })), { token: "old-access" });
assert.equal(asked, 0, "a token with time left is sent as it is");

const failed = await liveToken(store, "anthropic", "w", lapsed, true, adapter(async () => { throw new Error('HTTP 400 {"error":"invalid_grant"}'); }));
assert.equal(asked, 1, "a lapsed token is renewed");
assert.deepEqual(failed, { token: "old-access", renewal: "token renewal failed (invalid_grant)" }, "a failed renewal is reported, and the usage read will not send the dead token");
console.log("ok: usage renews a lapsed token only when allowed, and reports a failed renewal");
