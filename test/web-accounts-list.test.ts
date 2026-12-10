import assert from "node:assert/strict";
import { accountsListModel, statusOf, viaWords, type AccountRow, type ProviderRows } from "../web/accountsList.ts";
import { usageLine } from "../web/pi-web-plugin.ts";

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
	const action = model.groups[0]!.actions![0]!;
	assert.equal(action.label, "Remove work");
	action.run();
	assert.deepEqual(control.calls, ["remove anthropic work"]);
	assert.match(model.groups[0]!.rows[0]!.detail ?? "", /seven_day: 40% left/, "a kept usage answer stays on the row");
	console.log("ok: the group removes the active account and keeps a usage note");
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
