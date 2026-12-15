import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { SUPPORTED_PROVIDER_IDS } from "@narumitw/pi-accounts/src/oauth.ts";
import plugin, { agentDirOf, operationsFor, PROVIDERS, resetUsageCacheForTesting, routingOf, type CliRunner } from "../web/server-plugin.ts";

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

// The list is per provider, marks the active account, and never repeats a key.
{
	const { run, calls } = cli({
		"account list anthropic": {
			stdout: JSON.stringify({
				provider: "anthropic",
				active: "work",
				accounts: [
					{ name: "work", kind: "oauth", expires: Date.now() + 60 * 60_000 },
					{ name: "work-api", kind: "api_key", key: "5df0b499" },
				],
			}),
		},
		"account list xai": { stdout: JSON.stringify({ provider: "xai", accounts: [] }) },
		"account list radius": { stdout: JSON.stringify({ provider: "radius", accounts: [] }) },
		"account list openai-codex": { stdout: JSON.stringify({ provider: "openai-codex", accounts: [] }) },
		"account list github-copilot": { stdout: JSON.stringify({ provider: "github-copilot", accounts: [] }) },
	});
	const answer = (await ops(run)["accounts.list"]!({}, { signal })) as {
		families: { provider: string; error?: string; active: string | null; accounts: { name: string; active: boolean; state: string; key?: string; signedIn?: boolean }[] }[];
	};
	assert.ok(calls.every((args) => args[0] === "account" && args[1] === "list"), "only the list is read");
	const anthropic = answer.families.find((family) => family.provider === "anthropic")!;
	assert.equal(anthropic.active, "work");
	assert.deepEqual(anthropic.accounts.map((account) => account.name), ["default", "work", "work-api"], "pi's own login leads the rows");
	assert.equal(anthropic.accounts[0]?.kind, "builtin", "the default row is pi's own login, never a stored account");
	assert.equal(anthropic.accounts[0]?.signedIn, true, "pi holds a login for this provider");
	assert.equal(anthropic.accounts[0]?.active, false, "not active while an account is");
	assert.equal(anthropic.accounts[1]?.active, true, "the active account is marked");
	assert.equal(anthropic.accounts[1]?.state, "ok");
	assert.equal(anthropic.accounts[2]?.state, "key");
	assert.equal(anthropic.accounts[2]?.key, "5df0b499", "the fingerprint rides along, never the key");
	assert.equal(anthropic.accounts[2]?.expiresAt, undefined);
	// A provider with nothing stored still shows the login row, which says pi is not signed in to it.
	const empty = answer.families.find((family) => family.provider === "radius")!;
	assert.equal(empty.error, undefined, "an empty store is not a refused provider");
	assert.deepEqual(empty.accounts.map((account) => [account.name, account.kind, account.active, account.signedIn]), [["default", "builtin", true, false]], "the only row is the login, and it is what answers");
	console.log("ok: the list is read per provider, with the active account and the token state");
}

// A short-lived token reads as expiring, an elapsed one as expired.
{
	const now = Date.now();
	const { run } = cli({
		"account list anthropic": {
			stdout: JSON.stringify({ accounts: [{ name: "soon", kind: "oauth", expires: now + 5 * 60_000 }, { name: "gone", kind: "oauth", expires: now - 1000 }] }),
		},
		"account list openai-codex": { stdout: "{}" },
		"account list xai": { stdout: "{}" },
		"account list github-copilot": { stdout: "{}" },
	});
	const answer = (await ops(run)["accounts.list"]!({}, { signal })) as { families: { accounts: { state: string }[] }[] };
	const states = answer.families[0]!.accounts.map((account) => account.state);
	assert.deepEqual(states, ["builtin", "expiring", "expired"]);
	console.log("ok: an almost expired token is flagged before it lapses");
}

// A provider the CLI refuses becomes an error line, not a failed page.
{
	const { run } = cli({
		"account list anthropic": { code: 1, stderr: "store unreadable" },
		"account list openai-codex": { stdout: "{}" },
		"account list xai": { stdout: "{}" },
		"account list github-copilot": { stdout: "{}" },
	});
	const answer = (await ops(run)["accounts.list"]!({}, { signal })) as { families: { provider: string; error?: string; accounts: unknown[] }[] };
	const anthropic = answer.families.find((family) => family.provider === "anthropic")!;
	assert.equal(anthropic.error, "store unreadable");
	assert.deepEqual(anthropic.accounts, []);
	console.log("ok: a refused provider is one error line, the other groups still answer");
}

// The writes go to the account commands and report the CLI's own words.
{
	const { run, calls } = cli({ "account activate anthropic work": { stdout: "active anthropic work\n" }, "account remove anthropic work": { stdout: "removed anthropic work\n" } });
	const api = ops(run);
	assert.deepEqual(await api["accounts.activate"]!({ provider: "anthropic", name: "work" }, { signal }), { ok: true, message: "active anthropic work" });
	assert.deepEqual(calls.at(-1), ["account", "activate", "anthropic", "work"]);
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
	const dotted = cli({ "account activate anthropic .spare": { stdout: "active anthropic .spare\n" } });
	await operationsFor(dotted.run)["accounts.activate"]!({ provider: "anthropic", name: ".spare" }, { signal });
	assert.deepEqual(dotted.calls[0], ["account", "activate", "anthropic", ".spare"], "a dotted name reaches the CLI");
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

// Every provider this build can hold accounts for is asked about, not four of them.
{
	const asked: string[] = [];
	const run: CliRunner = async (args) => {
		if (args[1] === "list") asked.push(args[2]!);
		return { stdout: "{}", stderr: "", code: 0 };
	};
	await ops(run)["accounts.list"]!({}, { signal });
	assert.deepEqual([...PROVIDERS].sort(), [...SUPPORTED_PROVIDER_IDS, "google-antigravity"].sort(), "every provider the CLI knows is listed");
	for (const provider of PROVIDERS) assert.ok(asked.includes(provider), `${provider} is asked`);
	console.log("ok: every supported provider is listed");
}

// The page polls this fingerprint and re-reads only when it moves; both files it reflects count.
{
	const dir = mkdtempSync(join(tmpdir(), "pma-rev-"));
	const ops = operationsFor(cli({}).run, dir);
	assert.deepEqual(await ops["accounts.revision"]!({}, { signal }), { at: "none|none" }, "nothing stored");
	const store = join(dir, "pi-accounts.json");
	writeFileSync(store, "{}");
	const first = (await ops["accounts.revision"]!({}, { signal })) as { at: string };
	assert.match(first.at, /^\d+(\.\d+)?:\d+\|none$/, "the store is fingerprinted");
	writeFileSync(store, "{ }");
	const second = (await ops["accounts.revision"]!({}, { signal })) as { at: string };
	assert.notEqual(second.at, first.at, "a write moves the fingerprint");
	// pi's own logins change the login row's status, so that file moves it too.
	writeFileSync(join(dir, "auth.json"), "{}");
	const third = (await ops["accounts.revision"]!({}, { signal })) as { at: string };
	assert.notEqual(third.at, second.at, "a sign-in moves it as well");
	assert.match(third.at, /\|\d+(\.\d+)?:\d+$/, "the auth file is part of it");
	console.log("ok: the revision fingerprint answers and moves with either file");
}

// Usage for every account, one provider, or nothing to ask (an empty answer, not a failure).
{
	const { run, calls } = cli({
		"usage --json": { stdout: "[]" },
		"usage xai --json": { stdout: "[]" },
		"usage openrouter --json": { code: 1, stderr: "pi-multi-account: no OAuth account to ask for openrouter" },
		"usage anthropic --json": { code: 1, stderr: "pi-multi-account: socket hang up" },
	});
	const api = ops(run);
	assert.deepEqual(await api["accounts.usage"]!({}, { signal }), []);
	assert.deepEqual(calls.at(-1), ["usage", "--json"], "no provider: every subscription in one call");
	await api["accounts.usage"]!({ provider: "xai" }, { signal });
	assert.deepEqual(calls.at(-1), ["usage", "xai", "--json"]);
	assert.deepEqual(await api["accounts.usage"]!({ provider: "openrouter" }, { signal }), [], "a provider with only keys has nothing to read");
	await assert.rejects(api["accounts.usage"]!({ provider: "anthropic" }, { signal }), /socket hang up/, "a real failure still says so");
	await assert.rejects(api["accounts.usage"]!({ provider: "nope" }, { signal }), /unknown provider/);
	console.log("ok: usage is read for all, one provider, or answers empty when nothing can be asked");
}

// Routing is read from the pools and routes files, pools expanded the way the runtime does.
{
	const dir = mkdtempSync(join(tmpdir(), "pma-routing-"));
	writeFileSync(join(dir, "pi-multi-account-pools.json"), JSON.stringify({ version: 1, pools: [{ name: "anthropic", accounts: "all" }, { name: "chain", accounts: ["gone", "work", "personal"] }, { name: 7 }] }));
	writeFileSync(join(dir, "pi-multi-account-routes.json"), JSON.stringify({ version: 1, routes: [{ id: "daily", mode: "rotate", targets: [{ provider: "anthropic", account: "work", model: "m1" }, { provider: "xai", model: "m2" }, { bad: true }] }] }));
	const accounts = [{ name: "work", kind: "oauth" as const }, { name: "personal", kind: "oauth" as const }, { name: "key", kind: "api_key" as const }];
	assert.deepEqual(routingOf(dir, { active: "personal", accounts }), {
		pools: [{ name: "anthropic", provider: "anthropic", order: ["personal", "work", "key"] }, { name: "chain", provider: "anthropic", order: ["work", "personal"] }],
		routes: [{ id: "daily", mode: "rotate", targets: ["anthropic@work/m1", "xai/m2"] }],
	}, "`all` puts the active account first; a listed pool keeps its order without names no longer stored");
	assert.deepEqual(routingOf(dir, { accounts }).pools[0]!.order, ["work", "personal", "key"], "with no active account, the stored order");
	assert.deepEqual(routingOf(mkdtempSync(join(tmpdir(), "pma-none-")), undefined), { pools: [], routes: [] }, "no files, no routing");
	writeFileSync(join(dir, "pi-multi-account-pools.json"), "{ torn");
	assert.deepEqual(routingOf(dir, { accounts }).pools, [], "a file mid-write shows nothing rather than failing");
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
