/**
 * Chains: the page where fallback order is drawn.
 *
 * The host draws the list, exactly as on the Accounts page: one row per chain, saying the order a
 * request tries. Opening a row edits that chain. Only the sortable rungs are drawn here, because the
 * host has no component for them. Each save writes the whole chain, so a half-dropped row cannot
 * land on disk.
 */
import type { GlobalPanelContext, PiWebPlugin, PluginActivationContext, PluginListModel, PluginListRow } from "@gang-of-beads/pi-web-plugin-api/plugin-api";
import { moved, renderRungs, RUNGS_STYLE } from "./rungs.js";

export interface Target {
	provider?: string;
	chain?: string;
	accounts?: string[];
}
export interface Chain {
	name: string;
	targets: Target[];
	models: string[];
}
interface Family {
	provider: string;
	label: string;
	accounts: { name: string; kind?: string }[];
}

/** What a rung is, and which part of it answers. */
export const words = (target: Target): { title: string; detail: string } =>
	target.chain !== undefined
		? { title: target.chain, detail: "chain" }
		: { title: target.provider ?? "?", detail: target.accounts === undefined || target.accounts.length === 0 ? "active account" : target.accounts.join(", ") };
const line = (target: Target): string => Object.values(words(target)).join(" · ");

const STYLE = `${RUNGS_STYLE}
	.edit { display: grid; gap: var(--pi-space-6, 16px); padding-top: var(--pi-space-2, 4px); }
	.part { display: grid; gap: var(--pi-space-3, 6px); min-width: 0; }
	.label { color: var(--pi-muted); font-size: var(--pi-text-xs, 12px); font-weight: var(--pi-weight-semibold, 600); }
	.hint { color: var(--pi-muted); font-size: var(--pi-text-xs, 12px); }
	.error { margin: 0; color: var(--pi-danger); }
	.add, .field { box-sizing: border-box; width: 100%; min-height: 44px; padding: 0 var(--pi-space-5, 12px); border: 1px solid var(--pi-border); border-radius: var(--pi-radius-md, 8px); background: var(--pi-surface); color: var(--pi-text); font: inherit; }
	.add { appearance: none; border-style: dashed; background: transparent; color: var(--pi-muted); text-align: center; text-align-last: center; cursor: pointer; }
	.add:hover { color: var(--pi-text); }
	.add option, .add optgroup { background: var(--pi-surface); color: var(--pi-text); }
	.field::placeholder { color: var(--pi-muted); }
	.add:focus-visible, .field:focus-visible { outline: 2px solid var(--pi-accent); outline-offset: -2px; }
	.buttons { display: flex; flex-wrap: wrap; gap: var(--pi-space-4, 8px); }
`;

const plugin: PiWebPlugin = {
	apiVersion: 2,
	name: "Fallback chains",
	activate: (context: PluginActivationContext) => {
		const { html, svg, ui } = context;
		const state = {
			chains: [] as Chain[],
			families: [] as Family[],
			read: "reading" as PluginListModel["read"],
			started: false,
			open: new Set<string>(),
			errors: new Map<string, string>(),
			/** The new chain's name while its row is open. */
			draft: undefined as string | undefined,
			draftError: undefined as string | undefined,
			writes: 0,
			queue: Promise.resolve(),
			panel: undefined as GlobalPanelContext | undefined,
		};
		const redraw = (): void => { state.panel?.host.requestRender(); };
		const reason = (error: unknown): string => (error instanceof Error ? error.message : "the change was refused");
		const call = async (operation: string, input?: unknown): Promise<unknown> => {
			if (context.callOperation === undefined) throw new Error("this PI WEB cannot reach the accounts plugin");
			return context.callOperation(operation, input as never);
		};
		const read = async (): Promise<void> => {
			const writes = state.writes;
			try {
				const [chains, list] = await Promise.all([call("chains.list"), call("accounts.list")]);
				// A write that started meanwhile knows better than this answer.
				if (writes === state.writes && Array.isArray(chains)) state.chains = chains as Chain[];
				state.families = (list as { families?: Family[] }).families ?? [];
				state.read = "ready";
			} catch {
				state.read = "failed";
			}
			redraw();
		};
		/** Writes go one at a time; only the last answer is shown, and a refusal puts the stored order back. */
		const write = (operation: string, input: unknown, refused: (why: string) => void, done?: () => void): void => {
			const turn = ++state.writes;
			state.queue = state.queue.then(async () => {
				try {
					const chains = await call(operation, input);
					if (turn === state.writes) state.chains = chains as Chain[];
					done?.();
				} catch (error) {
					refused(reason(error));
					await read();
				}
				redraw();
			});
		};
		const save = (chain: Chain): void => {
			state.errors.delete(chain.name);
			state.chains = state.chains.map((held) => (held.name === chain.name ? chain : held));
			write("chains.save", chain, (why) => { state.errors.set(chain.name, why); });
			redraw();
		};
		const create = (): void => {
			const name = (state.draft ?? "").trim();
			if (name === "") state.draftError = "Give the chain a name.";
			else if (state.families.some((family) => family.provider === name)) state.draftError = `"${name}" is already a provider; a chain needs its own name.`;
			else {
				state.draftError = undefined;
				write("chains.save", { name, targets: [], models: [], create: true }, (why) => { state.draftError = why; }, () => {
					state.draft = undefined;
					state.open.add(name);
				});
			}
			redraw();
		};
		const remove = async (name: string): Promise<void> => {
			const users = state.chains.filter((chain) => chain.targets.some((target) => target.chain === name)).map((chain) => chain.name);
			const message = `${name}/<model> stops answering.${users.length === 0 ? "" : ` It is also taken out of ${users.join(", ")}.`} The accounts stay.`;
			if (ui?.confirm !== undefined && !(await ui.confirm({ title: `Delete ${name}?`, message, confirmLabel: "Delete", tone: "danger" }))) return;
			state.open.delete(name);
			write("chains.delete", { name }, (why) => { state.errors.set(name, why); state.open.add(name); });
		};

		const add = (event: Event, chain: Chain): void => {
			const select = event.target as HTMLSelectElement;
			const target = JSON.parse(select.value) as Target;
			select.value = "";
			save({ ...chain, targets: [...chain.targets, target] });
		};

		const picker = (chain: Chain): unknown => {
			const option = (target: Target, text: string): unknown => html`<option value=${JSON.stringify(target)}>${text}</option>`;
			const others = state.chains.filter((other) => other.name !== chain.name);
			return html`<select class="add" aria-label=${`Add an upstream to ${chain.name}`} @change=${(event: Event): void => { add(event, chain); }}>
				<option value="" selected disabled hidden>+ Add upstream</option>
				${state.families.map((family) => {
					const stored = family.accounts.filter((account) => account.kind !== "builtin");
					return stored.length === 0 ? "" : html`<optgroup label=${family.label}>
						${stored.map((account) => option({ provider: family.provider, accounts: [account.name] }, account.name))}
						${option({ provider: family.provider }, "Whichever account is active")}
					</optgroup>`;
				})}
				${others.length === 0 ? "" : html`<optgroup label="Chains">${others.map((other) => option({ chain: other.name }, other.name))}</optgroup>`}
			</select>`;
		};
		const editor = (chain: Chain): unknown => {
			const error = state.errors.get(chain.name);
			return html`<style>${STYLE}</style><div class="edit">
				${error === undefined ? "" : html`<p class="error" role="alert">Not saved: ${error}</p>`}
				<div class="part">
					<span class="label">Tried in this order</span>
					${chain.targets.length === 0 ? "" : renderRungs(html, svg, {
						rungs: chain.targets.map(words),
						move: (from, to) => { save({ ...chain, targets: moved(chain.targets, from, to) }); },
						remove: (index) => { save({ ...chain, targets: chain.targets.filter((_, at) => at !== index) }); },
					})}
					${picker(chain)}
				</div>
				<label class="part">
					<span class="label">Models</span>
					<input class="field" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="All models" .value=${chain.models.join(", ")}
						@change=${(event: Event): void => { save({ ...chain, models: (event.target as HTMLInputElement).value.split(",").map((model) => model.trim()).filter((model) => model !== "") }); }} />
					<span class="hint">Separate ids with commas. Empty offers every model its upstreams serve.</span>
				</label>
				<div class="buttons">${ui?.renderButton?.({ label: "Delete chain", tone: "danger", run: () => { void remove(chain.name); } })}</div>
			</div>`;
		};
		const creator = (): unknown => html`<style>${STYLE}</style><div class="edit">
			<label class="part">
				<span class="label">Name</span>
				<input class="field" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="prod" .value=${state.draft ?? ""}
					@input=${(event: Event): void => { state.draft = (event.target as HTMLInputElement).value; }}
					@keydown=${(event: KeyboardEvent): void => { if (event.key === "Enter" && !event.isComposing) create(); }} />
				<span class="hint">Models are then picked as name/model.</span>
			</label>
			${state.draftError === undefined ? "" : html`<p class="error" role="alert">${state.draftError}</p>`}
			<div class="buttons">
				${ui?.renderButton?.({ label: "Create", primary: true, run: create })}
				${ui?.renderButton?.({ label: "Cancel", run: () => { state.draft = undefined; state.draftError = undefined; redraw(); } })}
			</div>
		</div>`;

		const model = (): PluginListModel => {
			const begin = (): void => { state.draft ??= ""; redraw(); };
			const rows: PluginListRow[] = state.chains.map((chain) => ({
				id: `chain/${chain.name}`,
				title: `${chain.name}/*`,
				detail: chain.targets.length === 0 ? "Add an upstream to start using it" : chain.targets.map(line).join(" → "),
				status: state.errors.has(chain.name) ? { label: "not saved", tone: "problem" }
					: chain.targets.length === 0 ? { label: "empty", tone: "attention" }
					: { label: chain.targets.length === 1 ? "no fallback" : `${String(chain.targets.length)} upstreams`, tone: "neutral" },
				expansion: {
					expanded: state.open.has(chain.name),
					onToggle: () => {
						// Opening reads again: an account added elsewhere must be there to pick.
						if (!state.open.delete(chain.name)) { state.open.add(chain.name); void read(); }
						redraw();
					},
					body: () => editor(chain),
				},
			}));
			if (state.draft !== undefined) rows.unshift({ id: "new", title: "New chain", expansion: { expanded: true, onToggle: () => { state.draft = undefined; state.draftError = undefined; redraw(); }, body: creator } });
			else if (rows.length === 0 && state.read === "ready") rows.push({ id: "none", title: "No chains yet", detail: "A chain tries several accounts or providers in order, under one name." });
			return {
				read: state.read,
				words: {
					empty: "No chains yet.",
					reading: "Reading the chains…",
					failed: "The chains could not be read.",
					stale: "The last read failed; what an earlier read found is still shown.",
				},
				groups: rows.length === 0 ? [] : [{ id: "chains", heading: "Fallback chains", rows, headingAction: { id: "new", label: "New chain", disabled: state.draft !== undefined, run: begin } }],
				...(state.chains.length === 0 ? {} : { notes: ["A request goes to the first upstream that has the model and can answer."] }),
			};
		};

		return {
			dispose: (): void => { state.panel = undefined; },
			contributions: {
				globalPanels: [{
					id: "chains",
					title: "Fallback chains",
					order: 41,
					icon: svg`<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M4 7h10M4 12h14M4 17h7"></path></svg>`,
					render: (panel: GlobalPanelContext) => {
						if (ui?.renderList === undefined || ui.renderButton === undefined) return html`<p>This page needs a newer PI WEB on this machine.</p>`;
						state.panel = panel;
						if (!state.started) { state.started = true; void read(); }
						const retry = state.read === "failed" ? ui.renderButton({ label: "Try again", run: () => { state.read = "reading"; redraw(); void read(); } }) : "";
						return html`${retry}${ui.renderList(model())}`;
					},
				}],
			},
		};
	},
};

export default plugin;
