import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, renameSync, statSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activityLine, appendRotating, recordActivity, resolveAccount } from "../src/activity.ts";
import { recordQuotaSamples, quotaPath } from "../src/core/usage.ts";
import { activityTurn, gatewayTurn, historyOf as historyOfEntries, keyOf, quotaOf, quotaSample, type Known, type Turn } from "../web/history.ts";
import { LogTail } from "../web/logTail.ts";
import { compact, money, quotaPath as linePath, seriesOf, stackedBars } from "../web/charts.ts";

const HOUR = 3_600_000;

/** The entries of a log's text, as the page's server half reads them. */
const entries = <T>(text: string, parse: (line: unknown) => T | undefined): T[] => text.split("\n").filter(Boolean).flatMap((line) => parse(JSON.parse(line)) ?? []);
const historyOf = (texts: { activity: string; gateway: string; quota: string }, now: number, known?: Known) =>
	historyOfEntries({ turns: [...entries(texts.activity, activityTurn), ...entries(texts.gateway, gatewayTurn)], samples: entries(texts.quota, quotaSample) }, now, known);

const stored = {
	anthropic: { active: "personal", accounts: { personal: {}, work: {} } },
	"openai-codex": { active: "work", accounts: { work: {} } },
	openai: { active: "home", accounts: { home: {}, codex: {} } },
	xai: { accounts: { work: {} } },
};

// A turn is attributed to the account that served it, however it was routed.
{
	assert.deepEqual(resolveAccount("chain", stored, { account: "work" }), { provider: "anthropic", account: "work" }, "a pool names the account that last answered");
	assert.deepEqual(resolveAccount("anthropic", stored, {}), { provider: "anthropic", account: "personal" }, "a pool that has not answered yet: its active account");
	assert.deepEqual(resolveAccount("anthropic-work", stored), { provider: "anthropic", account: "work" }, "an alias names its account");
	assert.deepEqual(resolveAccount("codex-work", stored), { provider: "openai-codex", account: "work" });
	assert.deepEqual(resolveAccount("openai-home", stored), { provider: "openai", account: "home" }, "whatever the vendor");
	assert.deepEqual(resolveAccount("openai", stored), { provider: "openai", account: "home" });
	assert.deepEqual(resolveAccount("openai-codex", stored), { provider: "openai-codex", account: "work" }, "a native id means the active account, also where another vendor's account is named like it");
	assert.deepEqual(resolveAccount("xai", stored), { provider: "xai", account: undefined }, "pi's own login: no account to name");
	assert.deepEqual(resolveAccount("anthropic-ghost", stored), { provider: "anthropic-ghost" }, "a name not in the store is not guessed");
	assert.deepEqual(resolveAccount("openrouter", stored), { provider: "openrouter" });
	console.log("ok: turns are attributed by pool, alias, native id, or not at all");
}

// Only an assistant message with usage becomes a line; its numbers are taken as they are.
{
	const message = { role: "assistant", model: "m", timestamp: 1000, usage: { input: 10, output: 5, cacheRead: 100, cacheWrite: 7, cost: { total: 0.25 } } };
	assert.deepEqual(activityLine(message, { provider: "anthropic", account: "work" }), { at: 1000, provider: "anthropic", account: "work", model: "m", input: 10, output: 5, cacheRead: 100, cacheWrite: 7, cost: 0.25 });
	assert.equal(activityLine({ role: "user", usage: message.usage }, { provider: "x" }), undefined);
	assert.equal(activityLine({ role: "assistant", usage: { input: 0, output: 0 } }, { provider: "x" }), undefined, "an empty turn (an error) adds nothing");
	assert.equal(activityLine({ role: "assistant", usage: { input: Number.NaN, output: 3 } }, { provider: "x" }, 5)!.input, 0, "a nonsense number counts as zero");
	assert.equal(activityLine({ role: "assistant", usage: { output: 3 } }, { provider: "x" }, 5)!.at, 5, "without a timestamp, now");
	console.log("ok: an activity line is an assistant turn with usage, and nothing else");
}

// The log appends and rotates once it is large, keeping one older file.
{
	const dir = mkdtempSync(join(tmpdir(), "pma-activity-"));
	const path = join(dir, "a.jsonl");
	const line = activityLine({ role: "assistant", model: "m", usage: { input: 1, output: 1 } }, { provider: "p" })!;
	await recordActivity(line, path);
	await recordActivity(line, path);
	assert.equal(readFileSync(path, "utf8").trim().split("\n").length, 2);
	writeFileSync(path, "x".repeat(8 * 1024 * 1024 + 1));
	await recordActivity(line, path);
	assert.ok(existsSync(`${path}.1`), "the full file moved aside");
	assert.ok(statSync(path).size < 1000, "a fresh file started");
	await recordActivity(line, join(dir, "missing-dir", "a.jsonl")); // never throws
	// Another writer holding the rotation lock: this one appends and leaves the rotation to it.
	const locked = join(dir, "b.jsonl");
	writeFileSync(locked, "y".repeat(64));
	writeFileSync(`${locked}.rotating`, "");
	await appendRotating(locked, "z\n", 32);
	assert.equal(existsSync(`${locked}.1`), false, "no second rotation while one is in progress");
	assert.ok(readFileSync(locked, "utf8").endsWith("z\n"), "the line still lands");
	// A lock a crashed writer left behind is cleared after a minute.
	const old = new Date(Date.now() - 120_000);
	utimesSync(`${locked}.rotating`, old, old);
	await appendRotating(locked, "w\n", 32);
	assert.ok(existsSync(`${locked}.1`), "a stale lock does not block rotation forever");
	assert.equal(readFileSync(locked, "utf8"), "w\n");
	assert.equal(existsSync(`${locked}.rotating`), false, "the lock is released");
	console.log("ok: the activity log appends and rotates under a lock");
}

// Every allowance read leaves one line per account that answered.
{
	const dir = mkdtempSync(join(tmpdir(), "pma-quota-"));
	await recordQuotaSamples(dir, [
		{ provider: "anthropic", account: "work", windows: [{ id: "seven_day", usedPercent: 40, resetAt: 9 }] },
		{ provider: "openai-codex", account: "work", windows: [{ id: "five_hour_or_week (168h)", usedPercent: 100, windowSeconds: 604_800 }] },
		{ provider: "anthropic", account: "dead", windows: [], error: "HTTP 401" },
	], 1234);
	const lines = readFileSync(quotaPath(dir), "utf8").trim().split("\n").map((line) => JSON.parse(line) as unknown);
	assert.deepEqual(lines, [
		{ at: 1234, provider: "anthropic", account: "work", windows: [{ id: "seven_day", used: 40, resetAt: 9 }] },
		{ at: 1234, provider: "openai-codex", account: "work", windows: [{ id: "five_hour_or_week (168h)", used: 100, seconds: 604_800 }] },
	], "a failed read is not a point at zero");
	console.log("ok: quota samples are recorded per answering account");
}

// Session turns and gateway requests are one list; the gateway's target names provider/account/model.
{
	const key = (turn: Turn): string => keyOf(turn, {});
	const turns = [
		...entries([JSON.stringify({ at: 5, provider: "anthropic", account: "work", input: 1, output: 2, cacheWrite: 3, cacheRead: 50, cost: 0.1 }), JSON.stringify({ at: 6, provider: "openrouter", input: 4 })].join("\n"), activityTurn),
		...entries([
			JSON.stringify({ at: 7, target: "openai-codex/work/gpt:openai-responses", input: 10, output: 1, status: 200 }),
			JSON.stringify({ at: 8, target: "xai//grok", input: 30, output: 0, cacheRead: 28, status: 200 }),
			JSON.stringify({ at: 9, target: "xai//grok", input: 99, status: 500 }),
			JSON.stringify({ at: 10, target: "xai//grok", input: 70_000, output: 0, tokens: 70_000, estimated: true, status: 200 }),
		].join("\n"), gatewayTurn),
	];
	assert.deepEqual(
		turns.map((turn) => [key(turn), turn.model, turn.input + turn.output + turn.cacheWrite, turn.cacheRead]),
		[["anthropic/work", "unknown", 6, 50], ["openrouter", "unknown", 4, 0], ["openai-codex/work", "gpt", 11, 0], ["xai", "grok", 2, 28], ["xai", "grok", 0, 0]],
		"the gateway's provider/account/model[:api]: an empty account is the provider, the api suffix is not the model, cache reads come out of input, and an estimated reservation is a turn without tokens",
	);
	console.log("ok: turns come from both logs");
}

// Turns on OpenAI used to be written under the id pi uses, without the account; renamed accounts keep their past.
{
	const one = { openai: { active: "home", accounts: { home: {} } } };
	assert.equal(keyOf({ provider: "openai-home" }, { stored: one }), "openai/home", "an alias names its account");
	assert.equal(keyOf({ provider: "openai" }, { stored: one }), "openai/home", "the only account there is");
	assert.equal(keyOf({ provider: "openai" }, { stored }), "openai", "which of two accounts was active then is not known, so it is not claimed");
	assert.equal(keyOf({ provider: "openai-home" }, { stored }), "openai/home");
	assert.equal(keyOf({ provider: "openrouter" }, { stored }), "openrouter");
	const renames = { anthropic: { cc: "personal", gone: "also-gone" } };
	assert.equal(keyOf({ provider: "anthropic", account: "cc" }, { stored, renames }), "anthropic/personal", "the past follows a rename");
	assert.equal(keyOf({ provider: "anthropic", account: "work" }, { stored, renames: { anthropic: { work: "personal" } } }), "anthropic/work", "a name in use is that account");
	const now = Date.now();
	const history = historyOf({ activity: ["openai", "openai-home"].map((provider) => JSON.stringify({ at: now, provider, model: "gpt", input: 5, output: 0 })).join("\n"), gateway: "", quota: "" }, now, { stored: one });
	assert.deepEqual([history.hours.at(-1)!.accounts["openai/home"]!.tokens, Object.keys(history.hours.at(-1)!.providers)], [10, ["openai"]], "one account is one series, not two providers");
	console.log("ok: turns written without an account find theirs");
}

// An open page reads each line of the logs once: what was added since, wherever a rotation has moved the rest.
{
	const dir = mkdtempSync(join(tmpdir(), "pma-tail-"));
	const path = join(dir, "log.jsonl");
	const line = (at: number): string => `${JSON.stringify({ at, provider: "p" })}\n`;
	let parsed = 0;
	const tail = new LogTail((entry) => { parsed++; return activityTurn(entry); });
	const read = async (since = 0): Promise<number[]> => (await tail.read([`${path}.1`, path], since)).map(({ at }) => at);
	assert.deepEqual(await read(), [], "no log yet");
	writeFileSync(path, `${line(1)}{torn\n${line(2)}${line(3).slice(0, 9)}`);
	assert.deepEqual(await read(), [1, 2], "a torn line is skipped, one still being written is left for later");
	appendFileSync(path, line(3).slice(9) + line(4));
	assert.deepEqual([await read(), parsed], [[1, 2, 3, 4], 4], "only what was added is read");
	renameSync(path, `${path}.1`);
	writeFileSync(path, line(5));
	assert.deepEqual([await read(), parsed], [[1, 2, 3, 4, 5], 5], "a rotated log is known under its new name");
	assert.deepEqual([await read(3), parsed], [[3, 4, 5], 5], "what has aged out is dropped");
	writeFileSync(path, line(9));
	writeFileSync(path, "");
	assert.deepEqual(await read(3), [3, 4], "a log that was emptied starts again");
	const both = await Promise.all([read(3), (appendFileSync(path, line(10)), read(3))]);
	assert.deepEqual([both[1], await read(3)], [[3, 4, 10], [3, 4, 10]], "two pages at once do not count a line twice");
	console.log("ok: a log's lines are read once");
}

// Hours end with the current one; days are 24-hour blocks; nothing outside the window counts.
{
	const now = 100 * HOUR + 30 * 60_000; // half past hour 100
	const line = (at: number, account: string, input: number) => JSON.stringify({ at, provider: "anthropic", account, input, output: 0 });
	const history = historyOf(
		{
			activity: [line(now, "a", 5), line(now - HOUR, "a", 3), line(now - HOUR, "b", 4), line(now - 23 * HOUR, "a", 1), line(now - 25 * HOUR, "a", 100), line(now + 2 * HOUR, "a", 100)].join("\n"),
			gateway: "",
			quota: "",
		},
		now,
	);
	assert.equal(history.hours.length, 24);
	assert.equal(history.hours.at(-1)!.start, 100 * HOUR, "the last bar is the current hour");
	assert.equal(history.hours.at(-1)!.accounts["anthropic/a"]!.tokens, 5);
	assert.deepEqual(Object.keys(history.hours.at(-2)!.accounts).sort(), ["anthropic/a", "anthropic/b"]);
	assert.equal(history.hours[0]!.accounts["anthropic/a"]!.tokens, 1, "23 hours ago is the first bar");
	const total = history.hours.reduce((sum, bucket) => sum + Object.values(bucket.accounts).reduce((s, spend) => s + spend.tokens, 0), 0);
	assert.equal(total, 13, "older and future turns are outside the window");
	assert.equal(history.days.length, 7);
	assert.equal(history.days.at(-1)!.accounts["anthropic/a"]!.tokens, 9);
	assert.equal(history.days.at(-2)!.accounts["anthropic/a"]!.tokens, 100, "the day before holds the 25-hour-old turn");
	console.log("ok: hours and days bucket the right turns");
}

// The allowance history keeps the last sample of each hour, as share left, under the bars' labels.
{
	const now = 1000 * HOUR;
	const sample = (at: number, used: number, extra: Record<string, unknown> = {}) => JSON.stringify({ at, provider: "anthropic", account: "work", windows: [{ id: "seven_day", used }, { id: "five_hour_or_week (168h)", used: used / 2, seconds: 604_800, ...extra }] });
	const quota = quotaOf(entries([sample(now - 2 * HOUR, 10), sample(now - 2 * HOUR + 60_000, 20), sample(now - HOUR, 130), sample(now - 8 * 24 * HOUR, 0)].join("\n"), quotaSample), now);
	assert.deepEqual(quota["anthropic/work"]!["7d"]!.map((point) => point.left), [80, 0], "one point per hour, the later one, clamped to 0..100");
	assert.deepEqual(quota["anthropic/work"]!["week"]!.map((point) => point.left), [90, 35], "the window's length names it");
	console.log("ok: quota history is hourly share left per window");
}

// Chart geometry: stacked columns that fit the box, colours stable by spend, a line in its frame.
{
	const buckets = [
		{ start: 0, accounts: { a: { tokens: 10, cacheRead: 0, cost: 0, turns: 1 }, b: { tokens: 50, cacheRead: 0, cost: 0, turns: 1 } } },
		{ start: 1, accounts: {} },
		{ start: 2, accounts: { a: { tokens: 20, cacheRead: 0, cost: 0, turns: 1 } } },
	];
	assert.deepEqual(seriesOf(buckets), ["b", "a"], "the biggest spender first");
	const { rects, max } = stackedBars(buckets, ["b", "a"], 300, 100);
	assert.equal(max, 60);
	assert.equal(rects.length, 3);
	const first = rects.filter((rect) => rect.x < 100);
	assert.equal(Math.round(first.reduce((sum, rect) => sum + rect.height, 0)), 100, "the tallest column fills the box");
	assert.ok(first.every((rect) => rect.y >= 0 && rect.y + rect.height <= 100.0001));
	assert.equal(Math.round(rects.find((rect) => rect.x > 200)!.height), 33);
	assert.ok(rects.every((rect) => Math.abs(rect.width - 62) < 1e-9), "a column is 62% of its slot");
	assert.equal(first[0]!.x, 19, "centred in its slot");
	assert.deepEqual(stackedBars([{ start: 0, accounts: {} }], [], 10, 10), { rects: [], max: 0 });
	assert.equal(linePath([{ at: 0, left: 100 }, { at: 50, left: 50 }, { at: 100, left: 0 }, { at: 200, left: 0 }], 0, 100, 200, 60), "0.0,3.0 100.0,30.0 200.0,57.0", "inset from the edges; points outside the frame are left out");
	assert.equal(compact(950), "950");
	assert.equal(compact(12_345), "12k");
	assert.equal(compact(1_234_567), "1.2M");
	assert.equal(money(0), "$0");
	assert.equal(money(0.004), "<$0.01");
	assert.equal(money(4.567), "$4.57");
	const { valueAt, quotaColour } = await import("../web/charts.ts");
	const steps = [{ at: 10, left: 80 }, { at: 20, left: 40 }];
	assert.deepEqual([valueAt(steps, 5), valueAt(steps, 10), valueAt(steps, 15), valueAt(steps, 25)], [undefined, 80, 80, 40], "a share holds until the next sample");
	assert.deepEqual([quotaColour(0), quotaColour(19)], ["var(--pi-danger)", "var(--pi-warning)"], "colour only when low or out");
	assert.match(quotaColour(20), /color-mix/, "neutral while there is room");
	console.log("ok: chart geometry fits its box");
}

// The same spend is kept by account, by model and by provider; totals and the one line agree.
{
	const { totalsOf, overviewLine, by } = await import("../web/charts.ts");
	const now = 50 * HOUR;
	const history = historyOf({
		activity: [JSON.stringify({ at: now, provider: "anthropic", account: "w", model: "claude", input: 30, output: 0, cost: 1 }), JSON.stringify({ at: now, provider: "anthropic", account: "v", model: "claude", input: 10, output: 0, cost: 0.5 })].join("\n"),
		gateway: JSON.stringify({ at: now, target: "xai/w/grok", input: 60, output: 0, status: 200 }),
		quota: "",
	}, now);
	const last = history.hours.at(-1)!;
	assert.deepEqual(Object.keys(last.models).sort(), ["claude", "grok"], "the gateway's model is the last part of its target");
	assert.deepEqual(Object.fromEntries(Object.entries(last.providers).map(([k, v]) => [k, v.tokens])), { anthropic: 40, xai: 60 });
	const models = totalsOf(history.hours, by("models"));
	assert.deepEqual(models.series.map(([key, spend]) => [key, spend.tokens]), [["grok", 60], ["claude", 40]]);
	assert.equal(models.all.tokens, 100);
	assert.equal(models.all.turns, 3);
	assert.equal(overviewLine(history.hours), "100 tok · 3 turns · $1.50");
	assert.equal(overviewLine([]), "no turns recorded yet");
	console.log("ok: spend is broken down by account, model and provider");
}

// The remaining-share line starts at its first sample (at least 6 h back), and needs enough history to draw.
{
	const { quotaWindow } = await import("../web/charts.ts");
	const now = 1000 * HOUR;
	const young = quotaWindow({ "7d": [{ at: now - 2 * HOUR, left: 40 }, { at: now - HOUR, left: 30 }] }, now);
	assert.equal(young.from, now - 6 * HOUR, "a two-hour history still gets a six-hour axis");
	assert.equal(young.lines.length, 1);
	const day = quotaWindow({ "7d": [{ at: now - 30 * HOUR, left: 40 }, { at: now - HOUR, left: 30 }] }, now);
	assert.equal(day.from, now - 30 * HOUR, "the axis starts at the first sample");
	const old = quotaWindow({ "7d": [{ at: now - 20 * 24 * HOUR, left: 90 }, { at: now - 9 * 24 * HOUR, left: 50 }, { at: now - 2 * 24 * HOUR, left: 40 }, { at: now - HOUR, left: 30 }] }, now);
	assert.equal(old.from, now - 2 * 24 * HOUR, "samples older than a week do not stretch it");
	assert.deepEqual(quotaWindow({ "7d": [{ at: now - 10 * 60_000, left: 40 }, { at: now, left: 39 }] }, now).lines, [], "ten minutes is too little to draw");
	assert.deepEqual(quotaWindow({ "7d": [{ at: now, left: 40 }] }, now).lines, [], "one point is not a line");
	assert.deepEqual(quotaWindow(undefined, now), { from: now - 6 * HOUR, lines: [] });
	console.log("ok: the remaining-share line has a sensible axis");
}

// A declared price (pi's models.json) replaces the card for that model, and re-prices the turns.
{
	const { declaredCost, pricesFromModels } = await import("../src/model-costs.ts");
	const dir = mkdtempSync(join(tmpdir(), "pma-prices-"));
	process.env.PI_CODING_AGENT_DIR = dir;
	assert.deepEqual(pricesFromModels(dir), {}, "no file is no prices, not a failure");
	writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: {
		anthropic: { models: [{ id: "claude-x", cost: { input: 3, output: 15 } }], modelOverrides: { "claude-x": { cost: { cacheRead: 0.3 } } } },
		openai: { models: [{ id: "no-cost" }] },
	} }));
	assert.deepEqual(pricesFromModels(dir), { "claude-x": { input: 3, output: 15, cacheRead: 0.3 } }, "models and override fields both count, an entry with no cost does not");
	assert.equal(declaredCost({ input: 3, output: 15 }, { input: 1_000_000, output: 0, cacheWrite: 0, cacheRead: 0 }), 3);
	assert.equal(declaredCost({ input: 3, output: 15, cacheRead: 0.3 }, { input: 0, output: 0, cacheWrite: 0, cacheRead: 1_000_000 }), 0.3);
	assert.equal(declaredCost(undefined, { input: 1, output: 1, cacheWrite: 0, cacheRead: 0 }), undefined, "no price, no answer");
	const line = JSON.stringify({ at: Date.now(), provider: "anthropic", account: "w", model: "claude-x", input: 1_000_000, output: 0, cacheWrite: 0, cacheRead: 0, cost: 999 });
	const priced = historyOf({ activity: `${line}\n`, gateway: "", quota: "" }, Date.now(), { rates: pricesFromModels(dir) });
	assert.equal(priced.hours.at(-1)!.accounts["anthropic/w"]!.cost, 3, "the declared price wins over the recorded cost");
console.log("ok: a declared rate re-prices a turn");
}
