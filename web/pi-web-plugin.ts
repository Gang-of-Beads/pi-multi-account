import type { GlobalPanelContext, HtmlTemplateTag, PluginHostUi, PiWebPlugin } from "@gang-of-beads/pi-web-plugin-api/plugin-api";
import { accountsListModel, CHANNELS, type ProviderRows } from "./accountsList.js";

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

function page(html: HtmlTemplateTag, call: Call | undefined, ui: PluginHostUi | undefined, context: GlobalPanelContext, state: { families: ProviderRows[]; notes: Map<string, string>; busy: Set<string>; at: number; reading: boolean; failed: boolean }) {
	if (ui?.renderList === undefined) return html`<p>This page needs a newer PI WEB on this machine.</p>`;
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
		activate: (provider: string, name: string): void => { void act(`${provider}/${name}`, () => call(CHANNELS.activate, { provider, name })); },
		remove: (provider: string, name: string): void => { void act(`${provider}/${name}`, () => call(CHANNELS.remove, { provider, name })); },
		usage: (provider: string, name: string): void => {
			const key = `${provider}/${name}`;
			void act(key, () => call(CHANNELS.usage, { provider, name }), (answer, note) => { note(usageLine(answer)); });
		},
		note: (provider: string, name: string): string | undefined => state.notes.get(`${provider}/${name}`),
		busy: (key: string): boolean => state.busy.has(key),
	};
	if (state.at === 0) {
		// shortcut: no timer retry, the reader presses Try again; upgrade if failures turn out transient-common
		if (!state.reading && !state.failed) {
			state.reading = true;
			void read().then(redraw);
		}
		const firstNote = state.notes.get("page");
		return html`${firstNote === undefined ? "" : html`<p>${firstNote}</p>`}${state.failed ? html`<button type="button" @click=${(): void => { state.notes.delete("page"); state.failed = false; redraw(); }}>Try again</button>` : html`<p>Reading the accounts…</p>`}`;
	}
	const pageNote = state.notes.get("page");
	return html`${pageNote === undefined ? "" : html`<p>${pageNote}</p>`}${ui.renderList(accountsListModel(state.families, state.at, controls))}`;
}

const plugin: PiWebPlugin = {
	apiVersion: 2,
	name: "Accounts",
	activate: (context) => {
		const call: Call | undefined = context.callOperation === undefined ? undefined : (operation, input) => context.callOperation!(operation, input);
		const state = { families: [] as ProviderRows[], notes: new Map<string, string>(), busy: new Set<string>(), at: 0, reading: false, failed: false };
		return {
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
