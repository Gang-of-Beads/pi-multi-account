import { createHash } from "node:crypto";
import type { AssistantMessage, Context } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { chatgptAccountId, tokenClaims } from "./core/catalog.ts";
import { record } from "./core/storage.ts";

const STATUS = "pma-codex-persistent";
const DAY_MS = 24 * 60 * 60 * 1000;
/** Codex's own catalog renews an Astra budget every 12 h (models.json `refresh_interval_seconds`). */
const RENEW_MS = 12 * 60 * 60 * 1000;

const CLOCK = "pma_current_time";
const RETRY = "Retry with /codex-persistent on; /codex-persistent off cancels a check.";
const clock = {
	name: CLOCK,
	label: "Current time",
	description: "Return the current UTC time to check the Persistent task deadline.",
	parameters: { type: "object", properties: {}, additionalProperties: false },
	defaultActive: false,
	annotations: { readOnlyHint: true, openWorldHint: false },
	async execute(_id, _params, signal) {
		signal?.throwIfAborted();
		const current_time = new Date().toISOString();
		return { content: [{ type: "text", text: current_time }], details: { current_time } };
	},
} satisfies ToolDefinition;

interface Mode {
	model: string;
	connection: string;
	started?: number;
	deadline?: number;
	timer?: ReturnType<typeof setTimeout>;
}

function canValidate(model: ExtensionContext["model"]): boolean {
	return model?.api === "openai-codex-responses" || model?.api === "openai-responses";
}

/** Without the client's own version, which moves on in the middle of a task when the vendor ships a new one. */
const ownHeaders = (headers: object | undefined) => Object.entries(headers ?? {}).filter(([name]) => !/^(?:version|user-agent)$/i.test(name)).sort();

function modelKey(model: ExtensionContext["model"]): string {
	return JSON.stringify([model?.provider, model?.api, model?.baseUrl, model?.id, ownHeaders(model?.headers)]);
}

/**
 * Whose login a token is. The token itself is replaced every hour on an OpenAI account, a key only by its owner. An
 * OpenAI account's token names no workspace, but each sign-in there is a client of its own.
 */
function holder(token: unknown): unknown {
	const claims = typeof token === "string" ? tokenClaims(token) : undefined;
	return typeof claims?.sub === "string" ? [claims.iss, claims.sub, claims.client_id, chatgptAccountId(token as string)] : token;
}

/** Keep only a digest; another login must be checked again, never logged or persisted here. */
async function connectionKey(ctx: ExtensionContext): Promise<string> {
	const auth = await ctx.modelRegistry.getApiKeyAndHeaders(ctx.model!);
	if (!auth.ok) throw new Error("Connection auth unavailable");
	return createHash("sha256").update(JSON.stringify([
		modelKey(ctx.model), holder(auth.apiKey), auth.baseUrl,
		ownHeaders(auth.headers).map(([name, value]) => [name, holder(value)]), Object.entries(auth.env ?? {}).sort(),
	])).digest("hex");
}

/** Only edit the wire copy; the registered local function goes through Pi's normal tool loop. */
function persistentPayload(payload: Record<string, unknown>, input: unknown[], deadline: number, now: number) {
	// Codex resolves its local Persistent choice to "disabled" (codex-rs/protocol/src/openai_models/reasoning_effort.rs).
	const reasoning = { ...(record(payload.reasoning) ? payload.reasoning : {}), effort: "disabled" };
	const guidance = `<persistent_mode>Keep working toward the user's requested outcome. Verify results, correct failures and iterate while useful. Stop when done, blocked, or out of time. Respect the user's scope, approvals and stop requests. Use ${CLOCK} to check the current time when needed.</persistent_mode>\nThe task deadline is ${new Date(deadline).toISOString()}.\n<current_time_reminder>It is ${new Date(now).toISOString()}.</current_time_reminder>`;
	const items = [...input, { role: "developer", content: [{ type: "input_text", text: guidance }] }];
	// A replayed mid-conversation effort outranks the request's baseline. Codex keeps the last update
	// (core/src/client.rs dedup_by swaps a later one in), so this tail item wins over the transcript's.
	if (input.some((item) => record(item) && item.type === "configuration_update" && record(item.reasoning) && "effort" in item.reasoning)) {
		items.push({ type: "configuration_update", reasoning: { effort: reasoning.effort } });
	}
	return { ...payload, reasoning, input: items };
}

/** A limit or a model the account does not have says nothing about Persistent, so it is named; the provider's own text is never shown. */
function failure(reply: AssistantMessage | undefined, otherwise: string): string {
	const error = reply?.errorMessage ?? "";
	if (/model_not_found|model is not supported/i.test(error)) return "This account cannot use the selected model; choose another with /model.";
	if (/unsupported value.{0,3}disabled/i.test(error)) return "The selected model does not support Persistent; choose another with /model.";
	if (/usage.?limit/i.test(error)) return "This account has reached its usage limit; wait for it to reset before checking again.";
	// A burst throttle or an empty credit balance is not a spent allowance, and waiting for a reset may not cure it.
	if (/rate.?limit|quota/i.test(error)) return "The provider refused the check over a rate, quota or credit limit; this does not show whether Persistent is supported.";
	return otherwise;
}

/** Two isolated requests, using the same payload shaping and executor as a real task. No user transcript. */
async function validate(ctx: ExtensionContext, signal: AbortSignal): Promise<string | undefined> {
	const model = ctx.model!;
	const transcript: Context = {
		tools: [{ name: clock.name, description: clock.description, parameters: clock.parameters }],
		messages: [{ role: "user", content: `Call ${CLOCK} once with no arguments. After its result, reply with exactly PERSISTENT_OK followed by a space and the returned UTC timestamp. Do not do any other work.`, timestamp: Date.now() }],
	};
	const deadline = Date.now() + 60_000;
	const complete = (first: boolean) => ctx.modelRegistry.complete(model, transcript, {
		signal, maxTokens: 128, maxRetries: 0, timeoutMs: 30_000, transport: "sse", cacheRetention: "none",
		onPayload(payload: unknown) {
			if (!record(payload) || !Array.isArray(payload.input)) throw new Error("Unexpected Responses payload");
			return { ...persistentPayload(payload, payload.input, deadline, Date.now()), tool_choice: first ? { type: "function", name: CLOCK } : "none" };
		},
	}).catch(() => undefined);
	const first = await complete(true);
	if (signal.aborted) return "The check was cancelled or timed out.";
	const calls = first?.content.filter((part) => part.type === "toolCall");
	if (first?.stopReason !== "toolUse" || calls?.length !== 1 || calls[0].name !== CLOCK || !calls[0].id || !record(calls[0].arguments) || Object.keys(calls[0].arguments).length) {
		return failure(first, "The connection did not complete the required clock call with Persistent enabled.");
	}
	const result = await clock.execute(calls[0].id, {}, signal);
	transcript.messages.push(first, {
		role: "toolResult", toolCallId: calls[0].id, toolName: CLOCK,
		content: result.content, isError: false, timestamp: Date.now(),
	});
	const second = await complete(false);
	if (signal.aborted) return "The check was cancelled or timed out.";
	const text = second?.content.filter((part) => part.type === "text").map((part) => part.text).join("").trim();
	if (second?.stopReason !== "stop" || second.content.some((part) => part.type === "toolCall") || text !== `PERSISTENT_OK ${result.content[0].type === "text" ? result.content[0].text : ""}`) {
		return failure(second, "The connection did not complete the reply after the local clock result.");
	}
}

export function registerCodexPersistent(pi: ExtensionAPI): void {
	pi.registerTool(clock);
	// In-memory only: a fork, reload or resumed session must explicitly opt in again.
	const enabled = new Map<string, Mode>();
	const checking = new Map<string, { controller: AbortController; model: string }>();
	const failures = new Map<string, string>();
	function setClock(active: boolean): void {
		const tools = pi.getActiveTools();
		if (tools.includes(CLOCK) !== active) pi.setActiveTools(active ? [...tools, CLOCK] : tools.filter((name) => name !== CLOCK));
	}
	function stopTimer(mode: Mode): void {
		if (mode.timer !== undefined) clearTimeout(mode.timer);
		mode.timer = undefined;
	}
	function disable(ctx: ExtensionContext, reason?: string): void {
		const id = ctx.sessionManager.getSessionId();
		const pending = checking.get(id);
		checking.delete(id);
		pending?.controller.abort();
		const mode = enabled.get(id);
		if (mode) stopTimer(mode);
		enabled.delete(id);
		setClock(false);
		if (reason) failures.set(id, reason);
		else failures.delete(id);
		ctx.ui.setStatus(STATUS, reason ? "Persistent off · retry /codex-persistent on" : undefined);
		if (reason) ctx.ui.notify(`Persistent mode: off. ${reason} ${RETRY}`, "warning");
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
		description: "Validate and enable Persistent for this connection: /codex-persistent [on|off|status]",
		handler: async (args, ctx) => {
			const id = ctx.sessionManager.getSessionId();
			const action = (args ?? "").trim().toLowerCase() || "toggle";
			if (!["toggle", "on", "off", "status"].includes(action)) {
				ctx.ui.notify("Use /codex-persistent [on|off|status].", "warning");
				return;
			}
			if (action === "off" || (action === "toggle" && (enabled.has(id) || checking.has(id)))) disable(ctx);
			else if (action !== "status" && !enabled.has(id) && !checking.has(id)) {
				if (!ctx.isIdle()) {
					ctx.ui.notify("Wait for this turn to finish or use Stop, then run /codex-persistent on.", "warning");
					return;
				}
				if (!canValidate(ctx.model)) {
					disable(ctx, "Select an OpenAI Responses or Codex Responses connection to validate it.");
					return;
				}
				const pending = { controller: new AbortController(), model: modelKey(ctx.model) };
				checking.set(id, pending);
				failures.delete(id);
				ctx.ui.setStatus(STATUS, "Persistent off · checking clock and continuation");
				ctx.ui.notify("Persistent remains off while checking this connection (two short requests, up to 60 seconds). /codex-persistent off cancels.", "info");
				const timeout = setTimeout(() => pending.controller.abort(), 60_000);
				let failure: string | undefined;
				let connection = "";
				let cancel!: () => void;
				const cancelled = new Promise<never>((_resolve, reject) => {
					cancel = () => reject(new Error("Validation cancelled"));
					pending.controller.signal.addEventListener("abort", cancel, { once: true });
				});
				try {
					failure = await Promise.race([(async () => {
						connection = await connectionKey(ctx);
						pending.controller.signal.throwIfAborted();
						const result = await validate(ctx, pending.controller.signal);
						if (result) return result;
						return connection === await connectionKey(ctx) ? undefined : "The connection changed during validation.";
					})(), cancelled]);
				} catch {
					failure = "The clock check failed or was cancelled.";
				} finally {
					clearTimeout(timeout);
					pending.controller.signal.removeEventListener("abort", cancel);
				}
				if (checking.get(id) !== pending) return;
				checking.delete(id);
				if (failure || pending.controller.signal.aborted || modelKey(ctx.model) !== pending.model || !ctx.isIdle()) {
					disable(ctx, failure ?? "The session changed during validation; check again while idle.");
					return;
				}
				setClock(true);
				if (!pi.getActiveTools().includes(CLOCK)) {
					disable(ctx, "Pi could not activate the local clock tool.");
					return;
				}
				enabled.set(id, { model: pending.model, connection });
				ctx.ui.setStatus(STATUS, "∞ Persistent · connection checked");
			}
			const mode = enabled.get(id);
			const window = mode?.deadline ? `Deadline: ${new Date(mode.deadline).toISOString()}.` : "Starts with the next prompt (24 h when it starts).";
			ctx.ui.notify(checking.has(id) ? "Persistent mode: off, validation in progress. /codex-persistent off cancels." : mode ? `Persistent mode: on for this session. ${window} Overrides fixed thinking; may use substantially more tokens.` : `Persistent mode: off. ${failures.get(id) ?? ""} ${RETRY}`, "info");
		},
	});
	pi.on("session_start", (_event, ctx) => disable(ctx));
	pi.on("session_shutdown", (_event, ctx) => disable(ctx));
	pi.on("model_select", (_event, ctx) => {
		const id = ctx.sessionManager.getSessionId();
		if (enabled.has(id) || checking.has(id)) disable(ctx, "The model or connection changed; validate the new selection.");
		else if (failures.has(id)) disable(ctx); // what failed was the other model
	});
	pi.on("before_agent_start", (event, ctx) => {
		if (checking.has(ctx.sessionManager.getSessionId())) disable(ctx, "A turn started during validation; check again when idle.");
		const mode = enabled.get(ctx.sessionManager.getSessionId());
		if (!mode || event.messageType === "custom" || mode.deadline !== undefined) return;
		mode.started = Date.now();
		mode.deadline = mode.started + DAY_MS;
		arm(ctx, mode, mode.deadline);
	});
	pi.on("message_end", ({ message }, ctx) => {
		if (message.role !== "assistant") return;
		const error = message.errorMessage ?? "";
		if (enabled.has(ctx.sessionManager.getSessionId()) && message.stopReason === "error" && /unsupported[\s\S]*(?:disabled|persistent|pma_current_time)|(?:disabled|persistent|pma_current_time)[\s\S]*not supported/i.test(error)) {
			disable(ctx, "The backend rejected Persistent mode. No task was replayed.");
		}
	});
	pi.on("agent_settled", (_event, ctx) => {
		const mode = enabled.get(ctx.sessionManager.getSessionId());
		if (!mode) return;
		stopTimer(mode);
		mode.deadline = undefined;
		mode.started = undefined;
	});
	pi.on("before_provider_request", async ({ payload }, ctx) => {
		const mode = enabled.get(ctx.sessionManager.getSessionId());
		if (mode?.deadline === undefined || mode.started === undefined) return;
		if (modelKey(ctx.model) !== mode.model) return disable(ctx, "The current connection has not been validated.");
		if (!pi.getActiveTools().includes(CLOCK)) return disable(ctx, "The local clock is no longer active.");
		if (!record(payload) || payload.model !== ctx.model?.id || !Array.isArray(payload.input)) return;
		const connection = await connectionKey(ctx).catch(() => undefined);
		// During the lookup the task can settle, or the mode be turned off or replaced; the result is then stale.
		if (enabled.get(ctx.sessionManager.getSessionId()) !== mode || mode.deadline === undefined) return;
		if (connection !== mode.connection) return disable(ctx, connection ? "The connection credentials changed; validate again." : "The connection could not be checked; validate again.");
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
