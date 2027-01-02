import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	addProviderDef,
	checkProviderDefinition,
	definitionToProvider,
	parseProviderDefs,
	providerDefsPath,
	readProviderDefs,
	removeProviderDef,
	saveProviderDefs,
} from "../src/core/provider-defs.ts";
import { PmaEngine } from "../src/core/engine.ts";

/** A fresh agent directory per test: nothing here depends on another test's leftovers. */
function agentDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pma-provider-defs-"));
	test.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

const definition = {
	id: "relay",
	api: "openai-completions",
	baseUrl: "https://relay.example/v1",
	auth: { kind: "env", env: "RELAY_KEY" },
	models: [{ id: "gpt-x", context: 64_000, maxTokens: 4_096 }],
};

test("a definition is validated field by field, and a typo is a load error", () => {
	assert.deepEqual(checkProviderDefinition(definition).models[0], { id: "gpt-x", context: 64_000, maxTokens: 4_096, input: ["text"] });
	const bad: [unknown, RegExp][] = [
		[{ ...definition, id: "Anthropic" }, /id must match/],
		[{ ...definition, id: "anthropic" }, /built in/],
		// Alias-shaped ids belong to the account resolver and would shadow the definition.
		[{ ...definition, id: "anthropic-work" }, /is reserved \(account aliases/],
		[{ ...definition, id: "codex-main" }, /is reserved \(account aliases/],
		[{ ...definition, id: "copilot-team" }, /is reserved \(account aliases/],
		// A prefix that only looks similar is still free.
		[{ ...definition, id: "codexer", models: [] }, /models must be a non-empty list/],
		[{ ...definition, id: "pma" }, /is reserved \(account aliases/],
		[{ ...definition, api: "grpc" }, /api must be one of/],
		[{ ...definition, baseUrl: "relay.example" }, /baseUrl must be an http/],
		[{ ...definition, baseUrls: { grpc: "http://x/y" } }, /is not an api shape/],
		[{ ...definition, baseUrls: { "openai-responses": "relay.example" } }, /must be an http/],
		[{ ...definition, auth: { kind: "key" } }, /auth must be/],
		[{ ...definition, auth: { kind: "env", env: "relay key" } }, /auth must be/],
		[{ ...definition, models: [] }, /models must be a non-empty list/],
		[{ ...definition, models: [{ id: "a", context: 10 }] }, /context must be an integer/],
		[{ ...definition, models: [{ id: "a", api: "grpc" }] }, /models\[0\].api must be one of/],
		[{ ...definition, models: [{ id: "a" }, { id: "a" }] }, /duplicate id/],
		[{ ...definition, models: [{ id: "a", input: ["audio"] }] }, /input must be/],
		[{ ...definition, models: [{ id: "a", compat: "chat-template" }] }, /compat must be an object/],
	];
	for (const [value, message] of bad) assert.throws(() => checkProviderDefinition(value), message);
});

test("definitions persist 0600, refuse a duplicate, and are removable", async () => {
	const dir = agentDir();
	await addProviderDef(dir, definition);
	assert.equal(statSync(providerDefsPath(dir)).mode & 0o777, 0o600);
	await assert.rejects(addProviderDef(dir, definition), /already exists/);
	assert.deepEqual(readProviderDefs(dir).providers.map((p) => p.id), ["relay"]);
	assert.equal(await removeProviderDef(dir, "relay"), true);
	assert.equal(await removeProviderDef(dir, "relay"), false);
	assert.deepEqual(readProviderDefs(dir).providers, []);
});

test("an unreadable or wrong-version file fails closed instead of routing elsewhere", async () => {
	const dir = agentDir();
	rmSync(providerDefsPath(dir), { force: true });
	assert.deepEqual(readProviderDefs(dir).providers, []);
	await saveProviderDefs(dir, { version: 1, providers: [checkProviderDefinition(definition)] });
	// The store's own writer sets the mode; nothing re-chmods afterwards.
	assert.equal(statSync(providerDefsPath(dir)).mode & 0o777, 0o600);
	assert.match(readFileSync(providerDefsPath(dir), "utf8"), /"version": 1/);
	assert.throws(() => parseProviderDefs({ version: 2, providers: [] }), /version 1/);
	assert.throws(() => parseProviderDefs({ version: 1, providers: [definition, definition] }), /share an id/);
});

test("a shape may have its own base URL, and the transport follows each model", () => {
	const both = checkProviderDefinition({
		...definition,
		baseUrls: { "anthropic-messages": "https://relay.example/anthropic" },
		models: [{ id: "chat" }, { id: "messages", api: "anthropic-messages" }],
	});
	const provider = definitionToProvider(both);
	assert.deepEqual(provider.getModels().map((m) => m.baseUrl), ["https://relay.example/v1", "https://relay.example/anthropic"]);
	assert.deepEqual(provider.getModels().map((m) => m.api), ["openai-completions", "anthropic-messages"]);
});

test("a key stored for the provider wins over the definition's own source", async () => {
	delete process.env.RELAY_KEY;
	const provider = definitionToProvider(checkProviderDefinition(definition));
	const input = { credential: { type: "api_key", key: "sk-stored" } } as never;
	assert.deepEqual(await provider.auth.apiKey?.check(input), { type: "api_key", source: "provider-def:relay" });
	assert.deepEqual(await provider.auth.apiKey?.resolve(input), { auth: { apiKey: "sk-stored" }, source: "provider-def:relay" });
	process.env.RELAY_KEY = "sk-env";
	assert.deepEqual(await provider.auth.apiKey?.resolve({} as never), { auth: { apiKey: "sk-env" }, source: "provider-def:relay" });
	delete process.env.RELAY_KEY;
});

test("a definition becomes an available model, and pi keeps one provider object through every edit", async (t) => {
	t.after(() => delete process.env.RELAY_KEY);
	const dir = agentDir();
	await addProviderDef(dir, definition);
	const engine = new PmaEngine(dir);
	const provider = engine.models.getProvider("relay");
	assert.ok(provider);
	assert.deepEqual(provider.getModels().map((m) => m.id), ["gpt-x"]);
	assert.equal(provider.getModels()[0]?.baseUrl, "https://relay.example/v1");
	// The env key decides whether it is configured at all; `checkAuth` answers the check's shape.
	assert.equal(await engine.models.checkAuth("relay"), undefined);
	process.env.RELAY_KEY = "sk-test";
	assert.deepEqual(await engine.models.checkAuth("relay"), { type: "api_key", source: "provider-def:relay" });
	assert.ok((await engine.models.getAvailable()).some((m) => m.provider === "relay" && m.id === "gpt-x"));
	assert.equal(engine.models.getProvider("relay"), provider);
	const offered = engine.definedProviders[0]!;
	const selected = offered.getModels()[0]!; // as a session holds it
	// An edit swaps the engine's own object; an unchanged file keeps it.
	await saveProviderDefs(dir, {
		version: 1,
		providers: [{ ...definition, baseUrl: "https://relay2.example/v1", models: [{ ...definition.models[0], id: "gpt-y" }] }],
	});
	engine.reloadDefinitions();
	const swapped = engine.models.getProvider("relay");
	assert.notEqual(swapped, provider);
	assert.deepEqual(swapped?.getModels().map((m) => m.id), ["gpt-y"]);
	assert.equal(swapped?.getModels()[0]?.baseUrl, "https://relay2.example/v1");
	// PI WEB ignores a second registration of an id it knew at startup.
	assert.equal(engine.definedProviders[0], offered);
	assert.deepEqual(offered.getModels().map((m) => [m.id, m.baseUrl]), [["gpt-y", "https://relay2.example/v1"]]);
	engine.reloadDefinitions();
	assert.equal(engine.models.getProvider("relay"), swapped);
	await removeProviderDef(dir, "relay");
	engine.reloadDefinitions();
	assert.equal(engine.models.getProvider("relay"), undefined);
	assert.deepEqual([engine.definedProviders, offered.getModels(), await offered.auth.apiKey?.check?.({} as never)], [[], [], undefined]);
	assert.throws(() => offered.streamSimple(selected, { messages: [] } as never), /relay\/gpt-x is no longer defined/);
});

test("a session goes on at the address and with the key its provider has now", async () => {
	const dir = agentDir();
	const relay = (host: string) => ({ ...definition, api: "anthropic-messages", baseUrl: `https://${host}.example`, auth: { kind: "key", key: `sk-${host}` } });
	await addProviderDef(dir, relay("first"));
	const provider = new PmaEngine(dir).definedProviders[0]!; // what PI WEB holds from its start on
	const model = provider.getModels()[0]!;
	await removeProviderDef(dir, "relay");
	await addProviderDef(dir, relay("second"));
	const asked: string[] = [];
	const fetchStub = (async (input: RequestInfo | URL) => {
		asked.push(new URL(String(input)).host);
		return new Response("event: message_stop\ndata: {}\n\n", { headers: { "content-type": "text/event-stream" } });
	}) as typeof fetch;
	const { auth } = (await provider.auth.apiKey!.resolve({} as never))!;
	assert.equal(auth.apiKey, "sk-second");
	for await (const _event of provider.streamSimple(model, { messages: [{ role: "user", content: "hi", timestamp: 0 }] } as never, { ...auth, fetch: fetchStub } as never)) break;
	assert.deepEqual(asked, ["second.example"]);
});

test("pi's copy of a definition from before an edit is not taken for another extension's provider", async () => {
	const dir = agentDir();
	await addProviderDef(dir, { ...definition, auth: { kind: "key", key: "old" } });
	const routes = new PmaEngine(dir); // the copy PI WEB loaded at startup
	const registered = routes.definedProviders[0]!;
	await removeProviderDef(dir, "relay");
	routes.catchUp();
	new PmaEngine(dir).importProvider(registered); // a session's, which finds it still registered in pi
	assert.throws(() => routes.resolve({ provider: "relay", model: "gpt-x" }), /Unknown model/);
	await addProviderDef(dir, { ...definition, baseUrl: "https://relay2.example/v1", auth: { kind: "key", key: "new" } });
	routes.catchUp();
	assert.equal(routes.resolve({ provider: "relay", model: "gpt-x" }).model.baseUrl, "https://relay2.example/v1");
});

test("a definition is served by the transport of its own model's shape", async () => {
	const dir = agentDir();
	await addProviderDef(dir, {
		...definition,
		auth: { kind: "key", key: "sk" },
		// Each shape's base URL follows its convention: Messages appends `/v1/messages` to the origin.
		baseUrls: { "anthropic-messages": "https://relay.example" },
		models: [{ id: "as-messages", api: "anthropic-messages" }],
	});
	const asked: string[] = [];
	const fetchStub = (async (input: RequestInfo | URL) => {
		asked.push(String(input));
		return new Response("event: message_stop\ndata: {}\n\n", { headers: { "content-type": "text/event-stream" } });
	}) as typeof fetch;
	const engine = new PmaEngine(dir, { fetch: fetchStub });
	const resolved = engine.resolve({ provider: "relay", model: "as-messages" });
	// `fetch` rides on the request options; nothing else injects a transport per call.
	const stream = engine.stream(resolved, { messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] } as never, { fetch: fetchStub });
	for await (const _event of stream) break;
	// Messages posts to `/v1/messages`, Chat to `/v1/chat/completions`: the path proves the transport.
	assert.match(asked[0] ?? "", /^https:\/\/relay\.example\/v1\/messages\b/);
});
