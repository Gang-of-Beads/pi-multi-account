/**
 * Vendor limits newer than the installed pi-ai data, by model id.
 *
 * The catalogue usually carries them, but the built-in OpenAI list still has the
 * old 272k window for an Astra model the vendor documents at 1,050,000 context
 * and 128,000 output. Applied after both base and discovered models so no path
 * can serve the stale figure.
 */
import type { Model } from "@earendil-works/pi-ai";

const LIMITS = new Map<string, { contextWindow: number; maxTokens: number }>([
	// https://developers.openai.com/api/docs/models/gpt-6.3-astra
	["gpt-6.3-astra", { contextWindow: 1_050_000, maxTokens: 128_000 }],
]);

/** Limits models.dev already knows for a model, so a vendor-new model needs no PMA release. */
export function limitsFromMetadata(info: unknown): Partial<Pick<Model<never>, "contextWindow" | "maxTokens">> {
	const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
	if (!record(info)) return {};
	const limit = record(info["limit"]) ? info["limit"] : {};
	const positive = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined);
	const contextWindow = positive(limit["context"]) ?? positive(limit["input"]);
	const maxTokens = positive(limit["output"]);
	return { ...(contextWindow === undefined ? {} : { contextWindow }), ...(maxTokens === undefined ? {} : { maxTokens }) };
}

/** The documented map first, then whatever metadata knows; a model absent from both is untouched. */
export function withModelLimits<T extends Pick<Model<never>, "id" | "contextWindow" | "maxTokens">>(model: T, metadata?: unknown): T {
	const limit = { ...limitsFromMetadata(metadata), ...LIMITS.get(model.id) };
	if (Object.keys(limit).length === 0) return model;
	if (limit.contextWindow === model.contextWindow && limit.maxTokens === model.maxTokens) return model;
	return { ...model, ...limit };
}
