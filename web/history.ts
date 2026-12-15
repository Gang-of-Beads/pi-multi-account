import { windowLabel } from "./accountsList.js";
import { declaredCost, pricesFromModels, type ModelPrice } from "../src/model-costs.ts";

/**
 * The Accounts page's history, built on the server from three append-only logs in the agent dir:
 *  - `pi-multi-account-activity.jsonl`: one line per answered turn in a pi session, with its account;
 *  - `pi-multi-account-usage.jsonl`: one line per gateway request (`target` is provider/account/model);
 *  - `pi-multi-account-quota.jsonl`: every allowance read, its windows' spent share.
 * Pure over the lines it is given, so the bucketing is testable without files.
 */

export interface Spend {
	/** input + output + cache writes: what a turn adds to an allowance. */
	tokens: number;
	/** Cache reads, kept apart: large and cheap, they would drown the bars. */
	cacheRead: number;
	cost: number;
	turns: number;
}

export interface Bucket {
	readonly start: number;
	/** Keyed `provider/account`, or `provider` when the account is unknown. */
	readonly accounts: Record<string, Spend>;
	/** The same spend by model, and by provider: the overview's other breakdowns. */
	readonly models: Record<string, Spend>;
	readonly providers: Record<string, Spend>;
}

/** What a chart can break spend down by. */
export type Dimension = "accounts" | "models" | "providers";

export interface QuotaPoint {
	readonly at: number;
	readonly left: number;
}

export interface History {
	readonly now: number;
	/** The last 24 whole hours, oldest first, the current hour last. */
	readonly hours: readonly Bucket[];
	/** The last 7 days in 24-hour blocks ending with the current hour, oldest first. */
	readonly days: readonly Bucket[];
	/** The last 7 days in hours (168 buckets, oldest first): the heat map's grid. */
	readonly week: readonly Bucket[];
	/** Per `provider/account`, per window id: share left over the last 7 days, one point per hour at most. */
	readonly quota: Record<string, Record<string, readonly QuotaPoint[]>>;
}

const HOUR = 3_600_000;

function parseLines(text: string): unknown[] {
	return text.split("\n").flatMap((line) => {
		if (line.trim() === "") return [];
		try {
			return [JSON.parse(line) as unknown];
		} catch {
			return []; // a torn last line while another process appends
		}
	});
}

const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
const str = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);
const get = (value: unknown, key: string): unknown => (typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined);

interface Turn {
	readonly at: number;
	readonly key: string;
	readonly provider: string;
	readonly model: string;
	readonly tokens: number;
	readonly cacheRead: number;
	readonly cost: number;
	/** Whether the cost is a declared rate rather than the card pi recorded. */
	readonly declared?: boolean;
	readonly split?: { input: number; output: number; cacheWrite: number; cacheRead: number };
}

/** Session turns and gateway requests as one list of spends. */
export function turnsOf(activity: string, gateway: string, rates: Record<string, ModelPrice> = {}): Turn[] {
	const turns: Turn[] = [];
	for (const line of parseLines(activity)) {
		const provider = str(get(line, "provider"));
		if (provider === undefined) continue;
		const account = str(get(line, "account"));
		const split = {
			input: num(get(line, "input")),
			output: num(get(line, "output")),
			cacheWrite: num(get(line, "cacheWrite")),
			cacheRead: num(get(line, "cacheRead")),
		};
		const model = str(get(line, "model")) ?? "unknown";
		// A declared rate re-prices the turn; the recorded card cost stays as the fallback.
		const declared = declaredCost(rates[model], split);
		turns.push({
			at: num(get(line, "at")),
			key: account === undefined ? provider : `${provider}/${account}`,
			provider,
			model,
			tokens: split.input + split.output + split.cacheWrite,
			cacheRead: split.cacheRead,
			cost: declared ?? num(get(line, "cost")),
			...(declared === undefined ? {} : { declared: true, split }),
		});
	}
	for (const line of parseLines(gateway)) {
		const target = str(get(line, "target"));
		if (target === undefined || num(get(line, "status")) >= 400) continue;
		// The gateway writes `provider/account/model[:api]`, with an empty account when none was pinned.
		const [provider = "", account = "", ...rest] = target.split("/");
		if (provider === "") continue;
		const model = rest.join("/").replace(/:(anthropic-messages|openai-completions|openai-responses)$/, "") || "unknown";
		// An estimated row holds the quota reservation (request size + the model's output ceiling), not
		// spend: it counts as a turn, never as tokens.
		const estimated = get(line, "estimated") === true;
		// `input` includes cache reads; lines from 1.8.0 on say how many, older ones cannot be split.
		const cacheRead = num(get(line, "cacheRead"));
		turns.push({
			at: num(get(line, "at")),
			key: account === "" ? provider : `${provider}/${account}`,
			provider,
			model,
			tokens: estimated ? 0 : Math.max(0, num(get(line, "input")) - cacheRead) + num(get(line, "output")),
			cacheRead: estimated ? 0 : cacheRead,
			cost: 0,
		});
	}
	return turns;
}

function buckets(turns: readonly Turn[], end: number, count: number, size: number): Bucket[] {
	const first = end - count * size;
	const out: Bucket[] = Array.from({ length: count }, (_, index) => ({ start: first + index * size, accounts: {}, models: {}, providers: {} }));
	const add = (into: Record<string, Spend>, key: string, turn: Turn): void => {
		const spend = (into[key] ??= { tokens: 0, cacheRead: 0, cost: 0, turns: 0 });
		spend.tokens += turn.tokens;
		spend.cacheRead += turn.cacheRead;
		spend.cost += turn.cost;
		spend.turns += 1;
	};
	for (const turn of turns) {
		if (turn.at < first || turn.at >= end) continue;
		const bucket = out[Math.floor((turn.at - first) / size)]!;
		add(bucket.accounts, turn.key, turn);
		add(bucket.models, turn.model, turn);
		add(bucket.providers, turn.provider, turn);
	}
	return out;
}

/** Remaining share per window over the last week, the last sample of each hour. */
export function quotaOf(text: string, now: number): History["quota"] {
	const since = now - 7 * 24 * HOUR;
	const byHour = new Map<string, Map<number, QuotaPoint>>();
	for (const line of parseLines(text)) {
		const at = num(get(line, "at"));
		const provider = str(get(line, "provider"));
		const account = str(get(line, "account"));
		const windows: unknown = get(line, "windows");
		if (at < since || provider === undefined || account === undefined || !Array.isArray(windows)) continue;
		for (const window of windows as unknown[]) {
			const raw = str(get(window, "id"));
			const used = get(window, "used");
			if (raw === undefined || typeof used !== "number") continue;
			// The same short name the bars use, so a line and its bar read as one window.
			const seconds = get(window, "seconds");
			const id = windowLabel(raw, typeof seconds === "number" ? seconds : undefined);
			const series = `${provider}/${account}\u0000${id}`;
			const points = byHour.get(series) ?? new Map<number, QuotaPoint>();
			points.set(Math.floor(at / HOUR), { at, left: Math.max(0, Math.min(100, Math.round(100 - used))) });
			byHour.set(series, points);
		}
	}
	const quota: Record<string, Record<string, QuotaPoint[]>> = {};
	for (const [series, points] of byHour) {
		const [key, id] = series.split("\u0000") as [string, string];
		(quota[key] ??= {})[id] = [...points.values()].sort((a, b) => a.at - b.at);
	}
	return quota;
}

export function historyOf(texts: { activity: string; gateway: string; quota: string }, now: number): History {
	const rates = pricesFromModels();
	const turns = turnsOf(texts.activity, texts.gateway, rates);
	// Buckets end at the next hour boundary, so the current hour is the last bar and fills as it goes.
	const end = (Math.floor(now / HOUR) + 1) * HOUR;
	return { now, hours: buckets(turns, end, 24, HOUR), days: buckets(turns, end, 7, 24 * HOUR), week: buckets(turns, end, 7 * 24, HOUR), quota: quotaOf(texts.quota, now) };
}
