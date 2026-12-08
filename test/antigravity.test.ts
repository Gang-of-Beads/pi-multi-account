/**
 * Antigravity: the envelope, the SSE answer, the OAuth code parsing, project discovery and wiring.
 *
 * Everything but the OAuth token endpoint is stubbed; the shapes come from the reverse-engineered
 * protocol, so these tests pin what we send and what we make of the answer, not Google's side.
 */
import assert from "node:assert/strict";
import type { Context, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import {
	ANTIGRAVITY_API,
	ANTIGRAVITY_ID,
	availableModels,
	builtinModels,
	contentsOf,
	discoverProject,
	envelope,
	parseCode,
	refreshToken,
	stream,
	toAuth,
} from "../src/antigravity.ts";
import { patchedProviders } from "../src/adapters.ts";

// The stream and envelope cases use an id without a level suffix, so pi's level is what is sent.
const model = { ...builtinModels()[0]!, id: "gemini-3-flash", reasoning: true } as Model<typeof ANTIGRAVITY_API>;
assert.ok(model);
const level = (value: string): SimpleStreamOptions => ({ reasoning: value as SimpleStreamOptions["reasoning"] });

/** A fetch stub: every call answers the next queued reply and records what it was asked. */
function stubFetch(replies: { status?: number; body: string }[]) {
	const calls: { url: string; body: string; headers: Record<string, string> }[] = [];
	const fetchStub = (async (input: unknown, init?: RequestInit) => {
		calls.push({
			url: String(input),
			body: typeof init?.body === "string" ? init.body : "",
			headers: { ...(init?.headers as Record<string, string>) },
		});
		const next = replies.shift();
		assert.ok(next, "unexpected request");
		const status = next.status ?? 200;
		return new Response(status === 204 ? null : next.body, { status, headers: { "content-type": "application/json" } });
	}) as unknown as typeof fetch;
	return { calls, fetchStub };
}

async function collect(events: AsyncIterable<unknown>): Promise<Record<string, unknown>[]> {
	const out: Record<string, unknown>[] = [];
	for await (const event of events) out.push(event as Record<string, unknown>);
	return out;
}

// ---- contents and envelope

{
	const context: Context = {
		systemPrompt: "be brief",
		messages: [
			{ role: "user", content: "hello", timestamp: 1 },
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "hmm", thinkingSignature: "sig-1" },
					{ type: "text", text: "calling" },
					{ type: "toolCall", id: "c1", name: "read", arguments: { path: "/a" }, thoughtSignature: "sig-2" },
				],
				timestamp: 2,
				api: "x",
				provider: "x",
				model: "x",
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				stopReason: "stop",
			},
			{ role: "toolResult", toolCallId: "c1", toolName: "read", content: [{ type: "text", text: "file body" }], timestamp: 3 },
		],
		tools: [{ name: "read", description: "read a file", parameters: { type: "object", properties: {} } }],
	};
	const contents = contentsOf(context);
	assert.deepEqual(contents[0], { role: "user", parts: [{ text: "hello" }] });
	assert.deepEqual(contents[1]?.parts?.[0], { text: "hmm", thought: true, thoughtSignature: "sig-1" });
	assert.deepEqual(contents[1]?.parts?.[2], { functionCall: { name: "read", args: { path: "/a" } }, thoughtSignature: "sig-2" });
	assert.deepEqual(contents[2], { role: "user", parts: [{ functionResponse: { name: "read", response: { result: "file body" } } }] });

	const wire = envelope(model, context, level("high"), "proj-1", "high") as Record<string, unknown>;
	assert.equal(wire["project"], "proj-1");
	assert.equal(wire["model"], model.id);
	assert.equal(wire["requestType"], "agent");
	assert.equal(wire["userAgent"], "antigravity");
	assert.match(String(wire["requestId"]), /^agent\/[0-9a-f-]{36}\/\d+\/[0-9a-f-]{36}\/1$/);
	const request = wire["request"] as Record<string, unknown>;
	assert.deepEqual(request["systemInstruction"], { role: "user", parts: [{ text: "be brief" }] });
	assert.deepEqual((request["generationConfig"] as Record<string, unknown>)["thinkingConfig"], { includeThoughts: true, thinkingLevel: "HIGH" });
	assert.deepEqual((request["tools"] as unknown[])[0], {
		functionDeclarations: [{ name: "read", description: "read a file", parameters: { type: "object", properties: {} } }],
	});

	// A Claude model takes thinking without a level, and an off level asks for nothing.
	const claude = { ...model, id: "claude-sonnet-5-5" };
	const claudeWire = envelope(claude, { messages: [] }, level("low"), "p", "low") as Record<string, unknown>;
	assert.deepEqual(((claudeWire["request"] as Record<string, unknown>)["generationConfig"] as Record<string, unknown>)["thinkingConfig"], { includeThoughts: true });
	const off = envelope(model, { messages: [] }, level("off"), "p", "off") as Record<string, unknown>;
	assert.equal(((off["request"] as Record<string, unknown>)["generationConfig"] as Record<string, unknown>)["thinkingConfig"], undefined);
	console.log("ok: the envelope carries the project, the tools and the thinking level");
}

// ---- the answer

{
	// Every frame wraps the answer in `response`, as the upstream sends it; a signature can come alone.
	const frames = [
		{ response: { candidates: [{ content: { parts: [{ text: "thin", thought: true }] } }] } },
		{ response: { candidates: [{ content: { parts: [{ text: "king" }] } }] } },
		{ response: { candidates: [{ content: { parts: [{ text: "done" }] } }] } },
		{ response: { candidates: [{ content: { parts: [{ functionCall: { name: "read", args: { path: "/b" } } }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 4, totalTokenCount: 15 } } },
		{ response: { candidates: [{ content: { parts: [{ thoughtSignature: "sig-9", text: "" }] }, finishReason: "STOP" }] } },
	];
	const sse = frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("");
	const { calls, fetchStub } = stubFetch([{ body: sse }]);
	const events = await collect(stream(model, { messages: [{ role: "user", content: "hi", timestamp: 1 }] }, { apiKey: "tok", fetch: fetchStub, headers: { "x-antigravity-project": "proj" } }));

	const done = events.at(-1);
	assert.equal(done?.["type"], "done");
	// A call came, so the answer ended in one whatever the finish reason said.
	assert.equal(done?.["reason"], "toolUse");
	const message = done?.["message"] as { content: { type: string; text?: string; thinking?: string; textSignature?: string }[]; usage: { input: number } };
	assert.deepEqual(message.content.map((block) => [block.type, block.text ?? block.thinking]), [["thinking", "thin"], ["text", "kingdone"], ["toolCall", undefined]]);
	// The lone signature landed on the text block before it.
	assert.equal(message.content[1]?.textSignature, "sig-9");
	assert.equal(message.usage.input, 11);
	// An end event carries the whole block, as pi-ai's contract says.
	assert.deepEqual(events.filter((event) => event["type"] === "text_end").map((event) => event["content"]), ["kingdone"]);
	assert.deepEqual(events.filter((event) => event["type"] === "thinking_end").map((event) => event["content"]), ["thin"]);

	assert.equal(calls.length, 1);
	assert.match(calls[0]?.url ?? "", /daily-cloudcode-pa\.googleapis\.com\/v1internal:streamGenerateContent\?alt=sse$/);
	assert.equal(calls[0]?.headers["authorization"], "Bearer tok");
	assert.match(calls[0]?.headers["user-agent"] ?? "", /^antigravity\/hub\//);
	assert.equal((JSON.parse(calls[0]?.body ?? "{}") as Record<string, unknown>)["project"], "proj");
	console.log("ok: the stream is read into thinking and text blocks, with its usage");
}

{
	const { fetchStub } = stubFetch([{ status: 429, body: "slow down" }]);
	const events = await collect(stream(model, { messages: [] }, { apiKey: "tok", fetch: fetchStub }));
	const error = events.at(-1) as { type: string; reason: string; error: { errorMessage: string } };
	assert.equal(error.type, "error");
	assert.equal(error.reason, "error");
	assert.match(error.error.errorMessage, /429.*slow down/s);
	console.log("ok: an upstream refusal ends the stream as an error");
}

// ---- OAuth code parsing, project discovery, models

{
	assert.equal(parseCode("http://localhost:51121/auth/callback?code=abc&state=s", "s"), "abc");
	assert.equal(parseCode("code=abc&state=s", "s"), "abc");
	assert.equal(parseCode("4%2Fabc", "s"), "4/abc");
	assert.equal(parseCode("  ", "s"), undefined);
	assert.throws(() => parseCode("http://x/callback?code=a&state=other", "s"), /state mismatch/);
	// A bare query string is checked too, not only a URL.
	assert.throws(() => parseCode("code=a&state=other", "s"), /state mismatch/);
	assert.equal(parseCode("code=a&state=s", "s"), "a");
	console.log("ok: the code is taken from a redirect URL, a query or a paste, and a wrong state is refused either way");
}

{
	const { calls, fetchStub } = stubFetch([{ body: JSON.stringify({ cloudaicompanionProject: "aicode-consumers" }) }]);
	assert.equal(await discoverProject("tok", undefined, fetchStub), "aicode-consumers");
	assert.match(calls[0]?.url ?? "", /cloudcode-pa\.googleapis\.com\/v1internal:loadCodeAssist$/);
	assert.deepEqual(JSON.parse(calls[0]?.body ?? "{}"), { metadata: { ideType: "ANTIGRAVITY" } });
	console.log("ok: the project comes from loadCodeAssist");
}

{
	const { calls, fetchStub } = stubFetch([
		{ body: "{}" },
		{ body: JSON.stringify({ done: true, response: { cloudaicompanionProject: "onboarded" } }) },
	]);
	assert.equal(await discoverProject("tok", undefined, fetchStub), "onboarded");
	// The onboarding names the tier and the client, as the app does.
	assert.deepEqual(JSON.parse(calls[1]?.body ?? "{}"), {
		tier_id: "free-tier",
		metadata: { ide_type: "ANTIGRAVITY", ide_name: "antigravity", ide_version: "2.34.0" },
	});
	console.log("ok: an account without one is onboarded first");
}

{
	const listed = {
		models: {
			"gemini-3-pro": { displayName: "Gemini 3 Pro", supportsImages: true, supportsThinking: true, maxTokens: 1_048_576, maxOutputTokens: 65_536 },
			"gemini-3.1-flash-image": { displayName: "Nano Banana", maxTokens: 1_000 },
			"claude-sonnet-5-5": { displayName: "Claude Sonnet", supportsThinking: true },
			"claude-opus-5-5-disabled": { displayName: "Claude Opus (off)" },
			"gemini-4-neon": { displayName: "Gemini 4 Neon", disabled: true, quotaInfo: {} },
			"gemini-4-neon-xhigh": { displayName: "Gemini 4 Neon (XHigh)", supportsThinking: true, maxTokens: 1_048_576, maxOutputTokens: 262_144 },
			tab_flash_lite_preview: { displayName: "Tab" },
		},
	};
	const { fetchStub } = stubFetch([{ body: JSON.stringify(listed) }]);
	const models = await availableModels("tok", "p", undefined, fetchStub);
	assert.deepEqual(models.map((m) => m.id), ["gemini-3-pro", "claude-sonnet-5-5", "gemini-4-neon-xhigh"]);
	assert.deepEqual(models[0]?.input, ["text", "image"]);
	assert.equal(models[0]?.maxTokens, 65_536);
	assert.equal(models[0]?.reasoning, true);
	// The context and the answer ceiling come from their own fields.
	assert.equal(models[0]?.contextWindow, 1_048_576);
	// A suffixed id is its own level: no picker, and the envelope sends no level.
	const suffixed = models[2]!;
	assert.equal(suffixed.reasoning, false);
	assert.equal(suffixed.maxTokens, 262_144);
	const wire = envelope(suffixed, { messages: [] }, level("low"), "p", "low") as Record<string, unknown>;
	assert.equal(((wire["request"] as Record<string, unknown>)["generationConfig"] as Record<string, unknown>)["thinkingConfig"], undefined);
	console.log("ok: the account's own models are read, image-only, disabled and tab ones left out");
}

// ---- wiring

{
	const ids = patchedProviders().map((provider) => provider.id as string);
	assert.ok(ids.includes(ANTIGRAVITY_ID));
	const adapter = patchedProviders().find((provider) => (provider.id as string) === ANTIGRAVITY_ID);
	assert.equal(typeof adapter?.oauth.refresh, "function");
	// A refresh swaps the access token, keeps the rotating refresh token and the project.
	const { fetchStub: tokenFetch } = stubFetch([{ body: JSON.stringify({ access_token: "new", expires_in: 3600 }) }]);
	const before = { type: "oauth" as const, access: "old", refresh: "keep", expires: 1, project: "p" };
	const after = await refreshToken(before, new AbortController().signal, tokenFetch);
	assert.equal(after.access, "new");
	assert.equal(after.refresh, "keep");
	assert.equal(after.project, "p");
	assert.equal(typeof adapter?.oauth.toAuth, "function");
	assert.ok(builtinModels().every((m) => m.api === ANTIGRAVITY_API && m.provider === ANTIGRAVITY_ID));

	// Without a token the stream stops before it reaches the wire.
	const { calls, fetchStub } = stubFetch([]);
	const unauth = await collect(stream(model, { messages: [] }, { fetch: fetchStub }));
	const refused = unauth.at(-1) as { type: string; reason: string; error: { errorMessage: string } };
	assert.equal(refused.type, "error");
	assert.equal(refused.reason, "error");
	assert.match(refused.error.errorMessage, /No Antigravity token/);
	assert.equal(calls.length, 0);

	// The project rides the auth headers, and a lost one falls back to the shared project.
	const auth = await toAuth({ type: "oauth", access: "t", refresh: "r", expires: 0, project: "p" });
	assert.equal(auth.apiKey, "t");
	assert.equal(auth.headers?.["x-antigravity-project"], "p");
	const { calls: fallbackCalls, fetchStub: fallbackFetch } = stubFetch([{ body: "data: {}\n\n" }]);
	for await (const _ of stream(model, { messages: [] }, { apiKey: "t", fetch: fallbackFetch }));
	assert.equal((JSON.parse(fallbackCalls[0]?.body ?? "{}") as Record<string, unknown>)["project"], "aicode-consumers");
	console.log("ok: the provider has an adapter, a request never leaves without a token, and the project rides the auth headers");
}

console.log("antigravity.test.ts ok");
