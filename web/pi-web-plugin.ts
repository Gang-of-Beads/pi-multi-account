import type { GlobalPanelContext, HtmlTemplateTag, PluginHostUi, PiWebPlugin } from "@gang-of-beads/pi-web-plugin-api/plugin-api";
import { accountsListModel, CHANNELS, type ManageButton, type ProviderRows } from "./accountsList.js";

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

/** The usage answer as one line: what is left of each window. */
export function usageLine(answer: unknown): string {
	const record: unknown = Array.isArray(answer) && answer.length > 0 ? answer[0] : undefined;
	// The CLI reports a failed read on the account's own record; saying "no allowance" then would
	// read as an empty plan.
	const failure: unknown = typeof record === "object" && record !== null ? Reflect.get(record, "error") : undefined;
	if (typeof failure === "string" && failure !== "") return `usage failed: ${failure}`;
	const windows: unknown = typeof record === "object" && record !== null ? Reflect.get(record, "windows") : undefined;
	if (!Array.isArray(windows) || windows.length === 0) return "no allowance reported";
	return windows
		.flatMap((window: unknown): string[] => {
			if (typeof window !== "object" || window === null) return [];
			const id: unknown = Reflect.get(window, "id");
			const used: unknown = Reflect.get(window, "usedPercent");
			const resets: unknown = Reflect.get(window, "resetAt");
			if (typeof id !== "string" || typeof used !== "number") return [];
			const left = Math.max(0, 100 - used);
			const when = typeof resets === "number" ? `, resets ${new Date(resets * 1000).toLocaleString()}` : "";
			return [`${id}: ${String(left)}% left${when}`];
		})
		.join(" · ");
}

/** What the page keeps between draws: the last list, per-row notes and busy keys, open panels. */
interface PageState {
	families: ProviderRows[];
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

function page(html: HtmlTemplateTag, call: Call | undefined, ui: PluginHostUi | undefined, context: GlobalPanelContext, state: PageState) {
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
	const read = async (): Promise<void> => {
		try {
			state.families = familiesOf(await call(CHANNELS.list));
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
		usage: (provider: string, name: string): void => {
			const key = `${provider}/${name}`;
			void act(key, () => call(CHANNELS.usage, { provider, name }), (answer, note) => { note(usageLine(answer)); });
		},
		note: (provider: string, name: string): string | undefined => state.notes.get(`${provider}/${name}`),
		busy: (key: string): boolean => state.busy.has(key),
		expanded: (key: string): boolean => state.open.has(key),
		toggle: (key: string): void => {
			if (state.open.has(key)) state.open.delete(key);
			else state.open.add(key);
			redraw();
		},
		buttons: (_key: string, items: readonly ManageButton[]): unknown => html`<div style="display:flex;flex-wrap:wrap;gap:var(--pi-space-2,8px);padding:2px 0 6px">
			${items.map((item) => host.renderButton({ label: item.label, primary: item.primary === true, tone: item.tone, disabled: item.disabled === true, run: item.run }))}
		</div>`,
	};
	/**
	 * An account added or removed on another device must show here without a reload, so the page asks
	 * for the store's fingerprint every two seconds and reads the list only when it moved: one small
	 * stat per tick instead of a CLI run per provider.
	 */
	const watchStore = (): void => {
		if (state.ticking !== undefined) return;
		const tick: ReturnType<typeof setInterval> = setInterval(() => {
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
	const model = accountsListModel(state.families, state.at, controls, { reading: state.reading, failed: state.failed });
	return html`${pageNote === undefined ? "" : html`<p>${pageNote}</p>`}${state.failed ? html`<button type="button" @click=${(): void => { state.notes.delete("page"); state.failed = false; state.reading = true; redraw(); void read().then(redraw); }}>Try again</button>` : ""}${ui.renderList(model)}`;
}

const plugin: PiWebPlugin = {
	apiVersion: 2,
	name: "Accounts",
	activate: (context) => {
		const call: Call | undefined = context.callOperation === undefined ? undefined : (operation, input) => context.callOperation!(operation, input);
		const state: PageState = { families: [], notes: new Map(), busy: new Set(), open: new Set(), at: 0, reading: false, failed: false, seen: "" };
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
					render: (panel: GlobalPanelContext) => page(context.html, call, context.ui, panel, state),
				}],
			},
		};
	},
};

export default plugin;
