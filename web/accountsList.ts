import type { PluginListGroup, PluginListModel, PluginListRow, PluginListStatus } from "@gang-of-beads/pi-web-plugin-api/plugin-api";
import { accountProviderId } from "../src/core/account-ids.ts";

/**
 * The Accounts page as the host's list. From top to bottom it answers three questions:
 *  1. Can a request be served, and what does that cost? One line, then each aggregate (an Anthropic
 *     pool) with its fallback order, and each saved route.
 *  2. What does each account have left? One group per provider with stored accounts, every row
 *     showing its remaining allowance next to its health, and what can be done with it.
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
	/** Let a pool begin with the first account of its order again. */
	restart: "accounts.restart",
	/** Prices are read from pi's models.json; the page no longer writes them. */

} as const;

/** Providers the page can sign in to; Radius needs a session's model registry, so `/accounts` only. */
export const SIGNIN_PROVIDERS: ReadonlySet<string> = new Set(["anthropic", "openai-codex", "xai", "github-copilot", "kimi-coding", "meta", "openai", "openrouter"]);

/** Providers whose subscription allowance the CLI can read. */
export const USAGE_PROVIDERS: ReadonlySet<string> = new Set(["anthropic", "openai-codex", "xai"]);

/** Providers this build no longer serves; listed only while leftovers remain. */
const RETIRED: ReadonlySet<string> = new Set(["google-antigravity"]);

type AccountState = "ok" | "expired" | "refused" | "unknown" | "key" | "builtin";

export interface AccountRow {
	readonly name: string;
	readonly kind: "oauth" | "api_key" | "builtin";
	readonly active: boolean;
	readonly state: AccountState;
	readonly key?: string;
	/** Only on the login row: pi holds a credential of its own for the provider. */
	readonly signedIn?: boolean;
}

export interface ProviderRows {
	readonly provider: string;
	readonly label: string;
	readonly active: string | null;
	readonly accounts: readonly AccountRow[];
}

/** One aggregate: the provider id requests name, and the accounts it tries, in order. */
export interface PoolChain {
	readonly name: string;
	readonly provider: string;
	readonly order: readonly string[];
	/** The order the next request tries them in, where that is another one: it starts with the account that answered last. */
	readonly tried?: readonly string[];
	/** It takes every stored account, the active one first: there is no order of its own to edit. */
	readonly all?: boolean;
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
	if (usage.kind === "failed") return /invalid_grant/.test(usage.error) ? "refresh refused" : usage.error;
	if (usage.windows.length === 0) return "no allowance reported";
	// What stops the whole account first. Windows that ran out and come back together are said once.
	const rank = { account: 0, model: 1, overage: 2 };
	const said = new Map<string, string[]>();
	for (const { label, leftPercent, resetAt } of [...usage.windows].sort((a, b) => rank[a.kind ?? "account"] - rank[b.kind ?? "account"])) {
		const state = leftPercent > 0 ? `${String(leftPercent)}% left` : `used up${resetAt === undefined ? "" : `, ${resetWords(now, resetAt)}`}`;
		const key = leftPercent > 0 ? `${label} ${state}` : state;
		said.set(key, [...(said.get(key) ?? []), ...(leftPercent > 0 ? [] : [label])]);
	}
	return [...said].map(([state, spent]) => (spent.length === 0 ? state : `${spent.join(" and ")} ${state}`)).join(" · ");
}

/** What an account is good for right now. */
export type Condition = "ready" | "low" | "paid" | "spent" | "throttled" | "refused" | "lapsed" | "unread" | "key" | "login" | "signedOut";
type Tone = PluginListStatus["tone"];

/** How a condition looks: on the account's own row, behind its name in a pool, and as the light of a pool that could only try this account. */
const CONDITIONS: Readonly<Record<Condition, { readonly label: string; readonly tone: Tone; readonly tag?: string; readonly serves: Tone }>> = {
	ready: { label: "ready", tone: "good", serves: "good" },
	low: { label: "nearly used up", tone: "attention", tag: "low", serves: "good" },
	paid: { label: "on extra usage", tone: "attention", tag: "extra", serves: "good" },
	spent: { label: "limit reached", tone: "attention", tag: "limit", serves: "problem" },
	// A 429 from the allowance endpoint does not prove that inference is blocked.
	throttled: { label: "rate limited", tone: "attention", tag: "rate-limited", serves: "neutral" },
	// Signing in is the whole repair, whatever the refusal looked like.
	refused: { label: "needs sign-in", tone: "problem", tag: "sign-in", serves: "attention" },
	// OpenAI's tokens last an hour, and the next request renews one that ran out.
	lapsed: { label: "renews on use", tone: "neutral", serves: "good" },
	unread: { label: "unknown", tone: "neutral", tag: "unknown", serves: "neutral" },
	key: { label: "API key", tone: "neutral", serves: "good" },
	login: { label: "pi login", tone: "neutral", serves: "good" },
	signedOut: { label: "not signed in", tone: "attention", tag: "not signed in", serves: "attention" },
};
/** An account with this little of its plan left is worth a word before it runs out. */
const LOW_PERCENT = 10;

/** What the vendor's answer proves, which outranks the stored record: a refused token, a rate limit, a spent window. */
function conditionFromUsage(usage: UsageView | undefined): Condition | undefined {
	if (usage === undefined || usage.kind === "loading") return undefined;
	if (usage.kind === "failed") return /invalid_grant|HTTP 40[13]/i.test(usage.error) ? "refused" : /HTTP 429/i.test(usage.error) ? "throttled" : undefined;
	// Only an account-wide window stops the account; a spent model cap or overage budget does not.
	const left = Math.min(...usage.windows.filter((window) => (window.kind ?? "account") === "account").map((window) => window.leftPercent));
	// Overage budget left means the account still answers, billed per use.
	if (left === 0) return usage.windows.some((window) => window.kind === "overage" && window.leftPercent > 0) ? "paid" : "spent";
	return left <= LOW_PERCENT ? "low" : undefined;
}

export function conditionOf(account: AccountRow, usage?: UsageView): Condition {
	// pi's own login is only a way back when pi actually holds a credential for that provider.
	if (account.kind === "builtin") return account.signedIn === true ? "login" : "signedOut";
	if (account.kind === "api_key") return "key";
	return conditionFromUsage(usage) ?? (account.state === "refused" ? "refused" : account.state === "expired" ? "lapsed" : account.state === "unknown" ? "unread" : "ready");
}

/** The status word and its colour: what the row says at a glance. */
export function statusOf(condition: Condition): PluginListStatus {
	const { label, tone } = CONDITIONS[condition];
	return { label, tone };
}

export interface ListControls {
	readonly activate: (provider: string, name: string) => void;
	/** The opened row of a pool, and of the `names` that share it: their order, and how to change it. */
	readonly orderBody: (pool: PoolChain, names: readonly string[]) => unknown;
	readonly remove: (provider: string, name: string) => void;
	/** Read every account's allowance again. */
	readonly refreshUsage: () => void;
	/** Whether an allowance read is on its way. */
	readonly readingUsage: () => boolean;
	/** What the page knows of an account's allowance. */
	readonly usage: (provider: string, name: string) => UsageView | undefined;
	/** What the account did in the last 24 hours, as this machine counted it. */
	readonly activity: (provider: string, name: string) => string | undefined;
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
	/** What the press does, or the page it opens in a tab of its own. */
	readonly run: (() => void) | { readonly href: string };
}

/** An account's place in the order a request tries. */
function placeWords(n: number): string {
	if (n === 1) return "tried first";
	const tail = n % 10 === 1 && n % 100 !== 11 ? "st" : n % 10 === 2 && n % 100 !== 12 ? "nd" : n % 10 === 3 && n % 100 !== 13 ? "rd" : "th";
	return `${String(n)}${tail} in fallback`;
}

/** Where OpenAI sends the users of an app that signs in with ChatGPT: it tells the app itself nothing about what is left. */
const CHATGPT_USAGE = "https://chatgpt.com/settings/usage";

function accountRow(provider: string, account: AccountRow, now: number, controls: ListControls, place: string | undefined, canUse: boolean): PluginListRow {
	const key = `${provider}/${account.name}`;
	const usage = account.kind === "oauth" ? controls.usage(provider, account.name) : undefined;
	const condition = conditionOf(account, usage);
	// The allowance decides which account to use; where the vendor tells nobody, what the account did here is what is known.
	const detail = [
		place,
		usageWords(now, usage) ?? controls.activity(provider, account.name),
		account.key === undefined ? undefined : `key ${account.key}`,
		controls.note(provider, account.name),
	]
		.filter((part): part is string => part !== undefined && part !== "")
		.join(" · ");
	const busy = controls.busy(key);
	const off = busy ? { disabled: true } : {};
	const signsIn = account.kind === "oauth" && SIGNIN_PROVIDERS.has(provider);
	const buttons: ManageButton[] = [
		...(canUse ? [{ id: "use", label: "Use", primary: true, ...off, run: () => { controls.activate(provider, account.name); } }] : []),
		// The way back for a refused credential, kept under the same name and place in the fallback.
		...(signsIn ? [{ id: "signin", label: "Sign in again", primary: condition === "refused", ...off, run: () => { controls.signIn(provider, account.name); } }] : []),
		...(provider === "openai" && account.kind === "oauth"
			? [{ id: "usage", label: "Usage on ChatGPT", run: { href: CHATGPT_USAGE } }, { id: "codex-signin", label: "Add ChatGPT / Codex account", run: () => { controls.signIn("openai-codex"); } }]
			: []),
		// pi's own login has no stored entry to forget.
		...(account.kind === "builtin" ? [] : [{ id: "remove", label: "Remove", tone: "danger" as const, ...off, run: () => { controls.remove(provider, account.name); } }]),
	];
	// A sign-in for this account shows in its own panel, where it was started, and leads it.
	const signing = controls.login();
	// Only a re-sign-in belongs to an account's row; adding a name that exists stays in the new-account row.
	const mine = signing !== undefined && signing.mode === "renew" && signing.provider === provider && signing.name === account.name && account.kind !== "builtin";
	return {
		id: key,
		title: `${account.kind === "builtin" ? "pi login" : account.name}`,
		status: mine ? signing.status : busy ? { label: "working…", tone: "neutral" } : statusOf(condition),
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

/** A single working path is enough. An unknown member does not hide a dead one. */
function availability(tones: readonly Tone[]): Tone {
	if (tones.includes("good")) return "good";
	if (tones.includes("attention")) return "attention";
	return tones.includes("problem") || tones.length === 0 ? "problem" : "neutral";
}

const storedOf = (family: ProviderRows | undefined): AccountRow[] => (family?.accounts ?? []).filter((account) => account.kind !== "builtin");

/** What requests go to, and whether it can answer: a pool, or a provider that has none and answers with one account. */
interface Serving {
	/** Every pool on the row, or the provider. */
	readonly names: readonly string[];
	readonly tone: Tone;
	/** The account whose turn it is, when it is billed for what a plan would have covered. */
	readonly billed?: Member;
}
interface Member {
	readonly name: string;
	readonly condition?: Condition;
	readonly serves: Tone;
}

/**
 * The account the next request is billed to: one past its plan, or a key that stands behind a subscription in the
 * order the reader gave. An account that may or may not answer leaves it open.
 */
function billedTo(tried: readonly Member[], order: readonly string[]): Member | undefined {
	const next = tried.find(({ serves }) => serves === "good" || serves === "neutral");
	if (next?.condition === "paid") return next;
	const before = next?.condition === "key" ? order.slice(0, order.indexOf(next.name)) : [];
	return tried.some(({ name, condition }) => condition !== "key" && before.includes(name)) ? next : undefined;
}

/** Each pool and each saved route: the ids with an order behind them. A provider without one says what it uses on its accounts' own rows. */
function routingRows(families: readonly ProviderRows[], routing: Routing, controls: ListControls): { rows: PluginListRow[]; serving: Serving[] } {
	const rows: PluginListRow[] = [];
	const serving: Serving[] = [];
	// The provider's own id first: `anthropic/*` is what most requests name.
	const pools = [...routing.pools].sort((a, b) => Number(b.name === b.provider) - Number(a.name === a.provider));
	// One chain, one row: a second pool with the same members in the same order is an alias of the
	// first, not a second chain to keep in step by hand. A list opened to be changed is its own, though:
	// a change is meant for the pool it is made on, also where it passes through another's order.
	const signatureOf = (pool: PoolChain): string =>
		pool.all !== true && controls.expanded(`order:${pool.name}`) ? pool.name : [pool.provider, pool.all === true ? "all" : "", ...pool.order, "", ...(pool.tried ?? [])].join("\u0000");
	const drawn = new Set<string>();
	for (const pool of pools) {
		const signature = signatureOf(pool);
		if (pool.order.length > 0 && drawn.has(signature)) continue;
		drawn.add(signature);
		const family = families.find((candidate) => candidate.provider === pool.provider);
		const members = (pool.tried ?? pool.order).map((name) => {
			const account = storedOf(family).find((candidate) => candidate.name === name);
			const condition = account && conditionOf(account, controls.usage(pool.provider, name));
			// A pool can name an account that is gone, which is worse than one whose allowance was merely not read.
			return { name, condition, ...(condition === undefined ? { serves: "problem" as const, tag: undefined } : CONDITIONS[condition]) };
		});
		const tone = availability(members.map(({ serves }) => serves));
		const ready = members.filter(({ serves }) => serves === "good").length;
		const aliases = pool.order.length === 0 ? [] : pools.filter((other) => other !== pool && signatureOf(other) === signature).map((other) => other.name);
		const note = controls.note("order", pool.name);
		serving.push({ names: [pool.name, ...aliases].map((name) => `${name}/*`), tone, billed: billedTo(members, pool.order) });
		rows.push({
			id: `pool:${pool.name}`,
			title: `${pool.name}/*`,
			detail: [
				// Each member says what keeps it from answering, or that it costs money, so the chain is readable without opening rows.
				pool.order.length === 0 ? "no account to try" : members.map(({ name, tag }) => (tag === undefined ? name : `${name} (${tag})`)).join(" → "),
				...(aliases.length === 0 ? [] : [`also ${aliases.map((name) => `${name}/*`).join(", ")}`]),
				...(note === undefined ? [] : [note]),
			].join(" · "),
			expansion: {
				expanded: controls.expanded(`order:${pool.name}`),
				onToggle: () => { controls.toggle(`order:${pool.name}`); },
				body: () => controls.orderBody(pool, [pool.name, ...aliases]),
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
	for (const family of families) {
		const stored = storedOf(family);
		if (stored.length === 0 || RETIRED.has(family.provider) || routing.pools.some((pool) => pool.name === family.provider)) continue;
		// With no account active, pi's own login is what answers.
		const answers = stored.find((account) => account.active) ?? family.accounts.find((account) => account.kind === "builtin") ?? stored[0]!;
		const condition = conditionOf(answers, controls.usage(family.provider, answers.name));
		const { serves } = CONDITIONS[condition];
		serving.push({ names: [family.label], tone: serves, ...(condition === "paid" ? { billed: { name: answers.name, condition, serves } } : {}) });
	}
	// A route is a chain of its own, in the same list and the same shape.
	for (const route of routing.routes)
		rows.push({
			id: `route:${route.id}`,
			title: `pma/${route.id}`,
			detail: route.targets.join(" → "),
			value: route.mode === "order" ? "route" : route.mode,
		});
	return { rows, serving };
}

/** What the first line says of accounts in a condition, the worst first. */
const VERDICTS: readonly (readonly [Condition, one: string, many: string])[] = [
	["refused", "needs signing in", "need signing in"],
	["paid", "is on paid extra usage", "are on paid extra usage"],
	["spent", "is at its limit", "are at their limit"],
	["low", "is nearly used up", "are nearly used up"],
];

/** The page's first line: whether requests are answered, and the worst thing about it; whatever else is worth knowing stands under it. */
function verdictRow(families: readonly ProviderRows[], serving: readonly Serving[], controls: ListControls): PluginListRow {
	const overall = availability(serving.map(({ tone }) => tone));
	const stored = families.flatMap((family) => storedOf(family).map((account) => ({
		provider: family.provider,
		account: account.name,
		name: `${family.label} ${account.name}`,
		condition: conditionOf(account, controls.usage(family.provider, account.name)),
	})));
	const lines = VERDICTS.flatMap(([condition, one, many]) => {
		const which = stored.filter((account) => account.condition === condition);
		return which.length === 0 ? [] : [which.length === 1 ? `${which[0]!.name} ${one}` : `${String(which.length)} accounts ${many}`];
	});
	const refused = stored.find(({ condition }) => condition === "refused");
	// What only needs a sign-in is already named by the account that does.
	const blocked = serving.filter(({ tone }) => tone === "problem" || (tone === "attention" && refused === undefined)).flatMap(({ names }) => names);
	// An account past its plan is named by its own line; a key has none.
	const keyed = serving.filter(({ billed }) => billed?.condition === "key");
	const onKey = keyed.flatMap(({ names }) => names);
	lines.splice(refused === undefined ? 0 : 1, 0,
		...(blocked.length === 0 ? [] : [blocked.length === 1 ? `${blocked[0]!} cannot answer` : `${String(blocked.length)} providers cannot answer`]),
		...(onKey.length === 0 ? [] : [`${onKey.join(" and ")} ${onKey.length === 1 ? "is" : "are"} billed to the API key ${[...new Set(keyed.map(({ billed }) => billed!.name))].join(" and ")}`]));
	return {
		id: "verdict:line",
		title: lines[0] ?? (overall === "problem" ? "No account can answer" : serving.some(({ tone }) => tone === "neutral") ? "Availability unknown" : "Every account can answer"),
		...(lines.length < 2 ? {} : { detail: lines.slice(1).join(" · ") }),
		status: overall === "problem" ? { tone: overall, label: "unavailable" }
			: overall === "attention" ? { tone: overall, label: "needs sign-in" }
			: overall === "neutral" ? { tone: overall, label: "unknown" }
			: serving.some(({ billed }) => billed !== undefined) ? { tone: "attention", label: "costs extra" }
			: { tone: overall, label: lines.length > 0 ? "still serving" : "ok" },
		...(refused === undefined ? {} : { action: { label: "Sign in", primary: true, run: () => { controls.signIn(refused.provider, refused.account); } } }),
	};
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
	const anyStored = families.some((family) => storedOf(family).length > 0);
	const { rows: routes, serving } = routingRows(families, routing, controls);
	if (anyStored)
		groups.push({
			id: "verdict",
			heading: "Accounts",
			// One refresh for every allowance on the page: they are read in one call anyway.
			headingAction: { id: "usage:refresh", label: controls.readingUsage() ? "Reading…" : "Refresh usage", disabled: controls.readingUsage(), run: () => { controls.refreshUsage(); } },
			rows: [verdictRow(families, serving, controls)],
		});
	if (routes.length > 0) groups.push({ id: "routing", heading: "How requests are served", rows: routes });
	// Spend is an instrument: the chains above decide who answers, this only says what has been spent.
	if (anyStored) {
		const summary = controls.spendSummary();
		groups.push({
			id: "usage",
			heading: "Spend",
			rows: [{
				id: "usage:chart",
				title: summary === undefined ? "Usage" : `Last ${summary.window}`,
				detail: summary?.line ?? "reading…",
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
		const stored = storedOf(family);
		const login = family.accounts.find((account) => account.kind === "builtin");
		if (stored.length === 0) {
			// Signing in to it right now: the provider's own row carries the flow.
			const flow = signing !== undefined && signing.provider === family.provider
				? { status: signing.status, expansion: { expanded: true, onToggle: () => undefined, body: () => controls.loginBody() } }
				: undefined;
			const add = flow ?? (SIGNIN_PROVIDERS.has(family.provider) ? { action: { label: "Add account", run: () => { controls.signIn(family.provider); } } } : {});
			if (login?.signedIn === true) loginsOnly.push({ id: `${family.provider}/default`, title: family.label, status: { label: "pi login", tone: "neutral" }, ...add });
			// A retired provider is only worth a line while it still holds something to remove.
			else if (RETIRED.has(family.provider)) continue;
			else if (flow !== undefined || family.provider === "openai-codex") canAdd.push({ id: `${family.provider}/add`, title: family.label, ...(family.provider === "openai-codex" ? { detail: "Separate from OpenAI; existing accounts are kept." } : {}), ...add });
			else if ("action" in add) offers.push({ provider: family.provider, label: family.label });
			else notSetUp.push(family.label);
			continue;
		}
		// The order a request tries them: the aggregate's own, else the active account first.
		const pool = routing.pools.find((candidate) => candidate.name === family.provider);
		const order = pool?.order ?? [];
		const tried = pool?.tried ?? order;
		const sorted = [...stored].sort((a, b) => {
			const ia = order.indexOf(a.name);
			const ib = order.indexOf(b.name);
			if (ia !== ib) return (ia === -1 ? Infinity : ia) - (ib === -1 ? Infinity : ib);
			return Number(b.active) - Number(a.active);
		});
		// pi's own login only earns a row where it is a real way back, or where it is (wrongly) in use.
		const adding = signing !== undefined && signing.mode === "add" && signing.provider === family.provider;
		// A pool's order is changed on the pool; without one, the account in use is chosen here.
		const place = (account: AccountRow): string | undefined =>
			pool !== undefined ? (tried.length > 1 && tried.includes(account.name) ? placeWords(tried.indexOf(account.name) + 1) : undefined)
				: account.active && sorted.length > 1 ? "in use" : undefined;
		const canUse = (account: AccountRow): boolean => pool === undefined && !account.active && (account.kind !== "builtin" || account.signedIn === true);
		const rows = [
			...sorted.map((account) => accountRow(family.provider, account, now, controls, place(account), canUse(account))),
			// A new account being signed in sits with its provider's accounts, where "Add account" was pressed.
			...(adding ? [{ id: `${family.provider}/new`, title: signing.name ?? "New account", status: signing.status, expansion: { expanded: true, onToggle: () => undefined, body: () => controls.loginBody() } }] : []),
			...(login !== undefined && (login.signedIn === true || login.active) ? [accountRow(family.provider, login, now, controls, login.active ? "in use" : undefined, canUse(login))] : []),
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
	const example = families.find((family) => storedOf(family).length > 0);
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
			...(example === undefined ? ["No accounts on this machine yet. Sign one in from its provider's row."]
				: [`Every account is also a provider of its own in /model, such as ${accountProviderId(example.provider, storedOf(example)[0]!.name)}.`]),
		],
	};
}
