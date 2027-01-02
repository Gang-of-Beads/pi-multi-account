import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin, { type Chain } from "../web/chains-plugin.ts";
import { dropIndex, moved } from "../web/rungs.ts";
import { operationsFor } from "../web/server-plugin.ts";

// Uneven rungs (48, 48, 90): a rung changes place once its leading edge crosses a neighbour's middle.
const boxes = [{ top: 0, bottom: 48 }, { top: 48, bottom: 96 }, { top: 96, bottom: 186 }];
assert.deepEqual([0, 23, 25, 92, 138].map((by) => dropIndex(boxes, 0, by)), [0, 0, 1, 1, 2], "dragged down");
assert.deepEqual([0, -23, -25, -71, -96].map((by) => dropIndex(boxes, 2, by)), [2, 2, 1, 1, 0], "a tall rung held at the very top still becomes first");
assert.deepEqual([moved(["a", "b", "c"], 0, 2), moved(["a", "b", "c"], 2, 0)], [["b", "c", "a"], ["c", "a", "b"]]);
console.log("ok: a dragged rung lands where it was dropped");

const dir = mkdtempSync(join(tmpdir(), "pma-web-chains-"));
process.env.PI_MULTI_ACCOUNT_CHAINS_FILE = join(dir, "chains.json");
const ops = operationsFor((async () => { throw new Error("no CLI here"); }) as never, dir);
const signal = AbortSignal.timeout(5000);
const run = (name: string, input: unknown): Promise<unknown> => Promise.resolve(ops[name]!(input as never, { signal } as never));
await run("chains.save", { name: "prod", targets: [{ provider: "anthropic", accounts: ["work"] }, { provider: "openai" }], models: [], create: true });
await assert.rejects(run("chains.save", { name: "prod", targets: [], models: [], create: true }), /already a chain/);
assert.equal(((await run("chains.list", {})) as Chain[])[0]!.targets.length, 2, "a second New chain of the same name keeps the first one's upstreams");
console.log("ok: creating a chain never overwrites one");

let model: any;
const template = (strings: TemplateStringsArray, ...values: unknown[]) => ({ strings, values });
const active = await plugin.activate({
	html: template, svg: template,
	ui: { renderList: (next: unknown) => { model = next; }, renderButton: (button: unknown) => button },
	callOperation: async (name: string, input: unknown) => (name === "accounts.list" ? { families: [{ provider: "openai", label: "OpenAI", accounts: [] }] } : run(name, input)),
} as never) as any;
const panel = active.contributions.globalPanels[0];
const draw = () => { panel.render({ host: { requestRender: () => undefined } }); return model; };
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
/** Every template value under a node, to press what the page drew. */
const flat = (node: any): any[] => (Array.isArray(node) ? node.flatMap(flat) : node?.values ? node.values.flatMap(flat) : [node]);
draw();
await settle();
assert.deepEqual(draw().groups[0].rows.map((row: any) => [row.title, row.detail, row.status.label]), [["prod/*", "anthropic · work → openai · active account", "2 upstreams"]]);

model.groups[0].headingAction.run();
const type = (value: string) => { const handler = flat(draw().groups[0].rows[0].expansion.body()).find((value) => typeof value === "function"); handler({ target: { value } }); };
const press = (label: string) => flat(draw().groups[0].rows[0].expansion.body()).find((value) => value?.label === label).run();
type("openai");
press("Create");
await settle();
assert.ok(flat(draw().groups[0].rows[0].expansion.body()).some((value) => /already a provider/.test(String(value))), "a chain may not shadow a provider");
type("spare");
press("Create");
await settle();
const spare = draw().groups[0].rows.find((row: any) => row.title === "spare/*");
assert.deepEqual([spare.status.label, spare.expansion.expanded], ["empty", true], "a new chain opens, ready for its first upstream");

// prod → spare, then spare → prod is a loop: refused, and the page shows what is stored.
await run("chains.save", { name: "prod", targets: [{ chain: "spare" }], models: [] });
const pick = flat(spare.expansion.body()).filter((value) => typeof value === "function")[0];
pick({ target: { value: JSON.stringify({ chain: "prod" }) } });
await settle();
const refused = draw().groups[0].rows.find((row: any) => row.title === "spare/*");
assert.deepEqual([refused.status.label, refused.detail], ["not saved", "Add an upstream to start using it"]);
assert.ok(flat(refused.expansion.body()).some((value) => /loop/.test(String(value))));
console.log("ok: a refused change is explained and rolled back");
