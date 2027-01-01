import assert from "node:assert/strict";
import { mock } from "node:test";
import {
	accountsListModel,
	statusFromUsage,
	statusOf,
	windowKind,
	usageWords,
	viaWords,
	windowLabel,
	type AccountRow,
	type ListControls,
	type ProviderRows,
	type Routing,
	type UsageView,
} from "../web/accountsList.ts";
import plugin, { usageViews } from "../web/pi-web-plugin.ts";
import { looksLikeOAuthAnswer } from "../web/accountsList.ts";

type Button = { label: string; run: () => void; disabled?: boolean; tone?: string };

/** The controls a page hands the model, with their calls recorded and the usage they report settable. */
function controls(usage: Record<string, UsageView> = {}) {
	const calls: string[] = [];
	const busy = new Set<string>();
	const open = new Set<string>();
	const notes = new Map<string, string>();
	let signing: ReturnType<ListControls["login"]>;
	const value: ListControls = {
		activate: (provider, name) => { calls.push(`activate ${provider} ${name}`); },
		remove: (provider, name) => { calls.push(`remove ${provider} ${name}`); },
		refreshUsage: () => { calls.push("usage all"); },
		readingUsage: () => Object.values(usage).some((view) => view.kind === "loading"),
		usage: (provider, name) => usage[`${provider}/${name}`],
		note: (provider, name) => notes.get(`${provider}/${name}`),
		busy: (key) => busy.has(key),
		expanded: (key) => open.has(key),
		toggle: (key) => { if (open.has(key)) open.delete(key); else open.add(key); },
		// The panel's buttons are what a test presses; the charts are drawn by the page, not the model.
		body: (_key, _provider, _name, items) => items,
		spendChart: () => "[chart]",
		spendSummary: () => ({ window: "24 h", line: "2.1M tok · 142 turns · $14" }),
		signIn: (provider, name) => { calls.push(`signin ${provider} ${name ?? "(new)"}`); },
		login: () => signing,
		loginBody: () => "[signin]",
	};
	return { calls, busy, open, notes, value, setSigning: (next: ReturnType<ListControls["login"]>) => { signing = next; } };
}

const account = (name: string, patch: Partial<AccountRow> = {}): AccountRow => ({ name, kind: "oauth", active: false, state: "ok", ...patch });
const login = (patch: Partial<AccountRow> = {}): AccountRow => ({ name: "default", kind: "builtin", active: false, state: "builtin", ...patch });
const family = (patch: Partial<ProviderRows> = {}): ProviderRows => ({ provider: "anthropic", label: "Anthropic", active: null, accounts: [], ...patch });
const buttonsOf = (row: { expansion?: { body: () => unknown } } | undefined): Button[] => (row?.expansion?.body() ?? []) as Button[];
const group = (model: ReturnType<typeof accountsListModel>, id: string) => model.groups.find((candidate) => candidate.id === id);

// A pasted redirect answer is told apart from a code being typed.
{
	for (const pasted of [
		"http://localhost:53692/callback?code=abc123&state=xyz",
		"http://127.0.0.1:53692/callback?code=abc%2F123&state=xyz#frag",
		"abc123#state456",
		"abc123?state=456",
	]) assert.equal(looksLikeOAuthAnswer(pasted), true, pasted);
	for (const typed of ["", "short", "abc123", "http://localhost:53692/callback", "a#b"]) assert.equal(looksLikeOAuthAnswer(typed), false, typed);
	console.log("ok: a pasted redirect URL or code#state is recognised");
}

// Expiry is said in the reader's words, and never claims precision a token does not have.
{
	const now = Date.UTC(2026, 11, 10, 12, 0);
	assert.equal(viaWords(now, "ok", now - 1000), "expired");
	assert.equal(viaWords(now, "expiring", now + 5 * 60_000), "5 min left");
	assert.equal(viaWords(now, "ok", now + 3 * 3_600_000), "3 h left");
	assert.match(viaWords(now, "ok", now + 40 * 86_400_000) ?? "", /^until /);
	assert.equal(viaWords(now, "unknown", undefined), "expiry unknown");
	assert.equal(viaWords(now, "key", undefined), undefined, "a key does not expire");
	console.log("ok: expiry wording follows the time left");
}

// A vendor's window id becomes a few letters, by its length when the vendor gives one.
{
	assert.equal(windowLabel("five_hour"), "5h");
	assert.equal(windowLabel("seven_day"), "7d");
	assert.equal(windowLabel("seven_day_opus"), "7d Opus");
	assert.equal(windowLabel("seven_day_fable"), "7d Fable");
	assert.equal(windowLabel("weekly"), "week");
	assert.equal(windowLabel("five_hour_or_week (168h)", 604_800), "week", "the length wins over an odd id");
	assert.equal(windowLabel("mystery_window"), "mystery window");
	console.log("ok: window ids read as short labels");
}

// The allowance reads as shares left; a spent window says when it comes back.
{
	const now = Date.UTC(2026, 11, 10, 12, 0);
	assert.equal(usageWords(now, undefined), undefined);
	assert.equal(usageWords(now, { kind: "loading" }), "reading usage…");
	assert.equal(usageWords(now, { kind: "failed", error: "HTTP 401" }), "HTTP 401");
	assert.equal(usageWords(now, { kind: "failed", error: "token renewal failed (invalid_grant)" }), "refresh refused", "the cause, briefly");
	assert.equal(usageWords(now, { kind: "read", windows: [] }), "no allowance reported");
	assert.equal(usageWords(now, { kind: "read", windows: [{ label: "5h", leftPercent: 60 }, { label: "7d", leftPercent: 12 }] }), "5h 60% left · 7d 12% left");
	assert.equal(usageWords(now, { kind: "read", windows: [{ label: "week", leftPercent: 0, resetAt: now / 1000 + 3 * 86_400 }] }), "week 0% left, resets in 3 d");
	console.log("ok: usage reads as shares left, with the reset of a spent window");
}

// The vendor's answer outranks the clock: a dead token, a rate limit, a spent window.
{
	assert.deepEqual(statusFromUsage({ kind: "failed", error: "HTTP 401" }), { label: "needs sign-in", tone: "problem" });
	assert.deepEqual(statusFromUsage({ kind: "failed", error: "token renewal failed (invalid_grant)" }), { label: "needs sign-in", tone: "problem" });
	assert.deepEqual(statusFromUsage({ kind: "failed", error: "HTTP 429" }), { label: "rate limited", tone: "attention" });
	assert.equal(statusFromUsage({ kind: "failed", error: "network down" }), undefined, "an unexplained failure leaves the row's own status");
	assert.deepEqual(statusFromUsage({ kind: "read", windows: [{ label: "week", leftPercent: 0 }] }), { label: "limit reached", tone: "attention" });
	assert.equal(statusFromUsage({ kind: "read", windows: [{ label: "week", leftPercent: 3 }] }), undefined);
	// Overage (Anthropic's extra usage, xAI's on-demand) and per-model caps are decided by the window's id.
	const window = (id: string, leftPercent: number) => ({ label: windowLabel(id), leftPercent, kind: windowKind(id) });
	assert.deepEqual(statusFromUsage({ kind: "read", windows: [window("weekly", 0), window("on_demand", 60)] }), { label: "on extra usage", tone: "attention" }, "xAI past its plan on on-demand still answers");
	assert.equal(statusFromUsage({ kind: "read", windows: [window("weekly", 40), window("on_demand", 0)] }), undefined, "a spent on-demand cap alone does not stop the account");
	assert.deepEqual(statusFromUsage({ kind: "read", windows: [window("seven_day", 0), window("extra_usage", 0)] }), { label: "limit reached", tone: "attention" });
	assert.equal(statusFromUsage({ kind: "read", windows: [window("seven_day", 40), window("seven_day_opus", 0)] }), undefined, "a spent per-model cap leaves the account answering other models");
	assert.deepEqual([windowKind("extra_usage"), windowKind("on_demand"), windowKind("seven_day_sonnet"), windowKind("five_hour")], ["overage", "overage", "model", "account"]);
	assert.equal(statusFromUsage({ kind: "loading" }), undefined);
	assert.deepEqual(statusOf(account("a", { state: "expired" })), { label: "token expired", tone: "attention" }, "a lapsed timestamp alone is not a sign-in");
	assert.deepEqual(statusOf(account("a")), { label: "ready", tone: "good" });
	assert.deepEqual(statusOf(account("k", { kind: "api_key", state: "key" })), { label: "API key", tone: "neutral" });
	assert.deepEqual(statusOf(login({ signedIn: true })), { label: "pi login", tone: "neutral" });
	assert.deepEqual(statusOf(login()), { label: "not signed in", tone: "attention" });
	console.log("ok: what the vendor answered decides the status, else the record");
}

// How requests are served: the provider's own aggregate first, its order, and what it can fall back to.
{
	const routing: Routing = {
		pools: [
			{ name: "chain", provider: "anthropic", order: ["work", "personal"] },
			{ name: "anthropic", provider: "anthropic", order: ["personal", "work", "personal-api"] },
			{ name: "solo", provider: "anthropic", order: ["work"] },
			{ name: "empty", provider: "anthropic", order: [] },
		],
		routes: [{ id: "daily", mode: "order", targets: ["anthropic@personal/claude", "openai-codex/gpt"] }],
	};
	const families = [
		family({ active: "personal", accounts: [account("personal", { active: true }), account("work"), account("personal-api", { kind: "api_key", state: "key" })] }),
		family({ provider: "openai-codex", label: "ChatGPT / Codex", active: "work", accounts: [account("work", { active: true })] }),
		family({ provider: "xai", label: "xAI", active: null, accounts: [login({ active: true }), account("work")] }),
	];
	const rows = group(accountsListModel(families, Date.now(), controls().value, undefined, routing), "routing")!.rows;
	assert.deepEqual(rows.map((row) => row.id), ["pool:anthropic", "pool:chain", "pool:solo", "pool:empty", "active:openai-codex", "active:xai", "route:daily"], "the provider's own aggregate leads");
	assert.equal(rows[0]!.title, "anthropic/*");
	assert.equal(rows[0]!.detail, "personal → work → personal-api", "the fallback order, as the runtime tries it");
	assert.deepEqual(rows[0]!.status, { label: "3 accounts, fails over", tone: "good" });
	assert.deepEqual(rows[2]!.status, { label: "1 account, no fallback", tone: "good" });
	assert.deepEqual(rows[3]!.status, { label: "empty", tone: "problem" });
	assert.equal(rows[4]!.detail, "work only", "without an aggregate the active account alone answers");
	assert.equal(rows[5]!.detail, "pi login (not signed in) only", "and with none active, pi's own login does, saying it has no credential");
	assert.equal(rows[6]!.title, "pma/daily");
	assert.equal(rows[6]!.detail, "anthropic@personal/claude → openai-codex/gpt");
	assert.equal(rows[6]!.value, "route");
	// Only an explicit pool has an order to move; `all` derives one from the active account.
	assert.equal(typeof rows[0]!.expansion, "object", "a pool row opens its order");
	assert.equal(typeof rows[3]!.expansion, "object", "even an empty pool opens (it says there is nothing to try)");
	console.log("ok: routing shows each aggregate's fallback order, single-account providers and routes");
}

// The chain says which members can answer now: a spent window, a dead token, or overage still serving.
{
	const control = controls({
		"anthropic/personal": { kind: "read", windows: [{ label: "7d", leftPercent: 45 }] },
		"anthropic/work": { kind: "read", windows: [{ label: "7d", leftPercent: 0 }] },
		"anthropic/spare": { kind: "read", windows: [{ label: "7d", leftPercent: 0 }, { label: "extra usage", leftPercent: 80, kind: "overage" }] },
		"anthropic/dead": { kind: "failed", error: "HTTP 401" },
		"openai-codex/work": { kind: "read", windows: [{ label: "week", leftPercent: 0 }] },
	});
	const families = [
		family({ accounts: ["personal", "work", "spare", "dead"].map((name) => account(name, { active: name === "personal" })) }),
		family({ provider: "openai-codex", label: "ChatGPT / Codex", accounts: [account("work", { active: true })] }),
	];
	const pools = (order: string[]): Routing => ({ pools: [{ name: "anthropic", provider: "anthropic", order }], routes: [] });
	const chainOf = (order: string[]) => group(accountsListModel(families, Date.now(), control.value, undefined, pools(order)), "routing")!.rows[0]!;
	const mixed = chainOf(["personal", "work", "spare", "dead"]);
	assert.equal(mixed.detail, "personal → work (limit) → spare (extra) → dead (sign-in)", "short tags say what keeps each member out");
	assert.deepEqual(mixed.status, { label: "2 of 4 usable", tone: "good" }, "overage still answers; a spent window and a dead token do not");
	assert.deepEqual(chainOf(["work", "dead"]).status, { label: "sign-in to serve", tone: "attention" }, "signing in is the repair, not a dead end");
	// A renamed or removed member still named by a pool, and one whose allowance was merely not read.
	assert.deepEqual(chainOf(["personal", "gone"]).status, { label: "1 of 2 usable", tone: "good" }, "a live member outranks a dead name");
	assert.deepEqual(chainOf(["gone", "personal"]).status.tone, "good");
	assert.deepEqual(chainOf(["gone"]).status, { label: "none usable", tone: "problem" }, "a gone account is a dead end, not unknown");
	const stale = controls({ "anthropic/gone": { kind: "read", windows: [] }, "anthropic/dead": { kind: "failed", error: "HTTP 429" } });
	const staleChain = (order: string[]) => group(accountsListModel(families, Date.now(), stale.value, undefined, pools(order)), "routing")!.rows[0]!;
	assert.equal(staleChain(["dead"]).status!.tone, "neutral", "a 429 is unknown, never red");
	assert.equal(staleChain(["dead", "gone"]).status!.tone, "problem", "unknown must not hide a dead member");
	for (const [order, tone] of [
		[["dead", "personal"], "good"],
		[["work", "spare"], "good"],
		[["dead"], "attention"],
		[["work", "dead"], "attention"],
		[["work"], "problem"],
		[[], "problem"],
	] as const) {
		const model = accountsListModel([families[0]!], Date.now(), control.value, undefined, pools([...order]));
		for (const id of ["routing", "verdict"]) assert.equal(group(model, id)!.rows[0]!.status?.tone, tone, `${id}: ${order.join(" → ")}`);
	}
	assert.deepEqual(chainOf(["personal", "spare"]).status, { label: "2 accounts, fails over", tone: "good" });
	const codex = group(accountsListModel(families, Date.now(), control.value, undefined, pools(["personal"])), "routing")!.rows.find((row) => row.id === "active:openai-codex")!;
	assert.equal(codex.detail, "work (limit) only", "a single-account provider says its one account is out");
	assert.equal(codex.status?.tone, "problem");
	const multiple = accountsListModel(families, Date.now(), control.value, undefined, pools(["personal", "dead"]));
	assert.equal(group(multiple, "verdict")!.rows[0]!.status?.tone, "good", "a working path keeps the overall light green");
	const throttled = controls({ "anthropic/personal": { kind: "failed", error: "HTTP 429" } });
	const unknown = accountsListModel([families[0]!], Date.now(), throttled.value, undefined, pools(["personal"]));
	assert.equal(group(unknown, "verdict")!.rows[0]!.status?.tone, "neutral", "a failed allowance check is not an outage");
	assert.deepEqual(group(accountsListModel(families, Date.now(), control.value), "anthropic")!.rows.find((row) => row.title === "spare")!.status, { label: "on extra usage", tone: "attention" }, "the row and the chain say the same");
	console.log("ok: the chain shows which members can answer now");
}

// A pool whose accounts could not be read is unknown, not broken; an unsigned pi login says so in its chain.
{
	const routing: Routing = { pools: [{ name: "anthropic", provider: "anthropic", order: [] }], routes: [] };
	const failed = group(accountsListModel([family({ error: "account list anthropic failed" })], Date.now(), controls().value, undefined, routing), "routing")!.rows[0]!;
	assert.deepEqual(failed.status, { label: "unknown", tone: "neutral" });
	assert.equal(failed.detail, "accounts could not be read (account list anthropic failed)");
	const families = (signedIn: boolean) => [family({ provider: "xai", label: "xAI", accounts: [login({ active: true, signedIn }), account("work")] })];
	const xai = (signedIn: boolean) => group(accountsListModel(families(signedIn), Date.now(), controls().value), "routing")!.rows[0]!;
	assert.equal(xai(false).detail, "pi login (not signed in) only", "the chain and the row agree the login is missing");
	assert.equal(xai(false).status?.tone, "attention");
	assert.equal(xai(true).detail, "pi login only");
	assert.equal(xai(true).status?.tone, "good");
	console.log("ok: an unreadable pool is unknown; an unsigned login is named in its chain");
}

// An account row leads with what it has left, keeps its place in the fallback, and its own actions.
{
	const now = Date.now();
	const control = controls({
		"anthropic/personal": { kind: "read", windows: [{ label: "7d", leftPercent: 47 }] },
		"anthropic/work": { kind: "failed", error: "token renewal failed (invalid_grant)" },
	});
	const routing: Routing = { pools: [{ name: "anthropic", provider: "anthropic", order: ["work", "personal", "personal-api"] }], routes: [] };
	const model = accountsListModel(
		[family({ active: "personal", accounts: [login(), account("personal", { active: true, expiresAt: now + 3_600_000 }), account("work", { state: "expired", expiresAt: now - 1000 }), account("personal-api", { kind: "api_key", state: "key", key: "5df0b499" })] })],
		now,
		control.value,
		undefined,
		routing,
	);
	const rows = group(model, "anthropic")!.rows;
	assert.deepEqual(rows.map((row) => row.title), ["work", "personal", "personal-api"], "rows follow the fallback order; an unsigned, inactive login has no row");
	assert.equal(rows[1]!.detail, "2nd in fallback · 7d 47% left", "allowance first; a healthy token's clock adds nothing");
	assert.deepEqual(rows[0]!.status, { label: "needs sign-in", tone: "problem" });
	assert.equal(rows[0]!.detail, "1st in fallback · refresh refused", "a refused credential does not also say its clock lapsed");
	assert.equal(rows[2]!.detail, "3rd in fallback · key 5df0b499");
	// Sign in again and Remove on every stored account; the order lives on the pool row.
	assert.deepEqual(buttonsOf(rows[1]).map((b) => b.label), ["Sign in again", "Remove"]);
	assert.deepEqual(buttonsOf(rows[0]).map((b) => b.label), ["Sign in again", "Remove"]);
	buttonsOf(rows[0])[0]!.run();
	buttonsOf(rows[2])[0]!.run();
	assert.deepEqual(control.calls, ["signin anthropic work", "remove anthropic personal-api"]);
	// The panel opens per row.
	assert.equal(rows[0]!.expansion!.expanded, false);
	rows[0]!.expansion!.onToggle();
	assert.equal(control.open.has("anthropic/work"), true);
	console.log("ok: an account row shows its allowance, fallback place and its own actions");
}

// The clock only speaks where nothing better is known; a busy row cannot be pressed twice.
{
	const now = Date.now();
	const control = controls();
	control.busy.add("anthropic/work");
	const rows = group(accountsListModel([family({ accounts: [account("work", { state: "expiring", expiresAt: now + 5 * 60_000 }), account("spare", { expiresAt: now + 3 * 3_600_000 })] })], now, control.value), "anthropic")!.rows;
	assert.deepEqual(rows[0]!.status, { label: "working…", tone: "neutral" });
	assert.ok(buttonsOf(rows[0]).every((b) => b.disabled === true), "every button of a busy row is off");
	assert.ok(buttonsOf(rows[0]).length > 0);
	assert.equal(rows[1]!.detail, "token 3 h left", "no usage read yet: the token's clock is what is known");
	assert.equal(rows.some((row) => /fallback/.test(row.detail ?? "")), false, "no aggregate, no fallback places");
	console.log("ok: a busy row is off, and the clock fills in only without an allowance");
}

// pi's own login: a row where it is a real way back or in use, never a removal, a line where it is all there is.
{
	const control = controls();
	const model = accountsListModel(
		[
			family({ accounts: [login({ signedIn: true }), account("work", { active: true })] }),
			family({ provider: "xai", label: "xAI", accounts: [login({ active: true }), account("work")] }),
			family({ provider: "github-copilot", label: "GitHub Copilot", accounts: [login({ signedIn: true, active: true })] }),
			family({ provider: "meta", label: "Meta", accounts: [login({ active: true })] }),
			family({ provider: "google-antigravity", label: "Google Antigravity (retired)", accounts: [login({ active: true })] }),
		],
		Date.now(),
		control.value,
	);
	const anthropic = group(model, "anthropic")!.rows;
	assert.equal(anthropic.at(-1)!.title, "pi login", "a signed-in login is a way back");
	assert.deepEqual(buttonsOf(anthropic.at(-1)).map((b) => b.label), [], "nothing to remove for it, and a login is ordered by the pool");
	const xai = group(model, "xai")!.rows;
	assert.equal(xai.at(-1)!.title, "pi login", "an unsigned login in use is shown, so the problem is visible");
	assert.deepEqual(xai.at(-1)!.status, { label: "not signed in", tone: "attention" });
	assert.deepEqual(group(model, "logins")!.rows.map((row) => [row.title, row.action?.label]), [["GitHub Copilot", "Add account"]], "a provider with only pi's login is one line that can add a named account");
	assert.equal(group(model, "meta"), undefined, "a provider with nothing has no group");
	const offer = group(model, "add")!.rows;
	assert.deepEqual(offer.map((row) => [row.title, row.detail]), [["1 not set up", "Meta"]], "the rest are one row; a retired one is not listed");
	assert.deepEqual(buttonsOf(offer[0]).map((b) => b.label), ["Sign in to Meta"]);
	assert.equal(model.notes!.some((note) => /Antigravity/.test(note)), false);
	console.log("ok: pi's login shows where it matters, the rest collapse to a line");
}

// Codex stays discoverable beside an existing OpenAI login without renewing or moving it.
{
	const control = controls();
	const families = [
		family({ provider: "openai", label: "OpenAI", accounts: [account("personal")] }),
		family({ provider: "openai-codex", label: "ChatGPT / Codex" }),
	];
	const model = accountsListModel(families, Date.now(), control.value);
	const codex = group(model, "add")!.rows.find((row) => row.id === "openai-codex/add");
	assert.ok(codex, "Codex setup must stay visible outside Other providers");
	assert.equal(codex.title, "ChatGPT / Codex");
	assert.match(codex.detail!, /Separate from OpenAI/);
	assert.match(codex.detail!, /validates the selected connection/);
	assert.doesNotMatch(codex.detail!, /Codex modes require/);
	codex.action!.run();
	const openai = group(model, "openai")!.rows[0]!;
	buttonsOf(openai).find((button) => button.label === "Add ChatGPT / Codex account")!.run();
	buttonsOf(openai).find((button) => button.label === "Sign in again")!.run();
	assert.deepEqual(control.calls, ["signin openai-codex (new)", "signin openai-codex (new)", "signin openai personal"]);
	control.setSigning({ provider: "openai-codex", mode: "add", status: { label: "in progress", tone: "attention" } });
	const signing = group(accountsListModel(families, Date.now(), control.value), "add")!.rows.find((row) => row.id === "openai-codex/add")!;
	assert.equal(signing.expansion!.body(), "[signin]");
	assert.equal(signing.action, undefined, "the sign-in replaces its launch action");
	console.log("ok: Codex login is visible and never renews the OpenAI account");
}

// A stored account that happens to be named "default" is not the login: it keeps its removal.
{
	const rows = group(accountsListModel([family({ accounts: [account("default"), login({ signedIn: true })] })], Date.now(), controls().value), "anthropic")!.rows;
	assert.deepEqual(rows.map((row) => [row.title, buttonsOf(row).map((b) => b.label).join("+")]), [["default", "Sign in again+Remove"], ["pi login", ""]]);
	console.log("ok: the login is told apart by its kind, not its name");
}

// One Refresh usage for the page, on the overview, off while it reads; each provider's heading adds an account.
{
	const control = controls({ "anthropic/work": { kind: "loading" } });
	const model = accountsListModel(
		[
			family({ accounts: [account("work")] }),
			family({ provider: "openai-codex", label: "ChatGPT / Codex", accounts: [account("work")] }),
			family({ provider: "radius", label: "Radius", accounts: [account("r")] }),
		],
		Date.now(),
		control.value,
	);
	assert.deepEqual([group(model, "verdict")!.headingAction!.label, group(model, "verdict")!.headingAction!.disabled], ["Reading…", true], "the refresh sits on the page's own line");
	assert.equal(group(model, "anthropic")!.headingAction!.label, "Add account");
	assert.equal(group(model, "anthropic")!.actions, undefined, "no full-width button row under each group");
	group(model, "openai-codex")!.headingAction!.run();
	assert.equal(group(model, "radius")!.headingAction, undefined, "a provider the page cannot sign in to offers no add");
	const idle = accountsListModel([family({ accounts: [account("work")] })], Date.now(), controls().value);
	assert.equal(group(idle, "verdict")!.headingAction!.label, "Refresh usage");
	group(idle, "verdict")!.headingAction!.run();
	assert.deepEqual(control.calls, ["signin openai-codex (new)"]);
	console.log("ok: one Refresh usage on the overview; Add account in each provider's heading");
}

// Usage is one closed overview line at the top; the chart and its breakdowns are a press away.
{
	const control = controls();
	const model = accountsListModel([family({ accounts: [account("work")] })], Date.now(), control.value, undefined, { pools: [{ name: "anthropic", provider: "anthropic", order: ["work"] }], routes: [] });
	assert.deepEqual(model.groups.map((g) => g.id), ["verdict", "routing", "usage", "anthropic"], "the verdict, then the chains, then spend, then the accounts");
	const usage = model.groups[2]!.rows[0]!;
	assert.equal(usage.title, "Usage · 24 h");
	assert.equal(usage.value, "2.1M tok · 142 turns · $14");
	assert.equal(usage.expansion!.expanded, false, "closed until asked for");
	assert.equal(usage.expansion!.body(), "[chart]");
	const reading = accountsListModel([family({ accounts: [account("work")] })], Date.now(), { ...control.value, spendSummary: () => undefined });
	assert.deepEqual([reading.groups[2]!.rows[0]!.title, reading.groups[2]!.rows[0]!.value], ["Usage", "reading…"]);
	assert.equal(accountsListModel([family({ accounts: [login()] })], Date.now(), control.value).groups.find((g) => g.id === "usage"), undefined, "nothing stored, nothing to chart");
	console.log("ok: usage is a closed overview line that opens to its chart");
}

// A provider the daemon could not read keeps its name, says why, and does not stop the others.
{
	const model = accountsListModel([family({ error: "account list anthropic failed" }), family({ provider: "xai", label: "xAI", accounts: [account("work")] })], Date.now(), controls().value);
	assert.equal(group(model, "anthropic")!.heading, "Anthropic (account list anthropic failed)");
	assert.equal(group(model, "xai")!.rows.length, 1);
	console.log("ok: a refused provider is said in its heading");
}

// The read state is the host's own words: reading, failed, or the way out of an empty page.
{
	const empty = accountsListModel([family({ accounts: [login()] })], Date.now(), controls().value);
	assert.equal(empty.read, "ready");
	assert.match(empty.notes!.at(-1)!, /No accounts on this machine yet\. Sign one in from its provider's row\./);
	assert.match(accountsListModel([family({ accounts: [account("w")] })], Date.now(), controls().value).notes!.at(-1)!, /Open a row/);
	assert.equal(accountsListModel([], Date.now(), controls().value, { reading: true, failed: false }).read, "reading");
	assert.equal(accountsListModel([], Date.now(), controls().value, { reading: false, failed: true }).read, "failed");
	console.log("ok: reading, failed and empty are told apart");
}

// The CLI's usage records become the page's views, keyed by account.
{
	const views = usageViews([
		{ provider: "anthropic", account: "work", plan: "max", windows: [{ id: "seven_day", usedPercent: 53.4, resetAt: 1_800_000_000 }, { id: "bad" }] },
		{ provider: "openai-codex", account: "work", windows: [{ id: "five_hour_or_week (168h)", usedPercent: 100, windowSeconds: 604_800 }] },
		{ provider: "anthropic", account: "dead", windows: [], error: "HTTP 401" },
		{ account: "nameless" },
	]);
	assert.deepEqual(views.get("anthropic/work"), { kind: "read", plan: "max", windows: [{ label: "7d", leftPercent: 47, resetAt: 1_800_000_000, kind: "account" }] });
	assert.deepEqual(views.get("openai-codex/work"), { kind: "read", windows: [{ label: "week", leftPercent: 0, kind: "account" }] });
	assert.deepEqual(views.get("anthropic/dead"), { kind: "failed", error: "HTTP 401" });
	assert.equal(views.size, 3);
	assert.equal(usageViews("nope").size, 0);
	console.log("ok: usage records become per-account views");
}

/** A page wired to a fake daemon; `render` returns the flat text a test can read. */
function harness(daemon: (operation: string, input?: unknown) => Promise<unknown>, ui: Record<string, unknown> = {}) {
	let rendered: { groups: { id: string; rows: { title: string }[] }[] } = { groups: [] };
	const clickable: unknown[] = [];
	const ops: [string, unknown][] = [];
	let renders = 0;
	const tag = (strings: TemplateStringsArray, ...values: unknown[]): string =>
		strings.reduce((out, part, index) => `${out}${part}${index < values.length ? (Array.isArray(values[index]) ? (values[index] as unknown[]).join("") : String(values[index])) : ""}`, "");
	const activated = plugin.activate({
		html: (strings: TemplateStringsArray, ...values: unknown[]) => {
			clickable.push(...values);
			return tag(strings, ...values);
		},
		svg: tag,
		callOperation: async (operation: string, input?: unknown) => {
			ops.push([operation, input]);
			return daemon(operation, input);
		},
		ui: {
			renderList: (model: { read: string; words: Record<string, string>; groups: { headingAction?: unknown; actions?: unknown[]; rows: { title: string; status?: { label: string }; value?: string; detail?: string; expansion?: { body: () => unknown } }[] }[] }): string => {
				rendered = model as unknown as { groups: { id: string; rows: { title: string }[] }[] };
				const rows = model.groups.flatMap((g) => g.rows);
				clickable.push(...model.groups.flatMap((g) => [...(g.headingAction === undefined ? [] : [g.headingAction]), ...(g.actions ?? [])]));
				clickable.push(...rows, ...rows.flatMap((row) => { const action = (row as { action?: unknown }).action; return action === undefined ? [] : [action]; }));
				// The host draws a panel only when its row is open; every body is built so press() can find its buttons.
				const bodies = rows.map((row) => row.expansion?.body());
				return `${model.words[model.read] ?? ""}${rows.map((row, index) => `${row.title} ${row.status?.label ?? row.value ?? ""}${row.detail === undefined ? "" : ` ${row.detail}`}${(row.expansion as { expanded?: boolean } | undefined)?.expanded === true ? ` {${String(bodies[index])}}` : ""}`).join(" | ")}`;
			},
			renderButton: (button: { label: string; run: () => void }): string => {
				clickable.push(button);
				return `[${button.label}]`;
			},
			...ui,
		},
		host: { requestRender: (): void => { renders++; } },
	} as never) as unknown as { contributions: { globalPanels: { render: (context: unknown) => string }[] }; dispose?: () => void };
	const page = activated.contributions.globalPanels[0]!;
	const context = { host: { requestRender: (): void => { renders++; } } };
	return {
		ops,
		renders: () => renders,
		render: () => page.render(context),
		dispose: () => activated.dispose?.(),
		press: (label: string, nth = 0): void => {
			const matches = clickable.filter((value): value is { label: string; run: () => void } => typeof value === "object" && value !== null && "label" in value && (value as { label: unknown }).label === label);
			const button = matches.at(nth === -1 ? -1 : nth);
			if (button === undefined) throw new Error(`no ${label} button`);
			button.run();
		},
		/** Type into the field the panel shows (the harness keeps the last @input handler). */
		type: (text: string): void => {
			const handler = clickable.filter((value) => typeof value === "function").reverse().find((fn) => (fn as { length: number }).length === 1 && String(fn).includes("draft")) as ((event: unknown) => void) | undefined;
			if (handler === undefined) throw new Error("no field");
			handler({ target: { value: text } });
		},
		/** The row object itself, for expansion bodies a host would render. */
		row: (title: string): { expansion?: { body: () => unknown } } | undefined =>
			clickable.find((value): value is { title: string; expansion: { body: () => unknown } } => typeof value === "object" && value !== null && (value as { title?: unknown }).title === title) as never,
		openRow: (title: string): void => {
			const row = clickable.find((value): value is { title: string; expansion: { onToggle: () => void } } => typeof value === "object" && value !== null && (value as { title?: unknown }).title === title);
			if (row === undefined) throw new Error(`no ${title} row`);
			row.expansion.onToggle();
		},
		clickFunction: (): void => { (clickable.filter((value) => typeof value === "function").at(-1) as () => void)(); },
		groups: (): { id: string; rows: { title: string }[] }[] => rendered.groups,
		labels: (): string[] => clickable.filter((value): value is { label: string } => typeof value === "object" && value !== null && "label" in value).map((value) => value.label),
	};
}
const settled = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));

// A first list that fails says why and is read once; Try again reads again. An old host says it is old.
{
	const page = harness(async () => { throw new Error("connection refused"); });
	const lists = () => page.ops.filter(([operation]) => operation === "accounts.list").length;
	assert.match(page.render(), /Reading the accounts…/);
	await settled();
	assert.equal(lists(), 1, "a failed list is read once, not on every draw");
	const failed = page.render();
	assert.equal(page.ops.filter(([operation]) => operation === "accounts.view.read").length, 1, "a failed saved-view read is not retried on redraw");
	assert.match(failed, /The accounts could not be read/);
	assert.match(failed, /connection refused/);
	assert.match(failed, /Try again/);
	page.clickFunction();
	await settled();
	assert.equal(lists(), 2, "only the press reads again");
	page.dispose();
	const old = harness(async () => ({}), { renderButton: undefined });
	assert.match(old.render(), /needs a newer PI WEB/);
	console.log("ok: a failed first list is said once and Try again reads again; an old host is told");
}

// Once the accounts are in, every allowance is read in one call and the history once; each row shows its own.
{
	const page = harness(async (operation) => {
		if (operation === "accounts.list") return { families: [{ provider: "anthropic", label: "Anthropic", active: "w", accounts: [{ name: "w", kind: "oauth", state: "ok", active: true }, { name: "x", kind: "oauth", state: "ok" }] }], routing: { pools: [{ name: "anthropic", provider: "anthropic", order: ["w", "x"] }], routes: [] } };
		if (operation === "accounts.usage") return [{ provider: "anthropic", account: "w", windows: [{ id: "seven_day", usedPercent: 25 }] }];
		if (operation === "accounts.history") return { now: Date.now(), hours: [], days: [], week: [], quota: {} };
		return {};
	});
	page.render();
	await settled();
	await settled();
	const text = page.render();
	assert.deepEqual(page.ops.map(([operation]) => operation).filter((operation) => operation !== "accounts.revision" && operation !== "accounts.view.read" && operation !== "accounts.rates.read").slice(0, 3).sort(), ["accounts.history", "accounts.list", "accounts.usage"]);
	// The page asks account by account so the server can reuse a fresh answer and honour one account's
	// 429 wait; the set of accounts asked is still every subscribed row.
	assert.deepEqual(page.ops.filter(([operation]) => operation === "accounts.usage").map(([, input]) => input), [{ provider: "anthropic", name: "w" }, { provider: "anthropic", name: "x" }], "one call per account");
	assert.match(text, /anthropic\/\* 2 accounts, fails over w → x/);
	assert.match(text, /Usage · 24 h/, "the overview line is there once the history is read");
	assert.match(text, /w ready 1st in fallback · 7d 75% left/);
	assert.match(text, /x ready 2nd in fallback · not reported/, "an account the answer skipped says so");
	page.press("Refresh usage");
	await settled();
	assert.deepEqual(page.ops.filter(([operation]) => operation === "accounts.usage").at(-1)![1], { provider: "anthropic", name: "x" }, "a refresh walks every account of the provider");
	page.dispose();
	console.log("ok: allowances are read once for all, then per provider on Refresh usage");
}

// A failed usage read lands on every row it was for, not on the page.
{
	const page = harness(async (operation) => {
		if (operation === "accounts.list") return { families: [{ provider: "xai", label: "xAI", accounts: [{ name: "w", kind: "oauth", state: "ok", active: true }] }] };
		if (operation === "accounts.usage") throw new Error("the CLI was killed by SIGTERM");
		return { now: Date.now(), hours: [], days: [], week: [], quota: {} };
	});
	page.render();
	await settled();
	await settled();
	assert.match(page.render(), /w ready the CLI was killed by SIGTERM/);
	page.dispose();
	console.log("ok: a failed usage read is said on its rows");
}

// A refused order change is said on the pool row; a removal asks first.
{
	let active = "a";
	let failing = true;
	const removed: string[] = [];
	let confirmAnswer = false;
	const order = ["a", "w"];
	const page = harness(
		async (operation, input) => {
			if (operation === "accounts.list") {
				return {
					families: [{ provider: "anthropic", label: "Anthropic", active, accounts: order.map((name) => ({ name, kind: "oauth", state: "ok", active: active === name })) }],
					routing: { pools: [{ name: "anthropic", provider: "anthropic", order: [...order] }], routes: [] },
				};
			}
			if (operation === "accounts.reorder") {
				if (failing) throw new Error("switch refused");
				order.splice(0, order.length, ...((input as { order: string[] }).order));
				active = order[0]!;
			}
			if (operation === "accounts.remove") removed.push((input as { name: string }).name);
			return [];
		},
		{ confirm: async () => confirmAnswer },
	);
	page.render();
	await settled();
	page.render();
	page.openRow("anthropic/*");
	page.render();
	assert.ok(page.labels().includes("Move up"), "the order editor offers a control per member");
	const lastUp = () => page.labels().filter((label) => label === "Move up").length - 1;
	page.press("Move up", lastUp());
	await settled();
	await settled();
	const refused = page.render();
	assert.match(refused, /switch refused/, "the refusal is said");
	failing = false;
	page.press("Move up", lastUp());
	await settled();
	const after = page.render();
	assert.match(after, /w → a/, "the order moved");
	assert.doesNotMatch(after, /switch refused/, "and the refusal is gone");
	page.press("Remove", -1);
	await settled();
	assert.deepEqual(removed, [], "a cancelled confirmation removes nothing");
	confirmAnswer = true;
	page.press("Remove", -1);
	await settled();
	assert.equal(removed.length, 1, "a confirmed one removes");
	assert.match(page.render(), /removed /);
	page.dispose();
	console.log("ok: a refused switch stays on its row; removal asks first");
}

// The store watch seeds, re-reads on a move, refreshes the charts each minute, and stops when disposed.
{
	mock.timers.enable({ apis: ["setInterval"] });
	try {
		let revision = "1";
		const page = harness(async (operation) => {
			if (operation === "accounts.revision") return { at: revision };
			if (operation === "accounts.list") return { families: [{ provider: "anthropic", label: "Anthropic", accounts: [{ name: "w", kind: "oauth", state: "ok", active: true }] }] };
			if (operation === "accounts.history") return { now: Date.now(), hours: [], days: [], week: [], quota: {} };
			return [];
		});
		const count = (operation: string): number => page.ops.filter(([op]) => op === operation).length;
		page.render();
		await settled();
		const lists = count("accounts.list");
		mock.timers.tick(2000);
		await settled();
		assert.equal(count("accounts.list"), lists, "the first tick only seeds");
		mock.timers.tick(2000);
		await settled();
		assert.equal(count("accounts.list"), lists, "no move, no read");
		revision = "2";
		mock.timers.tick(2000);
		await settled();
		assert.equal(count("accounts.list"), lists + 1, "a move re-reads exactly once");
		const histories = count("accounts.history");
		const usages = count("accounts.usage");
		mock.timers.tick(2000 * 27);
		for (let round = 0; round < 6; round += 1) await settled();
		// The minute tick re-reads the charts, and the 45 s tick asks for allowances (which re-reads the
		// charts too, since the read leaves a quota sample).
		assert.ok(count("accounts.history") > histories, "the charts re-read on the minute");
		assert.ok(count("accounts.usage") > usages, "allowances are asked again inside a minute");
		page.dispose();
		revision = "3";
		mock.timers.tick(2000 * 30);
		await settled();
		assert.equal(count("accounts.list"), lists + 1, "a disposed page stops asking");
		console.log("ok: the store watch seeds, re-reads on a move, refreshes charts, and stops when disposed");
	} finally {
		mock.timers.reset();
	}
}

// The overview opens to a chart and a table; its switches change the window and the breakdown.
{
	const now = Date.now();
	const spend = (tokens: number) => ({ tokens, cacheRead: 0, cost: 0.5, turns: 1 });
	const hours = Array.from({ length: 24 }, (_, index) => ({ start: now - (23 - index) * 3_600_000, accounts: index === 23 ? { "anthropic/w": spend(300) } : {}, models: index === 23 ? { "claude-x": spend(300) } : {}, providers: index === 23 ? { anthropic: spend(300) } : {} }));
	const days = Array.from({ length: 7 }, (_, index) => ({ start: now - (6 - index) * 86_400_000, accounts: index === 6 ? { "anthropic/w": spend(300), "xai/w": spend(100) } : {}, models: index === 6 ? { "claude-x": spend(300), grok: spend(100) } : {}, providers: index === 6 ? { anthropic: spend(300), xai: spend(100) } : {} }));
	const page = harness(async (operation) => {
		if (operation === "accounts.list") return { families: [{ provider: "anthropic", label: "Anthropic", accounts: [{ name: "w", kind: "api_key", state: "key", active: true }] }] };
		if (operation === "accounts.history") return { now, hours, days, quota: {} };
		return [];
	});
	page.render();
	await settled();
	await settled();
	const closed = page.render();
	assert.match(closed, /Usage · 24 h 300 tok · 1 turns · \$0\.50/, "the closed line has the headline numbers");
	assert.match(closed, /anthropic\/\* no fallback w only/, "the chain names the account the rows mark active");
	assert.doesNotMatch(closed, /tokens per hour/, "the chart waits until asked for");
	page.openRow(page.groups().find((g) => g.id === "usage")!.rows[0]!.title);
	const opened = page.render();
	assert.match(opened, /tokens per hour/);
	assert.match(opened, /total/, "the legend carries the totals instead of a table");
	assert.match(opened, /Anthropic · w/, "an account is named by its provider's label");
	page.press("7 d");
	page.press("▸ Tokens · stacked · by account");
	page.render();
	page.press("By model");
	const switched = page.render();
	assert.match(switched, /Usage · 7 d 400 tok · 2 turns · \$1\.00/, "the line follows the window");
	assert.match(switched, /tokens per day/);
	assert.match(switched, /total/, "the legend replaces the table header");
	assert.match(switched, /claude-x[^]*300[^]*grok[^]*100[^]*total/, "the legend is the breakdown, biggest first, with its totals");
	page.dispose();
	console.log("ok: the overview opens, and switches window and breakdown");
}


// Sign-in sits where it was started: in the account's own panel, as a new row in its provider's group,
// or in a not-set-up provider's row; a refused account makes "Sign in again" its first suggestion.
{
	const control = controls({ "anthropic/work": { kind: "failed", error: "token renewal failed (invalid_grant)" } });
	const families = [
		family({ accounts: [account("work"), account("personal", { active: true }), account("k", { kind: "api_key", state: "key" })] }),
		family({ provider: "openai", label: "OpenAI", accounts: [login()] }),
		family({ provider: "radius", label: "Radius", accounts: [login()] }),
	];
	let model = accountsListModel(families, Date.now(), control.value);
	const rows = group(model, "anthropic")!.rows;
	const work = buttonsOf(rows.find((row) => row.title === "work"));
	assert.deepEqual(work.map((b) => [b.label, (b as { primary?: boolean }).primary === true]), [["Sign in again", true], ["Remove", false]], "a refused account suggests signing in again");
	assert.deepEqual(buttonsOf(rows.find((row) => row.title === "personal")).map((b) => [b.label, (b as { primary?: boolean }).primary === true]), [["Sign in again", false], ["Remove", false]]);
	assert.deepEqual(buttonsOf(rows.find((row) => row.title === "k")).map((b) => b.label), ["Remove"], "a key has nothing to sign in to");
	work[0]!.run();
	group(model, "anthropic")!.headingAction!.run();
	const offers = group(model, "add")!.rows[0]!;
	assert.deepEqual([offers.title, offers.detail], ["1 not set up", "OpenAI"]);
	buttonsOf(offers)[0]!.run();
	assert.deepEqual(control.calls, ["signin anthropic work", "signin anthropic (new)", "signin openai (new)"]);
	assert.match(model.notes!.join(" "), /Radius: not set up; it signs in from a session's \/accounts\./, "a provider the page cannot sign in to says where it can");

	control.setSigning({ provider: "anthropic", name: "work", mode: "renew", status: { label: "waiting for you", tone: "attention" } });
	model = accountsListModel(families, Date.now(), control.value);
	const renewing = group(model, "anthropic")!.rows.find((row) => row.title === "work")!;
	assert.deepEqual([renewing.status, renewing.expansion!.expanded, renewing.expansion!.body()], [{ label: "waiting for you", tone: "attention" }, true, "[signin]"], "a re-sign-in opens and leads its account's own panel");

	control.setSigning({ provider: "anthropic", mode: "add", status: { label: "name it", tone: "neutral" } });
	model = accountsListModel(families, Date.now(), control.value);
	const adding = group(model, "anthropic")!.rows.at(-1)!;
	assert.deepEqual([adding.title, adding.expansion!.expanded, adding.expansion!.body()], ["New account", true, "[signin]"], "a new account is a row in its provider's group");

	// Adding under a name that already exists stays in the new-account row, and the account keeps its own panel.
	control.setSigning({ provider: "anthropic", name: "work", mode: "add", status: { label: "check the name", tone: "neutral" } });
	model = accountsListModel(families, Date.now(), control.value);
	const clash = group(model, "anthropic")!.rows;
	assert.notEqual(clash.find((row) => row.title === "work")!.expansion!.body(), "[signin]");
	assert.equal(clash.at(-1)!.expansion!.body(), "[signin]");
	control.setSigning({ provider: "openai", name: "me", mode: "add", status: { label: "in progress", tone: "attention" } });
	model = accountsListModel(families, Date.now(), control.value);
	const first = group(model, "add")!.rows[0]!;
	assert.deepEqual([first.action, first.expansion!.body(), first.status!.label], [undefined, "[signin]", "in progress"], "a not-set-up provider's row carries its own sign-in");
	console.log("ok: sign-in sits where it was started");
}

// The whole sign-in on the page: name, method, code, done; then the list and that provider's usage are read again.
{
	mock.timers.enable({ apis: ["setInterval"] });
	try {
		const steps: Record<string, unknown>[] = [
			{ id: "login-1-1", status: "running", progress: "starting…" },
			{ id: "login-1-1", status: "running", url: "https://example.test/a", prompt: { kind: "select", message: "How?", options: [{ id: "browser", label: "Browser" }, { id: "copy_code", label: "Copy code" }] } },
			{ id: "login-1-1", status: "running", url: "https://example.test/a", prompt: { kind: "manual_code", message: "Paste the code", placeholder: "code#state" } },
			{ id: "login-1-1", status: "done" },
		];
		let step = 0;
		const page = harness(async (operation, input) => {
			if (operation === "accounts.list") return { families: [{ provider: "anthropic", label: "Anthropic", accounts: [{ name: "w", kind: "oauth", state: "ok", active: true }] }] };
			if (operation === "accounts.login.start") { assert.deepEqual(input, { provider: "anthropic", name: "fresh", mode: "add" }); return steps[0]; }
			if (operation === "accounts.login.state") return steps[step];
			if (operation === "accounts.login.answer") { step += 1; return steps[step]; }
			if (operation === "accounts.login.cancel") return { id: "login-1-1", status: "cancelled" };
			return [];
		});
		page.render();
		await settled();
		page.render();
		page.press("Add account");
		const naming = page.render();
		assert.match(naming, /New account name it/);
		assert.match(naming, /Name for the new Anthropic account/);
		page.type("fresh");
		page.press("Start sign-in");
		await settled();
		step = 1;
		mock.timers.tick(1000);
		await settled();
		const choosing = page.render();
		assert.match(choosing, /fresh waiting for you/);
		assert.match(choosing, /Open sign-in page/);
		page.press("Copy code");
		await settled();
		const pasting = page.render();
		assert.match(pasting, /Paste the code/);
		page.type("abc#def");
		page.press("Submit");
		await settled();
		mock.timers.tick(1000);
		await settled();
		await settled();
		const done = page.render();

			const ops = page.ops.map(([operation]) => operation);
		assert.ok(ops.lastIndexOf("accounts.list") > ops.indexOf("accounts.login.answer"), "the list is read again after the sign-in");
		assert.deepEqual(page.ops.filter(([operation]) => operation === "accounts.usage").at(-1)![1], { provider: "anthropic", name: "w" }, "and that provider's account");
		const answers = page.ops.filter(([operation]) => operation === "accounts.login.answer").map(([, input]) => (input as { text: string }).text);
		assert.deepEqual(answers, ["copy_code", "abc#def"]);
		const states = page.ops.filter(([operation]) => operation === "accounts.login.state").length;
		mock.timers.tick(5000);
		await settled();
		assert.equal(page.ops.filter(([operation]) => operation === "accounts.login.state").length, states, "polling stops once it ended");
		assert.doesNotMatch(page.render(), /Signed in\.|Paste the code/);
		page.dispose();
		console.log("ok: a sign-in walks name, method, code and done, then re-reads");
	} finally {
		mock.timers.reset();
	}
}

// A plain question may be answered blank (Copilot: blank means github.com); a code may not.
{
	const answers: string[] = [];
	let view: Record<string, unknown> = { id: "login-2-2", status: "running", prompt: { kind: "text", message: "GitHub Enterprise URL (blank for github.com)" } };
	const page = harness(async (operation, input) => {
		if (operation === "accounts.list") return { families: [{ provider: "github-copilot", label: "GitHub Copilot", accounts: [{ name: "default", kind: "builtin", state: "builtin", active: true, signedIn: false }] }] };
		if (operation === "accounts.login.start") return view;
		if (operation === "accounts.login.answer") {
			answers.push((input as { text: string }).text);
			// The next step is a code.
			view = { id: "login-2-2", status: "running", prompt: { kind: "manual_code", message: "Paste the code" } };
			return view;
		}
		return [];
	});
	page.render();
	await settled();
	page.render();
	page.press("Sign in to GitHub Copilot");
	page.render();
	page.type("me");
	page.press("Start sign-in");
	await settled();
	page.render();
	page.press("Submit");
	await settled();
	assert.deepEqual(answers, [""], "the blank answer is sent");
	assert.match(page.render(), /Paste the code/);
	page.press("Submit");
	await settled();
	assert.deepEqual(answers, [""], "a blank code is not");
	page.dispose();
	console.log("ok: a blank answer is allowed for a plain question only");
}


// Closing a sign-in while its start is on the way cancels what the start began; a page that goes away cancels too.
{
	let release: (view: unknown) => void = () => undefined;
	const cancelled: string[] = [];
	const page = harness(async (operation, input) => {
		if (operation === "accounts.list") return { families: [{ provider: "anthropic", label: "Anthropic", accounts: [{ name: "w", kind: "oauth", state: "ok", active: true }] }] };
		if (operation === "accounts.login.start") return new Promise((resolve) => { release = resolve; });
		if (operation === "accounts.login.cancel") { cancelled.push((input as { id: string }).id); return {}; }
		if (operation === "accounts.login.state") return { id: "login-5-5", status: "running" };
		return [];
	});
	page.render();
	await settled();
	page.render();
	page.press("Add account");
	page.render();
	page.type("x");
	page.press("Start sign-in");
	assert.match(page.render(), /Starting…/, "the start button waits");
	page.press("Cancel");
	release({ id: "login-4-4", status: "running" });
	await settled();
	assert.deepEqual(cancelled, ["login-4-4"], "the flow the start began is cancelled");
	page.render();
	page.press("Add account", -1);
	page.render();
	page.type("y");
	page.press("Start sign-in", -1);
	release({ id: "login-5-5", status: "running" });
	await settled();
	assert.deepEqual(cancelled, ["login-4-4"], "a sign-in that is still on the page is not cancelled");
	await settled();
	page.dispose();
	assert.deepEqual(cancelled, ["login-4-4", "login-5-5"], "a page that goes away cancels its running sign-in");
	console.log("ok: no sign-in is left running unseen");
}

// Two pools with the same members in the same order are one chain: the alias is a count, not a row.
{
	const routing: Routing = {
		pools: [
			{ name: "anthropic", provider: "anthropic", order: ["personal", "work"] },
			{ name: "everything", provider: "anthropic", order: ["personal", "work"] },
			{ name: "chain", provider: "anthropic", order: ["work", "personal"] },
		],
		routes: [],
	};
	const model = accountsListModel([family({ accounts: [account("personal"), account("work")] })], Date.now(), controls().value, undefined, routing);
	const rows = group(model, "routing")!.rows;
	assert.deepEqual(rows.map((row) => row.title), ["anthropic/*", "chain/*"], "the twin folds away, a different order stays");
	assert.equal(rows[0]!.value, "+1 alias");
	assert.equal(rows[1]!.value, undefined);
	console.log("ok: a twin pool is a count on one row");
}

// The verdict's own action is the fix: it starts the sign-in for the first account that needs one.
{
	const control = controls({ "anthropic/w": { kind: "failed", error: "token renewal failed (invalid_grant)" } });
	const model = accountsListModel([family({ accounts: [account("w")] })], Date.now(), control.value, undefined, { pools: [{ name: "anthropic", provider: "anthropic", order: ["w"] }], routes: [] });
	const row = group(model, "verdict")!.rows[0]!;
	assert.equal(row.title, "1 account needs signing in");
	assert.equal(row.action?.label, "Sign in", "the row carries the fix, not only a refresh");
	row.action!.run();
	assert.deepEqual(control.calls, ["signin anthropic w"]);
	const fine = accountsListModel([family({ accounts: [account("w")] })], Date.now(), controls().value);
	assert.equal(group(fine, "verdict")!.rows[0]!.action, undefined, "nothing to fix, no button");
	console.log("ok: the verdict row offers the fix only when there is one");
}

// The day window labels its axis in days, not hours.
{
	const { renderSpendChart } = await import("../web/charts.ts");
	const tag = (strings: TemplateStringsArray, ...values: unknown[]): string =>
		strings.reduce((out, part, index) => `${out}${part}${index < values.length ? (Array.isArray(values[index]) ? (values[index] as unknown[]).join("") : String(values[index])) : ""}`, "");
	const day = 24 * 3_600_000;
	const buckets = Array.from({ length: 7 }, (_, index) => ({ start: index * day, accounts: { a: { tokens: 10, cacheRead: 0, cost: 0, turns: 1 } } }));
	const out = String(renderSpendChart(tag, tag, buckets as never, "days", "accounts", (key) => key, "heatmap", "tokens"));
	assert.match(out, /per day, this week/, "the caption says days");
	assert.doesNotMatch(out, /hour, today/, "and not the hourly caption");
	// The axis start is a weekday, not a clock hour: day buckets begin at midnight, which reads "12 AM".
	assert.match(out, />(Sun|Mon|Tue|Wed|Thu|Fri|Sat)</, "the axis starts on a day");
	console.log("ok: the day heat map is labelled in days");
}

// A saved view must not create a read → redraw → read loop (#19).
{
	const saved = { view: "bars", metric: "cost", scale: "days", dimension: "models" };
	const panel = (view: Promise<typeof saved>) => harness(async (operation) => {
		if (operation === "accounts.view.read") return view;
		if (operation === "accounts.list") return { families: [{ provider: "anthropic", label: "Anthropic", active: "w", accounts: [{ name: "w", kind: "oauth", state: "ok", active: true }] }], routing: { pools: [], routes: [] } };
		if (operation === "accounts.history") return { now: Date.now(), hours: [], days: [], week: [], quota: {} };
		return undefined;
	});
	const page = panel(Promise.resolve(saved));
	page.render();
	await settled();
	const renders = page.renders();
	page.render();
	await settled();
	assert.equal(page.renders(), renders, "honouring the saved view's redraw must not request another redraw");
	page.openRow(page.groups().find((g) => g.id === "usage")!.rows[0]!.title);
	assert.match(page.render(), /Cost · bars · by model/);
	assert.equal(page.labels().includes("Save view"), false, "the saved view loads without demanding a save");
	page.press(page.labels().find((label) => label.startsWith("▸ ") || label.startsWith("▾ "))!);
	page.render();
	page.press("By provider");
	await settled();
	assert.match(page.render(), /Cost · bars · by provider/);
	assert.equal(page.labels().includes("Save view"), true, "changing anything offers the save again");
	assert.equal(page.ops.filter(([op]) => op === "accounts.view.read").length, 1);
	const resets = page.labels().filter((label) => label === "Reset").length;
	page.press("Reset");
	await settled();
	page.render();
	assert.equal(page.labels().filter((label) => label === "Reset").length, resets, "a reset actually clears the saved record");
	page.dispose();

	const pendingPanel = async () => {
		let release!: () => void;
		const slow = panel(new Promise((resolve) => { release = () => resolve(saved); }));
		slow.render();
		await settled();
		slow.render();
		slow.openRow(slow.groups().find((g) => g.id === "usage")!.rows[0]!.title);
		slow.render();
		assert.equal(slow.ops.filter(([op]) => op === "accounts.view.read").length, 1, "one read per panel even while pending");
		return { slow, release };
	};
	const { slow, release } = await pendingPanel();
	slow.press("▸ Tokens · stacked · by account");
	slow.render();
	slow.press("By provider");
	release();
	await settled();
	const edited = slow.render();
	assert.match(edited, /Tokens · stacked · by provider/, "a late read cannot undo a selection");
	assert.match(edited, /Reset/, "the previous save is still recognised");
	slow.dispose();

	const saving = await pendingPanel();
	saving.slow.press("Save view");
	await settled();
	saving.release();
	await settled();
	assert.doesNotMatch(saving.slow.render(), /Save view|Cost · bars/, "a late read cannot replace a newer save");
	saving.slow.dispose();

	// Reset while the saved-view read is still in flight must not be undone by it.
	const resetting = await pendingPanel();
	resetting.release();
	await settled();
	assert.match(resetting.slow.render(), /Cost · bars · by model/);
	resetting.slow.press("Reset");
	await settled();
	const kept = resetting.slow.labels().filter((label) => label === "Reset").length;
	resetting.slow.render();
	assert.equal(resetting.slow.labels().filter((label) => label === "Reset").length, kept, "a reset sticks");
	resetting.slow.dispose();

	const closed = await pendingPanel();
	closed.slow.dispose();
	const before = closed.slow.renders();
	closed.release();
	await settled();
	assert.equal(closed.slow.renders(), before, "a disposed panel does not request a redraw");
	console.log("ok: the saved view loads once per panel and never undoes edits");
}

// The page paints the last answer from the browser first, says when it was read, and replaces it.
{
	const snap = { at: Date.now() - 90_000, families: [{ provider: "xai", label: "xAI", accounts: [{ name: "old", kind: "oauth", state: "ok", active: true }] }], routing: { pools: [], routes: [] }, usage: [["xai/old", { kind: "read", windows: [] }]] };
	const store = new Map<string, string>([["pma.accounts.snapshot", JSON.stringify(snap)]]);
	(globalThis as { localStorage?: unknown }).localStorage = { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { store.set(key, value); } };
	const page = harness(async (operation) => {
		if (operation === "accounts.list") return { families: [{ provider: "anthropic", label: "Anthropic", accounts: [{ name: "new", kind: "oauth", state: "ok", active: true }] }], routing: { pools: [], routes: [] } };
		if (operation === "accounts.history") return { now: Date.now(), hours: [], days: [], week: [], quota: {} };
		return undefined;
	});
	const first = page.render();
	assert.match(first, /old/, "the cached account is on screen before any read answers");
	assert.match(first, /Showing the last read/, "and the page says where it came from");
	await settled();
	page.render();
	const fresh = page.render();
	assert.match(fresh, /new/, "the real read replaces it");
	assert.doesNotMatch(fresh, /Showing the last read/, "and the marker goes away");
	assert.match(store.get("pma.accounts.snapshot") ?? "", /"new"/, "the new answer is cached for the next open");
	delete (globalThis as { localStorage?: unknown }).localStorage;
	console.log("ok: the page paints the cached answer first, then the fresh one");
}

// A snapshot on screen does not swallow the fresh answer: the allowance is asked again, and its error survives the redraw.
{
	const snap = { at: Date.now() - 60_000, families: [{ provider: "anthropic", label: "Anthropic", accounts: [{ name: "work", kind: "oauth", state: "ok", active: true }] }], routing: { pools: [], routes: [] }, usage: [["anthropic/work", { kind: "loading" }]] };
	const store = new Map<string, string>([["pma.accounts.snapshot", JSON.stringify(snap)]]);
	(globalThis as { localStorage?: unknown }).localStorage = { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { store.set(key, value); } };
	const page = harness(async (operation) => {
		if (operation === "accounts.list") return { families: snap.families, routing: snap.routing };
		if (operation === "accounts.usage") throw new Error("HTTP 401");
		if (operation === "accounts.history") return { now: Date.now(), hours: [], days: [], week: [], quota: {} };
		return undefined;
	});
	page.render();
	await settled();
	assert.match(page.render(), /HTTP 401/, "the cached allowance is read again, and its failure is not overwritten by the cache");
	delete (globalThis as { localStorage?: unknown }).localStorage;
	console.log("ok: a cached open re-reads the allowance and keeps its error");
}

// A restored page asks its allowance again, and a slower second tab cannot clobber a newer snapshot.
{
	const older = { at: Date.now() - 5 * 60_000, origin: "http://x", families: [{ provider: "anthropic", label: "Anthropic", accounts: [{ name: "old", kind: "oauth", state: "ok", active: true }] }], routing: { pools: [], routes: [] }, usage: [] };
	const store = new Map<string, string>([["pma.accounts.snapshot", JSON.stringify(older)]]);
	(globalThis as { localStorage?: unknown }).localStorage = { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { store.set(key, value); }, removeItem: (key: string) => { store.delete(key); } };
	const usage: string[] = [];
	const page = harness(async (operation) => {
		if (operation === "accounts.view.read") return {};
		if (operation === "accounts.list") return { families: [{ provider: "anthropic", label: "Anthropic", accounts: [{ name: "new", kind: "oauth", state: "ok", active: true }] }], routing: { pools: [], routes: [] } };
		if (operation === "accounts.history") return { now: Date.now(), hours: [], days: [], week: [], quota: {} };
		if (operation === "accounts.usage") {
			usage.push("asked");
			// Another tab writes a newer snapshot while this one is mid-read.
			store.set("pma.accounts.snapshot", JSON.stringify({ ...older, at: Date.now() + 60_000, families: [{ provider: "xai", label: "xAI", accounts: [{ name: "other-tab", kind: "oauth", state: "ok" }] }] }));
			return [{ provider: "anthropic", account: "new", windows: [{ id: "seven_day", usedPercent: 5 }] }];
		}
		return undefined;
	});
	page.render();
	for (let round = 0; round < 6; round += 1) await settled();
	assert.ok(usage.length > 0, "the restored page re-reads the allowance instead of trusting the cache");
	assert.match(store.get("pma.accounts.snapshot") ?? "", /other-tab/, "the newer snapshot survives this tab's write");
	delete (globalThis as { localStorage?: unknown }).localStorage;
	console.log("ok: a cached open re-reads the allowance and keeps its error");
}

// A second read does not turn rows with an answer back into spinners.
{
	const releases: (() => void)[] = [];
	const page = harness(async (operation) => {
		if (operation === "accounts.list") return { families: [{ provider: "anthropic", label: "Anthropic", accounts: [{ name: "w", kind: "oauth", state: "ok", active: true }] }], routing: { pools: [], routes: [] } };
		if (operation === "accounts.history") return { now: Date.now(), hours: [], days: [], week: [], quota: {} };
		if (operation === "accounts.usage") return new Promise((resolve) => { releases.push(() => { resolve([{ provider: "anthropic", account: "w", windows: [{ id: "seven_day", usedPercent: 9 }] }]); }); });
		return undefined;
	});
	page.render();
	await settled();
	await settled();
	// First answer lands, then a refresh is asked and left hanging.
	releases[0]!();
	await settled();
	const held = page.render();
	assert.match(held, /91% left/, "the first answer is on the row");
	page.press("Refresh usage");
	await settled();
	assert.doesNotMatch(page.render(), /reading usage/, "a refresh keeps the known value instead of a spinner");
	assert.match(page.render(), /91% left/, "and the value is still the last one");
	releases[1]?.();
	page.dispose();
	console.log("ok: a refresh does not blank rows that already have an answer");
}

// A pasted redirect URL submits itself, and Paste reads the clipboard; a typed code still needs Submit.
{
	const answers: string[] = [];
	let view: Record<string, unknown> = { id: "login-9-9", status: "running", url: "https://claude.ai/oauth", prompt: { kind: "manual_code", message: "Paste the code" } };
	const page = harness(async (operation, input) => {
		if (operation === "accounts.list") return { families: [{ provider: "anthropic", label: "Anthropic", accounts: [{ name: "w", kind: "oauth", state: "ok", active: true }] }], routing: { pools: [], routes: [] } };
		if (operation === "accounts.login.start") return view;
		if (operation === "accounts.login.state") return view;
		if (operation === "accounts.login.answer") { answers.push((input as { text: string }).text); view = { ...view, prompt: { kind: "manual_code", message: "Paste the next code" } }; return view; }
		return [];
	});
	(page.constructor as never);
	page.render();
	await settled();
	page.render();
	page.press("Add account");
	page.render();
	page.type("fresh");
	page.press("Start sign-in");
	await settled();
	assert.match(page.render(), /submits itself/, "the card says a pasted address needs no press");
	page.openRow("fresh");
	page.type("abc123");
	await new Promise((resolve) => setTimeout(resolve, 620));
	assert.deepEqual(answers, [], "a half-typed code does not submit");
	page.type("abc123#state456");
	await new Promise((resolve) => setTimeout(resolve, 620));
	assert.deepEqual(answers, ["abc123#state456"], "code#state submits without a press");
	page.type("http://localhost:53692/callback?code=xyz&state=s");
	await new Promise((resolve) => setTimeout(resolve, 620));
	assert.deepEqual(answers.at(-1), "http://localhost:53692/callback?code=xyz&state=s", "a redirect URL submits too");
	Object.defineProperty(globalThis, "navigator", { value: { clipboard: { readText: async () => "fromclip#s" } }, configurable: true });
	page.render();
	page.press("Paste");
	await settled();
	assert.deepEqual(answers.at(-1), "fromclip#s", "Paste answers straight from the clipboard");
	page.dispose();
	console.log("ok: a pasted redirect answers itself, and Paste reads the clipboard");
}
