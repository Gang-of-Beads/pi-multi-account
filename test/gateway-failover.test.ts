/**
 * Failover that a real client depends on (found with Letta on 2026-11-26, a Messages client with adaptive thinking
 * in front of a route whose first target spoke another protocol):
 *  - a target that cannot take the request in its protocol is skipped, it does not end the request;
 *  - `translate: "lossy"` lets another vendor take over a conversation that carries signed thinking;
 *  - `retry429` gives a rate-limited target its retries before the route moves on.
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream, type AssistantMessage, type Context, type Provider } from "@earendil-works/pi-ai";
import { PmaEngine } from "../src/core/engine.ts";
import { retry429Delay, saveRoute, validateRoutes, type Route } from "../src/core/routes.ts";
import { createCallerKey } from "../src/gateway/access.ts";
import { decodeRequest } from "../src/gateway/protocols.ts";
import { anthropicToolIds, vendorReason } from "../src/gateway/native.ts";
import { restingTargets, startGateway } from "../src/gateway/server.ts";
process.env.PI_OFFLINE = "1";
process.env.PI_MULTI_ACCOUNT_LOG = "0";
process.env.PI_MULTI_ACCOUNT_RETRY_BASE_MS = "1";
const dir = mkdtempSync(join(tmpdir(), "pma-failover-"));
const hosts: string[] = [];
let limited = new Set<string>();
let limitedTimes = Infinity;
let capped = new Set<string>();
let dead = new Set<string>();
let seen: Context | undefined;
let reasoning: unknown;
let refuse = new Set<string>();
const spent = new Map<string, string>();
const mockFetch = (async (url, init) => {
	const host = new URL(String(url)).hostname;
	hosts.push(host);
	if (spent.has(host)) return Response.json({ error: { type: "invalid_request_error", message: spent.get(host) } }, { status: 400 });
	if (dead.has(host)) return Response.json({ error: { message: "invalid token" } }, { status: 401 });
	if (capped.has(host)) return new Response("weekly cap", { status: 429, headers: { "retry-after": "482940" } });
	if (limited.has(host) && hosts.filter((h) => h === host).length <= limitedTimes) return new Response("limited", { status: 429 });
	const body = JSON.parse(String(init?.body));
	return Response.json({
		object: "response",
		id: "resp_fixture",
		model: body.model,
		status: "completed",
		output: [{ type: "message", content: [{ type: "output_text", text: "native" }] }],
		usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 },
	});
}) as typeof fetch;
function provider(id: string, api: "openai-responses" | "openai-completions"): Provider {
	const model = {
		id: "m",
		name: "M",
		provider: id,
		api,
		baseUrl: `http://${id}.test/v1`,
		reasoning: true,
		input: ["text" as const],
		contextWindow: 10000,
		maxTokens: 100,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
	const stream: Provider["streamSimple"] = (_model, context, options) => {
		hosts.push(`${id}.translated`);
		seen = context;
		reasoning = options?.reasoning;
		const output = createAssistantMessageEventStream();
		const message: AssistantMessage = {
			role: "assistant",
			provider: id,
			model: "m",
			api: model.api,
			timestamp: 0,
			content: [{ type: "text", text: "translated" }],
			stopReason: "stop",
			usage: { input: 3, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 4, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		};
		void (async () => {
			if (refuse.has(id)) {
				// the vendor refuses the translated request (a window smaller than the caller assumed, a field it dislikes)
				await options?.onResponse?.({ status: 400, headers: {} }, model);
				output.push({ type: "error", reason: "error", error: { ...message, content: [], stopReason: "error", errorMessage: "too long" } });
				output.end();
				return;
			}
			await options?.onResponse?.({ status: 200, headers: {} }, model);
			output.push({ type: "start", partial: message });
			output.push({ type: "text_start", contentIndex: 0, partial: message });
			output.push({ type: "text_delta", contentIndex: 0, delta: "translated", partial: message });
			output.push({ type: "text_end", contentIndex: 0, content: "translated", partial: message });
			output.push({ type: "done", reason: "stop", message });
			output.end();
		})();
		return output;
	};
	return {
		id,
		name: id,
		auth: { apiKey: { name: id, resolve: async () => ({ auth: { apiKey: "fixture-provider-key" } }) } },
		getModels: () => [model],
		stream: stream as Provider["stream"],
		streamSimple: stream,
	};
}

// --- the decoder ------------------------------------------------------------------------------------------------
{
	const model = provider("x", "openai-responses").getModels()[0];
	// what a Messages client with adaptive thinking sends after a turn another vendor answered
	const body = {
		model: "r",
		max_tokens: 50,
		metadata: { user_id: "u" },
		thinking: { type: "adaptive", display: "summarized" },
		output_config: { effort: "high", format: "x" },
		messages: [
			{ role: "user", content: "hi" },
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "the plan", signature: "sealed-by-the-vendor" },
					{ type: "redacted_thinking", data: "opaque" },
					{ type: "text", text: "done" },
				],
			},
			{ role: "user", content: "next" },
		],
	};
	assert.throws(() => decodeRequest("messages", body, model), (e: unknown) => (e as { code: string }).code === "unsupported_translation",
		"exact translation still refuses what it cannot carry");
	const lossy = decodeRequest("messages", body, model, true);
	const assistant = lossy.context.messages[1] as AssistantMessage;
	assert.deepEqual(assistant.content, [{ type: "thinking", thinking: "the plan" }, { type: "text", text: "done" }],
		"lossy keeps the words of the thinking, drops its signature and the redacted block");
	assert.equal(JSON.stringify(lossy.context).includes("sealed-by-the-vendor"), false, "a vendor's signature never reaches another vendor");
	assert.equal(lossy.options.reasoning, "high", "the effort still travels");
	// A route's own thinking level reaches a chat body as `reasoning_effort`; exact
	// translation must carry it instead of refusing the field it was handed.
	const chat = decodeRequest("chat", { messages: [{ role: "user", content: "hi" }], reasoning_effort: "low" }, model);
	assert.equal(chat.options.reasoning, "low");
	const mid = decodeRequest("messages", { messages: [{ role: "user", content: "a" }, { role: "system", content: [{ type: "text", text: "reminder" }] }, { role: "user", content: "b" }] }, model);
	assert.deepEqual(mid.context.messages.map((m) => m.role), ["user", "system", "user"], "a system message between turns is translated, not refused");
	assert.throws(() => decodeRequest("messages", { messages: [{ role: "tool", content: "x" }] }, model), /Invalid Messages role: tool/);
	assert.equal(decodeRequest("messages", { ...body, output_config: undefined, thinking: { type: "adaptive", display: "x" } }, model, true).options.reasoning,
		"medium", "thinking asked for without an effort still gets a reasoning level");
	// lossy is not a licence for everything: what changes the meaning of the request is still refused
	for (const bad of [{ tool_choice: { type: "tool", name: "f" } }, { tools: [{ type: "web_search_20250305", name: "web_search" }] }])
		assert.throws(() => decodeRequest("messages", { ...body, ...bad }, model, true), (e: unknown) => (e as { status: number }).status === 400);
	const responses = decodeRequest("responses", { input: [{ type: "reasoning", id: "rs_1", encrypted_content: "sealed", summary: [{ type: "summary_text", text: "why" }] },
		{ type: "message", role: "user", content: "go" }] }, model, true);
	assert.deepEqual((responses.context.messages[0] as AssistantMessage).content, [{ type: "thinking", thinking: "why" }]);
	assert.equal(decodeRequest("responses", { input: [{ type: "reasoning", id: "rs_1", encrypted_content: "sealed" }, { type: "message", role: "user", content: "go" }] },
		model, true).context.messages.length, 1, "opaque reasoning with no readable summary is left out");
}
// --- tool ids another vendor made, sent on to Anthropic --------------------------------------------------------
{
	const body = { messages: [
		{ role: "assistant", content: [{ type: "tool_use", id: "call_ab12|fc_cd34", name: "Bash", input: {} }, { type: "tool_use", id: "toolu_ok-1", name: "Bash", input: {} }] },
		{ role: "user", content: [{ type: "tool_result", tool_use_id: "call_ab12|fc_cd34", content: "x" }, { type: "tool_result", tool_use_id: "toolu_ok-1", content: "y" }] },
	] } as Record<string, unknown>;
	anthropicToolIds(body);
	const [a, u] = body.messages as { content: Record<string, string>[] }[];
	assert.equal(a.content[0].id, "call_ab12_fc_cd34");
	assert.equal(u.content[0].tool_use_id, a.content[0].id, "a rewritten id still pairs with its result");
	assert.equal(a.content[1].id, "toolu_ok-1", "a valid id is untouched");
}
// --- the vendor's reason reaches the client, so it can compact on an overflow -----------------------------------
{
	const body = JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "prompt is too long: 1001055 tokens > 1000000 maximum" } });
	assert.equal(vendorReason(400, body), ": invalid_request_error: prompt is too long: 1001055 tokens > 1000000 maximum");
	assert.equal(vendorReason(400, "fixture-upstream-token"), "", "a body that is not the vendor's error object stays out");
	assert.equal(vendorReason(429, body), "", "only refusals of the request itself");
	assert.equal(vendorReason(400, JSON.stringify({ error: { message: "bad key sk-ant-abcdefghijkl123 here" } })).includes("sk-ant"), false);
}
// --- the route file ---------------------------------------------------------------------------------------------
{
	const t = [{ provider: "a", model: "m" }];
	validateRoutes({ version: 1, routes: [{ id: "r", mode: "order", targets: t, translate: "lossy", retry429: 3 }] });
	for (const bad of [{ translate: "loose" }, { retry429: -1 }, { retry429: 6 }, { retry429: 1.5 }, { retry429: "3" }])
		assert.throws(() => validateRoutes({ version: 1, routes: [{ id: "r", mode: "order", targets: t, ...bad }] }), /Invalid or duplicate route/);
	assert.equal(retry429Delay(3), 4, "backoff doubles from the base");
	assert.equal(retry429Delay(1, 7), 7000, "the vendor's Retry-After wins");
	assert.equal(retry429Delay(1, 600), 15000, "and is capped: a long window is the next target's business");
}
// --- the gateway ------------------------------------------------------------------------------------------------
const engine = new PmaEngine(dir, { providers: [provider("chatp", "openai-completions"), provider("first", "openai-responses"), provider("second", "openai-responses")] });
await engine.initialize({ network: false });
const base: Route = { id: "x", mode: "order", targets: [], translate: true };
await saveRoute(dir, { ...base, id: "skip", targets: [{ provider: "chatp", model: "m" }, { provider: "first", model: "m" }] });
await saveRoute(dir, { ...base, id: "none", targets: [{ provider: "chatp", model: "m" }] });
await saveRoute(dir, { ...base, id: "retry", retry429: 3, targets: [{ provider: "first", model: "m" }, { provider: "second", model: "m" }] });
await saveRoute(dir, { ...base, id: "noretry", targets: [{ provider: "first", model: "m" }, { provider: "second", model: "m" }] });
await saveRoute(dir, { ...base, id: "capfirst", targets: [{ provider: "first", model: "m" }, { provider: "chatp", model: "m" }] });
await saveRoute(dir, { ...base, id: "lossy", translate: "lossy", targets: [{ provider: "first", model: "m" }] });
await saveRoute(dir, { ...base, id: "exact", targets: [{ provider: "first", model: "m" }] });
const key = await createCallerKey(dir, "client", { routes: ["*"], maxConcurrent: 32 });
const handle = await startGateway(engine, { port: 0, fetch: mockFetch, timeoutMs: 5000, maxBodyBytes: 65536 });
const post = (path: string, body: object) =>
	fetch(`${handle.url}${path}`, { method: "POST", headers: { authorization: `Bearer ${key.secret}`, "content-type": "application/json" }, body: JSON.stringify(body) });
const reset = () => {
	hosts.length = 0;
	limited = new Set();
	limitedTimes = Infinity;
	seen = undefined;
	refuse = new Set();
	capped = new Set();
	spent.clear();
	restingTargets.clear();
	process.env.PI_MULTI_ACCOUNT_ROUTE_RESTART_SECONDS = "0";
};
try {
	// a stateful Responses request cannot be translated to the chat target: it is skipped, the native one answers
	reset();
	let r = await post("/v1/responses", { model: "skip", input: "hi", previous_response_id: "resp_1" });
	assert.equal(r.status, 200, await r.clone().text());
	assert.deepEqual(hosts, ["first.test"], "the untranslatable target was passed over without a call");
	// with no target left the caller still learns why
	reset();
	r = await post("/v1/responses", { model: "none", input: "hi", previous_response_id: "resp_1" });
	assert.equal(r.status, 400);
	assert.equal(((await r.json()) as { error: { type: string } }).error.type, "unsupported_translation");
	assert.deepEqual(hosts, []);

	// 429: three retries on the same target, then the next one
	reset();
	limited = new Set(["first.test"]);
	r = await post("/v1/responses", { model: "retry", input: "hi" });
	assert.equal(r.status, 200);
	assert.deepEqual(hosts, ["first.test", "first.test", "first.test", "first.test", "second.test"], "1 try + 3 retries, then the route moves on");
	// a burst that clears is absorbed by the retries: the first target answers and the second is never asked
	reset();
	limited = new Set(["first.test"]);
	limitedTimes = 2;
	r = await post("/v1/responses", { model: "retry", input: "hi" });
	assert.equal(r.status, 200);
	assert.deepEqual(hosts, ["first.test", "first.test", "first.test"]);
	// without the option nothing changed: one try, then on
	reset();
	limited = new Set(["first.test"]);
	r = await post("/v1/responses", { model: "noretry", input: "hi" });
	assert.deepEqual(hosts, ["first.test", "second.test"]);
	// every target limited: the caller gets the 429, after the retries
	reset();
	limited = new Set(["first.test", "second.test"]);
	r = await post("/v1/responses", { model: "retry", input: "hi" });
	assert.equal(r.status, 429);
	assert.equal(hosts.length, 8);

	// a Messages conversation with signed thinking, handed to a Responses target
	const convo = {
		max_tokens: 50,
		thinking: { type: "adaptive", display: "summarized" },
		output_config: { effort: "high" },
		messages: [
			{ role: "user", content: "hi" },
			{ role: "assistant", content: [{ type: "thinking", thinking: "the plan", signature: "sealed" }, { type: "text", text: "done" }] },
			{ role: "user", content: "next" },
		],
	};
	reset();
	r = await post("/v1/messages", { model: "exact", ...convo });
	assert.equal(r.status, 400, "an exact route refuses it, as before");
	reset();
	r = await post("/v1/messages", { model: "lossy", ...convo });
	assert.equal(r.status, 200, await r.clone().text());
	assert.equal(((await r.json()) as { content: { text: string }[] }).content[0].text, "translated");
	assert.equal(JSON.stringify(seen).includes("sealed"), false);
	assert.equal(reasoning, "high");
	// a translated target that answers 400 refuses the translation or its own limits, not the caller: the next one decides
	reset();
	refuse = new Set(["chatp"]);
	r = await post("/v1/messages", { model: "skip", max_tokens: 20, messages: [{ role: "user", content: "hi" }] });
	assert.equal(r.status, 200, await r.clone().text());
	assert.deepEqual(hosts, ["chatp.translated", "first.translated"]);
	// the last target's 400 is the answer
	reset();
	refuse = new Set(["chatp"]);
	r = await post("/v1/messages", { model: "none", max_tokens: 20, messages: [{ role: "user", content: "hi" }] });
	assert.equal(r.status, 400);
	// a request that no protocol accepts is still a 400, after every target had its look
	reset();
	r = await post("/v1/messages", { model: "skip", max_tokens: 20, messages: [{ role: "tool", content: "hi" }] });
	assert.equal(r.status, 400);
	assert.deepEqual(hosts, []);
	// a native 400 is the caller's, unless its words say that the account is spent: the next target still can (#16)
	reset();
	spent.set("first.test", "messages: field required");
	r = await post("/v1/responses", { model: "noretry", input: "hi" });
	assert.equal(r.status, 400);
	assert.deepEqual(hosts, ["first.test"]);
	reset();
	spent.set("first.test", "You're out of extra usage. Add more and keep going.");
	r = await post("/v1/responses", { model: "noretry", input: "hi" });
	assert.equal(r.status, 200, await r.clone().text());
	assert.deepEqual(hosts, ["first.test", "second.test"]);
	// a long window: no retries, and the next request does not knock on that door again
	reset();
	capped = new Set(["first.test"]);
	r = await post("/v1/responses", { model: "retry", input: "hi" });
	assert.equal(r.status, 200);
	assert.deepEqual(hosts, ["first.test", "second.test"], "a weekly cap is not retried");
	hosts.length = 0;
	r = await post("/v1/responses", { model: "retry", input: "hi" });
	assert.deepEqual(hosts, ["second.test"], "a resting target is passed over while its window lasts");
	const until = [...restingTargets.values()][0];
	assert.ok(until > Date.now() && until <= Date.now() + 30 * 60_000 + 1000, "a long window rests the target 30 minutes at most, then it is looked at again");
	// the cap is the operator's retry interval, not a constant
	restingTargets.clear();
	process.env.PI_MULTI_ACCOUNT_REST_MAX_SECONDS = "600";
	capped = new Set(["first.test"]);
	await post("/v1/responses", { model: "retry", input: "hi" });
	delete process.env.PI_MULTI_ACCOUNT_REST_MAX_SECONDS;
	const shortened = [...restingTargets.values()][0];
	assert.ok(shortened > Date.now() && shortened <= Date.now() + 10 * 60_000 + 1000, "PI_MULTI_ACCOUNT_REST_MAX_SECONDS shortens the rest");
	restingTargets.clear();
	capped = new Set(["first.test", "second.test"]);
	// every target resting and no restart budget: they are still tried once, in order, and the caller gets the 429
	capped = new Set(["first.test", "second.test"]);
	await post("/v1/responses", { model: "retry", input: "hi" });
	hosts.length = 0;
	r = await post("/v1/responses", { model: "retry", input: "hi" });
	assert.equal(r.status, 429);
	assert.deepEqual(hosts, ["first.test", "second.test"]);
	// with a restart budget the gateway rides the cap out instead of handing the caller a 429: it waits and goes
	// back to the top, so a cap that lifts (or a burst that ends) is invisible to the agent
	reset();
	restingTargets.clear();
	process.env.PI_MULTI_ACCOUNT_ROUTE_RESTART_SECONDS = "12";
	capped = new Set(["first.test", "second.test"]);
	setTimeout(() => { capped = new Set(); }, 1200);
	r = await post("/v1/responses", { model: "retry", input: "hi" });
	assert.equal(r.status, 200, "the route is retried from the top while the caller waits");
	assert.deepEqual(hosts, ["first.test", "second.test", "first.test"]);
	assert.ok(restingTargets.size === 2, "both capped targets were rested on the way");
	// whichever target has the cap: the last one turning the translation down is no reason to give up
	for (const [seconds, status] of [["12", 200], ["0", 429]] as const) {
		reset();
		restingTargets.clear();
		process.env.PI_MULTI_ACCOUNT_ROUTE_RESTART_SECONDS = seconds;
		capped = new Set(["first.test"]);
		refuse = new Set(["chatp"]);
		setTimeout(() => { capped = new Set(); }, 1200);
		r = await post("/v1/responses", { model: "capfirst", input: "hi" });
		assert.equal(r.status, status);
		assert.deepEqual(hosts.slice(0, 2), ["first.test", "chatp.translated"]);
	}
	// A dead login on the first target says nothing of the request, so the last one's verdict stands at once.
	reset();
	restingTargets.clear();
	process.env.PI_MULTI_ACCOUNT_ROUTE_RESTART_SECONDS = "12";
	dead = new Set(["first.test"]);
	refuse = new Set(["chatp"]);
	r = await post("/v1/responses", { model: "capfirst", input: "hi" });
	assert.equal(r.status, 400);
	assert.deepEqual(hosts, ["first.test", "chatp.translated"]);
	process.env.PI_MULTI_ACCOUNT_ROUTE_RESTART_SECONDS = "0";
	console.log("gateway failover: ok");
} finally {
	await handle.close();
}
