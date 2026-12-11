import assert from "node:assert/strict";
import { mock } from "node:test";
import { accountsListModel, statusOf, viaWords, type AccountRow, type ProviderRows } from "../web/accountsList.ts";
import plugin, { usageLine } from "../web/pi-web-plugin.ts";

/** The controls a page hands the model, with their calls recorded. */
function controls() {
	const calls: string[] = [];
	const busy = new Set<string>();
	const open = new Set<string>();
	return {
		calls,
		busy,
		open,
		value: {
			activate: (provider: string, name: string) => calls.push(`activate ${provider} ${name}`),
			remove: (provider: string, name: string) => calls.push(`remove ${provider} ${name}`),
			usage: (provider: string, name: string) => calls.push(`usage ${provider} ${name}`),
			note: (provider: string, name: string) => (provider === "anthropic" && name === "work" ? "seven_day: 40% left" : undefined),
			busy: (key: string) => busy.has(key),
			expanded: (key: string) => open.has(key),
			toggle: (key: string) => { if (open.has(key)) open.delete(key); else open.add(key); },
			// The host draws buttons; here they are just recorded so a test can press them.
			buttons: (_key: string, items: readonly { label: string; run: () => void; disabled?: boolean }[]) => items,
		},
	};
}

const account = (name: string, patch: Partial<AccountRow> = {}): AccountRow => ({ name, kind: "oauth", active: false, state: "ok", ...patch });
const family = (patch: Partial<ProviderRows> = {}): ProviderRows => ({ provider: "anthropic", label: "Anthropic", active: null, accounts: [], ...patch });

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

// The status colour is what the row leads with: problem before attention before good.
{
	const now = Date.now();
	assert.deepEqual(statusOf(account("a", { state: "expired" })), { label: "token expired", tone: "attention" }, "a lapsed timestamp alone is not a sign-in");
	assert.deepEqual(statusOf(account("a", { state: "expiring" })), { label: "expiring", tone: "attention" });
	assert.deepEqual(statusOf(account("a")), { label: "ready", tone: "good" });
	assert.equal(statusOf(account("a", { kind: "api_key", state: "key" })).tone, "neutral");
	console.log("ok: the status tone follows the state");
}

// Rows carry the actions in the order that matters: use an inactive account, read usage of an active one.
{
	const now = Date.now();
	const control = controls();
	const model = accountsListModel(
		[family({ active: "work", accounts: [account("work", { active: true, expiresAt: now + 3_600_000 }), account("spare")] })],
		now,
		control.value,
	);
	const rows = model.groups[0]!.rows;
	assert.deepEqual(rows.map((row) => row.title), ["work (active)", "spare"]);
	// Each row's own panel carries both, so neither has to be "won" by the other.
	const buttonsOf = (index: number) => (rows[index]!.expansion!.body() as { label: string; disabled?: boolean; run: () => void }[]);
	assert.deepEqual(buttonsOf(0).map((b) => b.label), ["Use", "Usage", "Remove"]);
	assert.equal(buttonsOf(0)[0]!.disabled, true, "the active row cannot be used again");
	assert.equal(buttonsOf(1)[0]!.disabled, undefined, "an inactive row can");
	// Usage is read from an inactive account too: using it and reading it are independent.
	buttonsOf(1)[1]!.run();
	buttonsOf(1)[0]!.run();
	buttonsOf(0)[1]!.run();
	assert.deepEqual(control.calls, ["usage anthropic spare", "activate anthropic spare", "usage anthropic work"]);
	// A key profile has no OAuth credential to ask, so no usage at all; only the builtin row lacks removal too.
	const keyRow = accountsListModel([family({ accounts: [account("k", { kind: "api_key", state: "key" })] })], now, control.value);
	assert.deepEqual((keyRow.groups[0]!.rows[0]!.expansion!.body() as { label: string }[]).map((b) => b.label), ["Use", "Remove"], "a key is used and removed, never asked for usage");
	const builtin = accountsListModel([family({ accounts: [account("default", { kind: "builtin", state: "builtin" })] })], now, control.value);
	assert.deepEqual((builtin.groups[0]!.rows[0]!.expansion!.body() as { label: string }[]).map((b) => b.label), ["Use"], "nothing to read or remove for the login");
	// The panel really opens, and only for that row.
	assert.equal(rows[0]!.expansion!.expanded, false, "a panel starts closed");
	rows[0]!.expansion!.onToggle();
	assert.equal(control.open.has("anthropic/work"), true, "the toggle opens that row");
	const reopened = accountsListModel(
		[family({ active: "work", accounts: [account("work", { active: true, expiresAt: now + 3_600_000 }), account("spare")] })],
		now,
		control.value,
	);
	assert.equal(reopened.groups[0]!.rows[0]!.expansion!.expanded, true, "the open state is read back");
	assert.equal(reopened.groups[0]!.rows[1]!.expansion!.expanded, false, "another row stays closed");
	console.log("ok: every row opens a panel with its own independent actions");
}

// A busy row says so and cannot be pressed twice.
{
	const now = Date.now();
	const control = controls();
	control.busy.add("anthropic/spare");
	const model = accountsListModel([family({ accounts: [account("spare")] })], now, control.value);
	const row = model.groups[0]!.rows[0]!;
	assert.deepEqual(row.status, { label: "working…", tone: "neutral" });
	assert.equal((row.expansion!.body() as { disabled?: boolean }[]).every((b) => b.disabled === true), true);
	console.log("ok: a busy account reads as working and is not pressable");
}

// The group's removal names the active account, and the kept note is shown on its row.
{
	const now = Date.now();
	const control = controls();
	const model = accountsListModel([family({ active: "work", accounts: [account("work", { active: true }), account("other")] })], now, control.value);
	const labelsOf = (index: number) => (model.groups[0]!.rows[index]!.expansion!.body() as { label: string; run: () => void }[]).map((b) => b.label);
	assert.deepEqual(labelsOf(0), ["Use", "Usage", "Remove"], "the active row has its own removal too");
	assert.deepEqual(labelsOf(1), ["Use", "Usage", "Remove"]);
	(model.groups[0]!.rows[1]!.expansion!.body() as { label: string; run: () => void }[])[2]!.run();
	assert.deepEqual(control.calls, ["remove anthropic other"]);
	assert.match(model.groups[0]!.rows[0]!.detail ?? "", /seven_day: 40% left/, "a kept usage answer stays on the row");
	console.log("ok: every account has a removal and a kept usage note stays on its row");
}

// A provider the daemon could not read keeps its name, says why, and does not stop the others.
{
	const model = accountsListModel([family({ error: "store unreadable" }), { provider: "xai", label: "xAI", active: null, accounts: [account("p")] }], Date.now(), controls().value);
	assert.match(model.groups[0]!.heading ?? "", /store unreadable/);
	assert.equal(model.groups[1]!.rows.length, 1);
	console.log("ok: a refused provider is said in its heading");
}

// With nothing stored the page says where accounts come from.
{
	// Only the login row: the page says where a real account comes from.
	const empty = accountsListModel([family({ accounts: [account("default", { kind: "builtin", state: "builtin" })] })], Date.now(), controls().value);
	assert.match(empty.notes![0]!, /No accounts on this machine yet.*\/accounts/);
	// A stored account: the page explains what it can do instead.
	const filled = accountsListModel([family({ accounts: [account("work")] })], Date.now(), controls().value);
	assert.match(filled.notes![0]!, /lists, switches and removes/);
	console.log("ok: an empty page points at /accounts, a filled one explains the page");
}

// The usage answer the daemon hands over is the CLI's own array; the line reads its first record's
// windows, so the two halves agree on one shape.
{
	const line = usageLine([{ provider: "anthropic", account: "personal", windows: [{ id: "seven_day", usedPercent: 10, resetAt: 1796922000 }] }]);
	assert.match(line, /^seven_day: 90% left, resets /);
	assert.equal(usageLine([]), "no allowance reported");
	assert.equal(usageLine([{ provider: "x", account: "y", windows: [] }]), "no allowance reported");
	assert.equal(usageLine([{ provider: "x", account: "y", windows: [], error: "HTTP 401" }]), "usage failed: HTTP 401");
	console.log("ok: a usage answer becomes one line per window");
}

// A first list that fails says why and is read once, not on every draw; only Try again reads again.
{
	const calls: string[] = [];
	let clickable: unknown[] = [];
	const tag = (strings: TemplateStringsArray, ...values: unknown[]): string =>
		strings.reduce((out, part, index) => `${out}${part}${index < values.length ? String(values[index]) : ""}`, "");
	const page = plugin
		.activate({
			html: (strings: TemplateStringsArray, ...values: unknown[]) => {
				clickable.push(...values);
				return tag(strings, ...values);
			},
			svg: tag,
			callOperation: async (): Promise<never> => {
				calls.push("list");
				throw new Error("connection refused");
			},
			ui: {
				// The read state is drawn as its word, so the test reads what the host would show.
				renderList: (model: { read: "reading" | "ready" | "failed"; words: Record<string, string> }): string => `${model.words[model.read] ?? ""}[list]`,
				renderButton: (): string => "[button]",
			},
			host: { requestRender: (): void => {} },
		} as never)
		.contributions.globalPanels[0] as unknown as { render: (context: unknown) => string };
	const context = { host: { requestRender: (): void => {} } };
	const settled = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
	assert.match(page.render(context), /Reading the accounts…/);
	await settled();
	assert.equal(calls.length, 1, "a failed list is read once, not on every draw");
	const failed = page.render(context);
	assert.match(failed, /The accounts could not be read/, "the failure is drawn by the host's own word");
	assert.match(failed, /connection refused/, "the reason a failed list is shown");
	assert.match(failed, /Try again/);
	(clickable.filter((value) => typeof value === "function").at(-1) as () => void)();
	assert.match(page.render(context), /Reading the accounts…/, "the press reads the list again");
	await settled();
	assert.equal(calls.length, 2, "only the press reads the list again");
	assert.match(page.render(context), /connection refused/);
	console.log("ok: a failed first list is said once and the press reads again");
	// A host that can list but not draw a row button would show the rows and no controls at all.
	const oldHost = plugin
		// eslint-disable-next-line @typescript-eslint/no-unsafe-argument
		.activate as unknown as (input: unknown) => { contributions: { globalPanels: { render: (context: unknown) => string }[] } };
	const old = oldHost({ html: tag, svg: tag, callOperation: async (): Promise<never> => { throw new Error("x"); }, ui: { renderList: (): string => "[list]" }, host: { requestRender: (): void => {} } });
	assert.match(old.contributions.globalPanels[0]!.render(context), /needs a newer PI WEB/);
}

// A usage answer describes one credential; switching away makes it stale, so it must not survive.
{
	let clickable: unknown[] = [];
	const ops: string[] = [];
	let failing = false;
	let active = "a";
	const tag = (strings: TemplateStringsArray, ...values: unknown[]): string =>
		strings.reduce((out, part, index) => `${out}${part}${index < values.length ? String(values[index]) : ""}`, "");
	// w is listed first and is not the one in use, so the first matching "Use" is its row.
	const list = () => ({ families: [{ provider: "anthropic", label: "Anthropic", active, accounts: [
		{ name: "w", kind: "oauth", state: "ready", expiresAt: Date.now() + 3_600_000, active: active === "w" },
		{ name: "a", kind: "oauth", state: "ready", expiresAt: Date.now() + 3_600_000, active: active === "a" },
	] }] });
	const page = plugin
		.activate({
			html: (strings: TemplateStringsArray, ...values: unknown[]) => {
				clickable.push(...values);
				return tag(strings, ...values);
			},
			svg: tag,
			callOperation: async (operation: string, input?: unknown): Promise<unknown> => {
				ops.push(operation);
				if (operation === "accounts.list") return list();
				if (operation === "accounts.usage") return [{ provider: "anthropic", account: "w", windows: [], error: "HTTP 401" }];
				if (operation === "accounts.activate") {
					if (failing) throw new Error("switch refused");
					active = (input as { name: string }).name;
				}
				return "";
			},
			ui: {
				renderList: (model: { groups: { rows: { title: string; status?: { label: string }; detail?: string; expansion?: { body: () => unknown } }[] }[] }): string => {
					const rows = model.groups.flatMap((group) => group.rows);
					clickable.push(...rows);
					// The host draws the panel only when a row is open; here they all are, so press() sees them.
					for (const row of rows) row.expansion?.body();
					// The model is drawn flat here, so the assertions can read the row's words back.
					return rows.map((row) => `${row.title} ${row.status?.label ?? ""}${row.detail === undefined ? "" : ` ${row.detail}`}`).join(" | ");
				},
				renderButton: (button: { label: string; run: () => void }): string => {
					clickable.push(button);
					return `[${button.label}]`;
				},
			},
			host: { requestRender: (): void => {} },
		} as never)
		.contributions.globalPanels[0] as unknown as { render: (context: unknown) => string };
	const context = { host: { requestRender: (): void => {} } };
	const settled = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));
	const press = (label: string): void => {
		const button = clickable.filter((value): value is { label: string; run: () => void } => typeof value === "object" && value !== null && "label" in value).find((value) => value.label === label);
		if (button === undefined) throw new Error(`no ${label} button`);
		button.run();
	};
	page.render(context);
	await settled();
	const ready = page.render(context);
	assert.match(ready, /a \(active\)/, "w is the one that is not in use");
	press("Usage");
	await settled();
	assert.match(page.render(context), /w needs sign-in/, "the answer shows on the row it describes");
	// A refused switch is said on the row; the answer is gone either way, so it cannot outrank the row.
	// w is not active yet, so its Use is a real press; a failure leaves the row where it was.
	failing = true;
	press("Use");
	await settled();
	const refused = page.render(context);
	assert.equal(ops.filter((op) => op === "accounts.activate").length, 1, "the press really asked for the switch");
	assert.match(refused, /w ready[^|]*switch refused/, "the refusal is said on that row, not on the page");
	assert.match(refused, /a \(active\)/, "the refused switch leaves the active account alone");
	assert.doesNotMatch(refused, /needs sign-in/, "the answer is gone even though the switch failed");
	failing = false;
	// w is still not active, so the same press works the second time.
	press("Use");
	await settled();
	const after = page.render(context);
	assert.equal(ops.filter((op) => op === "accounts.activate").length, 2, "the second press really asked for the switch");
	assert.match(after, /w \(active\)/, "the switch landed");
	assert.match(after, /a ready/, "the other account is no longer the active one");
	assert.doesNotMatch(after, /needs sign-in/, "the old answer is gone");
	assert.doesNotMatch(after, /switch refused/, "and the refusal does not outlive the switch that succeeded");
	console.log("ok: a stale usage answer does not outlive the credential it described");
}

// The page watches the store's fingerprint: a change elsewhere re-reads once, no change does not.
{
	mock.timers.enable({ apis: ["setInterval"] });
	try {
		let revision = "1";
		let reads = 0;
		let renders = 0;
		const tag = (strings: TemplateStringsArray, ...values: unknown[]): string =>
			strings.reduce((out, part, index) => `${out}${part}${index < values.length ? String(values[index]) : ""}`, "");
		const activated = plugin.activate({
				html: (strings: TemplateStringsArray, ...values: unknown[]) => tag(strings, ...values),
				svg: tag,
				callOperation: async (operation: string): Promise<unknown> => {
					if (operation === "accounts.list") { reads++; return { families: [] }; }
					if (operation === "accounts.revision") return { at: revision };
					return "";
				},
				ui: { renderList: (): string => "[list]", renderButton: (): string => "[button]" },
				host: { requestRender: (): void => { renders++; } },
			} as never) as { contributions: { globalPanels: { render: (context: unknown) => string }[] }; dispose?: () => void };
		const page = activated.contributions.globalPanels[0]!;
		const context = { host: { requestRender: (): void => { renders++; } } };
		page.render(context);
		await new Promise((resolve) => setTimeout(resolve, 5));
		const afterFirst = reads;
		page.render(context);
		mock.timers.tick(2000); // seeds: the first known fingerprint alone reads nothing more
		await new Promise((resolve) => setTimeout(resolve, 5));
		assert.equal(reads, afterFirst, "the first tick only seeds");
		page.render(context);
		mock.timers.tick(2000); // unchanged
		await new Promise((resolve) => setTimeout(resolve, 5));
		assert.equal(reads, afterFirst, "no move, no read");
		revision = "2";
		const rendersBefore = renders;
		page.render(context);
		mock.timers.tick(2000); // moved
		await new Promise((resolve) => setTimeout(resolve, 5));
		assert.equal(reads, afterFirst + 1, "a move re-reads exactly once");
		assert.ok(renders > rendersBefore, "and redraws");
		activated.dispose?.();
		revision = "3";
		mock.timers.tick(2000);
		await new Promise((resolve) => setTimeout(resolve, 5));
		assert.equal(reads, afterFirst + 1, "a disposed page stops asking");
		console.log("ok: the store watch seeds, re-reads on a move, and stops when disposed");
	} finally {
		mock.timers.reset();
	}
}

// pi's own login is a row: the way back from an account, with no removal of its own.
{
	const now = Date.now();
	const control = controls();
	const model = accountsListModel([family({ active: "work", accounts: [account("default", { kind: "builtin", state: "builtin" }), account("work", { active: true })] })], now, control.value);
	const [builtinRow] = model.groups[0]!.rows;
	// The status says whether pi holds a credential; the row and its Use are there either way.
	assert.deepEqual(builtinRow!.status, { label: "not signed in", tone: "attention" });
	const signedControl = controls();
	const signedIn = accountsListModel([family({ accounts: [account("default", { kind: "builtin", state: "builtin", signedIn: true })] })], now, signedControl.value);
	const signedRow = signedIn.groups[0]!.rows[0]!;
	assert.equal(signedIn.groups[0]!.rows.length, 1, "the signed-in login is still one row");
	assert.deepEqual(signedRow.status, { label: "pi login", tone: "neutral" });
	const signedButtons = signedRow.expansion!.body() as { label: string; run: () => void }[];
	assert.deepEqual(signedButtons.map((b) => b.label), ["Use"], "a signed-in login is a usable way back");
	signedButtons[0]!.run();
	assert.deepEqual(signedControl.calls, ["activate anthropic default"]);
	const builtinButtons = builtinRow!.expansion!.body() as { label: string; run: () => void }[];
	assert.deepEqual(builtinButtons.map((b) => b.label), ["Use"], "nothing to read or remove for the login");
	builtinButtons[0]!.run();
	assert.deepEqual(control.calls, ["activate anthropic default"]);
	// Active as the default: the button is there but disabled, and the row stays.
	const activeDefault = accountsListModel([family({ accounts: [account("default", { kind: "builtin", state: "builtin", active: true })] })], now, control.value);
	assert.equal((activeDefault.groups[0]!.rows[0]!.expansion!.body() as { disabled?: boolean }[])[0]!.disabled, true);
	assert.equal(activeDefault.groups[0]!.rows.length, 1, "the row stays");
	console.log("ok: pi's own login is a row that can be switched back to");
}

// A stored account that happens to be called "default" is not the builtin row: it still needs a
// removal, so the filter must key off the kind, not the name.
{
	const now = Date.now();
	const model = accountsListModel(
		[family({ accounts: [account("default", { kind: "builtin", state: "builtin" }), account("default-2"), account("Default")] })],
		now,
		controls().value,
	);
	const removals = (group: typeof model.groups[number]) => group.rows.map((row) => (row.expansion!.body() as { label: string }[]).map((b) => b.label));
	assert.deepEqual(removals(model.groups[0]!), [["Use"], ["Use", "Usage", "Remove"], ["Use", "Usage", "Remove"]], "the builtin row is told apart by its kind");
	// Even a row that is merely named "default" keeps its removal.
	const named = accountsListModel([family({ accounts: [account("default", { kind: "oauth" })] })], now, controls().value);
	assert.deepEqual(removals(named.groups[0]!), [["Use", "Usage", "Remove"]]);
	console.log("ok: a stored account called default keeps its removal");
}

// What the credential answered beats the clock: a rate-limited account is not a sign-in, a 401 is.
{
	const now = Date.now();
	const control = controls();
	const limited = accountsListModel([family({ accounts: [account("w", { state: "expired" })] })], now, { ...control.value, note: () => "usage failed: HTTP 429" });
	assert.deepEqual(limited.groups[0]!.rows[0]!.status, { label: "rate limited", tone: "attention" });
	assert.equal(limited.groups[0]!.rows[0]!.detail, "HTTP 429", "the detail cites the code, not the whole sentence");
	const refused = accountsListModel([family({ accounts: [account("w")] })], now, { ...control.value, note: () => "usage failed: HTTP 401" });
	assert.deepEqual(refused.groups[0]!.rows[0]!.status, { label: "needs sign-in", tone: "problem" });
	assert.equal(refused.groups[0]!.rows[0]!.detail, "HTTP 401");
	const revoked = accountsListModel([family({ accounts: [account("w")] })], now, { ...control.value, note: () => 'usage failed: {"error":"invalid_grant"}' });
	assert.equal(revoked.groups[0]!.rows[0]!.detail, "invalid_grant");
	assert.deepEqual(revoked.groups[0]!.rows[0]!.status, { label: "needs sign-in", tone: "problem" });
	assert.deepEqual(revoked.groups[0]!.rows[0]!.status, { label: "needs sign-in", tone: "problem" });
	console.log("ok: a 429 reads as rate limited, a 401 as a sign-in, both over the clock");
}
