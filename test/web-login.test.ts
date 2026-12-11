import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Sign-in from the page, against a scripted provider: what the page sees at each step, and what is saved.
const dir = mkdtempSync(join(tmpdir(), "pma-weblogin-"));
process.env.PI_CODING_AGENT_DIR = dir;
const stored = { type: "oauth", access: "old-access", refresh: "old-refresh", expires: 1, label: "Work Max", subscriptionType: "max" };
writeFileSync(join(dir, "pi-accounts.json"), JSON.stringify({ version: 1, providers: { anthropic: { active: "personal", accounts: { personal: { type: "oauth", access: "p", refresh: "p", expires: 1 }, work: stored } } } }));
const { startLogin, loginState, answerLogin, cancelLogin, resetLoginsForTesting } = await import("../src/web-login.ts");
const store = (): { active?: string; accounts: Record<string, Record<string, unknown>> } => (JSON.parse(readFileSync(join(dir, "pi-accounts.json"), "utf8")) as { providers: { anthropic: { active?: string; accounts: Record<string, Record<string, unknown>> } } }).providers.anthropic;
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));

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
	await settle();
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
	await settle();
	assert.equal(loginState(started.id).status, "done");
	assert.equal(store().accounts.spare!.access, "s");
	assert.equal(store().active, "personal");
	console.log("ok: adding saves a new account, one flow per account");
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
