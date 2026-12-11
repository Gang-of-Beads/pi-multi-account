import type { GlobalPanelContext, HtmlTemplateTag, PluginHostUi, PiWebPlugin } from "@gang-of-beads/pi-web-plugin-api/plugin-api";
import { accountsListModel, CHANNELS, type ManageButton, type ProviderRows, type Routing, type UsageView, windowKind, windowLabel } from "./accountsList.js";
import { overviewLine, renderAccountCharts, renderSpendChart } from "./charts.js";
import type { Dimension, History } from "./history.js";

/**
 * Accounts: the Go to page for pi-multi-account. It lists every account this machine holds, switches
 * the active one and forgets one, and reads a subscription's remaining allowance. Sign-in stays in a
 * session's /accounts, which already has the browser flow; the page says so rather than half-copying it.
 */

type Call = (operation: string, input?: unknown) => Promise<unknown>;

function familiesOf(answer: unknown): ProviderRows[] {
	const families: unknown = typeof answer === "object" && answer !== null ? Reflect.get(answer, "families") : undefined;
	if (!Array.isArray(families)) return [];
	return families.flatMap((entry: unknown): ProviderRows[] => {
		if (typeof entry !== "object" || entry === null) return [];
		const provider: unknown = Reflect.get(entry, "provider");
		if (typeof provider !== "string") return [];
		const accounts: unknown = Reflect.get(entry, "accounts");
		const error: unknown = Reflect.get(entry, "error");
		return [{
			provider,
			label: typeof Reflect.get(entry, "label") === "string" ? String(Reflect.get(entry, "label")) : provider,
			active: typeof Reflect.get(entry, "active") === "string" ? String(Reflect.get(entry, "active")) : null,
			error: typeof error === "string" ? error : undefined,
			accounts: Array.isArray(accounts)
				? accounts.flatMap((account: unknown) => {
					if (typeof account !== "object" || account === null) return [];
					const name: unknown = Reflect.get(account, "name");
					const kind: unknown = Reflect.get(account, "kind");
					const state: unknown = Reflect.get(account, "state");
					if (typeof name !== "string" || (kind !== "oauth" && kind !== "api_key" && kind !== "builtin")) return [];
					const expiresAt: unknown = Reflect.get(account, "expiresAt");
					const key: unknown = Reflect.get(account, "key");
					return [{
						name,
						kind,
						state: typeof state === "string" ? (state as ProviderRows["accounts"][number]["state"]) : "unknown",
						active: Reflect.get(account, "active") === true,
						...(typeof expiresAt === "number" ? { expiresAt } : {}),
						...(typeof key === "string" ? { key } : {}),
						...(Reflect.get(account, "signedIn") === true ? { signedIn: true } : {}),
					}];
				})
				: [],
		}];
	});
}

function routingOf(answer: unknown): Routing {
	const routing: unknown = typeof answer === "object" && answer !== null ? Reflect.get(answer, "routing") : undefined;
	const list = (key: string): unknown[] => {
		const value: unknown = typeof routing === "object" && routing !== null ? Reflect.get(routing, key) : undefined;
		return Array.isArray(value) ? (value as unknown[]) : [];
	};
	const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);
	const field = (value: unknown, key: string): unknown => (typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined);
	return {
		pools: list("pools").flatMap((pool) => {
			const name = field(pool, "name");
			return typeof name === "string" ? [{ name, provider: String(field(pool, "provider") ?? "anthropic"), order: strings(field(pool, "order")) }] : [];
		}),
		routes: list("routes").flatMap((route) => {
			const id = field(route, "id");
			return typeof id === "string" ? [{ id, mode: String(field(route, "mode") ?? "order"), targets: strings(field(route, "targets")) }] : [];
		}),
	};
}

/** The CLI's usage records, keyed `provider/account`, in the page's terms. */
export function usageViews(answer: unknown): Map<string, UsageView> {
	const views = new Map<string, UsageView>();
	if (!Array.isArray(answer)) return views;
	for (const record of answer as unknown[]) {
		if (typeof record !== "object" || record === null) continue;
		const provider: unknown = Reflect.get(record, "provider");
		const account: unknown = Reflect.get(record, "account");
		if (typeof provider !== "string" || typeof account !== "string") continue;
		const error: unknown = Reflect.get(record, "error");
		const plan: unknown = Reflect.get(record, "plan");
		const windows: unknown = Reflect.get(record, "windows");
		views.set(`${provider}/${account}`, typeof error === "string" && error !== ""
			? { kind: "failed", error }
			: {
					kind: "read",
					...(typeof plan === "string" ? { plan } : {}),
					windows: (Array.isArray(windows) ? (windows as unknown[]) : []).flatMap((window) => {
						if (typeof window !== "object" || window === null) return [];
						const id: unknown = Reflect.get(window, "id");
						const used: unknown = Reflect.get(window, "usedPercent");
						const seconds: unknown = Reflect.get(window, "windowSeconds");
						const resetAt: unknown = Reflect.get(window, "resetAt");
						if (typeof id !== "string" || typeof used !== "number") return [];
						return [{
							label: windowLabel(id, typeof seconds === "number" ? seconds : undefined),
							leftPercent: Math.max(0, Math.round(100 - used)),
							kind: windowKind(id),
							...(typeof resetAt === "number" ? { resetAt } : {}),
						}];
					}),
				});
	}
	return views;
}

/** What the page keeps between draws: the last list, per-row notes and busy keys, open panels. */
interface PageState {
	families: ProviderRows[];
	routing: Routing;
	/** Allowances, keyed `provider/account`; read once the list is in, then on Refresh usage. */
	usage: Map<string, UsageView>;
	usageStarted: boolean;
	/** The charts' data, read with the list and refreshed when usage is. */
	history?: History;
	scale: "hours" | "days";
	dimension: Dimension;
	notes: Map<string, string>;
	busy: Set<string>;
	open: Set<string>;
	at: number;
	reading: boolean;
	failed: boolean;
	/** The store fingerprint the page last saw, and the tick that watches for a change elsewhere. */
	seen: string;
	ticking?: ReturnType<typeof setInterval>;
}

function page(html: HtmlTemplateTag, svg: HtmlTemplateTag, call: Call | undefined, ui: PluginHostUi | undefined, context: GlobalPanelContext, state: PageState) {
	// Rows carry their actions in an expansion and draw them with renderButton; a host from before
	// either draws them flat and read-only, so it needs the same sentence as no list at all.
	if (ui?.renderList === undefined || ui.renderButton === undefined) return html`<p>This page needs a newer PI WEB on this machine.</p>`;
	const host = ui as PluginHostUi & { renderButton: NonNullable<PluginHostUi["renderButton"]> };
	if (call === undefined) return html`<p>This page needs a newer PI WEB to reach the account store.</p>`;
	const redraw = (): void => { context.host.requestRender(); };
	const act = async (key: string, run: () => Promise<unknown>, after?: (answer: unknown, note: (text: string) => void) => void): Promise<void> => {
		state.busy.add(key);
		redraw();
		try {
			const answer = await run();
			after?.(answer, (text) => { state.notes.set(key, text); });
		} catch (error) {
			state.notes.set(key, error instanceof Error ? error.message.slice(0, 160) : "the change failed");
		} finally {
			state.busy.delete(key);
			await read();
			redraw();
		}
	};
	const askRemove = async (provider: string, name: string): Promise<void> => {
		// The host's own dialog; a host from before it forgets the account on the press alone.
		if (ui?.confirm !== undefined && !(await ui.confirm({ title: `Remove ${name}?`, message: "It is forgotten on this machine; an account needs a sign-in to come back.", confirmLabel: "Remove", tone: "danger" }))) return;
		const key = `${provider}/${name}`;
		state.notes.delete(key);
		state.open.delete(key);
		await act(key, () => call(CHANNELS.remove, { provider, name }), () => { state.notes.set("page", `removed ${name}`); });
	};
	/** Read the allowance of every subscription account, or of one provider's; the rows say "reading" meanwhile. */
	const readUsage = async (provider?: string): Promise<void> => {
		const targets = state.families
			.filter((family) => provider === undefined || family.provider === provider)
			.flatMap((family) => family.accounts.filter((account) => account.kind === "oauth").map((account) => `${family.provider}/${account.name}`));
		for (const key of targets) state.usage.set(key, { kind: "loading" });
		redraw();
		try {
			const views = usageViews(await call(CHANNELS.usage, provider === undefined ? {} : { provider }));
			// The read just left a quota sample; the charts take it in.
			void readHistory();
			for (const key of targets) state.usage.set(key, views.get(key) ?? { kind: "failed", error: "not reported" });
		} catch (error) {
			const message = error instanceof Error ? error.message.slice(0, 120) : "could not be read";
			for (const key of targets) state.usage.set(key, { kind: "failed", error: message });
		}
		redraw();
	};
	const readHistory = async (): Promise<void> => {
		try {
			const answer = await call(CHANNELS.history);
			if (typeof answer === "object" && answer !== null && Array.isArray(Reflect.get(answer, "hours"))) state.history = answer as History;
		} catch {
			// no chart this time; the list still works
		}
		redraw();
	};
	/** `anthropic/work` in the reader's words: the provider's label and the account. */
	const keyLabel = (key: string): string => {
		const [provider, account] = key.split("/");
		const family = state.families.find((candidate) => candidate.provider === provider);
		return `${family?.label ?? provider ?? key}${account === undefined ? "" : ` · ${account}`}`;
	};
	const read = async (): Promise<void> => {
		try {
			const answer = await call(CHANNELS.list);
			state.families = familiesOf(answer);
			state.routing = routingOf(answer);
			// The allowance is network work: once per page, after the accounts it belongs to are known.
			if (!state.usageStarted) {
				state.usageStarted = true;
				void readUsage();
				void readHistory();
			}
			state.at = Date.now();
			state.failed = false;
		} catch (error) {
			state.notes.set("page", error instanceof Error ? error.message : "the account list could not be read");
			state.failed = true;
		} finally {
			state.reading = false;
		}
	};
	const controls = {
		activate: (provider: string, name: string): void => {
			// The old answer described the previous credential; drop it rather than let it outrank the row.
			state.notes.delete(`${provider}/${name}`);
			void act(`${provider}/${name}`, () => call(CHANNELS.activate, { provider, name }));
		},
		// Forgetting an account costs a sign-in to get back, so the press asks first; a key costs a paste.
		remove: (provider: string, name: string): void => {
			void askRemove(provider, name);
		},
		refreshUsage: (provider: string): void => { void readUsage(provider); },
		usage: (provider: string, name: string): UsageView | undefined => state.usage.get(`${provider}/${name}`),
		note: (provider: string, name: string): string | undefined => state.notes.get(`${provider}/${name}`),
		busy: (key: string): boolean => state.busy.has(key),
		expanded: (key: string): boolean => state.open.has(key),
		toggle: (key: string): void => {
			if (state.open.has(key)) state.open.delete(key);
			else state.open.add(key);
			redraw();
		},
		body: (key: string, _provider: string, _name: string, items: readonly ManageButton[]): unknown => {
			const usage = state.usage.get(key);
			const windows = usage?.kind === "read"
				? usage.windows.map((window) => ({
						id: window.label,
						label: window.label,
						left: window.leftPercent,
						...(window.resetAt === undefined ? {} : { reset: `resets ${new Date(window.resetAt * 1000).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" })}` }),
					}))
				: [];
			const history = state.history;
			const charts = history === undefined || (windows.length === 0 && history.quota[key] === undefined && !history.hours.some((bucket) => bucket.accounts[key] !== undefined))
				? ""
				: renderAccountCharts(html, svg, { now: history.now, windows, quota: history.quota[key], hours: history.hours, key });
			return html`${charts}<div style="display:flex;flex-wrap:wrap;gap:var(--pi-space-2,8px);padding:2px 0 6px">
				${items.map((item) => host.renderButton({ label: item.label, primary: item.primary === true, tone: item.tone, disabled: item.disabled === true, run: item.run }))}
			</div>`;
		},
		spendSummary: () => state.history === undefined
			? undefined
			: { window: state.scale === "hours" ? "24 h" : "7 d", line: overviewLine(state.scale === "hours" ? state.history.hours : state.history.days) },
		spendChart: (): unknown => {
			if (state.history === undefined) return html`<p style="color:var(--pi-muted);font-size:var(--pi-text-xs,12px)">Reading the history…</p>`;
			// Two small switches: the window, and what the spend is broken down by.
			const choice = <T extends string>(options: readonly [T, string][], current: T, pick: (value: T) => void) =>
				// The chosen one is the highlighted one; pressing it again changes nothing.
				options.map(([value, label]) => host.renderButton({ label, primary: value === current, run: () => { pick(value); redraw(); } }));
			return html`<div style="display:flex;flex-wrap:wrap;gap:6px 14px;padding:6px 0 2px">
					<div style="display:flex;gap:6px">${choice([["hours", "24 h"], ["days", "7 d"]] as const, state.scale, (value) => { state.scale = value; })}</div>
					<div style="display:flex;gap:6px">${choice([["accounts", "By account"], ["models", "By model"], ["providers", "By provider"]] as const, state.dimension, (value) => { state.dimension = value; })}</div>
				</div>
				${renderSpendChart(html, svg, state.scale === "hours" ? state.history.hours : state.history.days, state.scale, state.dimension, keyLabel)}`;
		},
	};
	/**
	 * An account added or removed on another device must show here without a reload, so the page asks
	 * for the store's fingerprint every two seconds and reads the list only when it moved: one small
	 * stat per tick instead of a CLI run per provider.
	 */
	const watchStore = (): void => {
		if (state.ticking !== undefined) return;
		let ticks = 0;
		const tick: ReturnType<typeof setInterval> = setInterval(() => {
			// Turns land in a log the store fingerprint does not cover: the charts re-read once a minute.
			ticks += 1;
			if (ticks % 30 === 0) void readHistory();
			void call(CHANNELS.revision)
				.then((answer) => {
					const at = typeof answer === "object" && answer !== null ? Reflect.get(answer, "at") : undefined;
					if (typeof at !== "string" || at === state.seen) return;
					// Seeded on the first tick; afterwards only a real move re-reads.
					const seeded = state.seen !== "";
					state.seen = at;
					if (seeded) void read().then(redraw);
				})
				.catch(() => undefined);
		}, 2000);
		state.ticking = tick;
		// `unref` where the host is Node, so a test process is not kept alive by the tick.
		(tick as unknown as { unref?: () => void }).unref?.();
	};
	watchStore();
	// The very first render starts the read; afterwards the store watch, a press or Try again does.
	// shortcut: no timer retry, the reader presses Try again; upgrade if failures turn out transient-common
	if (state.at === 0 && !state.reading && !state.failed) {
		state.reading = true;
		void read().then(redraw);
	}
	const pageNote = state.notes.get("page");
	const model = accountsListModel(state.families, Date.now(), controls, { reading: state.reading, failed: state.failed }, state.routing);
	return html`${pageNote === undefined ? "" : html`<p>${pageNote}</p>`}${state.failed ? html`<button type="button" @click=${(): void => { state.notes.delete("page"); state.failed = false; state.reading = true; redraw(); void read().then(redraw); }}>Try again</button>` : ""}${ui.renderList(model)}`;
}

const plugin: PiWebPlugin = {
	apiVersion: 2,
	name: "Accounts",
	activate: (context) => {
		const call: Call | undefined = context.callOperation === undefined ? undefined : (operation, input) => context.callOperation!(operation, input);
		const state: PageState = { families: [], routing: { pools: [], routes: [] }, usage: new Map(), usageStarted: false, scale: "hours", dimension: "accounts", notes: new Map(), busy: new Set(), open: new Set(), at: 0, reading: false, failed: false, seen: "" };
		return {
			// A re-activation builds fresh state; the old tick would keep drawing an abandoned page.
			dispose: (): void => {
				if (state.ticking !== undefined) clearInterval(state.ticking);
				state.ticking = undefined;
			},
			contributions: {
				globalPanels: [{
					id: "accounts",
					title: "Accounts",
					order: 40,
					icon: context.svg`<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="9" cy="8" r="3.2"></circle><path d="M3.5 19c0-3 2.6-5 5.5-5s5.5 2 5.5 5"></path><path d="M16 8.5h4.5M18.25 6.25v4.5"></path></svg>`,
					render: (panel: GlobalPanelContext) => page(context.html, context.svg, call, context.ui, panel, state),
				}],
			},
		};
	},
};

export default plugin;
