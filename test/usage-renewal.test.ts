import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The usage read renews a lapsed token only when allowed; a lapsed token it failed to renew is reported
// instead of sent — the reported renewal is what makes the caller skip the read — while one still inside
// the window keeps its minutes and is sent anyway.
const dir = mkdtempSync(join(tmpdir(), "pma-renew-"));
process.env.PI_CODING_AGENT_DIR = dir;
const lapsed = { type: "oauth" as const, access: "old-access", refresh: "old-refresh", expires: Date.now() - 60_000 };
writeFileSync(join(dir, "pi-accounts.json"), JSON.stringify({ version: 1, providers: { anthropic: { active: "w", accounts: { w: lapsed } } } }));
const { liveToken } = await import("../src/cli.ts");
const { LocklessReadAccountStore } = await import("../src/account-store.ts");
const { accountsNeedingRelogin, refreshBlockedUntil, refreshFailureDetail, resetRefreshFailuresForTesting } = await import("../src/refresh.ts");
const store = new LocklessReadAccountStore();
const storedAccount = () => (JSON.parse(readFileSync(join(dir, "pi-accounts.json"), "utf8")) as { providers: { anthropic: { accounts: { w: { access: string; refresh?: string; expires?: number } } } } }).providers.anthropic.accounts.w;
let asked = 0;
const adapter = (answer: () => Promise<unknown>) => ({ id: "anthropic", oauth: { refresh: async () => { asked++; return answer(); } } }) as never;

assert.deepEqual(await liveToken(store, "anthropic", "w", lapsed, false, adapter(async () => { throw new Error("must not be asked"); })), { token: "old-access" });
assert.equal(asked, 0, "--no-renew (the unattended sampler) never renews");

process.env.PI_MULTI_ACCOUNT_BACKGROUND_REFRESH = "0";
assert.deepEqual(await liveToken(store, "anthropic", "w", lapsed, true, adapter(async () => { throw new Error("must not be asked"); })), { token: "old-access" });
assert.equal(asked, 0, "an install that opted out of refreshing does not renew from here either");
delete process.env.PI_MULTI_ACCOUNT_BACKGROUND_REFRESH;

const insideWindow = { ...lapsed, expires: Date.now() + 10 * 60_000 };
assert.deepEqual(await liveToken(store, "anthropic", "w", insideWindow, false, adapter(async () => { throw new Error("must not be asked"); })), { token: "old-access" });
assert.equal(asked, 0, "--no-renew never renews, not even inside the renewal window");
process.env.PI_MULTI_ACCOUNT_BACKGROUND_REFRESH = "0";
assert.deepEqual(await liveToken(store, "anthropic", "w", insideWindow, true, adapter(async () => { throw new Error("must not be asked"); })), { token: "old-access" });
assert.equal(asked, 0, "an install that opted out of refreshing does not renew inside the window either");
delete process.env.PI_MULTI_ACCOUNT_BACKGROUND_REFRESH;

const fresh = { ...lapsed, expires: Date.now() + 3_600_000 };
assert.deepEqual(await liveToken(store, "anthropic", "w", fresh, true, adapter(async () => { throw new Error("must not be asked"); })), { token: "old-access" });
assert.equal(asked, 0, "a token with hours left is sent as it is");


const failed = await liveToken(store, "anthropic", "w", lapsed, true, adapter(async () => { throw new Error('HTTP 400 {"error":"invalid_grant"}'); }));
assert.equal(asked, 1, "a lapsed token is renewed");

// Ten minutes left and the sampler's fifteen-minute tick: renewing now is what keeps an idle
// account's refresh token from lapsing between ticks. The failed renewal above left this same token
// under a backoff, so the backoff is cleared first or it would skip the renewal this case is about.
resetRefreshFailuresForTesting();
const nearly = { ...lapsed, expires: Date.now() + 10 * 60_000 };
writeFileSync(join(dir, "pi-accounts.json"), JSON.stringify({ version: 1, providers: { anthropic: { active: "w", accounts: { w: nearly } } } }));
const renewed = await liveToken(store, "anthropic", "w", nearly, true, adapter(async () => ({ type: "oauth", access: "new-access", refresh: "new-refresh", expires: Date.now() + 8 * 3_600_000 })));
assert.equal(asked, 2, "a token inside the renewal window is renewed rather than waited on");
assert.equal(renewed.token, "new-access");
const onDisk = storedAccount();
assert.equal(onDisk.access, "new-access", "the renewal is persisted, not just returned");
assert.equal(onDisk.refresh, "new-refresh", "the rotated refresh token is what the next tick renews with");
assert.ok((onDisk.expires ?? 0) > Date.now() + 3_600_000, "and the new expiry came with it");

// A renewal that fails inside the window is deferred: the token still has minutes, so it is sent anyway
// and the read is attempted with it rather than reported as failed. The store has to be put back first,
// or the credential just rotated wins and the adapter is never asked.
writeFileSync(join(dir, "pi-accounts.json"), JSON.stringify({ version: 1, providers: { anthropic: { active: "w", accounts: { w: nearly } } } }));
const deferred = await liveToken(store, "anthropic", "w", nearly, true, adapter(async () => { throw new Error('HTTP 400 {"error":"invalid_grant"}'); }));
assert.equal(asked, 3, "the failed renewal inside the window was attempted, not skipped");
assert.deepEqual(deferred, { token: "old-access" }, "a failed renewal inside the window still sends the token it could not renew, with no renewal reported");
assert.notEqual(refreshBlockedUntil("anthropic", "w", nearly, Date.now()), undefined, "and the failed attempt is backed off, so the next tick does not pay for the dead endpoint again");
assert.match(refreshFailureDetail("anthropic", "w") ?? "", /invalid_grant/);
assert.deepEqual(
	await liveToken(store, "anthropic", "w", nearly, true, adapter(async () => { throw new Error("must not be asked"); })),
	{ token: "old-access" },
	"the next call serves the backed-off token that still has minutes, with no renewal, so the read is attempted",
);

// The window has to cover a 15-minute sampler tick, and not much more: 19 min is renewed, 21 min waits.
// The deferred attempt above still holds this token under its backoff, hence the clean slate.
resetRefreshFailuresForTesting();
for (const [minutes, expectRenewed] of [[19, true], [21, false]] as const) {
	const soon = { ...lapsed, expires: Date.now() + minutes * 60_000 };
	writeFileSync(join(dir, "pi-accounts.json"), JSON.stringify({ version: 1, providers: { anthropic: { active: "w", accounts: { w: soon } } } }));
	const before = asked;
	await liveToken(store, "anthropic", "w", soon, true, adapter(async () => ({ type: "oauth", access: `a${minutes}`, refresh: "r", expires: Date.now() + 8 * 3_600_000 })));
	assert.equal(asked - before, expectRenewed ? 1 : 0, `${minutes} min left is ${expectRenewed ? "inside" : "outside"} the renewal window`);
	assert.equal(storedAccount().access, expectRenewed ? `a${minutes}` : "old-access", `${minutes} min left leaves the ${expectRenewed ? "renewed" : "existing"} token stored`);
}
assert.deepEqual(failed, { token: "old-access", renewal: "token renewal failed (invalid_grant)" }, "a failed renewal of a lapsed token is reported as renewal, next to the dead token it could not replace");

// The sampler runs a fresh process per tick, so a lapsed token whose renewal failed is met again
// straight away: the second read has to know better than to ask the dead endpoint again, and still
// report the failure rather than pretend the token was renewed.
const dead = { ...lapsed, access: "dead-access" };
writeFileSync(join(dir, "pi-accounts.json"), JSON.stringify({ version: 1, providers: { anthropic: { active: "w", accounts: { w: dead } } } }));
const deadBefore = asked;
assert.deepEqual(await liveToken(store, "anthropic", "w", dead, true, adapter(async () => { throw new Error('HTTP 400 {"error":"invalid_grant"}'); })), { token: "dead-access", renewal: "token renewal failed (invalid_grant)" });
assert.equal(asked - deadBefore, 1, "a lapsed token is tried once");
assert.match(readFileSync(join(dir, "pi-multi-account-refresh-failures.json"), "utf8"), /invalid_grant/, "the record is written out, so the next tick's own process reads it too");
assert.deepEqual(await liveToken(store, "anthropic", "w", dead, true, adapter(async () => { throw new Error("must not be asked"); })), { token: "dead-access", renewal: "token renewal failed (invalid_grant)" }, "the second read is backed off and reports the failure without asking the endpoint");
assert.equal(asked - deadBefore, 1, "and the endpoint is not asked again");

// ...and only a process that did not record it can prove it: the sampler's next tick is a fresh
// process, so the record has to be read back off disk, not out of this process's own map.
// A second record on disk that a retry still fixes: the verdict is not "anything recorded here".
const failuresFile = join(dir, "pi-multi-account-refresh-failures.json");
const failures = JSON.parse(readFileSync(failuresFile, "utf8")) as Record<string, unknown>;
failures["anthropic:x"] = { detail: "HTTP 503", attempts: 1, firstFailedAt: Date.now(), nextAttemptAt: Date.now() + 60_000, permanent: false, credential: undefined };
writeFileSync(failuresFile, JSON.stringify(failures));

const probe = join(dir, "fresh-read.mjs");
const sourceOf = (file: string) => new URL(file, import.meta.url).pathname;
writeFileSync(probe, [
	`import { liveToken } from ${JSON.stringify(sourceOf("../src/cli.ts"))};`,
	`import { LocklessReadAccountStore } from ${JSON.stringify(sourceOf("../src/account-store.ts"))};`,
	`const read = () => liveToken(new LocklessReadAccountStore(), "anthropic", "w", { type: "oauth", access: "dead-access", refresh: "old-refresh", expires: Date.now() - 60_000 }, true, { id: "anthropic", oauth: { refresh: async () => { throw new Error("must not be asked"); } } });`,
	`import { accountsNeedingRelogin } from ${JSON.stringify(sourceOf("../src/refresh.ts"))};`,
	`console.log(JSON.stringify({ ...(await read()), relogin: accountsNeedingRelogin("anthropic", ["w", "x"]) }));`,
].join("\n"));
assert.deepEqual(
	JSON.parse(execFileSync(process.execPath, [sourceOf("../node_modules/jiti/lib/jiti-cli.mjs"), probe], { encoding: "utf8", env: { ...process.env, PI_CODING_AGENT_DIR: dir } })),
	{ token: "dead-access", renewal: "token renewal failed (invalid_grant)", relogin: ["w"] },
	"a fresh process reads the backoff and the re-login verdict off the written record, and does not ask the endpoint again",
);

// The retry counter has to survive the process too, or a repeated failure that a real retry can fix
// starts over at the first delay on every tick and the exponential backoff never grows.
const counterProbe = join(dir, "counter.mjs");
writeFileSync(counterProbe, [
	`import { writeFileSync } from "node:fs";`,
	`import { join } from "node:path";`,
	`import { refreshAccountCredential } from ${JSON.stringify(sourceOf("../src/refresh.ts"))};`,
	`import { LocklessReadAccountStore } from ${JSON.stringify(sourceOf("../src/account-store.ts"))};`,
	`const held = { type: "oauth", access: "y-access", refresh: "y-refresh", expires: Date.now() - 60_000 };`,
	`writeFileSync(join(${JSON.stringify(dir)}, "pi-accounts.json"), JSON.stringify({ version: 1, providers: { anthropic: { active: "y", accounts: { y: held } } } }));`,
	`await refreshAccountCredential(new LocklessReadAccountStore(), { id: "anthropic", oauth: { refresh: async () => { throw new Error("HTTP request failed. status=503"); } } }, "y", held).catch(() => undefined);`,
].join("\n"));
const attemptsOnDisk = () => (JSON.parse(readFileSync(failuresFile, "utf8")) as Record<string, { attempts?: number }>)["anthropic:y"]?.attempts;
const runCounters = () => execFileSync(process.execPath, [sourceOf("../node_modules/jiti/lib/jiti-cli.mjs"), counterProbe], { env: { ...process.env, PI_CODING_AGENT_DIR: dir } });
runCounters();
assert.equal(attemptsOnDisk(), 1, "a first failure starts the count");
runCounters();
assert.equal(attemptsOnDisk(), 2, "the next process continues it instead of restarting at one");

// A re-login, or another installation's refresh, is a credential that is not the one that failed:
// that lifts the backoff at once instead of waiting out the six hours.
const relogged = { ...dead, access: "relogged-access" };
writeFileSync(join(dir, "pi-accounts.json"), JSON.stringify({ version: 1, providers: { anthropic: { active: "w", accounts: { w: relogged } } } }));
assert.notEqual(refreshBlockedUntil("anthropic", "w", dead, Date.now()), undefined, "the dead credential is still under its backoff before the re-login");
assert.deepEqual(accountsNeedingRelogin("anthropic", ["w"], { w: dead }), ["w"], "the dead credential is the one the record is about");
assert.deepEqual(accountsNeedingRelogin("anthropic", ["w"], { w: relogged }), [], "so the re-login stops being asked for at once, without waiting out the six hours");
const afterRelogin = await liveToken(store, "anthropic", "w", relogged, true, adapter(async () => ({ type: "oauth", access: "fresh-access", refresh: "fresh-refresh", expires: Date.now() + 8 * 3_600_000 })));
assert.equal(afterRelogin.token, "fresh-access", "a credential that is not the failed one is renewed at once");
assert.deepEqual(accountsNeedingRelogin("anthropic", ["w"], { w: relogged }), [], "and the healed credential is not listed either");
console.log("ok: usage renews a lapsed or expiring token only when allowed, and reports a failed renewal");
