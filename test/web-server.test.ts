import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { SUPPORTED_PROVIDER_IDS } from "@narumitw/pi-accounts/src/oauth.ts";
import plugin, { agentDirOf, operationsFor, PROVIDERS, type CliRunner } from "../web/server-plugin.ts";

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
const ops = (run: CliRunner) => operationsFor(run, agentDir());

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
