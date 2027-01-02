import assert from "node:assert/strict";
import { mock } from "node:test";
import { registerCodexPersistent } from "../src/codex-persistent.ts";

const CLOCK = "pma_current_time";
const model = { id: "gpt-6.3-astra", provider: "openai-personal", api: "openai-responses", baseUrl: "https://api.openai.com/v1" };
const original = {
	model: model.id, service_tier: "priority", reasoning: { effort: "max", summary: "auto" },
	input: [{ role: "user", content: "task" }, { type: "configuration_update", reasoning: { effort: "high" } }],
	tools: [{ type: "function", name: "read", parameters: { type: "object" } }],
};
const savedOriginal = JSON.stringify(original);

function host() {
	const events = new Map<string, (...args: any[]) => any>();
	let command!: (arg: string, ctx: any) => Promise<void>;
	let clock: any;
	let active = ["read", "bash"];
	const notes: string[] = [];
	let status: string | undefined;
	let stopped = 0;
	const state = {
		model: { ...model }, credential: "synthetic-test-key", idle: true, sessionId: "a",
		calls: [] as { context: any; options: any }[],
		complete: async (_model: unknown, context: any, options: any): Promise<any> => {
			state.calls.push({ context: structuredClone(context), options });
			const payload = options.onPayload(structuredClone(original));
			assert.equal(payload.reasoning.effort, "disabled");
			assert.equal(payload.tools.some((tool: any) => tool.type === "clock"), false);
			assert.equal(options.maxRetries, 0);
			assert.equal(options.timeoutMs, 30_000);
			assert.equal(options.transport, "sse");
			assert.equal(context.tools[0].name, clock.name);
			assert.deepEqual(context.tools[0].parameters, clock.parameters);
			assert.equal(active.includes(CLOCK), false, "validation must not enable the session tool");
			const result = context.messages.at(-1);
			if (result.role === "toolResult") {
				assert.equal(payload.tool_choice, "none");
				assert.equal(result.toolCallId, "clock-call");
				assert.equal(result.isError, false);
				return { role: "assistant", stopReason: "stop", content: [{ type: "text", text: `PERSISTENT_OK ${result.content[0].text}` }] };
			}
			assert.deepEqual(payload.tool_choice, { type: "function", name: CLOCK });
			return { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "clock-call", name: CLOCK, arguments: {} }] };
		},
	};
	const ctx = {
		get model() { return state.model; },
		sessionManager: { getSessionId: () => state.sessionId },
		isIdle: () => state.idle,
		modelRegistry: {
			getApiKeyAndHeaders: async () => ({ ok: true, apiKey: state.credential }),
			complete: (...args: Parameters<typeof state.complete>) => state.complete(...args),
		},
		ui: { notify: (text: string) => notes.push(text), setStatus: (_key: string, value?: string) => { status = value; } },
		abort: () => { stopped++; },
	};
	registerCodexPersistent({
		on: (name: string, fn: any) => events.set(name, fn),
		registerCommand: (name: string, def: any) => { assert.equal(name, "codex-persistent"); command = def.handler; },
		registerTool: (tool: any) => { assert.equal(tool.name, CLOCK); assert.equal(tool.defaultActive, false); clock = tool; },
		getActiveTools: () => [...active],
		setActiveTools: (names: string[]) => { active = names; },
	} as never);
	const fire = (name: string, event: unknown = {}) => events.get(name)!(event, ctx);
	return {
		state, ctx, notes, clock, fire,
		command: (arg: string) => command(arg, ctx),
		request: async () => await fire("before_provider_request", { payload: original }) ?? original,
		start: () => fire("before_agent_start", { messageType: "user" }),
		get active() { return active; }, get status() { return status; }, get stopped() { return stopped; },
	};
}
function deadline(payload: any): number {
	const guidance = payload.input.find((item: any) => item.role === "developer").content[0].text;
	return Date.parse(guidance.match(/task deadline is (\S+)\./)[1]);
}
async function flush() { for (let i = 0; i < 12; i++) await Promise.resolve(); }

mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.UTC(2026, 11, 17) });
try {
	// AC-1: Existing OpenAI and Codex connections use evidence, not model-name or catalog assumptions.
	for (const api of ["openai-responses", "openai-codex-responses"]) {
		const h = host();
		h.state.model.api = api;
		await h.command("on");
		assert.equal(h.state.calls.length, 2);
		assert.equal(h.state.calls[0].context.messages.length, 1, "no project transcript in validation");
		assert.deepEqual(h.active, ["read", "bash", CLOCK]);
		assert.match(h.status!, /connection checked/);
		assert.equal(await h.request(), original, "a task budget starts only with a prompt");
		h.start();
		const payload = await h.request();
		assert.equal(payload.reasoning.effort, "disabled");
		assert.equal(payload.reasoning.summary, "auto");
		assert.equal(payload.service_tier, "priority");
		assert.deepEqual(payload.tools, original.tools, "the hook never injects hosted tools");
		assert.deepEqual(payload.input.at(-1), { type: "configuration_update", reasoning: { effort: "disabled" } });
		assert.equal(deadline(payload) - Date.now(), 24 * 60 * 60_000);
		assert.equal(JSON.stringify(original), savedOriginal, "wire shaping cannot mutate the stored transcript");
		const result = await h.clock.execute("task-clock", {});
		assert.equal(result.content[0].text, new Date().toISOString());
		assert.equal(result.details.current_time, result.content[0].text);
		await h.command("on");
		assert.equal(h.state.calls.length, 2, "enabling twice does not duplicate validation");
		await h.command("off");
		assert.deepEqual(h.active, ["read", "bash"]);
		assert.equal(await h.request(), original);
	}

	// AC-2: Both stages fail closed and retry without leaking provider messages or replaying a task.
	for (const stage of [1, 2]) {
		const h = host();
		const success = h.state.complete;
		let calls = 0;
		h.state.complete = async (...args) => {
			if (++calls === stage) throw new Error("private-token-NEVER-SHOW");
			return success(...args);
		};
		await h.command("on");
		assert.equal(calls, stage);
		assert.deepEqual(h.active, ["read", "bash"]);
		assert.match(h.status!, /off.*retry/);
		assert.doesNotMatch(h.notes.join("\n"), /private-token/);
		await h.command("status");
		assert.match(h.notes.at(-1)!, stage === 1 ? /required clock call/ : /after the local clock result/);
		h.state.complete = success;
		await h.command("on");
		assert.ok(h.active.includes(CLOCK));
		h.start();
		h.fire("message_end", { message: { role: "assistant", stopReason: "error", errorMessage: "Unsupported value: disabled" } });
		assert.equal(await h.request(), original);
		assert.match(h.notes.at(-1)!, /No task was replayed/);
	}
	for (const stage of [1, 2]) {
		const h = host();
		const success = h.state.complete;
		let calls = 0;
		h.state.complete = async (...args) => ++calls === stage
			? { stopReason: "error", content: [], errorMessage: "The ChatGPT user has reached their Subscription Sharing usage limit. private-token-NEVER-SHOW" }
			: success(...args);
		await h.command("on");
		assert.equal(calls, stage);
		assert.deepEqual(h.active, ["read", "bash"]);
		assert.match(h.status!, /off.*retry/);
		assert.doesNotMatch(h.status!, /private-token|Subscription Sharing/);
		await h.command("status");
		assert.match(h.notes.at(-1)!, /account has reached its usage limit/, "a spent allowance must not read as missing support");
		assert.doesNotMatch(h.notes.join("\n"), /private-token|Subscription Sharing/);
	}
	for (const [errorMessage, limit] of [
		["Unsupported value: 'high' private-token-NEVER-SHOW", false],
		["429 Rate limit reached for requests. Try again in 1s. private-token-NEVER-SHOW", true],
		["429 rate_limit_exceeded private-token-NEVER-SHOW", true],
		["insufficient_quota: You exceeded your current quota. private-token-NEVER-SHOW", true],
	] as const) for (const stage of [1, 2]) {
		const h = host();
		const success = h.state.complete;
		let calls = 0;
		h.state.complete = async (...args) => ++calls === stage ? { stopReason: "error", content: [], errorMessage } : success(...args);
		await h.command("on");
		assert.equal(calls, stage);
		assert.deepEqual(h.active, ["read", "bash"]);
		await h.command("status");
		assert.match(h.notes.at(-1)!, limit ? /rate, quota or credit limit/ : stage === 1 ? /required clock call/ : /after the local clock result/);
		assert.doesNotMatch(h.notes.join("\n"), limit ? /usage limit/ : /usage limit|credit limit/, "only a spent allowance is worth waiting out");
		assert.doesNotMatch(h.notes.join("\n") + h.status, /private-token|Unsupported value|Rate limit reached|rate_limit_exceeded|insufficient_quota|current quota/);
	}
	{
		const h = host();
		h.state.complete = async () => ({ stopReason: "error", content: [], errorMessage: "Unsupported value: 'disabled' is not supported with the 'x' model. Supported values are: 'none' and 'low'. private-token-NEVER-SHOW" });
		await h.command("on");
		assert.match(h.notes.at(-1)!, /selected model does not support Persistent/);
		assert.doesNotMatch(h.notes.join("\n"), /private-token/);
	}
	{
		const h = host();
		h.state.complete = async () => ({ stopReason: "error", content: [], errorMessage: `400 {"error":{"code":"model_not_found","message":"The 'x' model is not supported when using Codex with a ChatGPT account. private-token-NEVER-SHOW"}}` });
		await h.command("on");
		assert.match(h.notes.at(-1)!, /cannot use the selected model/, "a model the account does not have must not read as missing support");
		assert.doesNotMatch(h.notes.join("\n"), /private-token/);
		h.fire("model_select");
		assert.equal(h.status, undefined, "a failed check says nothing about the model chosen after it");
	}
	for (const reply of [
		{ stopReason: "stop", content: [{ type: "text", text: "OK" }] },
		{ stopReason: "toolUse", content: [{ type: "toolCall", id: "x", name: "bash", arguments: {} }] },
		{ stopReason: "toolUse", content: [{ type: "toolCall", id: "x", name: CLOCK, arguments: { extra: true } }] },
	]) {
		const h = host();
		h.state.complete = async () => reply;
		await h.command("on");
		assert.equal(h.active.includes(CLOCK), false, "never execute arbitrary or malformed model calls");
	}
	{
		const h = host();
		const success = h.state.complete;
		h.state.complete = async (...args) => args[1].messages.length > 1
			? { stopReason: "stop", content: [{ type: "text", text: "PERSISTENT_OK wrong-time" }] }
			: success(...args);
		await h.command("on");
		assert.equal(h.active.includes(CLOCK), false, "continuation must reflect the actual clock result");
	}

	// AC-3: Cancellation, timeout, new turns and lifecycle changes cannot enable a late successful check.
	for (const cancel of ["off", "timeout", "session_start", "session_shutdown", "model_select", "before_agent_start"]) {
		const h = host();
		const success = h.state.complete;
		let release!: (value: any) => void;
		h.state.complete = () => new Promise((resolve) => { release = resolve; });
		const checking = h.command("on");
		await flush();
		await h.command("status");
		assert.match(h.notes.at(-1)!, /off, validation in progress/);
		await h.command("on");
		if (cancel === "off") await h.command("off");
		else if (cancel === "timeout") mock.timers.tick(60_000);
		else h.fire(cancel);
		await checking;
		release({ stopReason: "toolUse", content: [{ type: "toolCall", id: "late", name: CLOCK, arguments: {} }] });
		await flush();
		assert.equal(h.active.includes(CLOCK), false);
		h.state.complete = success;
		await h.command("on");
		assert.ok(h.active.includes(CLOCK), "retry after cancellation must work");
		await h.command("off");
	}

	// AC-4: Switching either model or effective credentials requires a fresh check before applying the mode.
	for (const change of ["event", "model", "credentials", "credential-error", "clock"]) {
		const h = host();
		await h.command("on"); h.start();
		if (change === "event") h.fire("model_select");
		if (change === "model") h.state.model.id = "another-model";
		if (change === "credentials") h.state.credential = "replacement-key";
		if (change === "credential-error") h.ctx.modelRegistry.getApiKeyAndHeaders = async () => { throw new Error("synthetic lookup failure"); };
		if (change === "clock") h.active.splice(h.active.indexOf(CLOCK), 1);
		assert.equal(await h.request(), original);
		assert.equal(h.active.includes(CLOCK), false);
		assert.match(h.status!, /off.*retry/);
	}
	// An OpenAI login replaces its token every hour, and the headers carry the client's version: a task outlives both, not a change of account.
	{
		const token = (claims: object): string => ["e30", Buffer.from(JSON.stringify(claims)).toString("base64url"), "signature"].join(".");
		const login = { iss: "https://auth.openai.com", sub: "user-1" };
		const at = "https://api.openai.com/auth";
		const h = host();
		const use = (claims: object, version = "0.1.0"): void => {
			h.ctx.modelRegistry.getApiKeyAndHeaders = async () => ({ ok: true, apiKey: token(claims), headers: { authorization: `Bearer ${token(claims)}`, version } });
			h.state.model = { ...model, headers: { version } } as typeof h.state.model;
		};
		use({ ...login, iat: 1, [at]: { chatgpt_account_id: "team" } });
		await h.command("on"); h.start();
		use({ ...login, iat: 2, jti: "renewed", [at]: { chatgpt_account_id: "team" } }, "0.2.0");
		assert.equal((await h.request()).reasoning.effort, "disabled", "a renewed token is the same login");
		assert.match(h.status!, /connection checked/);
		for (const other of [{ ...login, sub: "user-2", [at]: { chatgpt_account_id: "team" } }, { ...login, [at]: { chatgpt_account_id: "another" } }, { ...login, client_id: "another sign-in", [at]: { chatgpt_account_id: "team" } }]) {
			use({ ...login, [at]: { chatgpt_account_id: "team" } });
			await h.command("on"); h.start();
			use(other);
			assert.equal(await h.request(), original, "another account needs a check of its own");
			assert.match(h.status!, /off.*retry/);
		}
	}
	// Stale credential failures cannot cancel a replacement check or its enabled mode.
	for (const outcome of ["mismatch", "rejection"]) {
		for (const pending of [true, false]) {
			const h = host();
			await h.command("on"); h.start();
			const lookup = h.ctx.modelRegistry.getApiKeyAndHeaders;
			let resolve!: (value: Awaited<ReturnType<typeof lookup>>) => void;
			let reject!: (reason: Error) => void;
			h.ctx.modelRegistry.getApiKeyAndHeaders = () => new Promise((res, rej) => { resolve = res; reject = rej; });
			const stale = h.request();
			h.ctx.modelRegistry.getApiKeyAndHeaders = lookup;
			h.fire("agent_settled");
			await h.command("off");

			const success = h.state.complete;
			let release!: () => void;
			let signal!: AbortSignal;
			h.state.complete = async (...args) => {
				h.state.complete = success;
				signal = args[2].signal;
				await new Promise<void>((resolve) => { release = resolve; });
				return success(...args);
			};
			const checking = h.command("on");
			await flush();
			assert.equal(signal.aborted, false);
			if (!pending) { release(); await checking; }
			const status = h.status, active = [...h.active], notifications = h.notes.length;
			if (outcome === "mismatch") resolve({ ok: true, apiKey: "different-synthetic-key" });
			else reject(new Error("synthetic stale lookup failure"));
			assert.equal(await stale, original);
			assert.equal(h.status, status);
			assert.deepEqual(h.active, active);
			assert.equal(h.notes.length, notifications);
			if (pending) {
				assert.equal(signal.aborted, false, "stale lookup must not cancel replacement validation");
				release();
				await checking;
			}
			assert.match(h.status!, /connection checked/);
			assert.ok(h.active.includes(CLOCK));
			h.start();
			assert.equal((await h.request()).reasoning.effort, "disabled");
			await h.command("off");
		}
	}
	for (const during of ["settled", "off"]) {
		const h = host();
		await h.command("on"); h.start();
		const late = h.request();
		if (during === "settled") h.fire("agent_settled");
		else await h.command("off");
		assert.equal(await late, original, during + " during the lookup ends the task budget");
	}
	{
		const h = host(); h.state.model.api = "anthropic-messages";
		await h.command("on");
		assert.equal(h.state.calls.length, 0);
		assert.match(h.notes.at(-1)!, /Responses connection/);
		h.state.model = { ...model }; h.state.idle = false;
		await h.command("on");
		assert.equal(h.state.calls.length, 0);
		assert.match(h.notes.at(-1)!, /Wait for this turn/);
	}

	// AC-5: Preserve session isolation, task renewal, fixed effort, Stop/deadline and settled-task semantics.
	{
		const h = host();
		await h.command("on"); h.start();
		assert.equal((await h.request()).reasoning.effort, "disabled");
		const initial = deadline(await h.request());
		h.state.sessionId = "b"; h.start();
		assert.equal(await h.request(), original);
		h.state.sessionId = "a";
		assert.equal(deadline(await h.request()), initial);
		assert.equal((await h.request()).reasoning.effort, "disabled");
		h.state.sessionId = "b";
		h.fire("session_shutdown");
		h.state.sessionId = "a";
		await h.command("status");
		assert.match(h.notes.at(-1)!, /Persistent mode: on for this session/);
		await h.command("off");
	}
	const a = host(), b = host();
	await a.command("on"); a.start();
	assert.equal(await b.request(), original);
	const initial = deadline(await a.request());
	mock.timers.tick(11 * 60 * 60_000);
	assert.equal(deadline(await a.request()), initial);
	mock.timers.tick(60 * 60_000);
	const renewed = deadline(await a.request());
	assert.equal(renewed - initial, 12 * 60 * 60_000);
	mock.timers.tick(13 * 60 * 60_000);
	assert.equal(a.stopped, 0, "renewal must cancel the original deadline timer");
	mock.timers.tick(11 * 60 * 60_000);
	assert.equal(a.stopped, 1);
	assert.equal(await a.request(), original);
	await a.command("on"); a.start();
	a.fire("agent_settled");
	mock.timers.tick(25 * 60 * 60_000);
	assert.equal(a.stopped, 1, "settled tasks cannot be aborted by an old deadline");
	assert.equal(await a.request(), original);
	a.fire("before_agent_start", { messageType: "custom" });
	assert.equal(await a.request(), original);
	a.start(); assert.equal(deadline(await a.request()) - Date.now(), 24 * 60 * 60_000);
	a.fire("session_shutdown");
	assert.deepEqual(a.active, ["read", "bash"]);
	assert.equal(JSON.stringify(original), savedOriginal);
} finally {
	mock.timers.reset();
}
console.log("ok: Persistent validates both requests, executes a local clock, fails closed and preserves lifecycle bounds");
