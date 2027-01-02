import { windowLabel } from "./accountsList.js";
import { accountOf, accountProviderId, type StoredProviders } from "../src/core/account-ids.ts";
import type { Renames } from "../src/core/renames.ts";
import { declaredCost, type ModelPrice } from "../src/model-costs.ts";

/**
 * The Accounts page's history, built on the server from three append-only logs in the agent dir:
 *  - `pi-multi-account-activity.jsonl`: one line per answered turn in a pi session, with its account;
 *  - `pi-multi-account-usage.jsonl`: one line per gateway request (`target` is provider/account/model);
 *  - `pi-multi-account-quota.jsonl`: every allowance read, its windows' spent share.
 * Pure over the entries it is given, so the bucketing is testable without files.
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
/** How far back anything here looks. */
export const HISTORY_MS = 7 * 24 * HOUR;

const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
const str = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);
const get = (value: unknown, key: string): unknown => (typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined);

/** One answered turn or gateway request, as its line says it. */
export interface Turn {
	readonly at: number;
	readonly provider: string;
	readonly account?: string;
	readonly model: string;
	readonly input: number;
	readonly output: number;
	readonly cacheWrite: number;
	readonly cacheRead: number;
	readonly cost: number;
}

export function activityTurn(line: unknown): Turn | undefined {
	const provider = str(get(line, "provider"));
	if (provider === undefined) return undefined;
	const account = str(get(line, "account"));
	return {
		at: num(get(line, "at")),
		provider,
		...(account === undefined ? {} : { account }),
		model: str(get(line, "model")) ?? "unknown",
		input: num(get(line, "input")),
		output: num(get(line, "output")),
		cacheWrite: num(get(line, "cacheWrite")),
		cacheRead: num(get(line, "cacheRead")),
		cost: num(get(line, "cost")),
	};
}

export function gatewayTurn(line: unknown): Turn | undefined {
	const target = str(get(line, "target"));
	if (target === undefined || num(get(line, "status")) >= 400) return undefined;
	// The gateway writes `provider/account/model[:api]`, with an empty account when none was pinned.
	const [provider = "", account = "", ...rest] = target.split("/");
	if (provider === "") return undefined;
	// An estimated row holds the quota reservation (request size + the model's output ceiling), not
	// spend: it counts as a turn, never as tokens.
	const spent = get(line, "estimated") === true ? 0 : 1;
	// `input` includes cache reads; lines from 1.8.0 on say how many, older ones cannot be split.
	const cacheRead = num(get(line, "cacheRead"));
	return {
		at: num(get(line, "at")),
		provider,
		...(account === "" ? {} : { account }),
		model: rest.join("/").replace(/:(anthropic-messages|openai-completions|openai-responses)$/, "") || "unknown",
		input: spent * Math.max(0, num(get(line, "input")) - cacheRead),
		output: spent * num(get(line, "output")),
		cacheWrite: 0,
		cacheRead: spent * cacheRead,
		cost: 0,
	};
}

/** What the charts need beside the logs: the accounts as they are now, and the prices. */
export interface Known {
	readonly stored?: StoredProviders;
	readonly renames?: Renames;
	readonly rates?: Readonly<Record<string, ModelPrice>>;
}

/**
 * `provider/account` as the page names it today, or the provider alone where the account is not known.
 *
 * Turns on OpenAI and the other vendors without a wrapper were written under the id pi uses, with no account.
 * An id that names an account settles it. The provider's own id does only while it has a single account: which
 * one was active back then is not recorded.
 */
export function keyOf({ provider, account }: Pick<Turn, "provider" | "account">, { stored = {}, renames = {} }: Known): string {
	if (account === undefined) {
		const served = accountOf(provider, stored);
		if (served?.account === undefined) return served?.provider ?? provider;
		const certain = provider === accountProviderId(served.provider, served.account) || Object.keys(stored[served.provider]?.accounts ?? {}).length === 1;
		return certain ? `${served.provider}/${served.account}` : served.provider;
	}
	const now = Object.hasOwn(stored[provider]?.accounts ?? {}, account) ? account : (renames[provider]?.[account] ?? account);
	return `${provider}/${now}`;
}

type Spent = Spend & { readonly at: number; readonly key: string; readonly model: string };

function buckets(turns: readonly Spent[], end: number, count: number, size: number): Bucket[] {
	const first = end - count * size;
	const out: Bucket[] = Array.from({ length: count }, (_, index) => ({ start: first + index * size, accounts: {}, models: {}, providers: {} }));
	const add = (into: Record<string, Spend>, key: string, turn: Spend): void => {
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
		add(bucket.providers, turn.key.split("/")[0]!, turn);
	}
	return out;
}

/** One allowance read: the share left of each window, under the name the bars use. */
export interface QuotaSample {
	readonly at: number;
	readonly provider: string;
	readonly account: string;
	readonly windows: readonly { readonly id: string; readonly left: number }[];
}

export function quotaSample(line: unknown): QuotaSample | undefined {
	const provider = str(get(line, "provider"));
	const account = str(get(line, "account"));
	const windows: unknown = get(line, "windows");
	if (provider === undefined || account === undefined || !Array.isArray(windows)) return undefined;
	return {
		at: num(get(line, "at")),
		provider,
		account,
		windows: (windows as unknown[]).flatMap((window) => {
			const id = str(get(window, "id"));
			const used = get(window, "used");
			const seconds = get(window, "seconds");
			if (id === undefined || typeof used !== "number") return [];
			return [{ id: windowLabel(id, typeof seconds === "number" ? seconds : undefined), left: Math.max(0, Math.min(100, Math.round(100 - used))) }];
		}),
	};
}

/** Remaining share per window over the last week, the last sample of each hour. */
export function quotaOf(samples: readonly QuotaSample[], now: number, known: Known = {}): History["quota"] {
	const byHour = new Map<string, Map<number, QuotaPoint>>();
	for (const sample of samples) {
		if (sample.at < now - HISTORY_MS) continue;
		for (const { id, left } of sample.windows) {
			const series = `${keyOf(sample, known)}\u0000${id}`;
			const points = byHour.get(series) ?? new Map<number, QuotaPoint>();
			points.set(Math.floor(sample.at / HOUR), { at: sample.at, left });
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

export function historyOf(logs: { readonly turns: readonly Turn[]; readonly samples: readonly QuotaSample[] }, now: number, known: Known = {}): History {
	const turns = logs.turns.map((turn): Spent => ({
		at: turn.at,
		key: keyOf(turn, known),
		model: turn.model,
		tokens: turn.input + turn.output + turn.cacheWrite,
		cacheRead: turn.cacheRead,
		// A declared price re-prices the turn; what pi recorded stays as the fallback.
		cost: declaredCost(known.rates?.[turn.model], turn) ?? turn.cost,
		turns: 1,
	}));
	// Buckets end at the next hour boundary, so the current hour is the last bar and fills as it goes.
	const end = (Math.floor(now / HOUR) + 1) * HOUR;
	return { now, hours: buckets(turns, end, 24, HOUR), days: buckets(turns, end, 7, 24 * HOUR), week: buckets(turns, end, 7 * 24, HOUR), quota: quotaOf(logs.samples, now, known) };
}
