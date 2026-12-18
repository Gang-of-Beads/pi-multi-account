/**
 * Codex Fast mode (the `priority` service tier) from the extension.
 *
 * Why the extension and not pi: pi-ai's openai-codex adapter reads
 * `options.serviceTier` and writes it to the body, but `buildBaseOptions`
 * rebuilds the options for `streamSimple` without that field, and `streamSimple`
 * is the path the runtime calls. Setting the tier on the payload instead
 * survives both, so this is a workaround with an upstream issue behind it
 * (earendil-works/pi#11040, PR #11042).
 *
 * The backend accepts `priority` only: it answers `400 Unsupported
 * service_tier: fast` for the REST spelling, and both names mean Fast mode.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

/** Default for requests without a session override. */
export const CODEX_FAST_ENV = "PI_MULTI_ACCOUNT_CODEX_FAST";

const FAST_TIER = "priority";
const CODEX_API = "openai-codex-responses";

// prepareRequest can be shared. Use the request's session ID, never the context that installed the hook.
const overrides = new Map<string, boolean>();

export function fastEnabled(sessionId?: string): boolean {
	const override = sessionId ? overrides.get(sessionId) : undefined;
	if (override !== undefined) return override;
	const value = process.env[CODEX_FAST_ENV]?.toLowerCase();
	return value === "1" || value === "on" || value === "true";
}

/** Only fall back to the alias when a host did not supply the API. */
export function isCodexTarget(model: { api?: string; provider?: string } | undefined): boolean {
	if (model?.api !== undefined) return model.api === CODEX_API;
	return model?.provider === "openai-codex" || model?.provider === "codex" || model?.provider?.startsWith("codex-") === true;
}

/**
 * Wrap the payload hook of an already-prepared request. Called for every
 * request, from the same runtime seam the shaping hook uses, so it covers the
 * aliases, pi's own codex login and compaction alike.
 */
export function applyCodexFast(options: unknown, model: { api?: string; provider?: string } | undefined): void {
	const record = (options ?? {}) as Record<string, unknown>;
	if (!isCodexTarget(model) || !fastEnabled(typeof record.sessionId === "string" ? record.sessionId : undefined)) return;
	const previous = record.onPayload as ((payload: unknown, model?: unknown) => unknown) | undefined;
	record.onPayload = async (payload: unknown, payloadModel?: unknown) => {
		const next = (await previous?.(payload, payloadModel)) ?? payload;
		if (next !== null && typeof next === "object") (next as Record<string, unknown>).service_tier = FAST_TIER;
		return next;
	};
	// pi drops this field before the adapter reads it (#11040). Setting it anyway
	// costs nothing, prices the turn correctly once upstream forwards it, and leaves
	// the intent on the options for the `diag.rt_prepare_ok` line to report.
	record.serviceTier = FAST_TIER;
}

function statusLine(ctx: ExtensionContext): string {
	const id = ctx.sessionManager.getSessionId();
	const state = fastEnabled(id) ? "on" : "off";
	const where = !overrides.has(id) && process.env[CODEX_FAST_ENV] !== undefined ? ` (from ${CODEX_FAST_ENV})` : "";
	const model = ctx.model;
	if (model === undefined) return `Codex Fast mode: ${state}${where}.`;
	return isCodexTarget(model)
		? `Codex Fast mode: ${state}${where} — this session's Codex requests run ${model.provider}/${model.id}.`
		: `Codex Fast mode: ${state}${where} — ${model.provider}/${model.id} is not a Codex model, so nothing changes until you switch.`;
}

export function registerCodexFast(pi: ExtensionAPI): void {
	const clear = (_event: unknown, ctx: ExtensionContext): void => { overrides.delete(ctx.sessionManager.getSessionId()); };
	pi.on("session_start", clear);
	pi.on("session_shutdown", clear);
	const command = {
		description: "Codex Fast mode for this session: /codex-fast [on|off|status]",
		handler: async (args: string | undefined, ctx: ExtensionContext) => {
			const action = (args ?? "").trim().toLowerCase() || "toggle";
			if (action === "status") {
				ctx.ui.notify(statusLine(ctx), "info");
				return;
			}
			if (action !== "on" && action !== "off" && action !== "toggle") {
				ctx.ui.notify(`/codex-fast takes on, off or status (or nothing, which toggles); got "${action}".`, "warning");
				return;
			}
			const id = ctx.sessionManager.getSessionId();
			overrides.set(id, action === "toggle" ? !fastEnabled(id) : action === "on");
			ctx.ui.notify(`${statusLine(ctx)}${fastEnabled(id) ? " Turns cost about 2.5x the subscription usage." : ""}`, "info");
		},
	};
	pi.registerCommand("codex-fast", command);
	pi.registerCommand("fast", { ...command, description: "Alias for /codex-fast [on|off|status]" });
}
