/**
 * The extension inside a real pi: sessions, model registry, settings and provider streams are pi's
 * own, several sessions share one process and one runtime as in PI WEB, and only the vendors answer
 * from here.
 *
 * The other tests hand the extension a stand-in for pi that accepts any call. Three features passed
 * those and never worked in pi: a session whose account was gone called a `ctx.setModel` that pi does
 * not have (#14, #16), a named pool was registered in a form that lists no models, and chains and
 * routes sent the vendor the placeholder key pi had resolved for them.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";

const agentDir = mkdtempSync(join(tmpdir(), "pi-multi-account-host-"));
const cwd = join(agentDir, "project");
mkdirSync(cwd);
Object.assign(process.env, { HOME: agentDir, PI_CODING_AGENT_DIR: agentDir, PI_MULTI_ACCOUNT_AUTO_IMPORT: "0", PI_MULTI_ACCOUNT_LOG_FILE: join(agentDir, "pma.log") });
for (const name of ["PI_OFFLINE", "ANTHROPIC_API_KEY", "ANTHROPIC_OAUTH_TOKEN", "COPILOT_GITHUB_TOKEN", "XAI_API_KEY"]) delete process.env[name];

const MODEL = "claude-sonnet-4-6";
const write = (name: string, value: unknown): void => writeFileSync(join(agentDir, name), JSON.stringify(value, null, 2));
const read = (name: string): any => JSON.parse(readFileSync(join(agentDir, name), "utf8"));
const account = (name: string) => ({ type: "oauth", access: `sk-ant-oat01-${name}`, refresh: `refresh-${name}`, expires: 4102444800000 });
write("pi-accounts.json", { version: 1, providers: { anthropic: { active: "work", accounts: { cc: account("cc"), work: account("work"), spare: account("spare") } } } });
write("pi-multi-account-pools.json", { version: 1, pools: [{ name: "team", accounts: ["cc", "work"] }] });
write("pi-multi-account-chains.json", { version: 1, chains: [{ name: "backup", targets: [{ provider: "anthropic", accounts: ["cc", "work"] }], models: [] }] });
write("pi-multi-account-routes.json", { version: 1, routes: [{ id: "daily", mode: "order", targets: [{ provider: "anthropic", account: "cc", model: MODEL }, { provider: "anthropic", account: "work", model: MODEL }] }] });
write("settings.json", { retry: { baseDelayMs: 10 }, defaultProvider: "anthropic-cc", defaultModel: MODEL, enabledModels: [`anthropic-cc/${MODEL}`, `anthropic-work/${MODEL}`], modelThinkingLevels: { [`anthropic-cc/${MODEL}`]: "low" }, compaction: { modelOverrides: { [`anthropic-cc/${MODEL}`]: { reserveTokens: 20000 } } } });

// What `pi update --models` keeps: a model newer than pi-ai's own list. Copilot's own list cannot be read here.
const listed = { ...getBuiltinModels("github-copilot")[0]!, id: "only-in-the-overlay" };
write("models-store.json", { "github-copilot": { models: [listed], lastModified: 4102444800000, checkedAt: Date.now() } });
write("auth.json", { "github-copilot": { type: "oauth", access: "tid=x", refresh: "r", expires: 4102444800000 } });

// A provider of the user's own whose id only looks like an account's.
write("models.json", { providers: { "anthropic-proxy": { baseUrl: "https://api.anthropic.com", apiKey: "sk-ant-oat01-proxy", api: "anthropic-messages", models: [{ id: MODEL, name: MODEL, reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200000, maxTokens: 8192 }] } } });

// Another extension, which picks the model as a turn starts.
writeFileSync(join(agentDir, "picker.ts"), `export default (pi) => pi.on("turn_start", (_event, ctx) => globalThis.pickOnTurnStart?.(pi, ctx));`);

/** Accounts the vendor turns away, and how. */
const refusals = new Map<string, { status: number; body: unknown }>();
/** While set, a request waits for it before it is answered. */
let held: { arrived: () => void; released: Promise<void> } | undefined;
/** What a refresh token is exchanged for. Unset, the endpoint cannot be reached. */
let renewal: { access_token: string; refresh_token: string; expires_in: number } | undefined;
const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "x-should-retry": "false" } });
const vendors = (async (input: unknown, init?: RequestInit) => {
	const url = new URL(typeof input === "string" || input instanceof URL ? String(input) : (input as Request).url);
	const key = new Headers(init?.headers);
	const who = (key.get("authorization") ?? key.get("x-api-key") ?? "").replace(/^Bearer /u, "").replace("sk-ant-oat01-", "");
	if (url.pathname === "/v1/models" && url.host === "api.anthropic.com") return json({ data: [MODEL, "claude-only-the-vendor-lists"].map((id) => ({ id, display_name: id })), has_more: false });
	if (url.pathname.endsWith("/oauth/token") && renewal !== undefined) return json(renewal);
	if (url.pathname !== "/v1/messages" || url.host !== "api.anthropic.com") throw new TypeError("fetch failed");
	const refused = refusals.get(who);
	held?.arrived();
	await held?.released;
	if (refused?.status === 200) return new Response(`event: error\ndata: ${JSON.stringify(refused.body)}\n\n`, { headers: { "content-type": "text/event-stream" } });
	if (refused) return json(refused.body, refused.status);
	const events = [
		{ type: "message_start", message: { id: "m", type: "message", role: "assistant", model: MODEL, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: `served by ${who}` } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
		{ type: "message_stop" },
	];
	return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}) as typeof fetch;
globalThis.fetch = vendors;

const { createAgentSessionFromServices, createAgentSessionServices, ModelRuntime, SessionManager } = await import("@earendil-works/pi-coding-agent");
const { LocklessReadAccountStore } = await import("../src/account-store.ts");
const { sendPoolBack } = await import("../src/core/pool-start.ts");
const store = new LocklessReadAccountStore();
const modelRuntime = await ModelRuntime.create();

/** `early` is sent before the extension has started, and `typed` while it starts, as pi's terminal lets a reader do. */
async function open(sessionManager = SessionManager.inMemory(cwd), { model, mode = "rpc", early, typed }: { model?: string; mode?: "rpc" | "print"; early?: string; typed?: string } = {}) {
	const services = await createAgentSessionServices({ cwd, agentDir, modelRuntime, resourceLoaderOptions: { additionalExtensionPaths: [fileURLToPath(new URL("../src/index.ts", import.meta.url)), join(agentDir, "picker.ts")], noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true } });
	assert.deepEqual(services.resourceLoader.getExtensions().errors, []);
	const { session } = await createAgentSessionFromServices({ services, sessionManager, tools: [], ...(model === undefined ? {} : { model: modelRuntime.getModel(model, MODEL) as never }) });
	const told: string[] = [];
	const status = new Map<string, string | undefined>();
	const answers: string[] = [];
	/** Questions put to the reader; each waits until it is answered or withdrawn. */
	const asked: { title: string; text: string; answer: (yes: boolean) => void; withdrawn: boolean }[] = [];
	const confirm = (title: string, text: string, { signal }: { signal?: AbortSignal } = {}): Promise<boolean> => {
		if (signal === undefined) return Promise.resolve(true);
		return new Promise((answer) => {
			const question = { title, text, answer, withdrawn: false };
			asked.push(question);
			signal.addEventListener("abort", () => { question.withdrawn = true; answer(false); });
		});
	};
	const pick = async (_title: string, options: string[]): Promise<string | undefined> => {
		const wanted = answers.shift();
		return options.find((option) => option === wanted) ?? options.find((option) => wanted !== undefined && option.includes(wanted));
	};
	const ui: Record<string, unknown> = { select: pick, input: async () => answers.shift(), confirm, notify: (message: string) => told.push(message), setStatus: (name: string, text: string | undefined) => status.set(name, text) };
	const bound = session.bindExtensions({ mode, uiContext: new Proxy(ui, { get: (target, name) => target[name as string] ?? (() => undefined) }) as never });
	if (early !== undefined) await session.prompt(early);
	if (typed !== undefined) await new Promise((resolve) => setImmediate(resolve)).then(() => session.prompt(typed));
	await bound;
	return {
		session, told, status, asked,
		at: () => `${session.model?.provider}/${session.model?.id}`,
		async use(provider: string, id = MODEL) {
			const model = modelRuntime.getModel(provider, id);
			assert.ok(model, `pi lists ${provider}/${id}`);
			await session.setModel(model as never);
		},
		async menu(...choices: string[]) {
			answers.push(...choices);
			await session.prompt("/accounts");
			assert.deepEqual(answers, [], "the menu asked every question");
		},
		async close() {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			session.dispose();
		},
		async ask(text: string) {
			await session.prompt(text);
			const last = session.messages.at(-1) as { content?: { text?: string }[]; errorMessage?: string };
			return last.errorMessage ?? last.content?.map((part) => part.text).join("") ?? "";
		},
	};
}
/** A session as it is found on disk, with the thinking level it was set to. Its replies are recorded under the vendor's own id. */
function recorded(provider: string, id: string, answeredBy = "anthropic", model = MODEL) {
	const manager = SessionManager.inMemory(cwd);
	manager.appendModelChange(provider, id);
	manager.appendThinkingLevelChange("minimal");
	manager.appendMessage({ role: "user", content: [{ type: "text", text: "hello" }], timestamp: Date.now() });
	manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "hi" }], provider: answeredBy, model, api: "anthropic-messages", stopReason: "stop", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, timestamp: Date.now() } as never);
	return manager;
}
async function until(test: () => boolean, what: string): Promise<void> {
	for (const end = Date.now() + 10_000; !test(); await new Promise((resolve) => setTimeout(resolve, 25))) assert.ok(Date.now() < end, `timed out waiting for ${what}`);
}

const a = await open();
const b = await open(recorded("anthropic-cc", MODEL));
const follower = await open();
const proxied = await open();
await a.use("anthropic-cc");
assert.equal(b.at(), `anthropic-cc/${MODEL}`);
await follower.use("anthropic");
await proxied.use("anthropic-proxy");
assert.ok(modelRuntime.getModel("github-copilot", listed.id), "a model pi itself lists stays when the vendor's list cannot be read (#18)");
console.log("ok: a model only pi's own catalogue knows is kept");

// A pool, a chain and a route answer as the account they stand for, and a spent one is passed over whatever status says so.
for (const [provider, id] of [["team", MODEL], ["backup", MODEL], ["pma", "daily"]] as const) {
	const s = await open();
	await s.use(provider, id);
	assert.equal(await s.ask("hello"), "served by cc", `${provider} sends the account's own key`);
	refusals.set("cc", { status: 400, body: { type: "error", error: { type: "invalid_request_error", message: "You're out of extra usage. Add more at claude.ai/settings/usage and keep going." } } });
	assert.equal(await s.ask("again"), "served by work", `${provider} moves on from a spent plan answered as a 400`);
	assert.match(s.told.join("\n"), /cc"? hit its account limit; trying .*work"? next/u, `${provider} says which account was spent`);
	assert.deepEqual(b.told, [], "and says so in the session whose request it was, not in another");
	refusals.clear();
	await s.close();
}
console.log("ok: pools, chains and routes send the account's key and pass over a spent one");

// A switch reaches a session that follows the active account, and a turn that failed on the old one says so.
refusals.set("work", { status: 429, body: { type: "error", error: { type: "rate_limit_error", message: "You've hit your weekly limit. Resets at 3am." } } });
assert.match(await follower.ask("hello"), /weekly limit/u);
await a.menu("Switch active account", "Anthropic", "cc");
await until(() => follower.status.get("pi-multi-account")?.startsWith("anthropic: cc") === true, "the other session's footer");
await until(() => follower.status.get("pma-stale") !== undefined, "the note on the failed turn");
assert.equal(follower.status.get("pma-stale"), "last turn failed on work; now cc — send again to retry on it");
/** The last message, which is a plain text while the offer to try again is being taken up. */
const reply = (s: typeof a): string => {
	const { content } = s.session.messages.at(-1) as { content?: string | { text?: string }[] };
	return typeof content === "string" ? content : (content ?? []).map((part) => part.text).join("");
};
await until(() => follower.asked.length === 1, "the offer to try again");
assert.deepEqual([follower.asked[0]!.title, follower.asked[0]!.text], ["Try the last turn again?", 'It failed on "work". This session now uses "cc".']);
assert.deepEqual([a.asked.length, b.asked.length], [0, 0], "only the session whose turn failed is asked");
const said = follower.session.messages.filter((message) => message.role === "user").length;
follower.asked[0]!.answer(true);
await until(() => reply(follower) === "served by cc", "the turn to be answered by the account in use");
await follower.session.waitForIdle();
assert.equal(follower.session.messages.filter((message) => message.role === "user").length, said, "the message is not sent a second time");
assert.equal(follower.status.get("pma-stale"), undefined, "an answered turn clears the note");
// Sending something answers the question, and so does going back to the account that failed.
await a.menu("Switch active account", "Anthropic", "work");
await until(() => follower.status.get("pi-multi-account")?.startsWith("anthropic: work") === true, "the footer");
assert.match(await follower.ask("hello"), /weekly limit/u);
await a.menu("Switch active account", "Anthropic", "cc");
await until(() => follower.asked.length === 2, "the second offer");
await a.menu("Switch active account", "Anthropic", "work");
await until(() => follower.asked[1]!.withdrawn, "the offer to be withdrawn");
await a.menu("Switch active account", "Anthropic", "cc");
await until(() => follower.asked.length === 3, "the third offer");
assert.equal(await follower.ask("again"), "served by cc");
assert.ok(follower.asked[2]!.withdrawn, "a message sent instead answers it");
// A plan may also run out once the vendor has started to answer, where the headers say nothing was wrong.
await a.menu("Switch active account", "Anthropic", "work");
await until(() => follower.status.get("pi-multi-account")?.startsWith("anthropic: work") === true, "the footer");
refusals.set("work", { status: 200, body: { type: "error", error: { type: "rate_limit_error", message: "You've hit your weekly limit." } } });
assert.match(await follower.ask("hello"), /weekly limit/u);
await a.menu("Switch active account", "Anthropic", "cc");
await until(() => follower.asked.length === 4, "the offer after a failure in the stream");
follower.asked[3]!.answer(false);
await a.menu("Switch active account", "Anthropic", "spare");
await until(() => follower.status.get("pma-stale")?.includes("now spare") === true, "the note");
await a.menu("Switch active account", "Anthropic", "cc");
await until(() => follower.status.get("pma-stale")?.includes("now cc") === true, "the note");
assert.equal(follower.asked.length, 4, "no is no");
// A move in the session tree that leaves the failed turn behind withdraws the offer, and coming back makes it again.
await a.menu("Switch active account", "Anthropic", "work");
await until(() => follower.status.get("pi-multi-account")?.startsWith("anthropic: work") === true, "the footer");
assert.match(await follower.ask("hello"), /weekly limit/u);
const failedAt = follower.session.sessionManager.getLeafId()!;
await a.menu("Switch active account", "Anthropic", "cc");
await until(() => follower.asked.length === 5, "the offer on this branch");
const answered = follower.session.sessionManager.getEntries().filter((entry) => entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason === "stop").at(-1)!;
await follower.session.navigateTree(answered.id);
await until(() => follower.asked[4]!.withdrawn, "the offer to be withdrawn on a branch that did not fail");
assert.equal(follower.status.get("pma-stale"), undefined);
await follower.session.navigateTree(failedAt);
await until(() => follower.asked.length === 6, "the offer on the branch that failed");
follower.asked[5]!.answer(false);
// A model picked while the answer is still coming is not the one that failed. Pi does not try this failure again by itself.
const SPENT = { status: 400, body: { type: "error", error: { type: "invalid_request_error", message: "You're out of extra usage. Add more at claude.ai/settings/usage and keep going." } } };
refusals.set("work", SPENT);
const hopper = await open();
await hopper.use("anthropic-work");
let release!: () => void;
const arrived = new Promise<void>((resolve) => { held = { arrived: resolve, released: new Promise((done) => { release = done; }) }; });
const turn = hopper.ask("hello");
await arrived;
await hopper.use("anthropic-cc");
held = undefined;
release();
assert.match(await turn, /out of extra usage/u);
await until(() => hopper.asked.length === 1, "the offer on the model picked meanwhile");
assert.equal(hopper.asked[0]!.text, 'It failed on "work". This session now uses "cc".');
// Nor is one that failed since on a pool, whose failures are its own to report.
refusals.set("cc", SPENT);
await hopper.use("team");
assert.match(await hopper.ask("hello"), /out of extra usage/u);
await hopper.use("anthropic-cc");
await new Promise((resolve) => setTimeout(resolve, 200));
assert.deepEqual([hopper.asked.length, hopper.status.get("pma-stale")], [1, undefined]);
// A pool asks again for the same reply, which is not the model's that was picked by then.
refusals.delete("work");
sendPoolBack("team");
await hopper.use("team");
const turns = (): { account?: string }[] => readFileSync(join(agentDir, "pi-multi-account-activity.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
const counted = turns().length;
const asking = new Promise<void>((resolve) => { held = { arrived: resolve, released: new Promise((done) => { release = done; }) }; });
const pooled = hopper.ask("hello");
await asking;
await hopper.use("anthropic-spare");
held = undefined;
release();
assert.equal(await pooled, "served by work");
await until(() => turns().length > counted, "the turn to be counted");
assert.equal(turns().at(-1)!.account, "work");
// The model another extension picked as the turn started is the one that is asked.
Object.assign(globalThis, { pickOnTurnStart: (pi: { setModel(model: unknown): Promise<boolean> }, ctx: { sessionManager: { getSessionId(): string } }) => (ctx.sessionManager.getSessionId() === hopper.session.sessionManager.getSessionId() ? pi.setModel(modelRuntime.getModel("anthropic-work", "claude-only-the-vendor-lists")) : undefined) });
assert.equal(await hopper.ask("hello"), "served by work");
await until(() => turns().length > counted + 1, "the turn to be counted");
assert.equal(turns().at(-1)!.account, "work");
Object.assign(globalThis, { pickOnTurnStart: undefined });
await hopper.close();
refusals.clear();
// A turn can fail before its request goes out, and is not the account's that answered the one before.
assert.equal(await follower.ask("hello"), "served by cc");
await store.updateProviderAsync("anthropic", async (state) => ({ active: "lapsed", accounts: { ...state.accounts, lapsed: { ...account("lapsed"), expires: 1 } } } as typeof state));
await until(() => follower.status.get("pi-multi-account")?.startsWith("anthropic: lapsed") === true, "the footer");
assert.doesNotMatch(await follower.ask("hello").catch((error: Error) => error.message), /served by/u);
await a.menu("Switch active account", "Anthropic", "cc");
await until(() => follower.asked.length === 7, "the offer after a token that could not be renewed");
assert.equal(follower.asked[6]!.text, 'It failed on "lapsed". This session now uses "cc".');
follower.asked[6]!.answer(false);
await store.updateProviderAsync("anthropic", async ({ active, accounts: { lapsed: _lapsed, ...accounts } }) => ({ active, accounts } as never));
console.log("ok: a switch reaches every session, and a failed turn is named and offered again");

// A rename takes every session pinned to the account along, and everything on disk that names it.
await a.menu("Rename account", "Anthropic", "cc", "personal");
for (const s of [a, b]) {
	await until(() => /Account "cc" is now "personal"/u.test(s.told.join("\n")), "the pinned session to move");
	assert.equal(s.at(), `anthropic-personal/${MODEL}`);
	assert.equal(await s.ask("after the rename"), "served by cc", "the same credential, under its new name");
}
assert.equal(b.session.thinkingLevel, "minimal", "a session keeps the thinking level it was set to");
assert.equal(modelRuntime.getModel("anthropic-cc", MODEL), undefined, "the old name cannot be chosen again");
assert.deepEqual(read("pi-multi-account-pools.json").pools[0].accounts, ["personal", "work"]);
assert.deepEqual(read("pi-multi-account-chains.json").chains[0].targets[0].accounts, ["personal", "work"]);
assert.equal(read("pi-multi-account-routes.json").routes[0].targets[0].account, "personal");
assert.equal(read("settings.json").defaultProvider, "anthropic-personal");
assert.deepEqual(read("settings.json").enabledModels, [`anthropic-personal/${MODEL}`, `anthropic-work/${MODEL}`]);
assert.deepEqual(Object.keys(read("settings.json").compaction.modelOverrides), [`anthropic-personal/${MODEL}`]);
console.log("ok: a rename moves every pinned session and every file that names the account");
await b.close();

// A session file that still says the old name is opened on the account it was pinned to.
const old = SessionManager.inMemory(cwd);
old.appendModelChange("anthropic-cc", MODEL);
const reopened = await open(old);
assert.equal(reopened.at(), `anthropic-personal/${MODEL}`);
assert.equal(await reopened.ask("hello"), "served by cc");

// pi goes by the last reply when it opens a session again, and that names the vendor.
for (const [provider, id] of [["backup", MODEL], ["team", MODEL], ["pma", "daily"]] as const) {
	const again = await open(recorded(provider, id, provider === "team" ? "team" : "anthropic"));
	assert.equal(again.at(), `${provider}/${id}`, "a session opened again is still on the model chosen for it");
	await again.close();
}
// Nor does a session go back to what it has left since. Pi does not record every choice: a move in the session tree leaves it on another branch.
for (const provider of ["backup", "team", "anthropic-personal"]) {
	const manager = recorded(provider, MODEL, provider === "team" ? "team" : "anthropic");
	const left = await open(manager);
	const before = manager.getLeafId()!;
	await left.use("anthropic-proxy");
	manager.branch(before);
	assert.equal(await left.ask("hello"), "served by proxy");
	await left.close();
	const again = await open(manager);
	assert.deepEqual([again.at(), again.told], [`anthropic-proxy/${MODEL}`, []], "the later choice stands");
	await again.close();
}
// The same for a session nothing was noted in, whether it left the account or only its model.
for (const [provider, id, reply, at] of [["anthropic-personal", MODEL, "anthropic-proxy", "anthropic-proxy"], ["anthropic", "an-earlier-model", "anthropic", "anthropic"]] as const) {
	const older = await open(recorded(provider, id, reply));
	assert.deepEqual([older.at(), older.told], [`${at}/${MODEL}`, []]);
	await older.close();
}
// A model picked while a reply was still to come is not that reply's, as when a pool fails over.
const during = recorded("anthropic", MODEL);
during.appendModelChange("anthropic-personal", MODEL);
during.appendMessage({ role: "assistant", content: [], provider: "anthropic-proxy", model: MODEL, api: "anthropic-messages", stopReason: "stop", timestamp: Date.now() } as never);
const picked = await open(during);
assert.equal(picked.at(), `anthropic-personal/${MODEL}`);
await picked.close();
// A message typed while the session is being put back on its model waits for that. One sent before, as another
// extension may, runs on the model pi fell back to, which nobody chose.
const hasty = recorded("anthropic-work", MODEL);
for (const sent of [{ typed: "hello" }, { early: "hello" }, {}]) {
	const s = await open(hasty, sent);
	assert.equal(s.at(), `anthropic-work/${MODEL}`);
	if (sent.typed !== undefined) assert.equal(reply(s), "served by work");
	await s.close();
}
// A reload leaves the session on the model it has, also where a move in the session tree went back before that choice.
const tree = recorded("anthropic-work", MODEL);
const reloaded = await open(tree);
const earlier = tree.getLeafId()!;
await reloaded.use("anthropic-spare");
tree.branch(earlier);
await reloaded.session.reload();
assert.deepEqual([reloaded.at(), reloaded.told], [`anthropic-spare/${MODEL}`, []]);
await reloaded.close();
// A router's model is answered by a real one, and stays selected.
modelRuntime.registerVirtualModel({ provider: "anthropic", id: "auto", name: "Auto", route: () => ({ model: modelRuntime.getModel("anthropic", MODEL) as never, thinkingLevel: "off" }) });
const routed = await open(recorded("anthropic", "auto"));
assert.equal(routed.at(), "anthropic/auto");
assert.equal(modelRuntime.getModel("team", "auto"), undefined, "a pool does not offer what it cannot ask");
await routed.close();
// The level asked for on the command line wins over the session's own.
process.argv.push("--thinking", "high");
const deep = await open(recorded("anthropic-personal", MODEL));
assert.deepEqual([deep.at(), deep.session.thinkingLevel], [`anthropic-personal/${MODEL}`, "high"]);
process.argv.splice(-2);
await deep.close();
// A subagent starts from a copy of its parent's conversation, with a model of its own.
const child = await open(recorded("backup", MODEL), { model: "anthropic-proxy", mode: "print" });
assert.equal(child.at(), `anthropic-proxy/${MODEL}`);
assert.equal(await child.ask("hello"), "served by proxy");
await child.close();
// A turn that reached no account names no vendor, which is no reason to leave the pool.
const failed = recorded("team", MODEL, "team");
failed.appendMessage({ role: "assistant", content: [], stopReason: "error", errorMessage: "every account failed", timestamp: Date.now() } as never);
const kept = await open(failed);
assert.equal(kept.at(), `team/${MODEL}`);
await kept.close();
// The saved default can be the same account with another model, and pi has no Codex login of its own to go back to.
const [standard, chosen] = getBuiltinModels("openai-codex").map((model) => model.id) as [string, string];
await store.updateProviderAsync("openai-codex", async () => ({ active: "one", accounts: { one: account("one") } } as never));
await until(() => modelRuntime.hasConfiguredAuth("codex-one"), "the Codex account");
const settings = read("settings.json");
write("settings.json", { ...settings, defaultProvider: "codex-one", defaultModel: standard });
for (const [selected, early] of [[chosen], [standard], [chosen, "hello"]] as const) {
	const same = await open(recorded("codex-one", selected, "openai-codex", chosen), { early });
	assert.equal(same.at(), `codex-one/${chosen}`);
	await same.close();
}
write("settings.json", settings);
for (const [provider, id] of [["backup", "no-such-model"], ["anthropic-nobody", MODEL]] as const) {
	const without = await open(recorded(provider, id));
	assert.ok(without.told.some((line) => line.includes(`was on ${provider}/${id}, which is not available; it now uses anthropic`)), "a session that cannot have its model back says which one it has");
	await without.close();
}
const settled = recorded("anthropic-nobody", MODEL);
for (const [told, message] of [[1, undefined], [1, "hello"], [0, undefined]] as const) {
	const s = await open(settled);
	assert.equal(s.told.length, told, "said until a message is sent on the model it has now");
	if (message !== undefined) assert.equal(await s.ask(message), "served by cc");
	await s.close();
}
// An id that only looks like an account's may be another extension's, which has not registered it yet.
write("settings.json", { ...settings, defaultProvider: "anthropic-elsewhere" });
await (await open()).close();
assert.equal(read("settings.json").defaultProvider, "anthropic-elsewhere");
write("settings.json", settings);

// What a session is on may be deleted in another one or in a shell. It goes on with the first account that one named.
const POOLS = "pi-multi-account-pools.json";
const onTeam = await open();
await onTeam.use("team");
const pools = read(POOLS).pools;
writeFileSync(join(agentDir, POOLS), "{");
await new Promise((resolve) => setTimeout(resolve, 600));
assert.deepEqual([onTeam.at(), onTeam.told], [`team/${MODEL}`, []], "a file that cannot be read deletes nothing");
write(POOLS, { version: 1, pools: [...pools, { name: "later", accounts: ["work"] }] });
await until(() => modelRuntime.getModel("later", MODEL) !== undefined, "a pool made elsewhere");
await onTeam.close();
for (const [provider, id, what, drop] of [
	["team", MODEL, 'Pool "team"', () => write(POOLS, { version: 1, pools: [] })],
	["backup", MODEL, 'Chain "backup"', () => write("pi-multi-account-chains.json", { version: 1, chains: [] })],
	["pma", "daily", 'Route "daily"', () => write("pi-multi-account-routes.json", { version: 1, routes: [] })],
] as const) {
	const s = await open();
	await s.use(provider, id);
	drop();
	await until(() => s.told.length > 0, `the session on ${what}`);
	assert.deepEqual(s.told, [`${what} was deleted; this session now uses anthropic-personal/${MODEL}.`]);
	assert.equal(await s.ask("hello"), "served by cc");
	await s.close();
}
// The pool of the vendor's own name stands in front of the active account, which answers again without it.
write(POOLS, { version: 1, pools: [{ name: "anthropic", accounts: ["work"] }] });
const fronted = await open();
await fronted.use("anthropic");
assert.equal(await fronted.ask("hello"), "served by work");
const offered = (): string[] => modelRuntime.getModels("anthropic").map((model) => model.id).sort();
const catalogue = offered();
assert.ok(catalogue.includes("claude-only-the-vendor-lists"));
write(POOLS, { version: 1, pools: [{ name: "anthropic", accounts: ["work", "personal"] }] });
await new Promise((resolve) => setTimeout(resolve, 600));
assert.deepEqual(offered(), catalogue, "an edit elsewhere takes no model away");
await fronted.session.prompt("/pool-remove anthropic personal");
assert.deepEqual(read(POOLS).pools, [{ name: "anthropic", accounts: ["work"] }]);
assert.deepEqual(offered(), catalogue, "nor does one in the session");
write(POOLS, { version: 1, pools: [] });
await new Promise((resolve) => setTimeout(resolve, 600));
assert.equal(await fronted.ask("hello"), "served by cc");
assert.deepEqual([fronted.at(), fronted.told], [`anthropic/${MODEL}`, ['Removed from "anthropic": personal.']], "nothing is said of a model that stays");
await fronted.close();
console.log("ok: a session whose pool, chain or route is deleted goes on with an account that one named");

// A removal leaves a pinned session following the active account, told once; removing the active one makes another active first.
const gone = (s: typeof a, name: string): number => s.told.filter((line) => line.includes(`Account "${name}" is gone; this session now follows the active account`)).length;
await reopened.use("anthropic-spare");
write("settings.json", { ...settings, defaultProvider: "anthropic-spare" });
await a.menu("Remove account", "Anthropic", "spare");
assert.equal(read("settings.json").defaultProvider, "anthropic", "pi does not start on an id nobody registers any more");
await until(() => gone(reopened, "spare") > 0, "the session whose account was removed");
assert.equal(reopened.at(), `anthropic/${MODEL}`);
await a.menu("Switch active account", "Anthropic", "work");
await reopened.use("anthropic-work");
await a.menu("Remove account", "Anthropic", "work");
await until(() => gone(reopened, "work") > 0, "the session whose active account was removed");
assert.equal(reopened.at(), `anthropic/${MODEL}`);
assert.equal(read("pi-accounts.json").providers.anthropic.active, "personal");
assert.equal(await reopened.ask("hello"), "served by cc");
assert.deepEqual([gone(reopened, "spare"), gone(reopened, "work")], [1, 1], "each told once");

// A new account under an old name is its own: when it goes, its sessions are not sent to the one renamed away from it.
await store.updateProviderAsync("anthropic", async (state) => ({ ...state, accounts: { ...state.accounts, cc: account("newcomer") } } as typeof state));
await until(() => modelRuntime.getModel("anthropic-cc", MODEL) !== undefined && modelRuntime.hasConfiguredAuth("anthropic-cc"), "the new account");
await reopened.use("anthropic-cc");
assert.equal(await reopened.ask("hello"), "served by newcomer");
await a.menu("Remove account", "Anthropic", "cc");
await until(() => gone(reopened, "cc") > 0, "the session whose new account was removed");
assert.equal(reopened.at(), `anthropic/${MODEL}`);
console.log("ok: a closed session follows a rename, and a removed account leaves its session on the active one");

// A name given again is another account: what was renamed to it, and then removed, does not lead there.
await store.updateProviderAsync("anthropic", async (state) => ({ active: "main", accounts: { ...state.accounts, main: account("main") } } as typeof state));
await a.menu("Rename account", "Anthropic", "personal", "mine");
await a.menu("Remove account", "Anthropic", "mine");
await store.updateProviderAsync("anthropic", async (state) => ({ ...state, accounts: { ...state.accounts, mine: account("stranger") } } as typeof state));
write("settings.json", { defaultProvider: "anthropic", defaultModel: MODEL });
await until(() => modelRuntime.getModel("anthropic-mine", MODEL) !== undefined && modelRuntime.hasConfiguredAuth("anthropic-mine"), "the new account");
const stray = await open(recorded("anthropic-personal", MODEL));
assert.notEqual(stray.at(), `anthropic-mine/${MODEL}`);
assert.notEqual(await stray.ask("hello"), "served by stranger");
await stray.close();
console.log("ok: a new account under a removed one's name is not its successor");

assert.equal(proxied.at(), `anthropic-proxy/${MODEL}`);
assert.equal(await proxied.ask("hello"), "served by proxy");

// The active account's token ran out while nobody used it. The first request of a session waits for the new one.
renewal = { access_token: "sk-ant-oat01-renewed", refresh_token: "refresh-renewed", expires_in: 3600 };
await store.updateProviderAsync("anthropic", async () => ({ active: "main", accounts: { main: { ...account("main"), expires: 1 } } } as never));
const late = await open(SessionManager.inMemory(cwd), { model: "anthropic" });
assert.equal(await late.ask("hello"), "served by renewed");
await late.close();
console.log("ok: a token that ran out is renewed before the first request");
assert.deepEqual(proxied.told, [], "a provider that only looks like an account's alias is left alone");
console.log("ok: a provider of the user's own is never taken for an account");

// With nothing left to follow, a pinned session is told so and sends nothing.
await a.use("anthropic-main");
await store.updateProviderAsync("anthropic", async () => ({ accounts: {} }));
await until(() => a.told.some((line) => line.includes('Account "main" is gone, and no other account is active')), "the session whose last account was removed");
for (const s of [a, follower]) assert.doesNotMatch(await s.ask("hello").catch((error: Error) => error.message), /served by/u, `${s.at()} has no account to answer with`);
console.log("ok: a session whose last account was removed stops");

for (const s of [a, follower, reopened, proxied]) await s.close();
process.exit(0);
