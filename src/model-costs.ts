/**
 * Declared prices, read from pi's own `models.json`.
 *
 * Pi is where a model is described in this stack (docs/models-configuration.md: `cost` per model and
 * per `modelOverrides` entry, USD per million tokens). Keeping a second price file and a page editor
 * for it was a competing source of truth, so the page only reads: `providers.<p>.models[].cost` and
 * `providers.<p>.modelOverrides.<id>.cost` are folded here by model id, overrides winning.
 *
 * `cost` is optional in the schema and absent on most models, so a model without one keeps whatever
 * cost pi recorded on the turn (the catalogue's price). A declared price re-prices history; it is an
 * estimate, never a bill.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface ModelPrice {
	/** USD per million input tokens. */
	readonly input: number;
	/** USD per million output tokens. */
	readonly output: number;
	readonly cacheRead?: number;
	readonly cacheWrite?: number;
}

/** Pi's agent directory, without importing `pi-coding-agent` (the browser bundle pulls this module). */
export const agentDirFrom = (env: Record<string, string | undefined> = process.env): string => env["PI_CODING_AGENT_DIR"] ?? join(homedir(), ".pi", "agent");

export const modelsConfigPath = (dir = agentDirFrom()): string => join(dir, "models.json");

const priceOf = (value: unknown): ModelPrice | undefined => {
	if (typeof value !== "object" || value === null) return undefined;
	const number = (key: string): number | undefined => {
		const held: unknown = Reflect.get(value, key);
		return typeof held === "number" && Number.isFinite(held) && held >= 0 ? held : undefined;
	};
	const input = number("input");
	const output = number("output");
	if (input === undefined || output === undefined) return undefined;
	const cacheRead = number("cacheRead");
	const cacheWrite = number("cacheWrite");
	return { input, output, ...(cacheRead === undefined ? {} : { cacheRead }), ...(cacheWrite === undefined ? {} : { cacheWrite }) };
};

/** Every declared price by model id. A missing or broken file is no prices, never a failure. */
export function pricesFromModels(dir = agentDirFrom()): Record<string, ModelPrice> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(modelsConfigPath(dir), "utf8"));
	} catch {
		return {};
	}
	if (typeof parsed !== "object" || parsed === null) return {};
	const out: Record<string, ModelPrice> = {};
	const providers: unknown = Reflect.get(parsed, "providers");
	if (typeof providers !== "object" || providers === null) return out;
	for (const provider of Object.values(providers)) {
		if (typeof provider !== "object" || provider === null) continue;
		const models: unknown = Reflect.get(provider, "models");
		for (const model of Array.isArray(models) ? models : []) {
			if (typeof model !== "object" || model === null) continue;
			const id: unknown = Reflect.get(model, "id");
			const price = priceOf(Reflect.get(model, "cost"));
			if (typeof id === "string" && price !== undefined) out[id] = price;
		}
		// An override merges field by field in pi's own reader, so it wins over the model entry here too.
		const overrides: unknown = Reflect.get(provider, "modelOverrides");
		if (typeof overrides !== "object" || overrides === null) continue;
		for (const [id, entry] of Object.entries(overrides)) {
			if (typeof entry !== "object" || entry === null) continue;
			const base = out[id];
			const price = priceOf({ ...(base ?? {}), ...(Reflect.get(entry, "cost") as object) });
			if (price !== undefined) out[id] = price;
		}
	}
	return out;
}

/** What a turn costs at a declared price, or undefined when the model has none. */
export function declaredCost(price: ModelPrice | undefined, tokens: { input: number; output: number; cacheWrite: number; cacheRead: number }): number | undefined {
	if (price === undefined) return undefined;
	const perMillion = (count: number, usd: number | undefined): number => (usd === undefined ? 0 : (count / 1_000_000) * usd);
	return perMillion(tokens.input, price.input)
		+ perMillion(tokens.cacheWrite, price.cacheWrite ?? price.input)
		+ perMillion(tokens.output, price.output)
		+ perMillion(tokens.cacheRead, price.cacheRead ?? price.input);
}
