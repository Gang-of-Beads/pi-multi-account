import assert from "node:assert/strict";
import { accountsListModel, statusOf, viaWords, type AccountRow, type ProviderRows } from "../web/accountsList.ts";
import plugin, { usageLine } from "../web/pi-web-plugin.ts";

/** The controls a page hands the model, with their calls recorded. */
function controls() {
	const calls: string[] = [];
	const busy = new Set<string>();
	return {
		calls,
		busy,
		value: {
			activate: (provider: string, name: string) => calls.push(`activate ${provider} ${name}`),
			remove: (provider: string, name: string) => calls.push(`remove ${provider} ${name}`),
			usage: (provider: string, name: string) => calls.push(`usage ${provider} ${name}`),
			note: (provider: string, name: string) => (provider === "anthropic" && name === "work" ? "seven_day: 40% left" : undefined),
			busy: (key: string) => busy.has(key),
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
	assert.deepEqual(statusOf(account("a", { state: "expired" }), now), { label: "needs sign-in", tone: "problem" });
	assert.deepEqual(statusOf(account("a", { state: "expiring" }), now), { label: "expiring", tone: "attention" });
	assert.deepEqual(statusOf(account("a"), now), { label: "ready", tone: "good" });
	assert.equal(statusOf(account("a", { kind: "api_key", state: "key" }), now).tone, "neutral");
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
	assert.equal(rows[0]!.action?.label, "Usage");
	assert.equal(rows[1]!.action?.label, "Use");
	rows[1]!.action!.run();
	rows[0]!.action!.run();
	assert.deepEqual(control.calls, ["activate anthropic spare", "usage anthropic work"]);
	// An API-key profile has no usage to read.
	const keyModel = accountsListModel([family({ active: "k", accounts: [account("k", { kind: "api_key", state: "key", active: true })] })], now, control.value);
	assert.equal(keyModel.groups[0]!.rows[0]!.action, undefined);
	console.log("ok: a row offers the action that fits its account");
}

// A busy row says so and cannot be pressed twice.
{
	const now = Date.now();
	const control = controls();
	control.busy.add("anthropic/spare");
	const model = accountsListModel([family({ accounts: [account("spare")] })], now, control.value);
	const row = model.groups[0]!.rows[0]!;
	assert.deepEqual(row.status, { label: "working…", tone: "neutral" });
	assert.equal(row.action?.disabled, true);
	console.log("ok: a busy account reads as working and is not pressable");
}

// The group's removal names the active account, and the kept note is shown on its row.
{
	const now = Date.now();
	const control = controls();
	const model = accountsListModel([family({ active: "work", accounts: [account("work", { active: true }), account("other")] })], now, control.value);
	assert.deepEqual(model.groups[0]!.actions!.map((entry) => entry.label), ["Remove work", "Remove other"], "every account can be removed, not only the active one");
	model.groups[0]!.actions![1]!.run();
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
	const model = accountsListModel([family()], Date.now(), controls().value);
	assert.match(model.notes![0]!, /\/accounts/);
	console.log("ok: an empty page points at /accounts");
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
			ui: { renderList: (): string => "[list]" },
			host: { requestRender: (): void => {} },
		} as never)
		.contributions.globalPanels[0] as unknown as { render: (context: unknown) => string };
	const context = { host: { requestRender: (): void => {} } };
	const settled = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
	assert.match(page.render(context), /Reading the accounts…/);
	await settled();
	assert.equal(calls.length, 1, "a failed list is read once, not on every draw");
	const failed = page.render(context);
	assert.match(failed, /connection refused/, "the reason a failed list is shown");
	assert.match(failed, /Try again/);
	(clickable.filter((value) => typeof value === "function").at(-1) as () => void)();
	assert.match(page.render(context), /Reading the accounts…/, "the press reads the list again");
	await settled();
	assert.equal(calls.length, 2, "only the press reads the list again");
	assert.match(page.render(context), /connection refused/);
	console.log("ok: a failed first list is said once and the press reads again");
}

// pi's own login is a row: the way back from an account, with no removal of its own.
{
	const now = Date.now();
	const control = controls();
	const model = accountsListModel([family({ active: "work", accounts: [account("default", { kind: "builtin", state: "builtin" }), account("work", { active: true })] })], now, control.value);
	const [builtinRow] = model.groups[0]!.rows;
	assert.deepEqual(builtinRow!.status, { label: "pi login", tone: "neutral" });
	assert.equal(builtinRow!.action?.label, "Use");
	builtinRow!.action!.run();
	assert.deepEqual(control.calls, ["activate anthropic default"]);
	assert.deepEqual(model.groups[0]!.actions!.map((entry) => entry.label), ["Remove work"], "nothing to remove for the login");
	// Active as the default: no action, and it keeps its row.
	const activeDefault = accountsListModel([family({ accounts: [account("default", { kind: "builtin", state: "builtin", active: true })] })], now, control.value);
	assert.equal(activeDefault.groups[0]!.rows[0]!.action, undefined);
	assert.equal(activeDefault.groups[0]!.actions, undefined);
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
	assert.deepEqual(model.groups[0]!.actions!.map((entry) => entry.label), ["Remove default-2", "Remove Default"]);
	// Even a family whose only stored row is called "default" keeps its removal.
	const named = accountsListModel([family({ accounts: [account("default", { kind: "oauth" })] })], now, controls().value);
	assert.deepEqual(named.groups[0]!.actions!.map((entry) => entry.label), ["Remove default"]);
	console.log("ok: a stored account called default keeps its removal");
}
