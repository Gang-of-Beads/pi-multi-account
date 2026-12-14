/**
 * An `anthropic-<account>` alias pins one session, and pinning one session must
 * not change what every other session uses.
 *
 * The alias resolves its own bound account regardless of the stored `active`
 * one, so writing `active` buys nothing for the session doing the choosing --
 * but it does decide which account the canonical `anthropic` provider sends,
 * for every other session on the machine. A session that merely *opened* on a
 * pinned model was enough to move it, and an unrelated session mid-request
 * could then fail with a 401 from an account it never chose.
 */
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const agentDir = mkdtempSync(join(tmpdir(), "pi-multi-account-pin-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_MULTI_ACCOUNT_AUTO_IMPORT = "0";
process.env.PI_MULTI_ACCOUNT_BACKGROUND_REFRESH = "0";

const accountsFile = join(agentDir, "pi-accounts.json");
const credential = (token: string) => ({
	type: "oauth" as const,
	access: `sk-ant-oat-${token}`,
	refresh: `${token}-refresh`,
	// Far future: nothing here should attempt a refresh.
	expires: 4102444800000,
});

writeFileSync(
	accountsFile,
	`${JSON.stringify(
		{
			version: 1,
			providers: {
				anthropic: {
					active: "alpha",
					accounts: { alpha: credential("alpha"), beta: credential("beta") },
				},
			},
		},
		null,
		2,
	)}\n`,
	"utf8",
);

const { AccountStore } = await import("@narumitw/pi-accounts/src/accounts.ts");
const { reportPinnedAliasAccount } = await import("../src/session-state.ts");

const store = new AccountStore();

const ctx = {
	model: { provider: "anthropic-beta", id: "claude-fable-5" },
	ui: {
		notify: () => undefined,
	},
} as unknown as Parameters<typeof reportPinnedAliasAccount>[1];

await reportPinnedAliasAccount(store, ctx);

const active = (JSON.parse(readFileSync(accountsFile, "utf8")) as {
	providers: { anthropic: { active?: string } };
}).providers.anthropic.active;

assert.equal(
	active,
	"alpha",
	"selecting an alias must leave the machine-wide active account alone; " +
		"the alias already resolves its own account, and rewriting this makes " +
		"one session's choice change what every other session sends",
);

console.log("alias pinning: selecting an alias leaves the active account alone");

// A pin that no longer resolves: the session follows the active account rather than dying on a
// provider id nobody can find, and it says so (#16).
{
	const { followActiveAccount } = await import("../src/session-state.ts");
	const told: string[] = [];
	const switched: { provider: string; id: string }[] = [];
	const pinnedCtx = {
		model: { provider: "anthropic-gone", id: "claude-fable-5" },
		ui: { notify: (message: string) => { told.push(message); }, setStatus: () => undefined },
		modelRegistry: { find: (provider: string, id: string) => ({ provider, id }) },
		setModel: async (next: { provider: string; id: string }) => { switched.push(next); },
	} as unknown as Parameters<typeof followActiveAccount>[0];
	await followActiveAccount(pinnedCtx, "gone");
	assert.deepEqual(switched, [{ provider: "anthropic", id: "claude-fable-5" }], "it resolves the canonical provider's copy of the same model and switches to it");
	assert.match(told[0] ?? "", /follows the active account/, "and tells the reader the pin is gone");

	const failingCtx = { model: { provider: "anthropic-x", id: "m" }, modelRegistry: { find: () => undefined }, ui: { notify: (m: string) => told.push(m), setStatus: () => undefined } } as never;
	await followActiveAccount(failingCtx, "gone");
	assert.match(told.at(-1) ?? "", /Re-add it with \/accounts/, "a host that cannot switch keeps the old advice");
	console.log("ok: a pinned session follows the active account when its account is gone");
}

// The footer says a pin is a pin, and a failed turn on a now-unused account says which one.
{
	const { noteTurnFailure, showStaleFailure, clearTurnFailure } = await import("../src/session-state.ts");
	const status = new Map<string, string | undefined>();
	const liveCtx = {
		model: { provider: "anthropic", id: "m" },
		sessionManager: { getSessionId: () => "s-1" },
		ui: { setStatus: (key: string, value: string | undefined) => { status.set(key, value); } },
	} as never;
	await store.updateProviderAsync("anthropic", async (current) => ({ ...current, active: "beta" }));
	noteTurnFailure("s-1", "alpha");
	await showStaleFailure("s-1", store, liveCtx);
	assert.equal(status.get("pma-stale"), "last turn failed on alpha; now beta — send again to retry on it");
	noteTurnFailure("s-1", "beta");
	await showStaleFailure("s-1", store, liveCtx);
	assert.equal(status.get("pma-stale"), undefined, "a failure on the account in use now needs no note");
	clearTurnFailure("s-1", liveCtx);
	console.log("ok: a stale failure names the old account, and is dropped once it is not stale");
}

// The status hook itself follows a gone pin: a session is repaired, not just told.
{
	const { reportPinnedAliasAccount } = await import("../src/session-state.ts");
	const switched: string[] = [];
	const statusCtx = {
		model: { provider: "anthropic-ghost", id: "claude-fable-5" },
		ui: { notify: () => undefined, setStatus: () => undefined },
		modelRegistry: { find: (provider: string, id: string) => ({ provider, id }) },
		setModel: async (next: { provider: string; id: string }) => { switched.push(`${next.provider}/${next.id}`); },
	} as unknown as Parameters<typeof reportPinnedAliasAccount>[1];
	await reportPinnedAliasAccount(store, statusCtx);
	assert.deepEqual(switched, ["anthropic/claude-fable-5"], "reporting a gone pin follows the active account");
	console.log("ok: the status hook repairs a gone pin");
}
