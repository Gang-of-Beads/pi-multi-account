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

	it("reads the generic limits list, keeping a per-model scope and not repeating the flat window", () => {
		const windows = parseAnthropicUsage({
			seven_day: { utilization: 21, resets_at: "2026-12-26T11:00:00+00:00" },
			limits: [
				{ kind: "weekly_all", group: "weekly", percent: 21, resets_at: "2026-12-26T11:00:00+00:00" },
				{ kind: "weekly_scoped", group: "weekly", percent: 41, resets_at: "2026-12-26T11:00:00+00:00", scope_key: "fable" },
				{ kind: "weekly_scoped", group: "weekly", percent: 3, scope: { model: { display_name: "Fable" } } },
			],
		});
		assert.deepEqual(windows.map((w) => [w.id, w.usedPercent]), [["seven_day", 21], ["seven_day_fable", 41]]);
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
