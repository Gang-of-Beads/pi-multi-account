import type { HtmlTemplateTag } from "@gang-of-beads/pi-web-plugin-api/plugin-api";

/** A list whose order is what matters, drawn by both pages: dragged by its handle, moved with the arrow keys, or one rung up at a press. */
export interface RungList {
	readonly rungs: readonly { readonly title: string; readonly detail?: string }[];
	readonly move: (from: number, to: number) => void;
	/** Without it, nothing can be taken out of the list. */
	readonly remove?: (index: number) => void;
}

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

export const RUNGS_STYLE = `
	.rungs { margin: 0; padding: 0; list-style: none; border: 1px solid var(--pi-border); border-radius: var(--pi-radius-md, 8px); overflow: hidden; }
	.rung { display: flex; align-items: center; min-height: 48px; background: var(--pi-surface); }
	.rung + .rung { border-top: 1px solid var(--pi-border-muted); }
	.rung.held { position: relative; z-index: 1; background: var(--pi-surface-hover); }
	.name { flex: 1; min-width: 0; display: flex; flex-wrap: wrap; align-items: baseline; gap: 0 var(--pi-space-4, 8px); padding: var(--pi-space-4, 8px) 0; overflow-wrap: anywhere; }
	.name > span:first-child { color: var(--pi-text); font-weight: var(--pi-weight-semibold, 600); }
	.name > span + span { color: var(--pi-muted); }
	.icon { flex: none; display: grid; place-items: center; width: 44px; height: 44px; padding: 0; border: 0; background: none; color: var(--pi-muted); cursor: pointer; }
	.icon:hover { color: var(--pi-text); }
	.icon:focus-visible { outline: 2px solid var(--pi-accent); outline-offset: -2px; }
	.icon:disabled { visibility: hidden; }
	.handle { cursor: grab; touch-action: none; }
	.held .handle { cursor: grabbing; }
	.said { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
`;

/** Pointer events, not HTML5 drag: those never fire for a finger. */
function drag(event: PointerEvent, from: number, list: RungList): void {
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
		if (last.type === "pointerup" && to !== from) list.move(from, to);
	};
	handle.addEventListener("pointermove", over);
	handle.addEventListener("pointerup", end);
	handle.addEventListener("pointercancel", end);
}

/** Move a rung by one. The rows are redrawn in place, so the focus follows the rung by hand, and a screen reader is told where it went. */
function shift(event: Event, from: number, to: number, list: RungList): void {
	if (to < 0 || to >= list.rungs.length) return;
	const pressed = event.currentTarget as HTMLElement;
	const rungs = pressed.closest(".rungs");
	list.move(from, to);
	const rung = rungs?.children[to];
	// The first rung has nowhere up to go.
	rung?.querySelector<HTMLElement>(to > 0 && pressed.classList.contains("up") ? ".up" : ".handle")?.focus();
	const said = rungs?.nextElementSibling;
	if (said) said.textContent = `${list.rungs[from]!.title} is now ${String(to + 1)} of ${String(list.rungs.length)}`;
}

function nudge(event: KeyboardEvent, from: number, list: RungList): void {
	const by = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
	if (by === 0) return;
	event.preventDefault();
	shift(event, from, from + by, list);
}

/** Draw it beside a `<style>` with `RUNGS_STYLE`. */
export function renderRungs(html: HtmlTemplateTag, svg: HtmlTemplateTag, list: RungList): unknown {
	return html`<ol class="rungs">${list.rungs.map(({ title, detail }, index) => {
		const name = detail === undefined ? title : `${title} · ${detail}`;
		return html`<li class="rung">
			<button type="button" class="icon handle" title="Drag to reorder" aria-label=${`Move ${name}, ${String(index + 1)} of ${String(list.rungs.length)}; arrow keys move it`}
				@pointerdown=${(event: PointerEvent): void => { drag(event, index, list); }}
				@keydown=${(event: KeyboardEvent): void => { nudge(event, index, list); }}>${svg`<svg viewBox="0 0 10 16" width="10" height="16" aria-hidden="true" fill="currentColor"><circle cx="2" cy="3" r="1.3"/><circle cx="8" cy="3" r="1.3"/><circle cx="2" cy="8" r="1.3"/><circle cx="8" cy="8" r="1.3"/><circle cx="2" cy="13" r="1.3"/><circle cx="8" cy="13" r="1.3"/></svg>`}</button>
			<span class="name"><span>${title}</span>${detail === undefined ? "" : html`<span>${detail}</span>`}</span>
			<button type="button" class="icon up" title="Move up" aria-label=${`Move ${name} up`} ?disabled=${index === 0}
				@click=${(event: Event): void => { shift(event, index, index - 1, list); }}>${svg`<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5M6 11l6-6 6 6"/></svg>`}</button>
			${list.remove === undefined ? "" : html`<button type="button" class="icon" title="Remove" aria-label=${`Remove ${name}`}
				@click=${(): void => { list.remove!(index); }}>${svg`<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>`}</button>`}
		</li>`;
	})}</ol><span class="said" role="status"></span>`;
}
