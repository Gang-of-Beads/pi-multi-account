import type { PluginListGroup, PluginListModel, PluginListRow, PluginListStatus } from "@gang-of-beads/pi-web-plugin-api/plugin-api";

/**
 * The Accounts page as the host's list: one group per provider, a row per account showing what it is
 * and whether its credential still works, with the actions a browser can safely run. Everything here
 * is a pure function of the daemon's answer, so the wording is testable without a DOM.
 */

export const CHANNELS = { list: "accounts.list", activate: "accounts.activate", remove: "accounts.remove", usage: "accounts.usage" } as const;

type AccountState = "ok" | "expiring" | "expired" | "unknown" | "key" | "builtin";

export interface AccountRow {
	readonly name: string;
	readonly kind: "oauth" | "api_key" | "builtin";
	readonly active: boolean;
	readonly state: AccountState;
	readonly expiresAt?: number;
	readonly key?: string;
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

/** The status word and its colour: what the row says at a glance. */
export function statusOf(account: AccountRow, now: number): PluginListStatus {
	if (account.kind === "builtin") return { label: "pi login", tone: "neutral" };
	if (account.kind === "api_key") return { label: "API key", tone: "neutral" };
	if (account.state === "expired") return { label: "needs sign-in", tone: "problem" };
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
}

function accountRow(provider: string, account: AccountRow, now: number, controls: ListControls): PluginListRow {
	const key = `${provider}/${account.name}`;
	const status = statusOf(account, now);
	const detail = [viaWords(now, account.state, account.expiresAt), account.key === undefined ? undefined : `key ${account.key}`, controls.note(provider, account.name)]
		.filter((part): part is string => part !== undefined && part !== "")
		.join(" · ");
	const busy = controls.busy(key);
	// The most likely press is the other one, so an inactive row offers "Use"; a removal is a group action.
	// An inactive row offers the switch; an active one offers what can be done with it — usage for a
	// subscription, nothing for a key or pi's own login.
	const use = !account.active
		? { label: "Use", primary: true, run: (): void => { controls.activate(provider, account.name); } }
		: account.kind === "oauth"
			? { label: "Usage", run: (): void => { controls.usage(provider, account.name); } }
			: undefined;
	return {
		id: key,
		title: account.active ? `${account.name} (active)` : account.name,
		status: busy ? { label: "working…", tone: "neutral" } : status,
		...(detail === "" ? {} : { detail }),
		...(use === undefined ? {} : { action: { ...use, disabled: busy, tone: undefined } }),
	};
}

/** The page: one group per provider, its accounts, and the page-wide notes. */
export function accountsListModel(families: readonly ProviderRows[], now: number, controls: ListControls): PluginListModel {
	const groups: PluginListGroup[] = families.map((family) => {
		// pi's own login has no stored entry to forget.
		const removable = family.accounts.filter((account) => account.kind !== "builtin");
		return {
			id: family.provider,
			heading: family.error === undefined ? family.label : `${family.label} (${family.error})`,
			rows: family.accounts.map((account) => accountRow(family.provider, account, now, controls)),
			// A removal per account, not only the active one: the row's own button is the more likely press.
			...(removable.length === 0
				? {}
				: {
						actions: removable.map((account) => ({
							id: `remove:${account.name}`,
							label: `Remove ${account.name}`,
							tone: "danger" as const,
							disabled: controls.busy(`${family.provider}/${account.name}`),
							run: (): void => { controls.remove(family.provider, account.name); },
						})),
					}),
		};
	});
	const empty = groups.every((group) => group.rows.length === 0);
	return {
		read: "ready",
		words: { empty: "", reading: "", failed: "", stale: "" },
		groups,
		notes: empty
			? ["No accounts on this machine yet. Sign one in from a session's /accounts, then reload this page."]
			: ["Sign-in and re-sign-in happen in a session's /accounts; this page lists, switches and removes what exists."],
	};
}
