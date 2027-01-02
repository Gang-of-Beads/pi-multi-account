import type { GlobalPanelContext, HtmlTemplateTag, PluginHostUi, PiWebPlugin } from "@gang-of-beads/pi-web-plugin-api/plugin-api";
import { accountsListModel, CHANNELS, looksLikeOAuthAnswer, type ListControls, type ManageButton, type PoolChain, type ProviderRows, type Routing, USAGE_PROVIDERS, type UsageView, windowKind, windowLabel } from "./accountsList.js";
import { overviewLine, renderAccountCharts, renderSpendChart } from "./charts.js";
import type { Dimension, History } from "./history.js";
import { moved, renderRungs, RUNGS_STYLE } from "./rungs.js";

/**
 * Accounts: the Go to page for pi-multi-account. It lists every account this machine holds, signs in,
 * switches and forgets them, orders a pool, and reads a subscription's remaining allowance.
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
		return [{
			provider,
			label: typeof Reflect.get(entry, "label") === "string" ? String(Reflect.get(entry, "label")) : provider,
			active: typeof Reflect.get(entry, "active") === "string" ? String(Reflect.get(entry, "active")) : null,
			accounts: Array.isArray(accounts)
				? accounts.flatMap((account: unknown) => {
					if (typeof account !== "object" || account === null) return [];
					const name: unknown = Reflect.get(account, "name");
					const kind: unknown = Reflect.get(account, "kind");
					const state: unknown = Reflect.get(account, "state");
					if (typeof name !== "string" || (kind !== "oauth" && kind !== "api_key" && kind !== "builtin")) return [];
					const key: unknown = Reflect.get(account, "key");
					return [{
						name,
						kind,
						state: typeof state === "string" ? (state as ProviderRows["accounts"][number]["state"]) : "unknown",
						active: Reflect.get(account, "active") === true,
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
			return typeof name === "string" ? [{ name, provider: String(field(pool, "provider") ?? "anthropic"), order: strings(field(pool, "order")), ...(strings(field(pool, "tried")).length === 0 ? {} : { tried: strings(field(pool, "tried")) }), ...(field(pool, "all") === true ? { all: true } : {}) }] : [];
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

/** Sign-in methods that do not need a browser on the daemon's own machine. */
const HEADLESS = /copy_code|device_code|manual|headless/;

/** Whether the page is open on another device than the one running PI WEB (a browser login returns to localhost there). */
function remote(): boolean {
	const host = (globalThis as { location?: { hostname?: string } }).location?.hostname ?? "localhost";
	return !/^(localhost|127\.0\.0\.1|\[::1\])$/.test(host);
}

/** What the daemon reports of a sign-in (src/web-login.ts `LoginView`). */
interface LoginView {
	readonly id: string;
	readonly status: "running" | "done" | "failed" | "cancelled";
	readonly url?: string;
	readonly instructions?: string;
	readonly device?: { readonly code: string; readonly uri: string };
	readonly prompt?: { readonly kind: string; readonly message: string; readonly placeholder?: string; readonly options?: readonly { readonly id: string; readonly label: string }[] };
	readonly progress?: string;
	readonly info?: string;
	readonly error?: string;
}

/** A sign-in on the page: naming it (a new account), running, or showing how it ended. */
export interface LoginState {
	provider: string;
	mode: "add" | "renew";
	name?: string;
	/** What the reader is typing: the new account's name, then the code or URL a prompt asks for. */
	draft: string;
	/** The start request is on its way. */
	starting?: boolean;
	view?: LoginView;
	error?: string;
	poll?: ReturnType<typeof setInterval>;
	/** Pending auto-submit of a pasted answer. */
	submitTimer?: ReturnType<typeof setTimeout>;
	/** The panel folds away once nothing waits on the reader, and on success. */
	collapsed?: boolean;
}

/** How the chart opens until a view is saved, as `view|metric|scale|dimension`. */
const DEFAULT_VIEW = "stacked|tokens|hours|accounts";

/** What the page keeps between draws: the last list, per-row notes and busy keys, open panels. */
interface PageState {
	families: ProviderRows[];
	/** What the store says, except for an order the reader has just changed: see `orders`. */
	routing: Routing;
	/** The saves of changed orders, one after another: how many were ever asked for, and how many are still to come. */
	orders: Promise<void>;
	moves: number;
	unsaved: number;
	/** What the host handed over last: an earlier visit to the page can no longer ask for a redraw. */
	panel?: GlobalPanelContext;
	/** Allowances, keyed `provider/account`; read once the list is in, then on Refresh usage. */
	usage: Map<string, UsageView>;
	usageStarted: boolean;
	/** The charts' data, read with the list and refreshed when usage is. */
	history?: History;
	scale: "hours" | "days" | "week";
	dimension: Dimension;
	view: "bars" | "stacked" | "heatmap";
	metric: "tokens" | "cost";
	/** Whether the view groups are open; closed by default so the switches stay a single line. */
	viewOpen: boolean;
	/** The view the user saved, as `view|metric|scale|dimension` (the order it is read back in). */
	saved: string | undefined;
	/** Declared prices per model, as the editor holds them; undefined when not read yet. */
	rates: Record<string, { input: number; output: number; cacheRead?: number; cacheWrite?: number }> | undefined;
	/** The sign-in being set up or running; one at a time. */
	login?: LoginState;
	notes: Map<string, string>;
	busy: Set<string>;
	open: Set<string>;
	at: number;
	reading: boolean;
	failed: boolean;
	/** The store fingerprint the page last saw, and the tick that watches for a change elsewhere. */
	seen: string;
	/** When the cache on screen was read, so the words can say "showing 14:03" instead of a blank page. */
	cachedAt?: number;
	/** Restore the snapshot and request the saved view once per activation. */
	restored?: boolean;
	viewEdited?: boolean;
	ticking?: ReturnType<typeof setInterval>;
}

function page(html: HtmlTemplateTag, svg: HtmlTemplateTag, call: Call | undefined, ui: PluginHostUi | undefined, context: GlobalPanelContext, state: PageState) {
	// Rows carry their actions in an expansion and draw them with renderButton; a host from before
	// either draws them flat and read-only, so it needs the same sentence as no list at all.
	if (ui?.renderList === undefined || ui.renderButton === undefined) return html`<p>This page needs a newer PI WEB on this machine.</p>`;
	const host = ui as PluginHostUi & { renderButton: NonNullable<PluginHostUi["renderButton"]> };
	if (call === undefined) return html`<p>This page needs a newer PI WEB to reach the account store.</p>`;
	state.panel = context;
	const redraw = (): void => { state.panel?.host.requestRender(); };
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
		const wanted = state.families
			.filter((family) => USAGE_PROVIDERS.has(family.provider) && (provider === undefined || family.provider === provider))
			.flatMap((family) => family.accounts.filter((account) => account.kind === "oauth").map((account) => ({ provider: family.provider, name: account.name, key: `${family.provider}/${account.name}` })));
		// Only rows without an answer blink: on a slow read the four already-known ones keep their
		// values instead of turning into spinners every tick.
		for (const target of wanted) if (state.usage.get(target.key) === undefined) state.usage.set(target.key, { kind: "loading" });
		redraw();
		try {
			// One account per call: the server can then reuse a fresh answer and honour that account's
			// 429 wait, which a whole-provider read would walk straight past.
			for (const target of wanted) {
				try {
					const views = usageViews(await call(CHANNELS.usage, { provider: target.provider, name: target.name }));
					state.usage.set(target.key, views.get(target.key) ?? { kind: "failed", error: "not reported" });
				} catch (error) {
					state.usage.set(target.key, { kind: "failed", error: error instanceof Error ? error.message.slice(0, 120) : "could not be read" });
				}
				redraw();
			}
			// The read just left quota samples; the charts take them in.
			void readHistory();
			saveSnapshot();
		} catch (error) {
			const message = error instanceof Error ? error.message.slice(0, 120) : "could not be read";
			for (const target of wanted) state.usage.set(target.key, { kind: "failed", error: message });
		}
		redraw();
	};
	const readHistory = async (): Promise<void> => {
		try {
			// Prices ride along with the history that uses them: one read, and the editor never shows
			// a stale figure next to a fresh chart.
			void call(CHANNELS.ratesRead).then((held) => { if (typeof held === "object" && held !== null) { state.rates = held as PageState["rates"]; redraw(); } }).catch(() => undefined);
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
	/**
	 * The last read, in the browser.
	 *
	 * A phone on a tailnet takes a second or two to list accounts; showing the previous answer at once
	 * and replacing it when the new one lands is the difference between a page and a blank screen. It is
	 * a hint, not truth: the words say when it was read, and a real read always follows.
	 */
	// Every machine's page is served from this origin, and holds accounts of its own.
	const SNAPSHOT_KEY = `pma.accounts.snapshot:${context.machine.id}`;
	const SNAPSHOT_MAX_AGE_MS = 12 * 3_600_000;
	// Two hosts behind one origin must not swap lists.
	const SNAPSHOT_ORIGIN = globalThis.location?.origin ?? "";

	const restoreSnapshot = (): void => {
		try {
			const held = globalThis.localStorage?.getItem(SNAPSHOT_KEY);
			if (held === null || held === undefined) return;
			const parsed = JSON.parse(held) as { at?: number; origin?: string; families?: unknown; routing?: unknown; usage?: unknown };
			if (parsed.origin !== undefined && parsed.origin !== SNAPSHOT_ORIGIN) return;
			if (typeof parsed.at !== "number" || Date.now() - parsed.at > SNAPSHOT_MAX_AGE_MS) return;
			// Families are stored as the answer's own `families` array, inside the same wrapper the reader takes.
			const families = familiesOf({ families: parsed.families });
			if (families.length === 0) return;
			state.families = families;
			state.routing = routingOf({ routing: parsed.routing });
			// A half-written entry must not reach the model: keep only the shapes it reads. Nor must one that no read
			// will replace: of an account that is gone, or of a provider an older version asked.
			const asked = new Set(families.filter(({ provider }) => USAGE_PROVIDERS.has(provider)).flatMap(({ provider, accounts }) => accounts.map(({ name }) => `${provider}/${name}`)));
			if (Array.isArray(parsed.usage)) {
				const kept = parsed.usage.filter((entry): entry is [string, UsageView] =>
					Array.isArray(entry) && asked.has(entry[0] as string) && typeof entry[1] === "object" && entry[1] !== null && "kind" in entry[1] && entry[1].kind !== "loading");
				state.usage = new Map(kept.map(([key, view]) => [key, view.kind === "read" ? { ...view, windows: Array.isArray(view.windows) ? view.windows : [] } : view]));
			}
			state.cachedAt = parsed.at;
		} catch {
			// A cache that cannot be read is not a page failure; one that parses to nothing is dropped.
			try { globalThis.localStorage?.removeItem(SNAPSHOT_KEY); } catch { /* same */ }
		}
	};

	const saveSnapshot = (): void => {
		try {
			// Before any list lands there is no `at`: fall back to the snapshot's own time, or a refresh
			// pressed early would stamp 0 and the next open would throw the entry away.
			const at = state.at || state.cachedAt || 0;
			if (at === 0) return;
			// A tab still showing an older snapshot must not clobber a newer one from another tab.
			const held = globalThis.localStorage?.getItem(SNAPSHOT_KEY);
			if (held !== null && held !== undefined) {
				const stored = JSON.parse(held) as { at?: number };
				if (typeof stored.at === "number" && stored.at > at) return;
			}
			globalThis.localStorage?.setItem(SNAPSHOT_KEY, JSON.stringify({ at, origin: SNAPSHOT_ORIGIN, families: state.families, routing: state.routing, usage: [...state.usage] }));
		} catch {
			// Storage full or denied: the page works without it.
		}
	};

	const read = async (): Promise<void> => {
		const { moves, unsaved } = state;
		try {
			const answer = await call(CHANNELS.list);
			state.families = familiesOf(answer);
			const revision: unknown = typeof answer === "object" && answer !== null ? Reflect.get(answer, "revision") : undefined;
			// Read before a move was saved, it would put the list back under the reader's finger: the next look reads it again.
			if (unsaved > 0 || moves !== state.moves) state.seen = "";
			else {
				state.routing = routingOf(answer);
				if (typeof revision === "string") state.seen = revision;
			}
			// The allowance is network work: once per page, after the accounts it belongs to are known.
			// A restored page counts as not-yet-read: cached shares are minutes old by definition.
			if (!state.usageStarted || state.cachedAt !== undefined) {
				state.usageStarted = true;
				void readUsage();
				void readHistory();
			}
			state.at = Date.now();
			state.cachedAt = undefined;
			if (state.failed) state.notes.delete("page"); // what the failed read said
			state.failed = false;
			saveSnapshot();
		} catch (error) {
			state.notes.set("page", error instanceof Error ? error.message : "the account list could not be read");
			state.failed = true;
			state.seen = ""; // the next look reads it again
		} finally {
			state.reading = false;
		}
	};
	/** The provider's label as the page shows it. */
	const labelOf = (provider: string): string => state.families.find((family) => family.provider === provider)?.label ?? provider;
	const stopPolling = (): void => {
		if (state.login?.poll !== undefined) clearInterval(state.login.poll);
				if (state.login?.submitTimer !== undefined) clearTimeout(state.login.submitTimer);
		if (state.login !== undefined) state.login.poll = undefined;
	};
	/** Follow a running sign-in once a second until it ends; then the list and that provider's usage are read again. */
	const follow = (): void => {
		const login = state.login;
		if (login === undefined || login.view === undefined || login.poll !== undefined) return;
		const id = login.view.id;
		const tick: ReturnType<typeof setInterval> = setInterval(() => {
			void call(CHANNELS.loginState, { id })
				.then((answer) => {
					if (state.login !== login) return;
					login.view = answer as LoginView;
					if (login.view.prompt !== undefined) login.collapsed = false;
					if (login.view.status !== "running") {
						stopPolling();
						if (login.view.status === "done") {
							void read().then(() => {
								readUsage(login.provider);
								// Success needs no confirmation panel: the row is the confirmation.
								if (state.login === login) { state.login = undefined; redraw(); }
							});
						}
					}
					redraw();
				})
				.catch((error: unknown) => {
					if (state.login !== login) return;
					login.error = error instanceof Error ? error.message : "the sign-in could not be read";
					stopPolling();
					redraw();
				});
		}, 1000);
		login.poll = tick;
		(tick as unknown as { unref?: () => void }).unref?.();
	};
	const startLogin = async (login: LoginState): Promise<void> => {
		login.error = undefined;
		login.starting = true;
		redraw();
		try {
			const view = (await call(CHANNELS.loginStart, { provider: login.provider, name: login.name, mode: login.mode })) as LoginView;
			// Closed or replaced while the start was on its way: the flow it started must not run unseen.
			if (state.login !== login) {
				if (view.status === "running") void call(CHANNELS.loginCancel, { id: view.id }).catch(() => undefined);
				return;
			}
			login.view = view;
			login.draft = "";
			follow();
		} catch (error) {
			login.error = error instanceof Error ? error.message : "the sign-in could not start";
		} finally {
			login.starting = false;
		}
		redraw();
	};
	const closeLogin = (): void => {
		const login = state.login;
		stopPolling();
		state.login = undefined;
		if (login?.view?.status === "running") void call(CHANNELS.loginCancel, { id: login.view.id }).catch(() => undefined);
		redraw();
	};
	const button = (label: string, run: () => void, options: { primary?: boolean; tone?: "danger"; disabled?: boolean } = {}) =>
		host.renderButton({ label, run, primary: options.primary === true, ...(options.tone === undefined ? {} : { tone: options.tone }), disabled: options.disabled === true });
	const field = (login: LoginState, placeholder: string, secret = false) => html`<input
		type=${secret ? "password" : "text"}
		autocomplete="off"
		spellcheck="false"
		.value=${login.draft}
		placeholder=${placeholder}
		@input=${(event: Event): void => {
			login.draft = (event.target as HTMLInputElement).value;
			// A pasted redirect URL or `code#state` needs no second press; typing waits for a pause.
			if (login.view?.prompt?.kind !== "manual_code") return;
			if (login.submitTimer !== undefined) clearTimeout(login.submitTimer);
			login.submitTimer = setTimeout(() => {
				login.submitTimer = undefined;
				if (login.view?.prompt?.kind === "manual_code" && login.draft.trim() !== "" && looksLikeOAuthAnswer(login.draft)) void answer(login.draft);
			}, 500);
		}}
		style="width:100%;box-sizing:border-box;min-height:36px;padding:6px 10px;border:1px solid var(--pi-border);border-radius:var(--pi-radius-md,8px);background:var(--pi-surface);color:var(--pi-text);font:inherit"
	/>`;
	/** The panel of a sign-in: what to do next, in the reader's words. */
	const loginBody = (): unknown => {
		const login = state.login;
		if (login === undefined) return "";
		const muted = "color:var(--pi-muted);font-size:var(--pi-text-xs,12px)";
		const row = (...items: unknown[]) => html`<div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center">${items}</div>`;
		const errorLine = login.error === undefined ? "" : html`<p style="margin:0;color:var(--pi-danger)">${login.error}</p>`;
		// Naming a new account.
		if (login.view === undefined)
			return html`<div style="display:grid;gap:8px;padding:4px 0 8px">
				${login.provider === "openai" ? html`<p style=${muted}>This saves an OpenAI account. Persistent can check this connection directly; a separate Codex login is not required.</p>` : login.provider === "openai-codex" ? html`<p style=${muted}>This saves a separate ChatGPT / Codex account. Existing OpenAI accounts are kept. Persistent checks the selected connection before enabling.</p>` : ""}
				<label style=${muted}>Name for the new ${labelOf(login.provider)} account (letters, digits, . _ -)</label>
				${field(login, "e.g. work")}
				${errorLine}
				${row(button(login.starting === true ? "Starting…" : "Start sign-in", () => { login.name = login.draft.trim(); void startLogin(login); }, { primary: true, disabled: login.starting === true }), button("Cancel", closeLogin))}
			</div>`;
		const view = login.view;
		if (view.status === "done")
			return html`<div style="display:grid;gap:8px;padding:4px 0 8px"><p style="margin:0">Signed in. ${login.name} is saved${login.mode === "add" ? "; open its row to use it" : " and keeps its place in the fallback"}.</p>${row(button("Close", closeLogin, { primary: true }))}</div>`;
		if (view.status !== "running")
			return html`<div style="display:grid;gap:8px;padding:4px 0 8px"><p style="margin:0;color:var(--pi-danger)">${view.status === "cancelled" ? "Cancelled." : `Sign-in failed: ${view.error ?? "no reason given"}`}</p>${row(button("Try again", () => { login.view = undefined; if (login.mode === "renew" || login.name !== undefined) void startLogin(login); else redraw(); }, { primary: true }), button("Close", closeLogin))}</div>`;
		const prompt = view.prompt;
		return html`<div style="display:grid;gap:10px;padding:4px 0 8px">
			${view.url === undefined ? "" : html`<div style="display:grid;gap:6px">
				<span style=${muted}>1. Open the sign-in page and approve.</span>
				<a href=${view.url} target="_blank" rel="noopener noreferrer" style="display:inline-flex;align-items:center;justify-content:center;min-height:36px;padding:0 14px;border-radius:var(--pi-radius-md,8px);background:var(--pi-accent);color:var(--pi-on-accent,#fff);text-decoration:none;font-weight:600;width:max-content">Open sign-in page ↗</a>
				${view.instructions === undefined ? "" : html`<span style=${muted}>${view.instructions}</span>`}
			</div>`}
			${view.device === undefined ? "" : html`<div style="display:grid;gap:6px">
				<span style=${muted}>Enter this code at the verification page:</span>
				<code style="font-size:1.4em;letter-spacing:.12em;user-select:all">${view.device.code}</code>
				<a href=${view.device.uri} target="_blank" rel="noopener noreferrer" style="color:var(--pi-accent)">${view.device.uri} ↗</a>
			</div>`}
			${prompt === undefined ? "" : prompt.kind === "select" && prompt.options !== undefined
				? html`<div style="display:grid;gap:6px"><span>${prompt.message}</span>${row(...prompt.options.map((option) => button(option.label, () => { void answer(option.id); }, { primary: remote() && HEADLESS.test(option.id) })))}${remote() && prompt.options.some((option) => HEADLESS.test(option.id)) ? html`<span style=${muted}>This page is open away from the machine running PI WEB, where a browser login would return; the headless option works from here.</span>` : ""}</div>`
				: html`<div style="display:grid;gap:6px">
					<span style=${muted}>${view.url === undefined ? "" : "2. "}${prompt.message}</span>
					${field(login, prompt.placeholder ?? (prompt.kind === "manual_code" ? "paste the code, or the whole address you were sent to" : ""), prompt.kind === "secret")}
					${row(button("Submit", () => { void answer(login.draft); }, { primary: true }), prompt.kind === "manual_code" && typeof globalThis.navigator?.clipboard?.readText === "function"
						? button("Paste", () => { void pasteAnswer(); })
						: undefined)}${prompt.kind === "manual_code" ? html`<span style=${muted}>A pasted whole address submits itself. If you opened the link on this phone, copy the address it landed on and paste it here.</span>` : ""}
				</div>`}
			${view.progress === undefined ? "" : html`<span style=${muted}>${view.progress}</span>`}
			${view.info === undefined ? "" : html`<span style=${muted}>${view.info}</span>`}
			${errorLine}
			${row(button("Cancel", closeLogin))}
		</div>`;
	};
	const pasteAnswer = async (): Promise<void> => {
		const login = state.login;
		try {
			const text = await globalThis.navigator.clipboard.readText();
			if (login === undefined || login.view === undefined) return;
			login.draft = text;
			await answer(text);
		} catch {
			if (login !== undefined) { login.error = "The clipboard could not be read; paste into the field."; redraw(); }
		}
	};
	const answer = async (text: string): Promise<void> => {
		const login = state.login;
		// A plain text prompt may take a blank answer (Copilot: blank means github.com); a code may not.
		if (login?.view === undefined || (text.trim() === "" && login.view.prompt?.kind !== "text")) return;
		try {
			login.view = (await call(CHANNELS.loginAnswer, { id: login.view.id, text })) as LoginView;
			login.draft = "";
			login.collapsed = login.view.prompt === undefined;
			if (login.submitTimer !== undefined) clearTimeout(login.submitTimer);
			login.submitTimer = undefined;
			login.error = undefined;
		} catch (error) {
			login.error = error instanceof Error ? error.message : "the answer was not taken";
		}
		redraw();
	};
	const controls: ListControls = {
		activate: (provider: string, name: string): void => {
			// The old answer described the previous credential; drop it rather than let it outrank the row.
			state.notes.delete(`${provider}/${name}`);
			void act(`${provider}/${name}`, () => call(CHANNELS.activate, { provider, name }));
		},
		orderBody: (pool: PoolChain, names: readonly string[]): unknown => {
			const key = `order/${pool.name}`;
			/** Shown at once and saved after the one before, so that a second move starts from where the first has left the list. */
			const reorder = (order: readonly string[]): void => {
				const move = ++state.moves;
				state.unsaved++;
				const save = async (): Promise<void> => {
					try {
						await call(CHANNELS.reorder, { provider: pool.name, order: [...order] });
					} finally {
						state.unsaved--;
					}
				};
				state.routing = { ...state.routing, pools: state.routing.pools.map((held) => (held.name === pool.name ? { name: held.name, provider: held.provider, order } : held)) };
				state.orders = state.orders.then(async () => {
					state.notes.delete(key); // each save holds the whole order, so it makes up for one that failed
					// Only the last one is followed by a read: the others know less than what is on screen.
					if (move === state.moves) await act(key, save);
					else await save().catch((error: unknown) => { state.notes.set(key, error instanceof Error ? error.message.slice(0, 160) : "the change failed"); });
				});
				redraw();
			};
			const muted = "color:var(--pi-muted);font-size:var(--pi-text-xs,12px)";
			const first = pool.order[0];
			const starts = pool.tried === undefined || first === undefined ? "" : html`<div style="display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin:0 0 8px">
				<span style=${`flex:1 1 180px;${muted}`}>Requests start with ${pool.tried[0]}, which answered last.</span>
				${button(`Start with ${first}`, () => { state.notes.delete(key); void act(key, async () => { for (const name of names) await call(CHANNELS.restart, { provider: name }); }); }, { disabled: state.busy.has(key) })}
			</div>`;
			if (pool.order.length < 2) return html`<p style=${muted}>${pool.all === true ? "It takes every account stored here." : "An account is added with /pool-add in a session."}</p>`;
			if (pool.all !== true)
				return html`<style>${RUNGS_STYLE}</style>${starts}${renderRungs(html, svg, {
					rungs: pool.order.map((title) => ({ title })),
					move: (from, to) => { reorder(moved(pool.order, from, to)); },
				})}`;
			return html`<style>${RUNGS_STYLE}.rung { padding: 0 var(--pi-space-4, 8px) 0 var(--pi-space-5, 12px); gap: var(--pi-space-4, 8px); }</style><div style="display:grid;gap:6px">
				<span style=${muted}>It takes every account stored here, the active one first.</span>${starts}
				<ol class="rungs">${pool.order.map((name, index) => html`<li class="rung"><span class="name"><span>${name}</span></span>${index === 0 ? "" : button("Try first", () => { state.notes.delete(key); void act(key, () => call(CHANNELS.activate, { provider: pool.provider, name })); }, { disabled: state.busy.has(key) })}</li>`)}</ol>
			</div>`;
		},
		// Forgetting an account costs a sign-in to get back, so the press asks first; a key costs a paste.
		remove: (provider: string, name: string): void => {
			void askRemove(provider, name);
		},
		refreshUsage: (): void => { void readUsage(); },
		readingUsage: (): boolean => [...state.usage.values()].some((view) => view.kind === "loading"),
		signIn: (provider: string, name?: string): void => {
			// One sign-in at a time; a new press replaces one that has not started or has ended.
			if (state.login?.view?.status === "running" || state.login?.starting === true) return;
			stopPolling();
			state.login = { provider, mode: name === undefined ? "add" : "renew", ...(name === undefined ? {} : { name }), draft: "" };
			if (name !== undefined) void startLogin(state.login);
			redraw();
		},
		login: () => {
			const login = state.login;
			if (login === undefined) return undefined;
			const status = login.view === undefined
				? { label: login.error === undefined ? "name it" : "check the name", tone: "neutral" as const }
				: login.view.status === "done"
					? { label: "signed in", tone: "good" as const }
					: login.view.status === "running"
						? { label: login.view.prompt !== undefined ? "waiting for you" : "in progress", tone: "attention" as const }
						: { label: login.view.status, tone: "problem" as const };
			return { provider: login.provider, mode: login.mode, ...(login.name === undefined ? {} : { name: login.name }), status, ...(login.collapsed === true ? { collapsed: true } : {}) };
		},
		loginBody,
		usage: (provider: string, name: string): UsageView | undefined => state.usage.get(`${provider}/${name}`),
		activity: (provider: string, name: string): string | undefined => {
			const own = (state.history?.hours ?? []).flatMap((bucket) => { const spend = bucket.accounts[`${provider}/${name}`]; return spend === undefined ? [] : [{ start: bucket.start, accounts: { own: spend } }]; });
			return own.length === 0 ? undefined : `${overviewLine(own)} in 24 h`;
		},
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
				${items.map(({ label, primary, tone, disabled, run }) => typeof run === "function"
					? host.renderButton({ label, primary: primary === true, tone, disabled: disabled === true, run })
					: html`<a href=${run.href} target="_blank" rel="noopener noreferrer" style="display:inline-flex;align-items:center;min-height:36px;padding:0 4px;color:var(--pi-accent)">${label} ↗</a>`)}
			</div>`;
		},
		spendSummary: () => state.history === undefined
			? undefined
			: { window: state.scale === "hours" ? "24 h" : "7 d", line: overviewLine((state.scale === "week" ? state.history.week : state.scale === "hours" ? state.history.hours : state.history.days)) },
		spendChart: (): unknown => {
			if (state.history === undefined) return html`<p style="color:var(--pi-muted);font-size:var(--pi-text-xs,12px)">Reading the history…</p>`;
			// Two small switches: the window, and what the spend is broken down by.
			// Save appears only when the current combination differs from the saved one: a saved view that
			// is already on screen needs no second press.
			const current = `${state.view}|${state.metric}|${state.scale}|${state.dimension}`;
			const viewActions = () => [
				...((state.saved ?? DEFAULT_VIEW) === current ? [] : [{ label: "Save view", primary: true, run: () => { state.viewEdited = true; void call(CHANNELS.viewSave, { metric: state.metric, view: state.view, scale: state.scale, dimension: state.dimension }).then(() => { state.saved = current; redraw(); }).catch(() => undefined); } }]),
				...(state.saved === undefined ? [] : [{ label: "Reset", run: () => { state.viewEdited = true; void call(CHANNELS.viewReset).then(() => { state.saved = undefined; redraw(); }).catch(() => undefined); } }]),
			].map((item) => host.renderButton({ label: item.label, primary: item.primary === true, run: item.run }));
			// Prices are pi's own (`models.json`, cost per model): the page states where they live.
			const priced = Object.keys(state.rates ?? {}).length > 0;
			const pricesNote = html`<div style="color:var(--pi-muted);font-size:var(--pi-text-xs,12px);padding:4px 0">Prices come from <span style="font-family:var(--pi-font-mono,monospace)">models.json</span> (cost per model); a model without one uses the built-in card.</div>`;
			const choice = <T extends string>(options: readonly [T, string][], chosen: T, pick: (value: T) => void) =>
				options.map(([value, label]) => host.renderButton({ label, primary: value === chosen, run: () => { state.viewEdited = true; pick(value); redraw(); } }));
			// One line: the window, then one control that names the current view.
			const viewName = `${state.metric === "cost" ? "Cost" : "Tokens"} · ${state.view === "heatmap" ? "heat map" : state.view} · ${state.dimension === "accounts" ? "by account" : state.dimension === "models" ? "by model" : "by provider"}`;
			return html`<div style="display:grid;gap:6px;padding:6px 0 2px">
					<div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center">
						<span style="display:flex;gap:6px">${choice([["hours", "24 h"], ["days", "7 d"], ["week", "7 d · hours"]] as const, state.scale, (value) => { state.scale = value; })}</span>
						${host.renderButton({ label: `${state.viewOpen ? "▾" : "▸"} ${viewName}`, run: () => { state.viewOpen = !state.viewOpen; redraw(); } })}
						<span style="display:flex;gap:6px;margin-left:auto">${viewActions()}</span>
					</div>
					${state.viewOpen ? html`<div style="display:grid;gap:6px;padding:6px 0">
						<div style="display:flex;gap:6px">${choice([["tokens", "Tokens"], ["cost", "Cost"]] as const, state.metric, (value) => { state.metric = value; })}</div>
						<div style="display:flex;gap:6px">${choice([["stacked", "Stacked"], ["bars", "Bars"], ["heatmap", "Heat map"]] as const, state.view, (value) => { state.view = value; })}</div>
						<div style="display:flex;gap:6px">${choice([["accounts", "By account"], ["models", "By model"], ["providers", "By provider"]] as const, state.dimension, (value) => { state.dimension = value; })}</div>
					</div>` : ""}
				</div>
				${state.metric !== "cost" ? "" : pricesNote}
				${renderSpendChart(html, svg, (state.scale === "week" ? state.history.week : state.scale === "hours" ? state.history.hours : state.history.days), state.scale, state.dimension, keyLabel, state.view, state.metric, priced ? "own" : "card")}`;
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
			// An idle background tab keeps no reader waiting; its next look comes with the store watch.
			if (globalThis.document?.visibilityState === "hidden") return;
			// Turns land in a log the store fingerprint does not cover: the charts re-read once a minute.
			ticks += 1;
			if (ticks % 30 === 0) void readHistory();
			// Every 45 s the allowances are asked again. It costs nothing when the server still holds a
			// fresh answer (60 s reuse, one request per account at most) and keeps a limit that just
			// moved visible without a press.
			if (ticks % 22 === 1 && state.at > 0) void readUsage();
			void call(CHANNELS.revision)
				.then((answer) => {
					const at = typeof answer === "object" && answer !== null ? Reflect.get(answer, "at") : undefined;
					if (typeof at !== "string" || at === state.seen) return;
					state.seen = at;
					void read().then(redraw);
				})
				.catch(() => undefined);
		}, 2000);
		state.ticking = tick;
		// `unref` where the host is Node, so a test process is not kept alive by the tick.
		(tick as unknown as { unref?: () => void }).unref?.();
	};
	watchStore();
	if (!state.restored) {
		state.restored = true;
		restoreSnapshot();
		void call(CHANNELS.viewRead).then((answer) => {
			if (state.ticking === undefined || state.saved !== undefined) return;
			const keys = ["view", "metric", "scale", "dimension"] as const;
			if (typeof answer !== "object" || answer === null) return;
			// An older record may name a scale or dimension this build dropped: keep only known values.
			const views = ["bars", "stacked", "heatmap"] as const, metrics = ["tokens", "cost"] as const;
			const scales = ["hours", "days", "week"] as const, dimensions = ["accounts", "models", "providers"] as const;
			const lists = [views, metrics, scales, dimensions] as const;
			const held = keys.map((key, index) => {
				const value = Reflect.get(answer, key);
				const list: readonly string[] = lists[index] ?? [];
				return typeof value === "string" && list.includes(value) ? value : String(state[key]);
			});
			// A late read still tells us what was saved, but must not undo a local choice.
			if (!state.viewEdited) {
				[state.view, state.metric, state.scale, state.dimension] = held as [typeof state.view, typeof state.metric, typeof state.scale, typeof state.dimension];
			}
			state.saved = held.join("|");
			redraw();
		}).catch(() => undefined);
	}
	// The very first render starts the read; afterwards the store watch, a press or Try again does.
	// shortcut: no timer retry, the reader presses Try again; upgrade if failures turn out transient-common
	if (state.at === 0 && !state.reading && !state.failed) {
		state.reading = true;
		void read().then(redraw);
	}
	const pageNote = state.notes.get("page");
	const model = accountsListModel(state.families, Date.now(), controls, { reading: state.reading, failed: state.failed, cachedAt: state.cachedAt }, state.routing);
	return html`${pageNote === undefined ? "" : html`<p>${pageNote}</p>`}${state.failed ? html`<button type="button" @click=${(): void => { state.notes.delete("page"); state.failed = false; state.reading = true; redraw(); void read().then(redraw); }}>Try again</button>` : ""}${ui.renderList(model)}`;
}

const plugin: PiWebPlugin = {
	apiVersion: 2,
	name: "Accounts",
	activate: (context) => {
		const call: Call | undefined = context.callOperation === undefined ? undefined : (operation, input) => context.callOperation!(operation, input);
		const state: PageState = { families: [], routing: { pools: [], routes: [] }, orders: Promise.resolve(), moves: 0, unsaved: 0, usage: new Map(), usageStarted: false, scale: "hours", dimension: "accounts", view: "stacked", metric: "tokens", viewOpen: false, saved: undefined, rates: undefined, notes: new Map(), busy: new Set(), open: new Set(), at: 0, reading: false, failed: false, seen: "", cachedAt: undefined, restored: false };
		return {
			// A re-activation builds fresh state; the old tick would keep drawing an abandoned page.
			dispose: (): void => {
				if (state.ticking !== undefined) clearInterval(state.ticking);
				state.ticking = undefined;
				if (state.login?.poll !== undefined) clearInterval(state.login.poll);
				if (state.login?.submitTimer !== undefined) clearTimeout(state.login.submitTimer);
				// A page that goes away cancels its sign-in rather than leave it waiting 15 minutes.
				if (state.login?.view?.status === "running" && call !== undefined) void call(CHANNELS.loginCancel, { id: state.login.view.id }).catch(() => undefined);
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
