import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { SUPPORTED_PROVIDER_IDS } from "@narumitw/pi-accounts/src/oauth.ts";
import { forgetPoolStarts, poolMover } from "../src/core/pool-start.ts";
import { fingerprint } from "../src/core/storage.ts";
import plugin, { agentDirOf, operationsFor, resetUsageCacheForTesting, routingOf, type CliRunner } from "../web/server-plugin.ts";

/** A CLI stand-in: it records argv and answers the shape the real CLI prints. */
function cli(answers: Record<string, { stdout?: string; stderr?: string; code?: number }>): { run: CliRunner; calls: string[][] } {
	const calls: string[][] = [];
	const run: CliRunner = async (args) => {
		calls.push(args);
		const answer = answers[args.join(" ")] ?? { code: 1, stderr: `unexpected ${args.join(" ")}` };
		return { stdout: answer.stdout ?? "", stderr: answer.stderr ?? "", code: answer.code ?? 0 };
	};
	return { run, calls };
}

const signal = new AbortController().signal;
/** An agent dir holding pi's own logins: anthropic signed in, nothing else. */
const agentDir = (): string => {
	const dir = mkdtempSync(join(tmpdir(), "pma-web-"));
	writeFileSync(join(dir, "auth.json"), JSON.stringify({ anthropic: { type: "oauth" } }));
	return dir;
};
const ops = (run: CliRunner) => { resetUsageCacheForTesting(); return operationsFor(run, agentDir()); };

// The list is read from the store itself: every provider, the active account marked, and never a key.
{
	const dir = agentDir();
	const now = Date.now();
	const { run, calls } = cli({});
	writeFileSync(join(dir, "pi-accounts.json"), JSON.stringify({ version: 1, providers: {
		anthropic: { active: "work", accounts: {
			work: { type: "oauth", access: "secret-access", refresh: "secret-refresh", expires: now + 60 * 60_000 },
			soon: { type: "oauth", access: "a", refresh: "r", expires: now + 60_000 },
			gone: { type: "oauth", access: "a", refresh: "r", expires: now - 1000 },
			"work-api": { type: "api_key", key: "secret-key" },
		} },
	} }));
	const answer = (await operationsFor(run, dir)["accounts.list"]!({}, { signal })) as {
		families: { provider: string; active: string | null; accounts: { name: string; kind: string; active: boolean; state: string; key?: string; signedIn?: boolean }[] }[];
	};
	assert.equal(calls.length, 0, "no process is started for it");
	assert.doesNotMatch(JSON.stringify(answer), /secret/);
	assert.deepEqual(answer.families.map((family) => family.provider).sort(), [...SUPPORTED_PROVIDER_IDS, "google-antigravity"].sort(), "every provider the CLI knows is listed");
	const anthropic = answer.families.find((family) => family.provider === "anthropic")!;
	assert.equal(anthropic.active, "work");
	assert.deepEqual(anthropic.accounts.map((account) => [account.name, account.kind, account.active, account.state]), [
		["default", "builtin", false, "builtin"],
		["work", "oauth", true, "ok"],
		["soon", "oauth", false, "ok"],
		["gone", "oauth", false, "expired"],
		["work-api", "api_key", false, "key"],
	], "pi's own login leads the rows; a token is renewed before it lapses, so only a lapsed one is worth a word");
	assert.equal(anthropic.accounts[0]!.signedIn, true, "pi holds a login for this provider");
	assert.match(anthropic.accounts[4]!.key!, /^[0-9a-f]{8}$/, "a fingerprint stands for the key");
	// A provider with nothing stored still shows the login row, which says pi is not signed in to it.
	assert.deepEqual(answer.families.find((family) => family.provider === "radius")!.accounts.map((account) => [account.name, account.kind, account.active, account.signedIn]), [["default", "builtin", true, false]], "the only row is the login, and it is what answers");
	// A lapsed token is renewed on use, unless the vendor has refused to renew this very one.
	const stateOfGone = async () => ((await operationsFor(run, dir)["accounts.list"]!({}, { signal })) as typeof answer).families.find((family) => family.provider === "anthropic")!.accounts[3]!.state;
	for (const [access, permanent, state] of [["a", true, "refused"], ["a", false, "expired"], ["an earlier one", true, "expired"]] as const) {
		writeFileSync(join(dir, "pi-multi-account-refresh-failures.json"), JSON.stringify({ "anthropic:gone": { permanent, credential: fingerprint(access) } }));
		assert.equal(await stateOfGone(), state);
	}
	writeFileSync(join(dir, "pi-accounts.json"), "{ torn");
	await assert.rejects(operationsFor(run, dir)["accounts.list"]!({}, { signal }), /Invalid JSON/, "a store that cannot be read is a failed read, not an empty one");
	console.log("ok: the list is the store's, with the active account and the token state");
}

// The writes go to the account commands and report the CLI's own words.
{
	const { run, calls } = cli({ "account activate anthropic work --keep-pools": { stdout: "active anthropic work\n" }, "account remove anthropic work": { stdout: "removed anthropic work\n" } });
	const api = ops(run);
	assert.deepEqual(await api["accounts.activate"]!({ provider: "anthropic", name: "work" }, { signal }), { ok: true, message: "active anthropic work" });
	assert.deepEqual(calls.at(-1), ["account", "activate", "anthropic", "work", "--keep-pools"]);
	assert.deepEqual(await api["accounts.remove"]!({ provider: "anthropic", name: "work" }, { signal }), { ok: true, message: "removed anthropic work" });
	assert.deepEqual(calls.at(-1), ["account", "remove", "anthropic", "work"]);
	console.log("ok: activating and removing call the account commands");
}

// Input the page cannot be trusted for is refused before anything runs.
{
	const { run, calls } = cli({});
	const api = ops(run);
	await assert.rejects(api["accounts.activate"]!({ provider: "nope", name: "work" }, { signal }), /unknown provider/);
	await assert.rejects(api["accounts.activate"]!({ provider: "anthropic", name: "--active" }, { signal }), /account name/);
	// The store allows a leading dot; only a leading dash collides with the CLI's own options.
	const dotted = cli({ "account activate anthropic .spare --keep-pools": { stdout: "active anthropic .spare\n" } });
	await operationsFor(dotted.run)["accounts.activate"]!({ provider: "anthropic", name: ".spare" }, { signal });
	assert.deepEqual(dotted.calls[0], ["account", "activate", "anthropic", ".spare", "--keep-pools"], "a dotted name reaches the CLI");
	assert.equal(calls.length, 0, "nothing ran");
	console.log("ok: an unknown provider or a bad name is refused before the CLI runs");
}

// Usage is one account's, read as JSON.
{
	const { run, calls } = cli({ "usage anthropic personal --json": { stdout: JSON.stringify([{ provider: "anthropic", account: "personal", windows: [{ id: "seven_day", usedPercent: 10 }] }]) } });
	const answer = (await ops(run)["accounts.usage"]!({ provider: "anthropic", name: "personal" }, { signal })) as { windows: unknown[] }[];
	assert.ok(Array.isArray(answer), "the CLI array is handed back as it came, not wrapped: the page reads it as an array");
	assert.equal(answer[0]!.windows.length, 1);
	assert.deepEqual(calls.at(-1), ["usage", "anthropic", "personal", "--json"]);
	console.log("ok: usage is asked for one account");
}

// The runner hands the CLI the daemon profile's agent dir, not a bare argv.
{
	const seen: { file: string; args: string[] }[] = [];
	const api = plugin.activate({
		packageRoot: "/pkg",
		execFile: async (o: { file: string; args: string[] }) => {
			seen.push(o);
			return { stdout: "[]", stderr: "", exitCode: 0 };
		},
	} as never).operations as Record<string, (input: unknown, options: { signal: AbortSignal }) => Promise<unknown>>;
	resetUsageCacheForTesting();
	await api["accounts.usage"]!({ provider: "anthropic", name: "personal" }, { signal });
	assert.deepEqual(seen.at(-1)!.args, [join("/pkg", "bin", "pi-multi-account.mjs"), "usage", "anthropic", "personal", "--json", "--agent-dir", agentDirOf(process.env)]);
	console.log("ok: the runner appends the daemon profile's agent dir");
}

// A CLI the kernel killed (exitCode null) is a failure, not a silent success with empty output.
{
	const killed = plugin.activate({
		packageRoot: "/pkg",
		execFile: async () => ({ stdout: "", stderr: "", exitCode: null, signal: "SIGKILL" }),
	} as never).operations as Record<string, (input: unknown, options: { signal: AbortSignal }) => Promise<unknown>>;
	await assert.rejects(killed["accounts.activate"]!({ provider: "anthropic", name: "work" }, { signal }), /killed by SIGKILL/);
	await assert.rejects(killed["accounts.usage"]!({ provider: "anthropic", name: "work" }, { signal }), /killed by SIGKILL/, "usage too, instead of a JSON parse error");
	console.log("ok: a killed CLI is reported as one");
}

// The store the CLI reads is the one the daemon profile uses, never the instance data directory.
{
	assert.equal(agentDirOf({ PI_CODING_AGENT_DIR: "/x/agent", PI_WEB_DATA_DIR: "/x/data" }), "/x/agent", "an explicit agent dir wins");
	assert.equal(agentDirOf({ PI_WEB_AGENT_DIR: "/x/agent2" }), "/x/agent2", "the operator's profile wins next");
	assert.equal(agentDirOf({ PI_WEB_DATA_DIR: "/x/data" }), join(homedir(), ".pi", "agent"), "an instance's data dir is not where accounts live");
	assert.match(agentDirOf({}), /[\\/]\.pi[\\/]agent$/, "without either, pi's default");
	console.log("ok: the agent dir follows the daemon profile");
}

// The page polls this fingerprint and re-reads only when it moves; every file the list is made of counts.
{
	const dir = mkdtempSync(join(tmpdir(), "pma-rev-"));
	const ops = operationsFor(cli({}).run, dir);
	const revision = async (): Promise<string> => ((await ops["accounts.revision"]!({}, { signal })) as { at: string }).at;
	const seen = new Set([await revision()]);
	// The store, pi's own logins for the login row's status, and what the pools and routes say.
	for (const file of ["pi-accounts.json", "auth.json", "pi-multi-account-pools.json", "pi-multi-account-routes.json"]) {
		writeFileSync(join(dir, file), "{}");
		seen.add(await revision());
	}
	assert.equal(seen.size, 5, "a write to any of them moves it");
	assert.equal(await revision(), await revision(), "and nothing else does");
	console.log("ok: the revision fingerprint answers and moves with every file behind the list");
}

// Usage for every account, one provider, or nothing to ask (an empty answer, not a failure).
{
	const { run, calls } = cli({
		"usage --json": { stdout: "[]" },
		"usage xai --json": { stdout: "[]" },
		"usage anthropic --json": { code: 1, stderr: "pi-multi-account: socket hang up" },
	});
	const api = ops(run);
	assert.deepEqual(await api["accounts.usage"]!({}, { signal }), []);
	assert.deepEqual(calls.at(-1), ["usage", "--json"], "no provider: every subscription in one call");
	await api["accounts.usage"]!({ provider: "xai" }, { signal });
	assert.deepEqual(calls.at(-1), ["usage", "xai", "--json"]);
	assert.deepEqual(await api["accounts.usage"]!({ provider: "openai", name: "personal" }, { signal }), [], "a vendor that tells nobody is not asked");
	assert.deepEqual(calls.at(-1), ["usage", "xai", "--json"]);
	await assert.rejects(api["accounts.usage"]!({ provider: "anthropic" }, { signal }), /socket hang up/, "a real failure still says so");
	await assert.rejects(api["accounts.usage"]!({ provider: "nope" }, { signal }), /unknown provider/);
	console.log("ok: usage is read for all, one provider, or answers empty when nothing can be asked");
}

// Routing is read from the pools and routes files, pools expanded the way the runtime does.
{
	const dir = mkdtempSync(join(tmpdir(), "pma-routing-"));
	writeFileSync(join(dir, "pi-multi-account-pools.json"), JSON.stringify({ version: 1, pools: [{ name: "anthropic", accounts: "all" }, { name: "chain", accounts: ["gone", "work", "personal"] }, { name: 7 }] }));
	writeFileSync(join(dir, "pi-multi-account-routes.json"), JSON.stringify({ version: 1, routes: [{ id: "daily", mode: "rotate", targets: [{ provider: "anthropic", account: "work", model: "m1" }, { provider: "xai", model: "m2" }, { bad: true }] }] }));
	const accounts = ["work", "personal", "key"];
	assert.deepEqual(routingOf(dir, "personal", accounts), {
		pools: [{ name: "anthropic", provider: "anthropic", order: ["personal", "work", "key"], all: true }, { name: "chain", provider: "anthropic", order: ["work", "personal"] }],
		routes: [{ id: "daily", mode: "rotate", targets: ["anthropic@work/m1", "xai/m2"] }],
	}, "`all` puts the active account first; a listed pool keeps its order without names no longer stored");
	assert.deepEqual(routingOf(dir, undefined, accounts).pools[0]!.order, ["work", "personal", "key"], "with no active account, the stored order");
	assert.deepEqual(routingOf(mkdtempSync(join(tmpdir(), "pma-none-")), undefined, []), { pools: [], routes: [] }, "no files, no routing");
	// A pool starts with the account that answered last, as the pools in this process say, until its members change.
	const revision = async () => ((await operationsFor(cli({}).run, dir)["accounts.revision"]!({}, { signal })) as { at: string }).at;
	const before = await revision();
	poolMover("chain", ["work", "personal"])("personal");
	poolMover("anthropic", ["work", "key"])("key");
	assert.deepEqual(routingOf(dir, "personal", accounts).pools.map(({ tried }) => tried), [undefined, ["personal", "work"]]);
	assert.notEqual(await revision(), before, "an open page hears of it");
	await operationsFor(cli({}).run, dir)["accounts.restart"]!({ provider: "chain" }, { signal });
	assert.equal(routingOf(dir, "personal", accounts).pools[1]!.tried, undefined, "sent back to its first account");
	forgetPoolStarts();
	writeFileSync(join(dir, "pi-multi-account-pools.json"), "{ torn");
	assert.deepEqual(routingOf(dir, undefined, accounts).pools, [], "a file mid-write shows nothing rather than failing");
	console.log("ok: routing comes from the pools and routes files");
}

// The history operation reads the logs, the rotated one first, and the list carries the routing.
{
	const dir = mkdtempSync(join(tmpdir(), "pma-history-"));
	const now = Date.now();
	writeFileSync(join(dir, "pi-multi-account-activity.jsonl.1"), `${JSON.stringify({ at: now - 60_000, provider: "anthropic", account: "work", input: 7, output: 0 })}\n`);
	writeFileSync(join(dir, "pi-multi-account-activity.jsonl"), `${JSON.stringify({ at: now, provider: "anthropic", account: "work", input: 3, output: 0 })}\n`);
	writeFileSync(join(dir, "pi-multi-account-quota.jsonl"), `${JSON.stringify({ at: now, provider: "anthropic", account: "work", windows: [{ id: "seven_day", used: 30 }] })}\n`);
	const history = (await operationsFor(cli({}).run, dir)["accounts.history"]!({}, { signal })) as { hours: { accounts: Record<string, { tokens: number }> }[]; quota: Record<string, Record<string, { left: number }[]>> };
	assert.equal(history.hours.reduce((sum, bucket) => sum + (bucket.accounts["anthropic/work"]?.tokens ?? 0), 0), 10, "both files count");
	assert.equal(history.quota["anthropic/work"]!["7d"]![0]!.left, 70);
	const empty = (await operationsFor(cli({}).run, mkdtempSync(join(tmpdir(), "pma-empty-")))["accounts.history"]!({}, { signal })) as { hours: unknown[] };
	assert.equal(empty.hours.length, 24, "no logs is an empty chart, not an error");
	console.log("ok: history reads both log generations");
}

// The unattended sampler renews tokens that are close to lapsing, and a usage read is given time for a renewal.
{
	const { mock } = await import("node:test");
	mock.timers.enable({ apis: ["setInterval"] });
	try {
		const seen: { args: string[]; timeoutMs: number }[] = [];
		const activation = plugin.activate({
			packageRoot: "/pkg",
			execFile: async (o: { args: string[]; timeoutMs: number }) => {
				seen.push({ args: o.args, timeoutMs: o.timeoutMs });
				return { stdout: "[]", stderr: "", exitCode: 0, signal: null };
			},
		} as never) as { operations: Record<string, (input: unknown, options: { signal: AbortSignal }) => Promise<unknown>> };
		mock.timers.tick(15 * 60_000);
		await new Promise((resolve) => setImmediate(resolve));
		const sampled = seen.find((call) => call.args.includes("usage"))!;
		assert.deepEqual(sampled.args, [join("/pkg", "bin", "pi-multi-account.mjs"), "usage", "--json", "--agent-dir", agentDirOf(process.env)], "the sampler reads usage without opting out of renewal");
		assert.equal(sampled.timeoutMs, 75_000);
		await activation.operations["accounts.usage"]!({}, { signal });
		const asked = seen.at(-1)!;
		assert.deepEqual(asked.args, [join("/pkg", "bin", "pi-multi-account.mjs"), "usage", "--json", "--agent-dir", agentDirOf(process.env)], "a read the reader asked for may renew");
		assert.equal(asked.timeoutMs, 75_000, "longer than one renewal (30 s) plus the read");
		await activation.operations["accounts.activate"]!({ provider: "anthropic", name: "work" }, { signal });
		assert.equal(seen.at(-1)!.timeoutMs, 20_000, "other commands keep the short bound");
		console.log("ok: the sampler keeps tokens warm; usage reads have time to renew");
	} finally {
		mock.timers.reset();
	}
}

// Sign-in operations check what the page sends before the sign-in module sees it.
{
	const seen: unknown[] = [];
	const module = {
		startLogin: async (request: unknown) => { seen.push(["start", request]); return { id: "login-1-1" }; },
		loginState: (id: string) => { seen.push(["state", id]); return { id }; },
		answerLogin: (id: string, text: string) => { seen.push(["answer", id, text]); return { id }; },
		cancelLogin: (id: string) => { seen.push(["cancel", id]); return { id }; },
	};
	const api = operationsFor(cli({}).run, "/tmp", async () => module);
	await api["accounts.login.start"]!({ provider: "anthropic", name: "work", mode: "renew" }, { signal });
	await assert.rejects(api["accounts.login.start"]!({ provider: "anthropic", name: "work", mode: "steal" }, { signal }), /mode is/);
	await assert.rejects(api["accounts.login.start"]!({ provider: "nope", name: "work", mode: "add" }, { signal }), /unknown provider/);
	await assert.rejects(api["accounts.login.start"]!({ provider: "anthropic", name: "--x", mode: "add" }, { signal }), /account name/);
	await api["accounts.login.state"]!({ id: "login-1-1" }, { signal });
	await assert.rejects(api["accounts.login.state"]!({ id: "../etc" }, { signal }), /sign-in id/);
	await api["accounts.login.answer"]!({ id: "login-1-1", text: "" }, { signal });
	await assert.rejects(api["accounts.login.answer"]!({ id: "login-1-1" }, { signal }), /answer is needed/);
	await assert.rejects(api["accounts.login.answer"]!({ id: "login-1-1", text: "x".repeat(9000) }, { signal }), /answer is needed/);
	await api["accounts.login.cancel"]!({ id: "login-1-1" }, { signal });
	assert.deepEqual(seen, [["start", { provider: "anthropic", name: "work", mode: "renew", agentDir: "/tmp" }], ["state", "login-1-1"], ["answer", "login-1-1", ""], ["cancel", "login-1-1"]], "only valid requests reach the module; a blank answer is one (Copilot's default)");
	await assert.rejects(operationsFor(cli({}).run, "/tmp")["accounts.login.start"]!({ provider: "anthropic", name: "w", mode: "add" }, { signal }), /not available/);
	console.log("ok: sign-in operations validate what the page sends");
}


// A sign-in module that failed to load is tried again on the next sign-in, not remembered as broken.
{
	const root = mkdtempSync(join(tmpdir(), "pma-root-"));
	const activation = plugin.activate({ packageRoot: root, execFile: async () => ({ stdout: "[]", stderr: "", exitCode: 0, signal: null }) } as never) as { operations: Record<string, (input: unknown, options: { signal: AbortSignal }) => Promise<unknown>> };
	await assert.rejects(activation.operations["accounts.login.state"]!({ id: "login-1-1" }, { signal }));
	const { mkdirSync } = await import("node:fs");
	mkdirSync(join(root, "dist"));
	writeFileSync(join(root, "dist", "cli.js"), "export const loginState = (id) => ({ id, status: 'running' });\nexport const startLogin = async () => ({});\nexport const answerLogin = () => ({});\nexport const cancelLogin = () => ({});\n");
	assert.deepEqual(await activation.operations["accounts.login.state"]!({ id: "login-1-1" }, { signal }), { id: "login-1-1", status: "running" });
	console.log("ok: a failed load of the sign-in module is retried");
}

// The saved chart view: explicit saves, a reset, and junk dropped rather than stored broken.
{
	const dir = mkdtempSync(join(tmpdir(), "pma-view-"));
	const back = new Map<string, unknown>();
	const storage = {
		read: async (key: string) => back.get(key) as never,
		write: async (key: string, value: unknown) => { back.set(key, value); },
		remove: async (key: string) => { back.delete(key); },
	};
	const signal = new AbortController().signal;
	const ops = operationsFor(cli({}).run, dir, undefined, storage);
	assert.equal(await ops["accounts.view.read"]!({}, { signal }), null, "nothing saved reads as null, not a failure");
	assert.deepEqual(await ops["accounts.view.save"]!({ metric: "cost", view: "heatmap", scale: "week", dimension: "models" }, { signal }), { metric: "cost", view: "heatmap", scale: "week", dimension: "models" });
	assert.deepEqual(await ops["accounts.view.read"]!({}, { signal }), { metric: "cost", view: "heatmap", scale: "week", dimension: "models" }, "a saved view comes back whole");
	assert.deepEqual(await ops["accounts.view.save"]!({ metric: "money", view: "pie", scale: "month" }, { signal }), { metric: "tokens", view: "stacked", scale: "hours", dimension: "accounts" }, "unknown values fall back instead of being stored");
	assert.equal((await ops["accounts.view.save"]!({ scale: "days" }, { signal }) as { scale: string }).scale, "days", "the 7 d window is saveable too");
	await ops["accounts.view.reset"]!({}, { signal });
	assert.equal(await ops["accounts.view.read"]!({}, { signal }), null, "reset forgets it");
	console.log("ok: the saved view reads, saves, resets and rejects junk");

	// Prices are pi's models.json: the operation only reads it, models and overrides alike.
	writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: {
		anthropic: { models: [{ id: "claude-x", cost: { input: 3, output: 15 } }], modelOverrides: { "claude-x": { cost: { cacheRead: 0.3 } } } },
	} }));
	assert.deepEqual(await ops["accounts.rates.read"]!({}, { signal }), { "claude-x": { input: 3, output: 15, cacheRead: 0.3 } }, "the read folds in an override field");
	writeFileSync(join(dir, "models.json"), "{ not json");
	assert.deepEqual(await ops["accounts.rates.read"]!({}, { signal }), {}, "a broken file is no prices, not a failure");
	console.log("ok: prices are read from models.json");
}

// The usage endpoint answers a burst with 429, so the server spaces reads per account and reuses an
// answer for a minute: pressing Refresh cannot spend a request per press.
{
	const dir = mkdtempSync(join(tmpdir(), "pma-usage-cache-"));
	let calls = 0;
	const answers: (string | Error)[] = [];
	const runner: CliRunner = async () => {
		calls += 1;
		const next = answers.shift();
		if (next === undefined) return { stdout: JSON.stringify([{ provider: "anthropic", account: "w", windows: [{ id: "seven_day", usedPercent: 10 }] }]), stderr: "", code: 0 };
		return next instanceof Error ? { stdout: "", stderr: next.message, code: 1 } : { stdout: next, stderr: "", code: 0 };
	};
	const api = operationsFor(runner, dir);
	const signal = new AbortController().signal;
	const first = (await api["accounts.usage"]!({ provider: "anthropic", name: "w" }, { signal })) as { windows: { id: string }[] }[];
	assert.equal(first[0]?.windows[0]?.id, "seven_day");
	assert.equal(calls, 1);
	const again = (await api["accounts.usage"]!({ provider: "anthropic", name: "w" }, { signal })) as { windows: { id: string }[] }[];
	assert.equal(calls, 1, "a second press inside the minute is served from the cache");
	assert.deepEqual(again, first, "and answers the same allowance");

	// A 429 with no earlier answer: the wait is remembered and the next press does not ask again.
	answers.push(new Error("HTTP 429"));
	await assert.rejects(api["accounts.usage"]!({ provider: "anthropic", name: "y" }, { signal }), /HTTP 429/);
	assert.equal(calls, 2);
	await assert.rejects(api["accounts.usage"]!({ provider: "anthropic", name: "y" }, { signal }), /retry in \d+s/);
	assert.equal(calls, 2, "the retry window is honoured instead of asking again");
	console.log("ok: usage reads are cached per account, and a 429 buys a wait");
}

// The endpoint's own `retry-after` is carried out of the reader so the caller can honour it.
{
	const { readAccountUsage } = await import("../src/core/usage.ts");
	const fake = async () => new Response("{}", { status: 429, headers: { "retry-after": "97" } });
	const answer = await readAccountUsage("anthropic", "w", "t", { fetch: fake as unknown as typeof fetch });
	assert.equal(answer.error, "HTTP 429");
	assert.equal(answer.retryAfterS, 97);
	console.log("ok: retry-after is kept with the failure");
}
