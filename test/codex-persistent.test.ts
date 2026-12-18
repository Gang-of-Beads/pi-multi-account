import assert from "node:assert/strict";
import { mock } from "node:test";
import { registerCodexPersistent } from "../src/codex-persistent.ts";

const events = new Map<string, (event: unknown, ctx: unknown) => any>();
let command!: (arg: string, ctx: unknown) => Promise<void>;
registerCodexPersistent({
	on: (name: string, fn: never) => events.set(name, fn),
	registerCommand: (name: string, def: { handler: typeof command }) => {
		assert.equal(name, "codex-persistent");
		command = def.handler;
	},
} as never);
const model = { id: "gpt-6.3-astra", provider: "codex-work", api: "openai-codex-responses", thinkingLevelMap: { persistent: "persistent" } };
const notes: string[] = [];
const stopped: string[] = [];
const ctx = (id: string) => ({
	model, sessionManager: { getSessionId: () => id },
	ui: { notify: (message: string) => notes.push(message), setStatus: () => {} },
	abort: () => stopped.push(id),
});
const fire = (event: string, id: string, data = {}) => events.get(event)!(data, ctx(id));
const original = {
	model: model.id, service_tier: "priority", reasoning: { effort: "max", summary: "auto" },
	input: [{ role: "user", content: "task" }, { type: "configuration_update", reasoning: { effort: "high" } }],
};
const request = (id: string, payload: unknown = original) => fire("before_provider_request", id, { payload }) ?? payload;
const deadline = (id: string) => request(id).input.at(-2).content[0].text.match(/task deadline is (\S+)\./)[1];
const start = (id: string) => fire("before_agent_start", id, { messageType: "user" });

mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.UTC(2026, 11, 17) });
try {
	for (const unsupported of [{ ...model, api: "openai-responses" }, { ...model, thinkingLevelMap: {} }]) {
		await command("on", { ...ctx("a"), model: unsupported });
		assert.match(notes.at(-1)!, /does not advertise/);
		start("a");
		assert.equal(request("a"), original);
	}
	await command("bad", ctx("a"));
	assert.match(notes.at(-1)!, /Use \/codex-persistent/);
	await command("", ctx("a"));
	assert.match(notes.at(-1)!, /more tokens/);
	fire("before_agent_start", "a", { messageType: "custom" });
	assert.equal(request("a"), original, "background work does not start a persistent task");
	start("a");
	start("b");
	assert.equal(request("b"), original, "a second session on the same model stays ordinary");
	const next = request("a");
	assert.deepEqual(next.reasoning, { effort: "disabled", summary: "auto" });
	assert.deepEqual(next.tools, [{ type: "clock" }], "the hosted clock is added once, for pacing between steps");
	assert.deepEqual(next.tools, request("a").tools.slice(0, 1));
	assert.equal(next.service_tier, "priority");
	assert.deepEqual(next.input.at(-1), { type: "configuration_update", reasoning: { effort: "disabled" } });
	assert.equal(original.input.length, 2);
	assert.equal(original.reasoning.effort, "max");
	const other = { ...original, model: "other" };
	assert.equal(request("a", other), other, "a redirected request is not changed");
	const initial = deadline("a");
	mock.timers.tick(60_000);
	await command("on", ctx("a"));
	await command("status", ctx("a"));
	assert.ok(notes.at(-1)!.includes(initial));
	assert.equal(deadline("a"), initial, "tool calls and repeated on keep the deadline");
	mock.timers.tick(12 * 60 * 60_000);
	assert.notEqual(deadline("a"), initial, "a request twelve hours in renews the budget");
	assert.deepEqual(stopped, [], "renewal does not abort the task");
	mock.timers.tick(13 * 60 * 60_000);
	assert.deepEqual(stopped, [], "renewal moved the timer out, not only the stated deadline");
	mock.timers.tick(11 * 60 * 60_000 + 1_000);
	assert.deepEqual(stopped, ["a"], "the renewed deadline is enforced too");
	stopped.length = 0;
	await command("on", ctx("a"));
	start("a");
	fire("agent_settled", "a");
	assert.equal(request("a"), original, "no persistent cache warming between tasks");
	start("a");
	assert.notEqual(deadline("a"), initial);
	await command("on", ctx("b"));
	start("b");
	fire("session_shutdown", "a");
	start("a");
	assert.equal(request("a"), original);
	assert.equal(request("b").reasoning.effort, "disabled");
	mock.timers.tick(24 * 60 * 60_000 + 1_000);
	assert.ok(stopped.includes("b"), "the timer stops a runaway turn at the deadline");
	stopped.length = 0;
	assert.equal(request("b"), original);
	await command("on", ctx("a"));
	start("a");
	await command("on", ctx("a"));
	mock.timers.tick(24 * 60 * 60_000 + 1_000);
	start("a");
	assert.equal(request("a"), original, "an expired budget ends even without another request");

	for (const [event, data] of [
		["model_select", { model: { ...model, thinkingLevelMap: {} } }],
		["session_start", { reason: "reload" }],
		["message_end", { message: { role: "assistant", stopReason: "error", errorMessage: "Unsupported value: 'disabled'" } }],
	] as const) {
		await command("on", ctx("a"));
		start("a");
		fire(event, "a", data);
		start("a");
		assert.equal(request("a"), original, event);
		mock.timers.tick(30 * 60_000);
	}
	await command("on", ctx("a"));
	start("a");
	await command("off", ctx("a"));
	assert.equal(request("a"), original, "off restores the unmodified reasoning payload");
} finally {
	mock.timers.reset();
}
console.log("ok: Codex Persistent is scoped to a session and a task, with independent Fast and fixed effort restored");
