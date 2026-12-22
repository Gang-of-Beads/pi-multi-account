import assert from "node:assert/strict";
import { withModelLimits } from "../src/core/model-limits.ts";

const base = { id: "gpt-6.3-astra", contextWindow: 272_000, maxTokens: 8_192 };
const fixed = withModelLimits(base);
assert.deepEqual([fixed.contextWindow, fixed.maxTokens], [1_050_000, 128_000], "the vendor's Astra limits replace the stale built-in window");
assert.equal(base.contextWindow, 272_000, "the input keeps its own values");
const other = { id: "gpt-6.2-sol", contextWindow: 272_000, maxTokens: 8_192 };
assert.equal(withModelLimits(other), other, "another model keeps its own facts");
assert.equal(withModelLimits(fixed), fixed, "an already-correct model is not copied again");
console.log("ok: model limits newer than the installed data are applied once");

// models.dev metadata covers a model PMA has never heard of.
import { limitsFromMetadata } from "../src/core/model-limits.ts";
assert.deepEqual(limitsFromMetadata({ limit: { context: 400_000, output: 64_000 } }), { contextWindow: 400_000, maxTokens: 64_000 });
assert.deepEqual(limitsFromMetadata({ limit: { input: 900_000 } }), { contextWindow: 900_000 });
assert.deepEqual(limitsFromMetadata({}), {});
assert.deepEqual(limitsFromMetadata(null), {});
const newModel = { id: "gpt-7-unknown", contextWindow: 128_000, maxTokens: 8_192 };
assert.deepEqual(withModelLimits(newModel, { limit: { context: 400_000, output: 64_000 } }), { ...newModel, contextWindow: 400_000, maxTokens: 64_000 }, "a new model follows metadata");
assert.equal(withModelLimits({ ...newModel, id: "gpt-6.3-astra", contextWindow: 1_050_000, maxTokens: 128_000 }, { limit: { context: 900_000 } }).contextWindow, 1_050_000, "the documented figure outranks metadata");
console.log("ok: metadata limits cover models newer than this build");
