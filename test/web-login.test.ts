import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "node:test";

// Sign-in from the page, against a scripted provider: what the page sees at each step, and what is saved.
const dir = mkdtempSync(join(tmpdir(), "pma-weblogin-"));
process.env.PI_CODING_AGENT_DIR = dir;
const stored = { type: "oauth", access: "old-access", refresh: "old-refresh", expires: 1, label: "Work Max", subscriptionType: "max" };
writeFileSync(join(dir, "pi-accounts.json"), JSON.stringify({ version: 1, providers: { anthropic: { active: "personal", accounts: { personal: { type: "oauth", access: "p", refresh: "p", expires: 1 }, work: stored } } } }));
const module = await import("../src/web-login.ts");
const { loginState, answerLogin, cancelLogin, resetLoginsForTesting } = module;
/** Every start names the page's agent dir; the store is read and written there. */
const startLogin = (request: Omit<Parameters<typeof module.startLogin>[0], "agentDir">) => module.startLogin({ ...request, agentDir: dir });
const store = (): { active?: string; accounts: Record<string, Record<string, unknown>> } => (JSON.parse(readFileSync(join(dir, "pi-accounts.json"), "utf8")) as { providers: { anthropic: { active?: string; accounts: Record<string, Record<string, unknown>> } } }).providers.anthropic;
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));
/** A terminal assertion must not race the flow: wait until it stops running. */
const done = async (id: string): Promise<void> => { for (let i = 0; i < 200 && loginState(id).status === "running"; i++) await new Promise((resolve) => setTimeout(resolve, 5)); };

/** A provider whose login shows a link, asks for a code, and answers with a credential (or throws). */
function scripted(result: (code: string) => Promise<Record<string, unknown>>) {
	return {
		id: "anthropic",
		displayName: "Anthropic",
		oauth: {
			login: async (interaction: { notify: (event: unknown) => void; prompt: (prompt: unknown) => Promise<string>; signal: AbortSignal }) => {
				interaction.notify({ type: "auth_url", url: "https://example.test/authorize", instructions: "approve, then paste" });
				const method = await interaction.prompt({ type: "select", message: "How?", options: [{ id: "browser", label: "Browser" }, { id: "copy_code", label: "Copy code" }] });
				assert.equal(method, "copy_code");
				const code = await interaction.prompt({ type: "manual_code", message: "Paste the code", placeholder: "code#state" });
				return result(code);
			},
		},
	} as never;
}

// Stop the real adapter before OAuth can make a request or open its callback server.
{
	const before = readFileSync(join(dir, "pi-accounts.json"), "utf8");
	const fetch = mock.method(globalThis, "fetch", async () => { throw new Error("Unexpected OAuth request"); });
	const listen = mock.method(Server.prototype, "listen", () => { throw new Error("Unexpected OAuth listener"); });
	try {
		const started = await startLogin({ provider: "openai-codex", name: "personal", mode: "add" });
		try {
			for (let i = 0; i < 200 && !loginState(started.id).prompt && loginState(started.id).status === "running"; i++) await settle();
			const view = loginState(started.id);
			assert.equal(view.provider, "openai-codex");
			assert.equal(view.prompt?.kind, "select");
			assert.match(view.prompt?.message ?? "", /Codex login method/);
		} finally {
			cancelLogin(started.id);
			await done(started.id);
		}
		assert.equal(loginState(started.id).status, "cancelled");
		assert.equal(fetch.mock.callCount(), 0);
		assert.equal(listen.mock.callCount(), 0);
		assert.equal(readFileSync(join(dir, "pi-accounts.json"), "utf8"), before);
	} finally {
		fetch.mock.restore();
		listen.mock.restore();
	}
	console.log("ok: the Codex entry loads Codex OAuth without network requests or listeners");
}

// Identically named OpenAI and Codex accounts remain distinct at save time.
{
	for (const provider of ["openai", "openai-codex"]) {
		const before = JSON.parse(readFileSync(join(dir, "pi-accounts.json"), "utf8")).providers.openai;
		const adapter = { id: provider, displayName: provider, oauth: { login: async () => ({ type: "oauth", access: `test-${provider}`, refresh: "test", expires: 9_999_999_999_999, label: provider, subscriptionType: "test" }) } } as never;
		const started = await startLogin({ provider, name: "personal", mode: "add", adapter });
		await done(started.id);
		assert.equal(loginState(started.id).status, "done");
		if (provider === "openai-codex") assert.deepEqual(JSON.parse(readFileSync(join(dir, "pi-accounts.json"), "utf8")).providers.openai, before, "Codex keeps the complete OpenAI provider record, including active selection and metadata");
	}
	const providers = JSON.parse(readFileSync(join(dir, "pi-accounts.json"), "utf8")).providers;
	assert.equal(providers.openai.accounts.personal.access, "test-openai");
	assert.equal(providers["openai-codex"].accounts.personal.access, "test-openai-codex");
	console.log("ok: Codex login preserves the existing OpenAI account");
}

// Re-sign-in: the link, the choice, the code; the account keeps its name, its metadata, and who is active.
{
	const fresh = { type: "oauth", access: "new-access", refresh: "new-refresh", expires: 9_999_999_999_999 };
	const started = await startLogin({ provider: "anthropic", name: "work", mode: "renew", adapter: scripted(async (code) => { assert.equal(code, "abc#xyz"); return fresh; }) });
	assert.equal(started.status, "running");
	await settle();
	let view = loginState(started.id);
	assert.equal(view.url, "https://example.test/authorize");
	assert.equal(view.instructions, "approve, then paste");
	assert.deepEqual(view.prompt, { kind: "select", message: "How?", options: [{ id: "browser", label: "Browser" }, { id: "copy_code", label: "Copy code" }] });
	answerLogin(started.id, "copy_code");
	await settle();
	view = loginState(started.id);
	assert.deepEqual(view.prompt, { kind: "manual_code", message: "Paste the code", placeholder: "code#state" });
	assert.throws(() => answerLogin("login-0-0", "x"), /no longer known/);
	answerLogin(started.id, "  abc#xyz  ");
	await done(started.id);
	view = loginState(started.id);
	assert.equal(view.status, "done");
	assert.equal(view.prompt, undefined);
	const saved = store();
	assert.equal(saved.active, "personal", "signing in is not switching");
	assert.equal(saved.accounts.work!.access, "new-access");
	assert.equal(saved.accounts.work!.label, "Work Max", "the account's metadata carries over");
	assert.equal(saved.accounts.personal!.access, "p", "other accounts are untouched");
	assert.throws(() => answerLogin(started.id, "late"), /not waiting/);
	console.log("ok: re-sign-in renews the account in place");
}

// A failed sign-in writes nothing and says why, without echoing a token.
{
	const before = readFileSync(join(dir, "pi-accounts.json"), "utf8");
	const started = await startLogin({ provider: "anthropic", name: "work", mode: "renew", adapter: scripted(async () => { throw new Error("OAuth state mismatch for sk-ant-oat01-SECRETSECRETSECRET"); }) });
	await settle();
	answerLogin(started.id, "copy_code");
	await settle();
	answerLogin(started.id, "bad#bad");
	await settle();
	const view = loginState(started.id);
	assert.equal(view.status, "failed");
	assert.match(view.error!, /OAuth state mismatch/);
	assert.doesNotMatch(view.error!, /SECRETSECRET/, "a token in the error is redacted");
	assert.equal(readFileSync(join(dir, "pi-accounts.json"), "utf8"), before, "nothing written");
	console.log("ok: a failed sign-in writes nothing");
}

// Cancel ends a waiting flow, even one whose provider never settles; nothing is written.
{
	const before = readFileSync(join(dir, "pi-accounts.json"), "utf8");
	const hanging = { id: "anthropic", displayName: "Anthropic", oauth: { login: () => new Promise(() => undefined) } } as never;
	const started = await startLogin({ provider: "anthropic", name: "spare", mode: "add", adapter: hanging });
	cancelLogin(started.id);
	await settle();
	assert.equal(loginState(started.id).status, "cancelled");
	assert.equal(loginState(started.id).error, undefined, "a cancel is not an error");
	assert.equal(readFileSync(join(dir, "pi-accounts.json"), "utf8"), before);
	console.log("ok: cancel ends even a provider that never answers");
}

// Adding saves a new account without switching to it; one flow per account at a time.
{
	const started = await startLogin({ provider: "anthropic", name: "spare", mode: "add", adapter: scripted(async () => ({ type: "oauth", access: "s", refresh: "s", expires: 9_999_999_999_999 })) });
	const again = await startLogin({ provider: "anthropic", name: "spare", mode: "add", adapter: scripted(async () => { throw new Error("must not run"); }) });
	assert.equal(again.id, started.id, "a second press joins the running flow");
	await settle();
	answerLogin(started.id, "copy_code");
	await settle();
	answerLogin(started.id, "code#state");
	await done(started.id);
	assert.equal(loginState(started.id).status, "done");
	assert.equal(store().accounts.spare!.access, "s");
	assert.equal(store().active, "personal");
	console.log("ok: adding saves a new account, one flow per account");
}

// An unset default means pi's own login, which is not signed in: the saved account becomes it.
{
	const file = join(dir, "pi-accounts.json");
	writeFileSync(file, JSON.stringify({ version: 1, providers: { anthropic: { accounts: { personal: { type: "oauth", access: "p", refresh: "p", expires: 1 } } } } }));
	const started = await startLogin({ provider: "anthropic", name: "spare", mode: "add", adapter: scripted(async () => ({ type: "oauth", access: "s", refresh: "s", expires: 9_999_999_999_999 })) });
	await settle();
	answerLogin(started.id, "copy_code");
	await settle();
	answerLogin(started.id, "code#state");
	await done(started.id);
	assert.equal(store().active, "spare", "the first stored account becomes the default");
	writeFileSync(file, JSON.stringify({ version: 1, providers: { anthropic: { active: "personal", accounts: { personal: { type: "oauth", access: "p", refresh: "p", expires: 1 } } } } }));
}

// What cannot be signed in from the page is refused before anything runs.
{
	const any = scripted(async () => ({}));
	await assert.rejects(startLogin({ provider: "anthropic", name: "personal", mode: "add", adapter: any }), /already has an account "personal"/);
	await assert.rejects(startLogin({ provider: "anthropic", name: "ghost", mode: "renew", adapter: any }), /no anthropic account "ghost"/);
	await assert.rejects(startLogin({ provider: "anthropic", name: "default", mode: "add", adapter: any }), /pi's own login/);
	await assert.rejects(startLogin({ provider: "anthropic", name: "../x", mode: "add", adapter: any }));
	await assert.rejects(startLogin({ provider: "radius", name: "x", mode: "add" }), /only in a session's \/accounts/);
	assert.throws(() => loginState("login-9-9"), /no longer known/);
	resetLoginsForTesting();
	console.log("ok: names and providers the page cannot sign in are refused");
}

// Errors never carry a token, whatever shape it has.
{
	const { reason } = await import("../src/web-login.ts");
	assert.equal(reason(new Error("bad key sk-ant-oat01-AbCdEf123456789 here")), "bad key sk-ant-oat01-<redacted> here");
	assert.equal(reason(new Error("ghu_abcdefghijklmnopqrstuvwxyz rejected")), "ghu_<redacted> rejected");
	assert.equal(reason(new Error("token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig_part-1 expired")), "token <redacted jwt> expired");
	assert.equal(reason(new Error("Bearer abc.def")), "Bearer <redacted>");
	assert.equal(reason(new Error("OAuth state mismatch")), "OAuth state mismatch");
	console.log("ok: sign-in errors are redacted");
}


// Two presses at once start one flow: the slot is claimed before the store is read.
{
	let runs = 0;
	const slow = { id: "anthropic", displayName: "Anthropic", oauth: { login: () => { runs++; return new Promise(() => undefined); } } } as never;
	const [a, b] = await Promise.allSettled([startLogin({ provider: "anthropic", name: "race", mode: "add", adapter: slow }), startLogin({ provider: "anthropic", name: "race", mode: "add", adapter: slow })]);
	await settle();
	assert.equal(runs, 1, "the provider's login ran once");
	assert.deepEqual([a.status, b.status].sort(), ["fulfilled", "rejected"]);
	assert.match(String((b.status === "rejected" ? b.reason : (a as PromiseRejectedResult).reason)), /is starting/);
	resetLoginsForTesting();
	console.log("ok: two presses at once start one flow");
}

// Whether to save is decided inside the lock: an account added or removed meanwhile is not overwritten or revived.
{
	const later = (code: string) => scripted(async () => {
		// While the reader was approving, someone else changed the store.
		const data = JSON.parse(readFileSync(join(dir, "pi-accounts.json"), "utf8")) as { providers: { anthropic: { accounts: Record<string, unknown> } } };
		if (code === "add") data.providers.anthropic.accounts.late = { type: "oauth", access: "theirs", refresh: "theirs", expires: 1 };
		else delete data.providers.anthropic.accounts.gone;
		writeFileSync(join(dir, "pi-accounts.json"), JSON.stringify(data));
		return { type: "oauth", access: "mine", refresh: "mine", expires: 9_999_999_999_999 };
	});
	const walk = async (id: string): Promise<void> => { await settle(); answerLogin(id, "copy_code"); await settle(); answerLogin(id, "c#s"); await settle(); };
	const added = await startLogin({ provider: "anthropic", name: "late", mode: "add", adapter: later("add") });
	await walk(added.id);
	assert.equal(loginState(added.id).status, "failed");
	assert.match(loginState(added.id).error!, /added elsewhere meanwhile; nothing was replaced/);
	assert.equal(store().accounts.late!.access, "theirs", "the other account is kept");
	const data = JSON.parse(readFileSync(join(dir, "pi-accounts.json"), "utf8")) as { providers: { anthropic: { accounts: Record<string, unknown> } } };
	data.providers.anthropic.accounts.gone = { type: "oauth", access: "g", refresh: "g", expires: 1 };
	writeFileSync(join(dir, "pi-accounts.json"), JSON.stringify(data));
	const renewed = await startLogin({ provider: "anthropic", name: "gone", mode: "renew", adapter: later("renew") });
	await walk(renewed.id);
	assert.match(loginState(renewed.id).error!, /removed meanwhile; nothing was saved/);
	assert.equal(store().accounts.gone, undefined, "a removed account is not brought back");
	console.log("ok: the save re-checks the store inside its lock");
}

// A flow that ends while a prompt is open takes no answer afterwards.
{
	const { mock } = await import("node:test");
	mock.timers.enable({ apis: ["setTimeout"] });
	try {
		const asking = { id: "anthropic", displayName: "Anthropic", oauth: { login: (interaction: { prompt: (p: unknown) => Promise<string> }) => interaction.prompt({ type: "manual_code", message: "code?" }) } } as never;
		const started = await startLogin({ provider: "anthropic", name: "idle", mode: "add", adapter: asking });
		await Promise.resolve();
		mock.timers.tick(15 * 60_000 + 1);
		mock.timers.reset();
		await settle();
		assert.equal(loginState(started.id).status, "failed");
		assert.match(loginState(started.id).error!, /no answer for 15 minutes/);
		assert.throws(() => answerLogin(started.id, "late#code"), /not waiting/, "an abandoned flow takes no answer");
	} finally {
		mock.timers.reset();
	}
	console.log("ok: an abandoned flow takes no answer");
}

// An account renamed while the reader signs it in again keeps its new name, and stays one account.
{
	const { renameAccount } = await import("../src/account-rename.ts");
	const { LocklessReadAccountStore } = await import("../src/account-store.ts");
	const before = Object.keys(store().accounts);
	const name = before[0]!;
	const adapter = { id: "anthropic", displayName: "Anthropic", oauth: { login: async () => {
		await renameAccount(new LocklessReadAccountStore(), "anthropic", name, "job");
		return { type: "oauth", access: "signed-in-again", refresh: "r", expires: 9_999_999_999_999 };
	} } } as never;
	const started = await startLogin({ provider: "anthropic", name, mode: "renew", adapter });
	await done(started.id);
	assert.equal(loginState(started.id).status, "done");
	assert.deepEqual(Object.keys(store().accounts), ["job", ...before.slice(1)]);
	assert.equal(store().accounts.job?.access, "signed-in-again");
	console.log("ok: a sign-in that outlives a rename saves to the renamed account");
}

// The store is the page's agent dir, not whatever the process would default to.
{
	const other = mkdtempSync(join(tmpdir(), "pma-other-"));
	writeFileSync(join(other, "pi-accounts.json"), JSON.stringify({ version: 1, providers: { anthropic: { accounts: {} } } }));
	const started = await module.startLogin({ provider: "anthropic", name: "elsewhere", mode: "add", agentDir: other, adapter: scripted(async () => ({ type: "oauth", access: "e", refresh: "e", expires: 9_999_999_999_999 })) });
	await settle();
	answerLogin(started.id, "copy_code");
	await settle();
	answerLogin(started.id, "c#s");
	await done(started.id);
	assert.equal(loginState(started.id).status, "done");
	assert.equal((JSON.parse(readFileSync(join(other, "pi-accounts.json"), "utf8")) as { providers: { anthropic: { accounts: Record<string, unknown> } } }).providers.anthropic.accounts.elsewhere !== undefined, true, "saved where the page lists");
	assert.equal(store().accounts.elsewhere, undefined, "not in the process default");
	console.log("ok: sign-in writes the store the page lists");
}

// The shipped bundle carries what the server module imports.
{
	const { existsSync } = await import("node:fs");
	const bundle = join(import.meta.dirname, "..", "dist", "cli.js");
	if (existsSync(bundle)) {
		const shipped = (await import(bundle)) as Record<string, unknown>;
		assert.deepEqual(["startLogin", "loginState", "answerLogin", "cancelLogin", "main"].map((name) => typeof shipped[name]), ["function", "function", "function", "function", "function"]);
		console.log("ok: dist/cli.js exports the sign-in surface");
	} else console.log("skip: dist/cli.js not built");
}
