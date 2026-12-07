import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseAnthropicUsage, parseCodexUsage, parseGrokUsage, readAccountUsage, usageLines, USAGE_PROVIDERS } from "../src/core/usage.ts";

describe("the Anthropic usage shape", () => {
	it("keeps the windows the endpoint fills and drops the null ones", () => {
		const windows = parseAnthropicUsage({
			five_hour: null,
			seven_day: { utilization: 100.0, resets_at: "2026-12-05T10:59:59.004103+00:00" },
			seven_day_opus: { utilization: 12, resets_at: null },
			extra_usage: { utilization: 0, used_dollars: 1.5, limit_dollars: 20 },
		});
		assert.deepEqual(windows.map((w) => w.id), ["seven_day", "seven_day_opus", "extra_usage"]);
		assert.equal(windows[0]?.usedPercent, 100);
		assert.equal(typeof windows[0]?.resetAt, "number");
		assert.equal(windows[1]?.resetAt, undefined);
		assert.deepEqual([windows[2]?.usedDollars, windows[2]?.limitDollars], [1.5, 20]);
	});

	it("ignores whatever is not a window", () => {
		assert.deepEqual(parseAnthropicUsage({ text: "hi", meta: 2 }), []);
		assert.deepEqual(parseAnthropicUsage(null), []);
	});
});

describe("the ChatGPT usage shape", () => {
	it("reads the primary window, the plan and the permission flag", () => {
		const parsed = parseCodexUsage({
			plan_type: "pro",
			rate_limit: { allowed: false, primary_window: { used_percent: 40, reset_at: 1796410331, limit_window_seconds: 604800 } },
		});
		assert.equal(parsed.plan, "pro");
		assert.equal(parsed.allowed, false);
		assert.deepEqual(parsed.windows.map((w) => [w.usedPercent, w.windowSeconds]), [[40, 604800]]);
	});

	it("names an additional limit by its label", () => {
		const parsed = parseCodexUsage({ additional_rate_limits: [{ limit_name: "code review", rate_limit: { used_percent: 5 } }] });
		assert.deepEqual(parsed.windows.map((w) => w.id), ["code review"]);
	});
});

describe("reading one account", () => {
	it("has no endpoint for a provider that does not sell a plan", async () => {
		assert.match((await readAccountUsage("openrouter", "work", "token")).error ?? "", /no usage endpoint/);
	});

	it("turns an HTTP refusal into an error and never throws", async () => {
		const usage = await readAccountUsage("anthropic", "work", "token", {
			fetch: (() => Promise.resolve(new Response("{}", { status: 429 }))) as typeof fetch,
		});
		assert.equal(usage.error, "HTTP 429");
		assert.deepEqual(usage.windows, []);
	});

	it("sends the account id a ChatGPT call needs", async () => {
		let seen: Headers | undefined;
		const payload = Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc-1" } })).toString("base64url");
		await readAccountUsage("openai-codex", "work", `h.${payload}.s`, {
			fetch: ((_input: RequestInfo | URL, init?: RequestInit) => {
				seen = new Headers(init?.headers);
				return Promise.resolve(new Response(JSON.stringify({ rate_limit: { used_percent: 1 } })));
			}) as typeof fetch,
		});
		assert.equal(seen?.get("chatgpt-account-id"), "acc-1");
	});
});

describe("reading an Antigravity account", () => {
	it("reads the paid tier and what is left of each model", async () => {
		assert.equal(USAGE_PROVIDERS.has("google-antigravity"), true);
		const calls: string[] = [];
		const bodies: string[] = [];
		const replies = [
			JSON.stringify({ cloudaicompanionProject: "proj-1", paidTier: { name: "Standard" } }),
			JSON.stringify({
				models: {
					"gemini-3-pro-high": { quotaInfo: { remainingFraction: 0.4, resetTime: "2026-12-07T10:00:00Z" } },
					"claude-sonnet-5-5": { quotaInfo: { remainingFraction: 1 } },
					tab_flash_lite_preview: {},
				},
			}),
		];
		const fake = (async (input: unknown, init?: RequestInit) => {
			calls.push(String(input));
			bodies.push(String(init?.body));
			return { ok: true, json: async () => JSON.parse(replies.shift() ?? "{}") };
		}) as unknown as typeof fetch;
		const usage = await readAccountUsage("google-antigravity", "work", "tok", { fetch: fake });
		assert.deepEqual(calls, [
			"https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist",
			"https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels",
		]);
		// The second call names the project the first one found.
		assert.deepEqual(JSON.parse(bodies[1] ?? "{}"), { project: "proj-1" });
		assert.equal(usage.plan, "Standard");
		// A model's own id is the window, and its quotient-less neighbour is skipped.
		assert.deepEqual(usage.windows.map((w) => [w.id, w.usedPercent]), [["gemini-3-pro-high", 60], ["claude-sonnet-5-5", 0]]);
		assert.equal(usage.windows[0]?.resetAt, Date.parse("2026-12-07T10:00:00Z") / 1000);
		assert.equal(usage.error, undefined);
	});

	it("reports a missing project or a missing quota instead of an empty allowance", async () => {
		const reply = (...replies: unknown[]) =>
			(async () => ({ ok: true, json: async () => replies.shift() })) as unknown as typeof fetch;
		assert.equal((await readAccountUsage("google-antigravity", "work", "tok", { fetch: reply({}) })).error, "the account has no Code Assist project");
		const noQuota = reply({ cloudaicompanionProject: "p" }, { models: { tab_flash: {} } });
		assert.equal((await readAccountUsage("google-antigravity", "work", "tok", { fetch: noQuota })).error, "no model quota reported");
	});

	it("reports a refused call as a refusal, not as a missing project", async () => {
		const denied = (async () => ({ ok: false, status: 401, json: async () => ({}) })) as unknown as typeof fetch;
		assert.equal((await readAccountUsage("google-antigravity", "work", "tok", { fetch: denied })).error, "HTTP 401");
	});
});

describe("the printed report", () => {
	it("says what is left, not what is used", () => {
		const lines = usageLines([{ provider: "anthropic", account: "work", windows: [{ id: "seven_day", usedPercent: 92, resetAt: 1_800_000_000 }] }]);
		assert.match(lines.join("\n"), /seven_day: 8% left · resets /);
	});

	it("keeps a failed account visible with its reason", () => {
		const lines = usageLines([{ provider: "anthropic", account: "work", windows: [], error: "HTTP 401" }]);
		assert.match(lines.join("\n"), /could not read: HTTP 401/);
	});
});

describe("the Grok usage shape", () => {
	it("reads the plan's period and the share it spent", () => {
		const windows = parseGrokUsage({
			config: {
				currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", start: "2026-12-01T00:00:00+00:00", end: "2026-12-08T00:00:00+00:00" },
				creditUsagePercent: 35,
			},
		});
		assert.deepEqual(windows.map((w) => w.id), ["weekly"]);
		assert.equal(windows[0]?.usedPercent, 35);
		assert.equal(typeof windows[0]?.resetAt, "number");
	});

	it("reads no period as no allowance window", () => {
		// A free account answers without currentPeriod, and then nothing is left to show.
		assert.deepEqual(parseGrokUsage({ config: { onDemandCap: { val: 0 } } }), []);
		assert.deepEqual(parseGrokUsage({}), []);
	});

	it("adds the on-demand window only when a cap exists", () => {
		const windows = parseGrokUsage({
			config: { currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY" }, creditUsagePercent: 0, onDemandCap: { val: 20 }, onDemandUsed: { val: 5 } },
		});
		assert.deepEqual(windows.map((w) => [w.id, w.usedPercent]), [["weekly", 0], ["on_demand", 25]]);
	});

	it("is a provider the usage command knows, and reads its own endpoint", async () => {
		assert.equal(USAGE_PROVIDERS.has("xai"), true);
		const calls: string[] = [];
		const fake = (async (url: string) => {
			calls.push(String(url));
			return { ok: true, json: async () => ({ config: { currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY" }, creditUsagePercent: 10 } }) };
		}) as unknown as typeof fetch;
		const usage = await readAccountUsage("xai", "work", "tok", { fetch: fake });
		assert.equal(calls[0], "https://cli-chat-proxy.grok.com/v1/billing?format=credits");
		assert.equal(usage.windows[0]?.usedPercent, 10);
	});
});
