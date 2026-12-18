import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { record } from "./core/storage.ts";

const STATUS = "pma-codex-persistent";
const DAY_MS = 24 * 60 * 60 * 1000;
/** Codex's own catalog renews an Astra budget every 12 h (models.json `refresh_interval_seconds`). */
const RENEW_MS = 12 * 60 * 60 * 1000;

interface Mode {
	started?: number;
	deadline?: number;
	timer?: ReturnType<typeof setTimeout>;
}

function supportsPersistent(model: ExtensionContext["model"]): boolean {
	return model?.api === "openai-codex-responses" && Reflect.get(model.thinkingLevelMap ?? {}, "persistent") === "persistent";
}

/** Codex subscription protocol, not the public Responses API's hosted clock. Only edit the wire copy. */
function persistentPayload(payload: Record<string, unknown>, input: unknown[], deadline: number, now: number) {
	// Codex resolves its local Persistent choice to "disabled" (codex-rs/protocol/src/openai_models/reasoning_effort.rs).
	const reasoning = { ...(record(payload.reasoning) ? payload.reasoning : {}), effort: "disabled" };
	const guidance = `<persistent_mode>Keep working toward the user's requested outcome. Verify results, correct failures and iterate while useful. Stop when done, blocked, or out of time. Respect the user's scope, approvals and stop requests.</persistent_mode>\nThe task deadline is ${new Date(deadline).toISOString()}.\n<current_time_reminder>It is ${new Date(now).toISOString()}.</current_time_reminder>`;
	const items = [...input, { role: "developer", content: [{ type: "input_text", text: guidance }] }];
	// A replayed mid-conversation effort outranks the request's baseline. Codex keeps the last update
	// (core/src/client.rs dedup_by swaps a later one in), so this tail item wins over the transcript's.
	if (input.some((item) => record(item) && item.type === "configuration_update" && record(item.reasoning) && "effort" in item.reasoning)) {
		items.push({ type: "configuration_update", reasoning: { effort: reasoning.effort } });
	}
	const tools = Array.isArray(payload.tools) ? payload.tools : [];
	// The hosted clock is what the model checks between steps; the reminder above only dates the request.
	if (!tools.some((tool) => record(tool) && tool.type === "clock")) tools.push({ type: "clock" });
	return { ...payload, reasoning, input: items, tools };
}

export function registerCodexPersistent(pi: ExtensionAPI): void {
	// In-memory only: a fork, reload or resumed session must explicitly opt in again.
	const enabled = new Map<string, Mode>();
	function stopTimer(mode: Mode): void {
		if (mode.timer !== undefined) clearTimeout(mode.timer);
		mode.timer = undefined;
	}
	function disable(ctx: ExtensionContext, reason?: string): void {
		const mode = enabled.get(ctx.sessionManager.getSessionId());
		if (!mode) return;
		stopTimer(mode);
		enabled.delete(ctx.sessionManager.getSessionId());
		ctx.ui.setStatus(STATUS, undefined);
		if (reason) ctx.ui.notify(`Codex Persistent mode: off. ${reason}`, "warning");
	}
	/** A turn can outlive the deadline on its own; the timer stops it instead of waiting for the next request. */
	function arm(ctx: ExtensionContext, mode: Mode, until: number): void {
		stopTimer(mode);
		mode.timer = setTimeout(() => {
			mode.timer = undefined;
			disable(ctx, "The task deadline expired. Start a new task to continue.");
			ctx.abort();
		}, Math.max(0, until - Date.now()));
		mode.timer.unref?.();
	}
	pi.registerCommand("codex-persistent", {
		description: "Codex Persistent mode for this session: /codex-persistent [on|off|status]",
		handler: async (args, ctx) => {
			const id = ctx.sessionManager.getSessionId();
			const action = (args ?? "").trim().toLowerCase() || "toggle";
			if (!["toggle", "on", "off", "status"].includes(action)) {
				ctx.ui.notify("Use /codex-persistent [on|off|status].", "warning");
				return;
			}
			if (action === "off" || (action === "toggle" && enabled.has(id))) disable(ctx);
			else if (action !== "status") {
				if (!supportsPersistent(ctx.model)) {
					disable(ctx);
					ctx.ui.notify("This model does not advertise Codex Persistent mode. Refresh with /pma-models or select a supported Codex model.", "warning");
					return;
				}
				if (!enabled.has(id)) enabled.set(id, {});
				ctx.ui.setStatus(STATUS, "∞ Codex Persistent");
			}
			const mode = enabled.get(id);
			const window = mode?.deadline ? `Deadline: ${new Date(mode.deadline).toISOString()}.` : "Starts with the next prompt (24 h when it starts).";
			ctx.ui.notify(mode ? `Codex Persistent mode: on for this session. ${window} Overrides fixed thinking; may use substantially more tokens.` : "Codex Persistent mode: off.", "info");
		},
	});
	pi.on("session_start", (_event, ctx) => disable(ctx));
	pi.on("session_shutdown", (_event, ctx) => disable(ctx));
	pi.on("model_select", (event, ctx) => {
		if (!supportsPersistent(event.model)) disable(ctx, "The selected model does not support it.");
	});
	pi.on("before_agent_start", (event, ctx) => {
		const mode = enabled.get(ctx.sessionManager.getSessionId());
		if (!mode || event.messageType === "custom" || mode.deadline !== undefined) return;
		mode.started = Date.now();
		mode.deadline = mode.started + DAY_MS;
		arm(ctx, mode, mode.deadline);
	});
	pi.on("message_end", ({ message }, ctx) => {
		if (message.role !== "assistant") return;
		const error = message.errorMessage ?? "";
		if (message.stopReason === "error" && /unsupported[\s\S]*(?:disabled|persistent)|(?:disabled|persistent)[\s\S]*not supported/i.test(error)) {
			disable(ctx, "The backend rejected Persistent mode. Check the account and model before retrying.");
		}
	});
	pi.on("agent_settled", (_event, ctx) => {
		const mode = enabled.get(ctx.sessionManager.getSessionId());
		if (!mode) return;
		stopTimer(mode);
		mode.deadline = undefined;
		mode.started = undefined;
	});
	pi.on("before_provider_request", ({ payload }, ctx) => {
		const mode = enabled.get(ctx.sessionManager.getSessionId());
		if (mode?.deadline === undefined || mode.started === undefined) return;
		if (!supportsPersistent(ctx.model)) return disable(ctx, "The current model no longer advertises it.");
		if (!record(payload) || payload.model !== ctx.model?.id || !Array.isArray(payload.input)) return;
		const now = Date.now();
		if (now >= mode.deadline) {
			disable(ctx, "The task deadline expired. Start a new task to continue.");
			ctx.abort();
			return;
		}
		// Renew far into a long task, as the catalog says; a brief resume does not push the deadline out.
		if (now - mode.started >= RENEW_MS) {
			mode.started = now;
			mode.deadline = now + DAY_MS;
			arm(ctx, mode, mode.deadline);
		}
		return persistentPayload(payload, payload.input, mode.deadline, now);
	});
}
