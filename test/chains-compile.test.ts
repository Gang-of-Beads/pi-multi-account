import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const dir = mkdtempSync(join(tmpdir(), "pma-chain-compile-"));
process.env.PI_CODING_AGENT_DIR = dir;
process.env.PI_OFFLINE = "1";
process.env.PI_MULTI_ACCOUNT_CHAINS_FILE = join(dir, "chains.json");
const { chainModels, chainTargets } = await import("../src/core/chains.ts");
const { PmaEngine } = await import("../src/core/engine.ts");

const model = (id: string) => ({ id, name: id, api: "openai-responses", baseUrl: "https://x", reasoning: false, input: ["text"], contextWindow: 1000, maxTokens: 10, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
const aOnly = [model("shared"), model("a-only")];
const bOnly = [model("shared"), model("b-only")];
const provider = (id: string, models: unknown[]) => ({ id, name: id, auth: { apiKey: { check: async () => ({ type: "api_key" }), resolve: async () => ({ auth: { apiKey: "k" } }) } }, getModels: () => models });
writeFileSync(join(dir, "pi-accounts.json"), JSON.stringify({ version: 1, providers: { a: { accounts: { one: { type: "api_key", key: "k" } } }, b: { accounts: { two: { type: "api_key", key: "k" } } } } }), { mode: 0o600 });
const engine = new PmaEngine(dir, { providers: [provider("a", aOnly), provider("b", bOnly)] as never });
engine.chains.set("both", { name: "both", targets: [{ provider: "a" }, { provider: "b" }], models: [] });
engine.chains.set("outer", { name: "outer", targets: [{ chain: "both" }], models: [] });
engine.chains.set("declared", { name: "declared", targets: [{ provider: "a" }, { provider: "b" }], models: ["shared", "b-only", "nowhere"] });

assert.deepEqual(chainModels(engine, engine.chains.get("both")!).map((m) => m.id).sort(), ["a-only", "b-only", "shared"], "a chain offers the union its upstreams serve");
assert.deepEqual(chainModels(engine, engine.chains.get("declared")!).map((m) => m.id), ["shared", "b-only"], "a declared list is the offer, and an absent model is skipped");
assert.deepEqual(chainTargets(engine, engine.chains.get("both")!, "shared").map((t) => t.provider), ["a", "b"], "both upstreams answer the shared model, in order");
assert.deepEqual(chainTargets(engine, engine.chains.get("both")!, "a-only").map((t) => t.provider), ["a"], "a model only one upstream serves skips the other");
assert.deepEqual(chainTargets(engine, engine.chains.get("outer")!, "shared").map((t) => t.provider), ["a", "b"], "a chain reference resolves through");
// A loop written by hand still ends inside one call.
engine.chains.set("loop-a", { name: "loop-a", targets: [{ chain: "loop-b" }, { provider: "a" }], models: [] });
engine.chains.set("loop-b", { name: "loop-b", targets: [{ chain: "loop-a" }, { provider: "b" }], models: [] });
assert.deepEqual(chainTargets(engine, engine.chains.get("loop-a")!, "shared").map((t) => t.provider), ["b", "a"], "the loop is cut after one pass");
assert.deepEqual(chainModels(engine, engine.chains.get("loop-a")!).map((m) => m.id).sort(), ["a-only", "b-only", "shared"], "and the union still completes");
console.log("ok: chain models are a union, declared models are exact, missing ones skip, a loop ends");
