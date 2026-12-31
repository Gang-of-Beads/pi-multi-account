import type { PluginListGroup, PluginListModel, PluginListRow, PluginListStatus } from "@gang-of-beads/pi-web-plugin-api/plugin-api";

/**
 * The Accounts page as the host's list. From top to bottom it answers three questions:
 *  1. How is a request served? Each aggregate (an Anthropic pool) with its fallback order, each
 *     provider that only uses its active account, and each saved route.
 *  2. What does each account have left? One group per provider with stored accounts, every row
 *     showing its remaining allowance next to its health, and its own Use / Remove.
 *  3. What else is there? pi's own logins, and the providers nothing is set up for, in one line.
 * Everything here is a pure function of the daemon's answers, so the wording is testable without a DOM.
 */

export const CHANNELS = {
	list: "accounts.list",
	activate: "accounts.activate",
	remove: "accounts.remove",
	usage: "accounts.usage",
	loginStart: "accounts.login.start",
	loginState: "accounts.login.state",
	loginAnswer: "accounts.login.answer",
	loginCancel: "accounts.login.cancel",
	/** Hourly and daily spend per account, and the allowance over the last week. */
	history: "accounts.history",
	/** A fingerprint of the store, so an open page notices a change made elsewhere. */
	revision: "accounts.revision",
	/** The saved chart view: read once, saved and reset by the reader. */
	viewRead: "accounts.view.read",
	viewSave: "accounts.view.save",
	viewReset: "accounts.view.reset",
	ratesRead: "accounts.rates.read",
	reorder: "accounts.reorder",
	/** Prices are read from pi's models.json; the page no longer writes them. */

} as const;

/** Providers the page can sign in to; Radius needs a session's model registry, so `/accounts` only. */
export const SIGNIN_PROVIDERS: ReadonlySet<string> = new Set(["anthropic", "openai-codex", "xai", "github-copilot", "kimi-coding", "meta", "openai", "openrouter"]);

/** Providers whose subscription allowance the CLI can read. */
export const USAGE_PROVIDERS: ReadonlySet<string> = new Set(["anthropic", "openai-codex", "xai"]);

/** Providers this build no longer serves; listed only while leftovers remain. */
const RETIRED: ReadonlySet<string> = new Set(["google-antigravity"]);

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

/** One aggregate: the provider id requests name, and the accounts it tries, in order. */
export interface PoolChain {
	readonly name: string;
	readonly provider: string;
	readonly order: readonly string[];
}

/** One saved route: `pma/<id>` and its targets, in order. */
export interface RouteChain {
	readonly id: string;
	readonly mode: string;
	readonly targets: readonly string[];
}

export interface Routing {
	readonly pools: readonly PoolChain[];
	readonly routes: readonly RouteChain[];
}

/** One window of a subscription allowance, already in the page's terms. */
export interface UsageWindowView {
	readonly label: string;
	readonly leftPercent: number;
	readonly resetAt?: number;
	/**
	 * What spending it out means. `account` (the default): the account stops answering. `overage`: paid
	 * use past the plan (Anthropic's extra usage, xAI's on-demand). `model`: one model's own cap, the
	 * account still answers with the others.
	 */
	readonly kind?: "account" | "overage" | "model";
}

/** The kind of a vendor's window, by its id; the label is for reading, not for deciding. */
export function windowKind(id: string): "account" | "overage" | "model" {
	if (/^(extra_usage|on_demand)$/.test(id)) return "overage";
	if (/^seven_day_.+/.test(id)) return "model";
	return "account";
}

/** What the page knows of one account's allowance. */
export type UsageView =
	| { readonly kind: "loading" }
	| { readonly kind: "read"; readonly windows: readonly UsageWindowView[]; readonly plan?: string }
	| { readonly kind: "failed"; readonly error: string };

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

/** A vendor's window id in a few letters: `seven_day` is "7d", a 604800 s window is "week". */
export function windowLabel(id: string, windowSeconds?: number): string {
	if (windowSeconds === 18_000) return "5h";
	if (windowSeconds === 604_800) return "week";
	if (windowSeconds === 86_400) return "day";
	const known: Record<string, string> = { five_hour: "5h", seven_day: "7d", weekly: "week", daily: "day", monthly: "month" };
	if (known[id] !== undefined) return known[id];
	const scoped = /^seven_day_(.+)$/.exec(id);
	if (scoped !== null) return `7d ${scoped[1]!.replace(/_/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase())}`;
	return id.replace(/_/g, " ");
}

/** "resets in 3 d" from a unix-seconds time. */
function resetWords(now: number, resetAt: number): string {
	const minutes = Math.max(0, Math.round((resetAt * 1000 - now) / 60_000));
	if (minutes < 60) return `resets in ${String(minutes)} min`;
	const hours = Math.round(minutes / 60);
	if (hours < 48) return `resets in ${String(hours)} h`;
	return `resets in ${String(Math.round(hours / 24))} d`;
}

/** The allowance as one short phrase: every window's share left, and when an exhausted one comes back. */
export function usageWords(now: number, usage: UsageView | undefined): string | undefined {
	if (usage === undefined) return undefined;
	if (usage.kind === "loading") return "reading usage…";
	// The status already says what it means; the detail only cites the cause, briefly.
	if (usage.kind === "failed") return /renewal failed/.test(usage.error) ? "refresh refused" : usage.error;
	if (usage.windows.length === 0) return "no allowance reported";
	return usage.windows
		.map((window) => `${window.label} ${String(window.leftPercent)}% left${window.leftPercent === 0 && window.resetAt !== undefined ? `, ${resetWords(now, window.resetAt)}` : ""}`)
		.join(" · ");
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

/** What the vendor's answer proves, which outranks the clock: a refused token, a rate limit, a spent window. */
export function statusFromUsage(usage: UsageView | undefined): PluginListStatus | undefined {
	if (usage === undefined || usage.kind === "loading") return undefined;
	if (usage.kind === "failed") {
		if (/invalid_grant|renewal failed|HTTP 40[13]/i.test(usage.error)) return { label: "needs sign-in", tone: "problem" };
		if (/HTTP 429/i.test(usage.error)) return { label: "rate limited", tone: "attention" };
		return undefined;
	}
	// Only an account-wide window stops the account; a spent model cap or overage budget does not.
	if (usage.windows.some((window) => (window.kind ?? "account") === "account" && window.leftPercent === 0))
		// Overage budget left means the account still answers, billed per use.
		return usage.windows.some((window) => window.kind === "overage" && window.leftPercent > 0)
			? { label: "on extra usage", tone: "attention" }
			: { label: "limit reached", tone: "attention" };
	return undefined;
}

export interface ListControls {
	readonly activate: (provider: string, name: string) => void;
	/** Rewrite a pool's order whole, from the order editor. */
	readonly reorder: (provider: string, order: readonly string[]) => void;
	/** The pool's order as host buttons, ↑/↓ from the top rung down. */
	readonly orderBody: (provider: string, order: readonly string[]) => unknown;
	readonly remove: (provider: string, name: string) => void;
	/** Read every account's allowance again. */
	readonly refreshUsage: () => void;
	/** Whether an allowance read is on its way. */
	readonly readingUsage: () => boolean;
	/** What the page knows of an account's allowance. */
	readonly usage: (provider: string, name: string) => UsageView | undefined;
	/** A line a failed press left on the row (a refused switch, a refused removal). */
	readonly note: (provider: string, name: string) => string | undefined;
	readonly busy: (key: string) => boolean;
	/** Whether a row's management panel is open, and the toggle for it. */
	readonly expanded: (key: string) => boolean;
	readonly toggle: (key: string) => void;
	/** A row's opened panel: the account's charts (when it has any) above its own buttons. */
	readonly body: (key: string, provider: string, name: string, items: readonly ManageButton[]) => unknown;
	/** Start a sign-in: `name` renews that account, none adds a new one (the page asks for its name). */
	readonly signIn: (provider: string, name?: string) => void;
	/** The sign-in in progress, if any: which account it is for (no name: a new one), its status, and its panel. */
	readonly login: () => { readonly provider: string; readonly name?: string; readonly mode: "add" | "renew"; readonly status: PluginListStatus; readonly collapsed?: boolean } | undefined;
	readonly loginBody: () => unknown;
	/** The usage overview: its one line (tokens · turns · cost in the shown window), and its opened panel. */
	readonly spendSummary: () => { readonly window: string; readonly line: string } | undefined;
	readonly spendChart: () => unknown;
}

export interface ManageButton {
	readonly id: string;
	readonly label: string;
	readonly primary?: boolean;
	readonly tone?: "danger";
	readonly disabled?: boolean;
	readonly run: () => void;
}

/** "1st" in the fallback order. */
function ordinal(n: number): string {
	const tail = n % 10 === 1 && n % 100 !== 11 ? "st" : n % 10 === 2 && n % 100 !== 12 ? "nd" : n % 10 === 3 && n % 100 !== 13 ? "rd" : "th";
	return `${String(n)}${tail}`;
}

function accountRow(provider: string, account: AccountRow, now: number, controls: ListControls, place: number | undefined): PluginListRow {
	const key = `${provider}/${account.name}`;
	const usage = account.kind === "oauth" ? controls.usage(provider, account.name) : undefined;
	const note = controls.note(provider, account.name);
	const status = accountStatus(provider, account, controls) ?? statusOf(account);
	// Allowance first: it is what decides which account to use. The token's own clock only matters
	// where nothing better is known, or when it says something is wrong.
	const allowance = usageWords(now, usage);
	// A vendor's refusal already says the credential is bad; its lapsed clock would only repeat it.
	const clock = account.kind === "oauth" && usage?.kind !== "failed" && (allowance === undefined || account.state !== "ok") ? viaWords(now, account.state, account.expiresAt) : undefined;
	const detail = [
		place === undefined ? undefined : `${ordinal(place)} in fallback`,
		allowance,
		clock === undefined ? undefined : `token ${clock}`,
		account.key === undefined ? undefined : `key ${account.key}`,
		note,
	]
		.filter((part): part is string => part !== undefined && part !== "")
		.join(" · ");
	const busy = controls.busy(key);
	const needsSignIn = status.label === "needs sign-in";
	const buttons: ManageButton[] = [

		// The way back for a refused credential, kept under the same name and place in the fallback.
		...(account.kind === "oauth" && SIGNIN_PROVIDERS.has(provider)
			? [{ id: "signin", label: "Sign in again", primary: needsSignIn, ...(busy ? { disabled: true } : {}), run: () => { controls.signIn(provider, account.name); } }]
			: []),
		...(provider === "openai" && account.kind === "oauth"
			? [{ id: "codex-signin", label: "Add ChatGPT / Codex account", run: () => { controls.signIn("openai-codex"); } }]
			: []),
		// pi's own login has no stored entry to forget.
		...(account.kind === "builtin" ? [] : [{ id: "remove", label: "Remove", tone: "danger" as const, ...(busy ? { disabled: true } : {}), run: () => { controls.remove(provider, account.name); } }]),
	];
	// A sign-in for this account shows in its own panel, where it was started, and leads it.
	const signing = controls.login();
	// Only a re-sign-in belongs to an account's row; adding a name that exists stays in the new-account row.
	const mine = signing !== undefined && signing.mode === "renew" && signing.provider === provider && signing.name === account.name && account.kind !== "builtin";
	return {
		id: key,
		title: `${account.kind === "builtin" ? "pi login" : account.name}`,
		status: mine ? signing.status : busy ? { label: "working…", tone: "neutral" } : status,
		...(detail === "" ? {} : { detail }),
		expansion: {
			expanded: mine || controls.expanded(key),
			onToggle: () => { controls.toggle(key); },
			body: () => (mine ? controls.loginBody() : controls.body(key, provider, account.name, buttons)),
		},
	};
}

/**
 * A pasted authorization answer: `code#state`, or the whole redirect URL a browser landed on
 * (`http://localhost:53692/callback?code=…&state=…`). A lone short word is typed, not pasted.
 */
export function looksLikeOAuthAnswer(value: string): boolean {
	const text = value.trim();
	if (/^https?:\/\/\S+[?&#]code=[^\s&#]+/i.test(text)) return true;
	return /^[^\s#]{4,}[#?][^\s#]{2,}$/.test(text);
}

/** The status an account shows on its row; the chain reads the same one so the two never disagree. */
function accountStatus(provider: string, account: AccountRow | undefined, controls: ListControls): PluginListStatus | undefined {
	if (account === undefined) return undefined;
	return statusFromUsage(account.kind === "oauth" ? controls.usage(provider, account.name) : undefined) ?? statusOf(account);
}

/** A status as a chain tag: a few letters after the account's name. */
const TAG: Record<string, string> = { "needs sign-in": "sign-in", "limit reached": "limit", "on extra usage": "extra", "rate limited": "rate-limited", "not signed in": "not signed in" };
const tagged = (name: string, status: PluginListStatus | undefined): string => (status === undefined ? name : `${name} (${TAG[status.label] ?? status.label})`);

/**
 * A member's own warning (e.g. overage) need not prevent a chain from serving. `undefined` means the
 * account a chain names is gone, which is worse than one whose allowance was merely not read.
 */
const OVERAGE: PluginListStatus = { label: "on extra usage", tone: "attention" };
function memberTone(status: PluginListStatus | undefined): PluginListStatus["tone"] {
	// Signing in is the whole repair, whatever tone the refusal itself carries.
	if (status?.label === "needs sign-in" || status?.label === "not signed in") return "attention";
	if (status === undefined || status.label === "limit reached" || status.tone === "problem") return "problem";
	// A 429 from the allowance endpoint does not prove that inference is blocked.
	if (status.label === "unknown" || status.label === "rate limited") return "neutral";
	// Overage answers; every other warning is fixed by signing in.
	if (status.tone === "attention" && status.label !== OVERAGE.label) return "attention";
	return "good";
}

/** A single working path is enough. An unknown member does not hide a dead one. */
function availability(tones: PluginListStatus["tone"][]): PluginListStatus["tone"] {
	if (tones.includes("good")) return "good";
	if (tones.includes("attention")) return "attention";
	return tones.includes("problem") || tones.length === 0 ? "problem" : "neutral";
}

const sameOrder = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((name, index) => name === b[index]);

/** The routing group: how a request to each provider id is answered, and which members can answer now. */
function routingRows(families: readonly ProviderRows[], routing: Routing, controls: ListControls): PluginListRow[] {
	const rows: PluginListRow[] = [];
	// The provider's own id first: `anthropic/*` is what most requests name.
	const pools = [...routing.pools].sort((a, b) => Number(b.name === b.provider) - Number(a.name === a.provider));
	// One chain, one row: a second pool with the same members in the same order is an alias of the
	// first, not a second chain to keep in step by hand.
	const aliases = new Map<string, string[]>();
	for (const pool of pools) {
		if (pool.order.length === 0) continue;
		const signature = `${pool.provider}\u0000${pool.order.join("\u0000")}`;
		aliases.set(signature, [...(aliases.get(signature) ?? [pool.name]), pool.name]);
	}
	const emitted = new Set<string>();
	for (const pool of pools) {
		const signature = `${pool.provider}\u0000${pool.order.join("\u0000")}`;
		// A later pool with the same members in the same order was already drawn as this one's alias.
		if (pool.order.length > 0 && emitted.has(signature)) continue;
		if (pool.order.length > 0) emitted.add(signature);
		const family = families.find((candidate) => candidate.provider === pool.provider);
		// Its accounts could not be read: the aggregate may be fine, the page just cannot tell.
		if (family?.error !== undefined) {
			rows.push({ id: `pool:${pool.name}`, title: `${pool.name}/*`, detail: `accounts could not be read (${family.error})`, status: { label: "unknown", tone: "neutral" } });
			continue;
		}
		const members = pool.order.map((name) => ({ name, status: accountStatus(pool.provider, family?.accounts.find((account) => account.name === name), controls) }));
		const tones = members.map(({ status }) => memberTone(status));
		const ready = tones.filter((tone) => tone === "good").length;
		const tone = availability(tones);
		// Each member says what keeps it from answering, so the chain is readable without opening rows.
		// Overage is called out too: it still answers, but it costs money.
		const chain = members.map(({ name, status }, index) => tones[index] !== "good" || status?.label === "on extra usage" ? tagged(name, status) : name).join(" → ");
		const twins = (aliases.get(signature) ?? []).filter((name) => name !== pool.name);
		const orderNote = controls.note("order", pool.name);
		rows.push({
			id: `pool:${pool.name}`,
			title: `${pool.name}/*`,
			...(twins.length === 0 ? {} : { value: `+${String(twins.length)} ${twins.length === 1 ? "alias" : "aliases"}` }),
			detail: `${pool.order.length === 0 ? "no account to try" : chain}${orderNote === undefined ? "" : ` · ${orderNote}`}`,
			expansion: {
				expanded: controls.expanded(`order:${pool.name}`),
				onToggle: () => { controls.toggle(`order:${pool.name}`); },
				body: () => controls.orderBody(pool.name, pool.order),
			},
			status: {
				tone,
				label: pool.order.length === 0 ? "empty"
					: tone === "neutral" ? "unknown"
					: ready === 0 ? (tone === "attention" ? "sign-in to serve" : "none usable")
					: ready < pool.order.length ? `${String(ready)} of ${String(pool.order.length)} usable`
					: pool.order.length === 1 ? "1 account, no fallback"
					: `${String(pool.order.length)} accounts, fails over`,
			},
		});
	}
	// A provider without an aggregate answers with its active account alone.
	for (const family of families) {
		if (family.error !== undefined || routing.pools.some((pool) => pool.name === family.provider)) continue;
		const stored = family.accounts.filter((account) => account.kind !== "builtin");
		if (stored.length === 0) continue;
		const active = stored.find((account) => account.active) ?? family.accounts.find((account) => account.kind === "builtin") ?? stored[0];
		const status = accountStatus(family.provider, active, controls);
		// No stored account answers: the row says so instead of naming one that is not active.
		const name = active === undefined ? "no active account" : active.kind === "builtin" ? "pi login" : active.name;
		const tone = memberTone(status);
		rows.push({
			id: `active:${family.provider}`,
			title: `${family.provider}/*`,
			detail: active !== undefined && tone === "good" ? `${name} only` : active !== undefined ? `${tagged(name, status)} only` : name,
			status: { label: "no fallback", tone },
		});
	}
	// A route is a chain of its own, in the same list and the same shape.
	for (const route of routing.routes)
		rows.push({
			id: `route:${route.id}`,
			title: `pma/${route.id}`,
			detail: route.targets.join(" → "),
			value: route.mode === "order" ? "route" : route.mode,
		});
	return rows;
}

/** How the read itself is doing, so the host can say "reading", "nothing" and "failed" apart. */
export interface ReadState {
	readonly reading: boolean;
	readonly failed: boolean;
	/** When a snapshot from the browser cache is on screen (the read above it is under way). */
	readonly cachedAt?: number;
}

/** The page: routing, one group per provider with accounts, pi's own logins, and the rest in a line. */
export function accountsListModel(
	families: readonly ProviderRows[],
	now: number,
	controls: ListControls,
	readState: ReadState = { reading: false, failed: false },
	routing: Routing = { pools: [], routes: [] },
): PluginListModel {
	const groups: PluginListGroup[] = [];
	const signing = controls.login();
	const anyStored = families.some((family) => family.accounts.some((account) => account.kind !== "builtin"));
	const routes = routingRows(families, routing, controls);
	if (anyStored) {
		// The badge reports availability; the text and action still identify individual repairs.
		const tones = routes.flatMap((row) => row.status ? [row.status.tone] : []);
		const overall = availability(tones);
		const blocked = tones.filter((tone) => tone === "problem" || tone === "attention").length;
		const stored = families.flatMap(({ provider, accounts }) => accounts.filter((account) => account.kind !== "builtin")
			.map((account) => ({ provider, name: account.name, status: accountStatus(provider, account, controls) })));
		const needingSignIn = stored.filter(({ status }) => status?.label === "needs sign-in");
		const limited = stored.filter(({ status }) => status?.label === "limit reached").length;
		const count = needingSignIn.length;
		const verdict = count > 0 ? `${count} account${count === 1 ? "" : "s"} need${count === 1 ? "s" : ""} signing in`
			: blocked > 0 ? `${blocked === 1 ? "A chain has" : `${blocked} chains have`} no usable account`
			: limited > 0 ? `${limited} account${limited === 1 ? "" : "s"} at the limit`
			: tones.includes("neutral") ? "Availability unknown" : "Every account can answer";
		const first = needingSignIn[0];
		const fix = first === undefined ? undefined
			: { id: "verdict:fix", label: "Sign in", primary: true, run: () => { controls.signIn(first.provider, first.name); } };
		groups.push({
			id: "verdict",
			heading: "Accounts",
			// One refresh for every allowance on the page: they are read in one call anyway.
			headingAction: { id: "usage:refresh", label: controls.readingUsage() ? "Reading…" : "Refresh usage", disabled: controls.readingUsage(), run: () => { controls.refreshUsage(); } },
			rows: [{
				id: "verdict:line",
				title: verdict,
				status: {
					tone: overall,
					label: overall === "problem" ? "unavailable" : overall === "attention" ? "needs sign-in" : overall === "neutral" ? "unknown"
						: count || blocked || limited ? "still serving" : "ok",
				},
				...(fix === undefined ? {} : { action: fix }),
			}],
		});
	}
	if (routes.length > 0) groups.push({ id: "routing", heading: "How requests are served", rows: routes });
	// Spend is an instrument: the chains above decide who answers, this only says what has been spent.
	if (anyStored) {
		const summary = controls.spendSummary();
		const reading = controls.readingUsage();
		groups.push({
			id: "usage",
			heading: "Spend",
			rows: [{
				id: "usage:chart",
				title: summary === undefined ? "Usage" : `Usage · ${summary.window}`,
				value: summary?.line ?? "reading…",
				expansion: { expanded: controls.expanded("usage:chart"), onToggle: () => { controls.toggle("usage:chart"); }, body: () => controls.spendChart() },
			}],
		});
	}

	const loginsOnly: PluginListRow[] = [];
	const notSetUp: string[] = [];
	const canAdd: PluginListRow[] = [];
	/** Providers nothing is set up for, offered together in one row rather than a row each. */
	const offers: { provider: string; label: string }[] = [];
	for (const family of families) {
		const stored = family.accounts.filter((account) => account.kind !== "builtin");
		const login = family.accounts.find((account) => account.kind === "builtin");
		if (family.error !== undefined) {
			groups.push({ id: family.provider, heading: `${family.label} (${family.error})`, rows: [] });
			continue;
		}
		if (stored.length === 0) {
			const piLogin = family.accounts.find((account) => account.kind === "builtin");
			// Signing in to it right now: the provider's own row carries the flow.
			const flow = signing !== undefined && signing.provider === family.provider
				? { status: signing.status, expansion: { expanded: true, onToggle: () => undefined, body: () => controls.loginBody() } }
				: undefined;
			const add = flow ?? (SIGNIN_PROVIDERS.has(family.provider) ? { action: { label: "Add account", run: () => { controls.signIn(family.provider); } } } : {});
			if (piLogin?.signedIn === true) loginsOnly.push({ id: `${family.provider}/default`, title: family.label, status: { label: "pi login", tone: "neutral" }, ...add });
			// A retired provider is only worth a line while it still holds something to remove.
			else if (RETIRED.has(family.provider)) continue;
			else if (flow !== undefined || family.provider === "openai-codex") canAdd.push({ id: `${family.provider}/add`, title: family.label, ...(family.provider === "openai-codex" ? { detail: "Separate from OpenAI; existing accounts are kept. Persistent validates the selected connection before enabling." } : {}), ...add });
			else if ("action" in add) offers.push({ provider: family.provider, label: family.label });
			else notSetUp.push(family.label);
			continue;
		}
		// The order a request tries them: the aggregate's own, else the active account first.
		const pool = routing.pools.find((candidate) => candidate.name === family.provider);
		const order = pool?.order ?? [];
		const sorted = [...stored].sort((a, b) => {
			const ia = order.indexOf(a.name);
			const ib = order.indexOf(b.name);
			if (ia !== ib) return (ia === -1 ? Infinity : ia) - (ib === -1 ? Infinity : ib);
			return Number(b.active) - Number(a.active);
		});
		// pi's own login only earns a row where it is a real way back, or where it is (wrongly) in use.
		const adding = signing !== undefined && signing.mode === "add" && signing.provider === family.provider;
		const rows = [
			...sorted.map((account) => accountRow(family.provider, account, now, controls, order.length > 1 && order.includes(account.name) ? order.indexOf(account.name) + 1 : undefined)),
			// A new account being signed in sits with its provider's accounts, where "Add account" was pressed.
			...(adding ? [{ id: `${family.provider}/new`, title: signing.name ?? "New account", status: signing.status, expansion: { expanded: true, onToggle: () => undefined, body: () => controls.loginBody() } }] : []),
			...(login !== undefined && (login.signedIn === true || login.active) ? [accountRow(family.provider, login, now, controls, undefined)] : []),
		];
		groups.push({
			id: family.provider,
			heading: family.label,
			rows,
			...(SIGNIN_PROVIDERS.has(family.provider) ? { headingAction: { id: `add:${family.provider}`, label: "Add account", disabled: adding, run: () => { controls.signIn(family.provider); } } } : {}),
		});
	}
	if (loginsOnly.length > 0) groups.push({ id: "logins", heading: "pi's own logins", rows: loginsOnly });
	if (offers.length > 0)
		canAdd.push({
			id: "add:providers",
			title: `${String(offers.length)} not set up`,
			detail: offers.map((offer) => offer.label).join(", "),
			expansion: {
				expanded: controls.expanded("add:providers"),
				onToggle: () => { controls.toggle("add:providers"); },
				body: () => controls.body("add:providers", "", "", offers.map((offer) => ({ id: offer.provider, label: `Sign in to ${offer.label}`, run: () => { controls.signIn(offer.provider); } }))),
			},
		});
	if (canAdd.length > 0) groups.push({ id: "add", heading: "Other providers", rows: canAdd });
	return {
		// A failed read keeps what it found and says so; an empty one names the way out.
		read: readState.failed ? "failed" : readState.reading ? "reading" : "ready",
		words: {
			empty: "No accounts on this machine yet.",
			reading: readState.cachedAt === undefined ? "Reading the accounts…" : `Showing the last read from ${new Date(readState.cachedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}; reading again…`,
			failed: readState.cachedAt === undefined ? "The accounts could not be read." : "The last read failed; what an earlier read found is still shown.",
			stale: "The last read failed; what an earlier read found is still shown.",
		},
		groups,
		notes: [
			...(notSetUp.length > 0 ? [`${notSetUp.join(", ")}: not set up; ${notSetUp.length === 1 ? "it signs" : "they sign"} in from a session's /accounts.`] : []),
			...(routes.some((row) => row.id.startsWith("active:")) ? ["A provider without an aggregate answers with its active account; every account is also its own provider (e.g. codex-work)."] : []),
			anyStored
				? "Open a row to switch to it, sign it in again or remove it."
				: "No accounts on this machine yet. Sign one in from its provider's row.",
		],
	};
}
