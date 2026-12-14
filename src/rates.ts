/**
 * Declared prices, per model, in USD per million tokens.
 *
 * pi records a cost with every turn from its own price card. That card can be wrong for an account
 * (a negotiated rate, a regional card, a model it does not know), so a declared rate replaces it: the
 * stored cost is a fallback, and the chart re-prices from the token counts instead. Re-pricing means
 * changing a rate corrects history, which is what a reader wants from an estimate - it is not a bill.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface Rate {
	/** USD per million input tokens. */
	readonly input: number;
	/** USD per million output tokens. */
	readonly output: number;
	/** USD per million cache-read tokens; omitted means the input rate. */
	readonly cacheRead?: number;
}

/**
 * Pi's agent directory, without importing `pi-coding-agent`.
 *
 * This module is pulled into the daemon's server bundle; importing pi's package there added megabytes
 * to a file PI WEB caps at 16 MiB. The env var and the default are pi's own rule.
 */
export const agentDirFrom = (env: Record<string, string | undefined> = process.env): string => env["PI_CODING_AGENT_DIR"] ?? join(homedir(), ".pi", "agent");

export const ratesPath = (dir = agentDirFrom()): string => join(dir, "pi-multi-account-rates.json");

export function readRates(dir = agentDirFrom()): Record<string, Rate> {
	try {
		const parsed: unknown = JSON.parse(readFileSync(ratesPath(dir), "utf8"));
		if (typeof parsed !== "object" || parsed === null) return {};
		const out: Record<string, Rate> = {};
		for (const [model, value] of Object.entries(parsed)) {
			const rate = rateOf(value);
			if (rate !== undefined) out[model] = rate;
		}
		return out;
	} catch {
		return {};
	}
}

/** One stored entry, or undefined when it is not three usable numbers. */
function rateOf(value: unknown): Rate | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const number = (key: string): number | undefined => {
		const held: unknown = Reflect.get(value, key);
		return typeof held === "number" && Number.isFinite(held) && held >= 0 ? held : undefined;
	};
	const input = number("input");
	const output = number("output");
	if (input === undefined || output === undefined) return undefined;
	const cacheRead = number("cacheRead");
	return { input, output, ...(cacheRead === undefined ? {} : { cacheRead }) };
}

export function writeRates(rates: Record<string, Rate>, dir = agentDirFrom()): void {
	writeFileSync(ratesPath(dir), `${JSON.stringify(rates, null, "\t")}\n`, "utf8");
}

/** What a turn costs at a declared rate, or undefined when the model has none. */
export function declaredCost(rate: Rate | undefined, tokens: { input: number; output: number; cacheWrite: number; cacheRead: number }): number | undefined {
	if (rate === undefined) return undefined;
	const perMillion = (count: number, usd: number): number => (count / 1_000_000) * usd;
	return perMillion(tokens.input + tokens.cacheWrite, rate.input)
		+ perMillion(tokens.output, rate.output)
		+ perMillion(tokens.cacheRead, rate.cacheRead ?? rate.input);
}
