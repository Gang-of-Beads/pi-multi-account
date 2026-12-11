import type { PluginListGroup, PluginListModel, PluginListRow, PluginListStatus } from "@gang-of-beads/pi-web-plugin-api/plugin-api";

/**
 * The Accounts page as the host's list: one group per provider, a row per account showing what it is
 * and whether its credential still works, with the actions a browser can safely run. Everything here
 * is a pure function of the daemon's answer, so the wording is testable without a DOM.
 */

export const CHANNELS = {
	list: "accounts.list",
	activate: "accounts.activate",
	remove: "accounts.remove",
	usage: "accounts.usage",
	/** A fingerprint of the store, so an open page notices a change made elsewhere. */
	revision: "accounts.revision",
} as const;

type AccountState = "ok" | "expiring" | "expired" | "unknown" | "key" | "builtin";

export interface AccountRow {
	readonly name: string;
	readonly kind: "oauth" | "api_key" | "builtin";
	readonly active: boolean;
	readonly state: AccountState;
	readonly expiresAt?: number;
	readonly key?: string;
	/** Only on the login row: pi holds a credential of its own for the provider. */
	readonly signedIn?: boolean;
}

export interface ProviderRows {
	readonly provider: string;
	readonly label: string;
	readonly active: string | null;
	readonly accounts: readonly AccountRow[];
	readonly error?: string;
}

/** How long a credential lasts, in the reader's words. */
export function viaWords(now: number, state: AccountState, expiresAt: number | undefined): string | undefined {
	if (state === "key" || state === "builtin") return undefined;
	if (expiresAt === undefined) return state === "unknown" ? "expiry unknown" : undefined;
	const minutes = Math.round((expiresAt - now) / 60_000);
	if (minutes <= 0) return "expired";
	if (minutes < 60) return `${String(minutes)} min left`;
	const hours = Math.round(minutes / 60);
	if (hours < 36) return `${String(hours)} h left`;
	return `until ${new Date(expiresAt).toLocaleDateString()}`;
}

/** What a usage answer proved about the credential, and the evidence it cites: a 429 is rate limiting, a 401 needs a sign-in. */
function statusFromNote(note: string | undefined): { status: PluginListStatus; evidence: string } | undefined {
	if (note === undefined) return undefined;
	const signIn = /(invalid_grant)|usage failed: (HTTP 401)/i.exec(note);
	if (signIn !== null) return { status: { label: "needs sign-in", tone: "problem" }, evidence: signIn[1] ?? "HTTP 401" };
	if (/usage failed: HTTP 429/i.test(note)) return { status: { label: "rate limited", tone: "attention" }, evidence: "HTTP 429" };
	return undefined;
}

/** The status word and its colour: what the row says at a glance, judged by its own record. */
export function statusOf(account: AccountRow): PluginListStatus {
	// pi's own login is only a way back when pi actually holds a credential for that provider.
	if (account.kind === "builtin") return account.signedIn === true ? { label: "pi login", tone: "neutral" } : { label: "not signed in", tone: "attention" };
	if (account.kind === "api_key") return { label: "API key", tone: "neutral" };
	// A lapsed timestamp alone is not a sign-in: the refresh token usually still renews it.
	if (account.state === "expired") return { label: "token expired", tone: "attention" };
	if (account.state === "expiring") return { label: "expiring", tone: "attention" };
	if (account.state === "unknown") return { label: "unknown", tone: "neutral" };
	return { label: "ready", tone: "good" };
}

export interface ListControls {
	readonly activate: (provider: string, name: string) => void;
	readonly remove: (provider: string, name: string) => void;
	readonly usage: (provider: string, name: string) => void;
	/** Lines the page keeps between reads (a usage answer, a refusal), keyed by provider and name. */
	readonly note: (provider: string, name: string) => string | undefined;
	readonly busy: (key: string) => boolean;
	/** Whether a row's management panel is open, and the toggle for it. */
	readonly expanded: (key: string) => boolean;
	readonly toggle: (key: string) => void;
	/** The buttons of a management panel, drawn by the host (each acts on its own). */
	readonly buttons: (key: string, items: readonly ManageButton[]) => unknown;
}

export interface ManageButton {
	readonly id: string;
	readonly label: string;
	readonly primary?: boolean;
	readonly tone?: "danger";
	readonly disabled?: boolean;
	readonly run: () => void;
}

function accountRow(provider: string, account: AccountRow, now: number, controls: ListControls): PluginListRow {
	const key = `${provider}/${account.name}`;
	const note = controls.note(provider, account.name);
	// What the credential answered beats the clock; the note then shrinks to its evidence below.
	const proved = statusFromNote(note);
	const status = proved?.status ?? statusOf(account);
	const notePart = proved?.evidence ?? note;
	const detail = [viaWords(now, account.state, account.expiresAt), account.key === undefined ? undefined : `key ${account.key}`, notePart]
		.filter((part): part is string => part !== undefined && part !== "")
		.join(" · ");
	const busy = controls.busy(key);
	// Every action lives in the row's own panel, so "use" and "usage" never share a place: using an
	// account and reading what it has left are independent, and removal belongs to the same row.
	const buttons: ManageButton[] = [
		{ id: "use", label: "Use", primary: !account.active, ...(account.active || busy ? { disabled: true } : {}), run: () => { controls.activate(provider, account.name); } },
		...(account.kind === "builtin"
			? []
			: [
					// The CLI's usage asks an OAuth credential; a key row has none to ask.
					...(account.kind === "oauth"
						? [{ id: "usage", label: "Usage", ...(busy ? { disabled: true } : {}), run: () => { controls.usage(provider, account.name); } }]
						: []),
					{ id: "remove", label: "Remove", tone: "danger" as const, ...(busy ? { disabled: true } : {}), run: () => { controls.remove(provider, account.name); } },
				]),
	];
	return {
		id: key,
		title: account.active ? `${account.name} (active)` : account.name,
		status: busy ? { label: "working…", tone: "neutral" } : status,
		...(detail === "" ? {} : { detail }),
		expansion: {
			expanded: controls.expanded(key),
			onToggle: () => { controls.toggle(key); },
			body: () => controls.buttons(key, buttons),
		},
	};
}

/** How the read itself is doing, so the host can say "reading", "nothing" and "failed" apart. */
export interface ReadState {
	readonly reading: boolean;
	readonly failed: boolean;
}

/** The page: one group per provider, its accounts, the read state and the page-wide notes. */
export function accountsListModel(families: readonly ProviderRows[], now: number, controls: ListControls, readState: ReadState = { reading: false, failed: false }): PluginListModel {
	const groups: PluginListGroup[] = families.map((family) => {
		return {
			id: family.provider,
			heading: family.error === undefined ? family.label : `${family.label} (${family.error})`,
			rows: family.accounts.map((account) => accountRow(family.provider, account, now, controls)),
		};
	});
	return {
		// A failed read keeps what it found and says so; an empty one names the way out.
		read: readState.failed ? "failed" : readState.reading ? "reading" : "ready",
		words: {
			empty: "No accounts on this machine yet. Sign one in from a session's /accounts.",
			reading: "Reading the accounts…",
			failed: "The accounts could not be read.",
			stale: "The last read failed; what an earlier read found is still shown.",
		},
		groups,
		// Only the login rows exist on a fresh machine; the page says where a real account comes from.
		notes: [families.some((family) => family.accounts.some((account) => account.kind !== "builtin"))
			? "Sign-in and re-sign-in happen in a session's /accounts; this page lists, switches and removes what exists."
			: "No accounts on this machine yet. Sign one in from a session's /accounts."],
	};
}
