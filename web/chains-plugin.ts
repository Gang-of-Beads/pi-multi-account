/**
 * Chains: the page where fallback order is drawn.
 *
 * The host draws the list, exactly as on the Accounts page: one row per chain, saying the order a
 * request tries. Opening a row edits that chain. Only the sortable rungs are drawn here, because the
 * host has no component for them. Each save writes the whole chain, so a half-dropped row cannot
 * land on disk.
 */
import type { GlobalPanelContext, PiWebPlugin, PluginActivationContext, PluginListModel, PluginListRow } from "@gang-of-beads/pi-web-plugin-api/plugin-api";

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

export function moved<T>(list: readonly T[], from: number, to: number): T[] {
	const next = [...list];
	next.splice(to, 0, ...next.splice(from, 1));
	return next;
}

/**
 * Where a rung moved by `by` lands: past every rung whose middle its leading edge has crossed. Its own
 * middle would not do: held inside the list, a tall rung's middle never reaches a short one's.
 */
export function dropIndex(boxes: readonly { top: number; bottom: number }[], from: number, by: number): number {
	const held = boxes[from]!;
	return boxes.filter((box, index) => index !== from && (box.top + box.bottom) / 2 <= (index < from ? held.top : held.bottom) + by).length;
}

const STYLE = `
	.edit { display: grid; gap: var(--pi-space-6, 16px); padding-top: var(--pi-space-2, 4px); }
	.part { display: grid; gap: var(--pi-space-3, 6px); min-width: 0; }
	.label { color: var(--pi-muted); font-size: var(--pi-text-xs, 12px); font-weight: var(--pi-weight-semibold, 600); }
	.hint { color: var(--pi-muted); font-size: var(--pi-text-xs, 12px); }
	.error { margin: 0; color: var(--pi-danger); }
	.rungs { margin: 0; padding: 0; list-style: none; border: 1px solid var(--pi-border); border-radius: var(--pi-radius-md, 8px); overflow: hidden; }
	.rung { display: grid; grid-template-columns: 44px minmax(0, 1fr) 44px; align-items: center; min-height: 48px; background: var(--pi-surface); }
	.rung + .rung { border-top: 1px solid var(--pi-border-muted); }
	.rung.held { position: relative; z-index: 1; background: var(--pi-surface-hover); }
	.name { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0 var(--pi-space-4, 8px); padding: var(--pi-space-4, 8px) 0; overflow-wrap: anywhere; }
	.name > span:first-child { color: var(--pi-text); font-weight: var(--pi-weight-semibold, 600); }
	.name > span:last-child { color: var(--pi-muted); }
	.icon { display: grid; place-items: center; width: 44px; height: 44px; padding: 0; border: 0; background: none; color: var(--pi-muted); cursor: pointer; }
	.icon:hover { color: var(--pi-text); }
	.handle { cursor: grab; touch-action: none; }
	.held .handle { cursor: grabbing; }
	.add, .field { box-sizing: border-box; width: 100%; min-height: 44px; padding: 0 var(--pi-space-5, 12px); border: 1px solid var(--pi-border); border-radius: var(--pi-radius-md, 8px); background: var(--pi-surface); color: var(--pi-text); font: inherit; }
	.add { appearance: none; border-style: dashed; background: transparent; color: var(--pi-muted); text-align: center; text-align-last: center; cursor: pointer; }
	.add:hover { color: var(--pi-text); }
	.add option, .add optgroup { background: var(--pi-surface); color: var(--pi-text); }
	.field::placeholder { color: var(--pi-muted); }
	.icon:focus-visible, .add:focus-visible, .field:focus-visible { outline: 2px solid var(--pi-accent); outline-offset: -2px; }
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

		/** Pointer events, not HTML5 drag: those never fire for a finger. */
		const drag = (event: PointerEvent, chain: Chain, from: number): void => {
			const handle = event.currentTarget as HTMLElement;
			const held = handle.closest<HTMLElement>(".rung");
			if (held?.parentElement == null || event.button !== 0) return;
			const rungs = [...held.parentElement.children] as HTMLElement[];
			const boxes = rungs.map((rung) => rung.getBoundingClientRect());
			const height = boxes[from]!.height;
			let to = from;
			handle.setPointerCapture(event.pointerId);
			held.classList.add("held");
			const over = (move: PointerEvent): void => {
				if (move.pointerId !== event.pointerId) return;
				const by = Math.min(Math.max(move.clientY - event.clientY, boxes[0]!.top - boxes[from]!.top), boxes.at(-1)!.bottom - boxes[from]!.bottom);
				to = dropIndex(boxes, from, by);
				rungs.forEach((rung, index) => {
					const shift = index === from ? by : index > from && index <= to ? -height : index < from && index >= to ? height : 0;
					rung.style.transform = shift === 0 ? "" : `translateY(${String(shift)}px)`;
				});
			};
			const end = (last: PointerEvent): void => {
				if (last.pointerId !== event.pointerId) return;
				handle.removeEventListener("pointermove", over);
				handle.removeEventListener("pointerup", end);
				handle.removeEventListener("pointercancel", end);
				held.classList.remove("held");
				for (const rung of rungs) rung.style.transform = "";
				if (last.type === "pointerup" && to !== from) save({ ...chain, targets: moved(chain.targets, from, to) });
			};
			handle.addEventListener("pointermove", over);
			handle.addEventListener("pointerup", end);
			handle.addEventListener("pointercancel", end);
		};
		const nudge = (event: KeyboardEvent, chain: Chain, from: number): void => {
			const to = from + (event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0);
			if (to === from) return;
			event.preventDefault();
			if (to < 0 || to >= chain.targets.length) return;
			const rungs = (event.currentTarget as HTMLElement).closest(".rungs");
			save({ ...chain, targets: moved(chain.targets, from, to) });
			// The rows are redrawn in place, so the focus follows the rung by hand.
			rungs?.querySelectorAll<HTMLElement>(".handle")[to]?.focus();
		};
		const add = (event: Event, chain: Chain): void => {
			const select = event.target as HTMLSelectElement;
			const target = JSON.parse(select.value) as Target;
			select.value = "";
			save({ ...chain, targets: [...chain.targets, target] });
		};

		const rung = (chain: Chain, target: Target, index: number): unknown => {
			const { title, detail } = words(target);
			return html`<li class="rung">
				<button type="button" class="icon handle" title="Drag to reorder" aria-label=${`Move ${line(target)}, ${String(index + 1)} of ${String(chain.targets.length)}; arrow keys move it`}
					@pointerdown=${(event: PointerEvent): void => { drag(event, chain, index); }}
					@keydown=${(event: KeyboardEvent): void => { nudge(event, chain, index); }}>${svg`<svg viewBox="0 0 10 16" width="10" height="16" aria-hidden="true" fill="currentColor"><circle cx="2" cy="3" r="1.3"/><circle cx="8" cy="3" r="1.3"/><circle cx="2" cy="8" r="1.3"/><circle cx="8" cy="8" r="1.3"/><circle cx="2" cy="13" r="1.3"/><circle cx="8" cy="13" r="1.3"/></svg>`}</button>
				<span class="name"><span>${title}</span><span>${detail}</span></span>
				<button type="button" class="icon" title="Remove" aria-label=${`Remove ${line(target)}`}
					@click=${(): void => { save({ ...chain, targets: chain.targets.filter((_, at) => at !== index) }); }}>${svg`<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>`}</button>
			</li>`;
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
					${chain.targets.length === 0 ? "" : html`<ol class="rungs">${chain.targets.map((target, index) => rung(chain, target, index))}</ol>`}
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
