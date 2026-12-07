/**
 * What is left of a subscription's allowance, asked where the vendors' own clients ask.
 *
 * Each vendor is asked where its own client asks: Anthropic's OAuth usage endpoint (Claude Code's
 * `/usage`), ChatGPT's backend usage endpoint (Codex's `/status`) and the Grok CLI proxy's billing
 * view (the CLI's own usage screen). Antigravity has no summary endpoint that answers here: its
 * allowance is per model, named by `fetchAvailableModels` under the account's Code Assist project,
 * so that reader asks `loadCodeAssist` first and reports each model's own bucket. None of this is an
 * official API, so each parser tolerates missing or extra windows rather than failing the answer.
 *
 * The figures decide nothing here: routing still learns capacity from refusals. This is for a
 * reader and for the CLI, so a wrong window can cost a stale number, never a bad decision.
 */
import { userAgent } from "../antigravity.ts";
import { chatgptAccountId, clientVersion } from "./catalog.ts";
import { offline } from "./storage.ts";

/** One allowance window, as used share of its limit. */
export interface UsageWindow {
	/** The vendor's own window id, e.g. `five_hour` or `seven_day`. */
	id: string;
	/** Share of the window already spent, 0–100; undefined when the vendor did not say. */
	usedPercent?: number;
	/** Unix seconds (Anthropic sends ISO instead; normalized here). */
	resetAt?: number;
	windowSeconds?: number;
	/** Money limits for an overage window, when the vendor reports them. */
	usedDollars?: number;
	limitDollars?: number;
}

export interface AccountUsage {
	provider: string;
	account: string;
	plan?: string;
	allowed?: boolean;
	windows: UsageWindow[];
	/** Why nothing could be read; the account is still listed. */
	error?: string;
}

const ANTHROPIC_WINDOW = /^[a-z0-9_]+$/;
const HTTP_TIMEOUT_MS = 10_000;
const ANTIGRAVITY_ENDPOINT = "https://daily-cloudcode-pa.googleapis.com";

function record(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function seconds(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) return value > 1e11 ? Math.round(value / 1000) : Math.round(value);
	if (typeof value === "string") {
		const parsed = Date.parse(value);
		return Number.isFinite(parsed) ? Math.round(parsed / 1000) : undefined;
	}
	return undefined;
}

function percent(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : undefined;
}

/** Anthropic answers `{ five_hour: { utilization, resets_at, … }, seven_day: {…} }`, most windows null. */
export function parseAnthropicUsage(body: unknown): UsageWindow[] {
	if (!record(body)) return [];
	const windows: UsageWindow[] = [];
	for (const [id, value] of Object.entries(body)) {
		if (id.includes(":") || !ANTHROPIC_WINDOW.test(id) || !record(value)) continue;
		const used = percent(value["utilization"]);
		const reset = seconds(value["resets_at"]);
		const usedDollars = typeof value["used_dollars"] === "number" ? value["used_dollars"] : undefined;
		const limitDollars = typeof value["limit_dollars"] === "number" ? value["limit_dollars"] : undefined;
		if (used === undefined && reset === undefined && usedDollars === undefined) continue;
		windows.push({
			id,
			...(used === undefined ? {} : { usedPercent: used }),
			...(reset === undefined ? {} : { resetAt: reset }),
			...(usedDollars === undefined ? {} : { usedDollars }),
			...(limitDollars === undefined ? {} : { limitDollars }),
		});
	}
	return windows;
}

/** ChatGPT answers `rate_limit.primary_window` plus `additional_rate_limits[].rate_limit`. */
export function parseCodexUsage(body: unknown): { windows: UsageWindow[]; plan?: string; allowed?: boolean } {
	if (!record(body)) return { windows: [] };
	const windows: UsageWindow[] = [];
	const window = (prefix: string, value: unknown): void => {
		if (!record(value)) return;
		const used = percent(value["used_percent"]);
		const reset = seconds(value["reset_at"]);
		const length = typeof value["limit_window_seconds"] === "number" ? value["limit_window_seconds"] : undefined;
		if (used === undefined && reset === undefined) return;
		windows.push({
			id: `${prefix}${length === undefined ? "" : ` (${String(Math.round(length / 3600))}h)`}`,
			...(used === undefined ? {} : { usedPercent: used }),
			...(reset === undefined ? {} : { resetAt: reset }),
			...(length === undefined ? {} : { windowSeconds: length }),
		});
	};
	const rate = body["rate_limit"];
	if (record(rate)) {
		window("five_hour_or_week", rate["primary_window"]);
		window("secondary", rate["secondary_window"]);
	}
	for (const extra of Array.isArray(body["additional_rate_limits"]) ? body["additional_rate_limits"] : []) {
		if (!record(extra)) continue;
		const name = typeof extra["limit_name"] === "string" ? extra["limit_name"] : "additional";
		window(name, extra["rate_limit"]);
	}
	const plan = typeof body["plan_type"] === "string" ? body["plan_type"] : undefined;
	const allowed = record(rate) && typeof rate["allowed"] === "boolean" ? rate["allowed"] : undefined;
	return { windows, plan, allowed };
}

/** Grok's billing view, as the Grok CLI's own usage screen reads it (`?format=credits`). */
export function parseGrokUsage(body: unknown): UsageWindow[] {
	if (!record(body) || !record(body["config"])) return [];
	const config = body["config"];
	const windows: UsageWindow[] = [];
	const period = record(config["currentPeriod"]) ? config["currentPeriod"] : undefined;
	const type = typeof period?.["type"] === "string" ? period["type"].replace("USAGE_PERIOD_TYPE_", "").toLowerCase() : undefined;
	if (period !== undefined) {
		windows.push({
			id: type ?? "allowance",
			usedPercent: percent(config["creditUsagePercent"]) ?? 0,
			resetAt: seconds(period["end"]),
		});
	}
	const cap = record(config["onDemandCap"]) ? Number(config["onDemandCap"]["val"]) : 0;
	if (Number.isFinite(cap) && cap > 0) {
		const spent = record(config["onDemandUsed"]) ? Number(config["onDemandUsed"]["val"]) : 0;
		windows.push({ id: "on_demand", usedPercent: percent((100 * spent) / cap), resetAt: seconds(period?.["end"]) });
	}
	return windows;
}

const ANTHROPIC_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const GROK_USAGE_URL = "https://cli-chat-proxy.grok.com/v1/billing?format=credits";

function grokHeaders(token: string): HeadersInit {
	return { authorization: `Bearer ${token}`, "x-grok-client-version": clientVersion("xai"), accept: "application/json" };
}

function anthropicHeaders(token: string): HeadersInit {
	return {
		authorization: `Bearer ${token}`,
		"anthropic-version": "2023-06-01",
		"anthropic-beta": "oauth-2025-04-20",
		// The endpoint answers the client Claude Code is, so the request says it is Claude Code.
		"user-agent": `claude-cli/${clientVersion("anthropic")} (external, cli)`,
		"x-app": "cli",
	};
}

function codexHeaders(token: string): HeadersInit {
	const id = chatgptAccountId(token);
	return {
		authorization: `Bearer ${token}`,
		...(id === undefined ? {} : { "chatgpt-account-id": id }),
		"user-agent": `codex_cli_rs/${clientVersion("openai-codex")}`,
		accept: "application/json",
	};
}

/** Which providers have a usage endpoint at all. */
export const USAGE_PROVIDERS: ReadonlySet<string> = new Set(["anthropic", "openai-codex", "xai", "google-antigravity"]);

/**
 * Read one account's allowance. Never throws: an unreachable endpoint or a shape we do not know
 * becomes `error`, so one bad account cannot hide the others.
 */
export async function readAccountUsage(
	provider: string,
	account: string,
	token: string,
	options: { fetch?: typeof fetch; signal?: AbortSignal } = {},
): Promise<AccountUsage> {
	const base: AccountUsage = { provider, account, windows: [] };
	if (!USAGE_PROVIDERS.has(provider)) return { ...base, error: `${provider} has no usage endpoint` };
	if (offline()) return { ...base, error: "offline (PI_OFFLINE)" };
	if (provider === "google-antigravity") return readAntigravityUsage(account, token, base, options);
	const url = provider === "anthropic" ? ANTHROPIC_USAGE_URL : provider === "xai" ? GROK_USAGE_URL : CODEX_USAGE_URL;
	const call = options.fetch ?? fetch;
	try {
		const response = await call(url, {
			headers: provider === "anthropic" ? anthropicHeaders(token) : provider === "xai" ? grokHeaders(token) : codexHeaders(token),
			signal: AbortSignal.any([...(options.signal ? [options.signal] : []), AbortSignal.timeout(HTTP_TIMEOUT_MS)]),
		});
		if (!response.ok) return { ...base, error: `HTTP ${String(response.status)}` };
		const body: unknown = await response.json();
		if (provider === "anthropic") return { ...base, windows: parseAnthropicUsage(body) };
		if (provider === "xai") return { ...base, windows: parseGrokUsage(body) };
		const parsed = parseCodexUsage(body);
		return { ...base, windows: parsed.windows, ...(parsed.plan === undefined ? {} : { plan: parsed.plan }), ...(parsed.allowed === undefined ? {} : { allowed: parsed.allowed }) };
	} catch (error) {
		return { ...base, error: error instanceof Error ? error.message : String(error) };
	}
}

/**
 * Antigravity splits its allowance per model: `fetchAvailableModels` says what is left of each
 * model's own bucket, and `loadCodeAssist` gives the project and the paid tier.
 */
async function readAntigravityUsage(
	account: string,
	token: string,
	base: AccountUsage,
	options: { fetch?: typeof fetch; signal?: AbortSignal },
): Promise<AccountUsage> {
	const call = options.fetch ?? fetch;
	const headers = { authorization: `Bearer ${token}`, "content-type": "application/json", "user-agent": userAgent(), accept: "application/json" };
	const post = async (method: string, body: unknown): Promise<unknown> => {
		const response = await call(`${ANTIGRAVITY_ENDPOINT}/v1internal:${method}`, {
			method: "POST",
			headers,
			body: JSON.stringify(body),
			signal: AbortSignal.any([...(options.signal ? [options.signal] : []), AbortSignal.timeout(HTTP_TIMEOUT_MS)]),
		});
		if (!response.ok) throw new Error(`HTTP ${String(response.status)}`);
		return response.json();
	};
	try {
		const plan = await post("loadCodeAssist", { metadata: { ideType: "ANTIGRAVITY" } });
		const project = record(plan) && typeof plan["cloudaicompanionProject"] === "string" ? plan["cloudaicompanionProject"] : undefined;
		const paid = record(plan) && record(plan["paidTier"]) && typeof plan["paidTier"]["name"] === "string" ? plan["paidTier"]["name"] : undefined;
		if (project === undefined) return { ...base, error: "the account has no Code Assist project" };
		const summary = await post("fetchAvailableModels", { project });
		const models = record(summary) && record(summary["models"]) ? summary["models"] : {};
		const windows: UsageWindow[] = [];
		for (const [id, info] of Object.entries(models)) {
			const quota = record(info) && record(info["quotaInfo"]) ? info["quotaInfo"] : undefined;
			if (quota === undefined) continue;
			const left = typeof quota["remainingFraction"] === "number" ? quota["remainingFraction"] : undefined;
			if (left === undefined) continue;
			windows.push({
				id: id.replace(/[^a-z0-9_.-]/gi, "_"),
				usedPercent: percent((1 - left) * 100),
				...(seconds(quota["resetTime"]) === undefined ? {} : { resetAt: seconds(quota["resetTime"]) }),
			});
		}
		return { ...base, ...(paid === undefined ? {} : { plan: paid }), windows, ...(windows.length === 0 ? { error: "no model quota reported" } : {}) };
	} catch (error) {
		return { ...base, error: error instanceof Error ? error.message : String(error) };
	}
}

function clock(at: number): string {
	return new Date(at * 1000).toISOString().replace("T", " ").slice(0, 16);
}

/** One block per account: what is left of each window, and when it refills. */
export function usageLines(usages: readonly AccountUsage[]): string[] {
	const lines: string[] = [];
	for (const usage of usages) {
		lines.push(`${usage.provider} ${usage.account}${usage.plan === undefined ? "" : ` (${usage.plan})`}`);
		if (usage.error !== undefined) lines.push(`  could not read: ${usage.error}`);
		if (usage.allowed === false) lines.push("  the vendor says this account may not run now");
		for (const window of usage.windows) {
			const left = window.usedPercent === undefined ? "?" : `${String(Math.round(100 - window.usedPercent))}% left`;
			const reset = window.resetAt === undefined ? "" : ` · resets ${clock(window.resetAt)}`;
			const money = window.limitDollars === undefined
				? ""
				: ` · $${(window.usedDollars ?? 0).toFixed(2)} of $${window.limitDollars.toFixed(2)}`;
			lines.push(`  ${window.id}: ${left}${money}${reset}`);
		}
		if (usage.windows.length === 0 && usage.error === undefined) lines.push("  the vendor reported no window");
	}
	return lines;
}

/** Every subscription account's allowance, read at once; used by the gateway's `/v1/usage`. */
export async function accountUsages(
	engine: { store: { readProviderAsync(provider: never, signal?: AbortSignal): Promise<{ accounts: Record<string, { type?: string; access?: string }> }> } },
	signal?: AbortSignal,
): Promise<AccountUsage[]> {
	const targets: { provider: string; account: string; token: string }[] = [];
	for (const provider of USAGE_PROVIDERS) {
		const state = await engine.store.readProviderAsync(provider as never, signal);
		for (const [account, credential] of Object.entries(state.accounts))
			if (credential.type === "oauth" && credential.access) targets.push({ provider, account, token: credential.access });
	}
	return Promise.all(targets.map((target) => readAccountUsage(target.provider, target.account, target.token, { signal })));
}
