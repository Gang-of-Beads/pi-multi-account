import type { HtmlTemplateTag } from "@gang-of-beads/pi-web-plugin-api/plugin-api";
import type { Bucket, Dimension, QuotaPoint, Spend } from "./history.js";

/** The spend of one bucket in the chosen breakdown. */
type Pick = (bucket: Pick2) => Readonly<Record<string, Spend>>;
type Pick2 = { readonly start: number } & Partial<Record<Dimension, Readonly<Record<string, Spend>>>>;
export const by = (dimension: Dimension): Pick => (bucket) => bucket[dimension] ?? {};

/**
 * The page's charts, drawn with plain SVG and the host's theme colours so they follow light and dark.
 * Geometry is computed by the pure functions below (tested); the render functions only lay it out.
 */

type SvgTag = HtmlTemplateTag;

/**
 * Series colours, after the ai-infra monitor (Geist): series get the palette, everything else is
 * monochrome, and colour only means status. An account keeps its colour by its place in the legend.
 */
const PALETTE = ["#52a8ff", "#4ac26b", "#f5b544", "#bf7af0", "#f75f8f", "#0ac7b4", "#ff990a", "#8f8f8f"];
/** A single series and a meter's fill: the text colour, softened. */
const NEUTRAL = "color-mix(in srgb, var(--pi-text) 78%, transparent)";
const TRACK = "color-mix(in srgb, var(--pi-text) 10%, transparent)";
export const colourOf = (index: number): string => PALETTE[index % PALETTE.length]!;

export function compact(n: number): string {
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`;
	if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 10_000 ? 0 : 1)}k`;
	return String(Math.round(n));
}

export function money(n: number): string {
	return n === 0 ? "$0" : n < 0.01 ? "<$0.01" : `$${n.toFixed(n < 10 ? 2 : 0)}`;
}

/** The accounts in a set of buckets, the biggest spender first, so colours are stable within a view. */
export function seriesOf(buckets: readonly Pick2[], pick: Pick = by("accounts")): string[] {
	const totals = new Map<string, number>();
	for (const bucket of buckets) for (const [key, spend] of Object.entries(pick(bucket))) totals.set(key, (totals.get(key) ?? 0) + spend.tokens);
	return [...totals].filter(([, tokens]) => tokens > 0).sort((a, b) => b[1] - a[1]).map(([key]) => key);
}

export interface StackRect {
	readonly series: number;
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
}

/** Stacked bars in a `width` x `height` box: one column per bucket, one rect per account with spend. */
export function stackedBars(buckets: readonly Pick2[], series: readonly string[], width: number, height: number, pick: Pick = by("accounts")): { rects: StackRect[]; max: number } {
	const totals = buckets.map((bucket) => series.reduce((sum, key) => sum + (pick(bucket)[key]?.tokens ?? 0), 0));
	const max = Math.max(0, ...totals);
	const slot = buckets.length === 0 ? 0 : width / buckets.length;
	// A column is 62% of its slot, centred: the gaps read as time passing.
	const bar = Math.max(1, slot * 0.62);
	const rects: StackRect[] = [];
	if (max === 0) return { rects, max };
	buckets.forEach((bucket, column) => {
		let top = height;
		series.forEach((key, index) => {
			const tokens = pick(bucket)[key]?.tokens ?? 0;
			if (tokens <= 0) return;
			const h = (tokens / max) * height;
			top -= h;
			// Clamped: summing shares drifts a full column a hair above the box.
			rects.push({ series: index, x: column * slot + (slot - bar) / 2, y: Math.max(0, top), width: bar, height: Math.min(h, top + h) });
		});
	});
	return { rects, max };
}

/** A polyline through the remaining share over `[from, to]`, 100% at the top. */
export function quotaPath(points: readonly QuotaPoint[], from: number, to: number, width: number, height: number): string {
	const span = Math.max(1, to - from);
	return points
		.filter((point) => point.at >= from && point.at <= to)
		// Inset by 3 px so a series at 0% or 100% is not drawn on the frame's own edge.
		.map((point) => `${((point.at - from) / span * width).toFixed(1)},${(height - 3 - point.left / 100 * (height - 6)).toFixed(1)}`)
		.join(" ");
}

/** Where the remaining-share chart starts, and the series worth a line (two points at least 30 min apart). */
export function quotaWindow(quota: Record<string, readonly QuotaPoint[]> | undefined, now: number): { from: number; lines: [string, readonly QuotaPoint[]][] } {
	const weekAgo = now - 7 * 24 * 3_600_000;
	const lines = Object.entries(quota ?? {})
		.map(([id, points]) => [id, points.filter((point) => point.at >= weekAgo)] as [string, QuotaPoint[]])
		.filter(([, points]) => points.length > 1 && points.at(-1)!.at - points[0]!.at >= 30 * 60_000);
	const first = Math.min(...lines.map(([, points]) => points[0]!.at), now);
	return { from: Math.max(weekAgo, Math.min(first, now - 6 * 3_600_000)), lines };
}

/** The value a series holds at `at`: its last sample then, or none before its first. */
export function valueAt(points: readonly QuotaPoint[], at: number): number | undefined {
	let value: number | undefined;
	for (const point of points) {
		if (point.at > at) break;
		value = point.left;
	}
	return value;
}

/** A meter's tone: neutral while there is room; colour only when it runs low (warning) or out (danger). */
export const quotaColour = (left: number): string => (left <= 0 ? "var(--pi-danger)" : left < 20 ? "var(--pi-warning)" : NEUTRAL);

const MUTED = "color:var(--pi-muted);font-size:var(--pi-text-xs,12px)";
const AXIS = "color:var(--pi-muted);opacity:.75;font-size:10.5px;font-variant-numeric:tabular-nums;white-space:nowrap";

interface TipRow {
	readonly colour?: string;
	readonly name: string;
	readonly text: string;
}

/**
 * Hover, and a tap on a touch screen: a crosshair on the slot under the pointer and a bubble with
 * every series' value there, as the monitor's charts do. Drawn straight into the frame's own nodes,
 * which the template leaves unbound, so a redraw of the page does not fight it.
 */
function pointer(slots: number, band: boolean, describe: (slot: number) => { head: string; rows: readonly TipRow[] }) {
	const parts = (event: Event) => {
		const plot = event.currentTarget;
		if (!(plot instanceof SVGSVGElement)) return undefined;
		const frame = plot.closest("[data-plot]");
		const tip = frame?.querySelector("[data-tip]");
		const cursor = plot.querySelector("[data-cursor]");
		return frame instanceof HTMLElement && tip instanceof HTMLElement && cursor !== null ? { plot, frame, tip, cursor } : undefined;
	};
	const move = (event: PointerEvent): void => {
		const found = parts(event);
		if (found === undefined || slots === 0) return;
		const { plot, frame, tip, cursor } = found;
		const box = plot.getBoundingClientRect();
		const share = Math.min(1, Math.max(0, (event.clientX - box.left) / box.width));
		const slot = Math.min(slots - 1, band ? Math.floor(share * slots) : Math.round(share * (slots - 1)));
		const x = band ? (slot + 0.5) / slots : slots === 1 ? 0.5 : slot / (slots - 1);
		const width = Number(plot.viewBox.baseVal.width) || 480;
		cursor.setAttribute("x1", String(x * width));
		cursor.setAttribute("x2", String(x * width));
		cursor.setAttribute("opacity", "0.7");
		const { head, rows } = describe(slot);
		const title = document.createElement("b");
		title.textContent = head;
		title.style.cssText = "display:block;font-weight:600;margin-bottom:2px";
		tip.replaceChildren(title, ...rows.map((row) => {
			const line = document.createElement("div");
			line.style.cssText = "display:flex;gap:8px;align-items:center";
			const swatch = document.createElement("span");
			swatch.style.cssText = `width:8px;height:8px;border-radius:2px;flex:none;background:${row.colour ?? "transparent"}`;
			const name = document.createElement("span");
			name.textContent = row.name;
			name.style.cssText = "flex:1;color:var(--pi-muted)";
			const value = document.createElement("span");
			value.textContent = row.text;
			value.style.cssText = "font-variant-numeric:tabular-nums";
			line.append(swatch, name, value);
			return line;
		}));
		tip.hidden = false;
		// Beside the crosshair, kept inside the frame.
		const frameBox = frame.getBoundingClientRect();
		const left = box.left - frameBox.left + x * box.width;
		const tipWidth = tip.offsetWidth;
		tip.style.left = `${String(Math.max(0, Math.min(frameBox.width - tipWidth, left + (left + tipWidth + 12 > frameBox.width ? -tipWidth - 10 : 10))))}px`;
	};
	const leave = (event: PointerEvent): void => {
		const found = parts(event);
		if (found === undefined) return;
		found.tip.hidden = true;
		found.cursor.setAttribute("opacity", "0");
	};
	return { move, leave };
}

/**
 * The monitor's plot frame: the top and zero of the scale on the left, three faint guides, the first
 * and last time below, and the hover bubble. `body` is drawn in a `W` x `height` box.
 */
function plotFrame(
	html: HtmlTemplateTag,
	svg: SvgTag,
	frame: {
		readonly height: number;
		readonly label: string;
		readonly top: string;
		readonly bottom: string;
		readonly first: string;
		readonly last: string;
		readonly body: unknown;
		readonly hover: ReturnType<typeof pointer>;
	},
) {
	const W = 480;
	const H = frame.height;
	return html`<div data-plot style="position:relative;display:grid;grid-template-columns:auto minmax(0,1fr);column-gap:6px">
		<div style="display:flex;flex-direction:column;justify-content:space-between;text-align:right;${AXIS}"><span>${frame.top}</span><span>${frame.bottom}</span></div>
		<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label=${frame.label} style="width:100%;height:${H}px;display:block;cursor:crosshair;touch-action:pan-y"
			@pointermove=${frame.hover.move} @pointerdown=${frame.hover.move} @pointerleave=${frame.hover.leave}>
			${[3, H / 2, H - 3].map((y) => svg`<line x1="0" x2=${W} y1=${y} y2=${y} stroke="var(--pi-border-muted, rgba(127,127,127,.25))" stroke-width="1" vector-effect="non-scaling-stroke"></line>`)}
			${frame.body}
			<line data-cursor x1="0" x2="0" y1="0" y2=${H} stroke="var(--pi-muted)" stroke-width="1" vector-effect="non-scaling-stroke" opacity="0" pointer-events="none"></line>
		</svg>
		<span></span>
		<div style="display:flex;justify-content:space-between;margin-top:3px;${AXIS}"><span>${frame.first}</span><span>${frame.last}</span></div>
		<div data-tip hidden role="status" style="position:absolute;top:0;z-index:2;min-width:120px;max-width:240px;padding:6px 8px;border-radius:7px;border:1px solid var(--pi-border);background:var(--pi-surface);color:var(--pi-text);font-size:var(--pi-text-xs,12px);box-shadow:0 4px 14px rgba(0,0,0,.25);pointer-events:none"></div>
	</div>`;
}

/** The monitor's legend: a small swatch and the name, wrapping. */
function legend(html: HtmlTemplateTag, names: readonly string[]) {
	return html`<div style="display:flex;flex-wrap:wrap;gap:3px 14px;${MUTED}">${names.map((name, index) => html`<span style="display:inline-flex;align-items:center;gap:5px"><span style="width:8px;height:8px;border-radius:2px;background:${colourOf(index)}"></span>${name}</span>`)}</div>`;
}

function hourLabel(start: number): string {
	return new Date(start).toLocaleTimeString([], { hour: "numeric" });
}

function timeLabel(at: number): string {
	return new Date(at).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" });
}

function dayLabel(start: number): string {
	return new Date(start).toLocaleDateString([], { weekday: "short" });
}

/** Totals of a window, per series and overall: what the overview line and the breakdown table say. */
export function totalsOf(buckets: readonly Pick2[], pick: Pick = by("accounts")): { all: Spend; series: [string, Spend][] } {
	const all: Spend = { tokens: 0, cacheRead: 0, cost: 0, turns: 0 };
	const per = new Map<string, Spend>();
	for (const bucket of buckets)
		for (const [key, spend] of Object.entries(pick(bucket))) {
			const into = per.get(key) ?? { tokens: 0, cacheRead: 0, cost: 0, turns: 0 };
			for (const sum of [into, all]) {
				sum.tokens += spend.tokens;
				sum.cacheRead += spend.cacheRead;
				sum.cost += spend.cost;
				sum.turns += spend.turns;
			}
			per.set(key, into);
		}
	return { all, series: [...per].sort((a, b) => b[1].tokens - a[1].tokens) };
}

/** The overview's one line: tokens, turns and money in the window. */
export function overviewLine(buckets: readonly Pick2[]): string {
	const { all } = totalsOf(buckets);
	if (all.turns === 0) return "no turns recorded yet";
	return `${compact(all.tokens)} tok · ${String(all.turns)} turns${all.cost > 0 ? ` · ${money(all.cost)}` : ""}`;
}

/** The opened overview: tokens over time stacked by the chosen breakdown, and that breakdown as a table. */
export function renderSpendChart(
	html: HtmlTemplateTag,
	svg: SvgTag,
	buckets: readonly Bucket[],
	scale: "hours" | "days" | "week",
	dimension: Dimension,
	label: (key: string) => string,
	view: "bars" | "stacked" | "heatmap" = "stacked",
	metric: "tokens" | "cost" = "tokens",
	/** Where the money figure comes from: the declared prices, or pi's card. */
	rates: "own" | "card" = "card",
) {
	const pick = by(dimension);
	const series = seriesOf(buckets, pick);
	if (series.length === 0)
		return html`<p style=${MUTED}>No turns recorded in this window yet. Turns are counted from this version on, in pi sessions and through the gateway.</p>`;
	// One series is one colour axis: tokens and money come from the same buckets, only the figure changes.
	const value = (spend: Spend): number => (metric === "cost" ? spend.cost : spend.tokens);
	const figure = (n: number): string => (metric === "cost" ? money(n) : compact(n));
	const scaleOf = (bucket: Pick2): Readonly<Record<string, Spend>> => {
		const picked = pick(bucket);
		if (metric === "tokens") return picked;
		return Object.fromEntries(Object.entries(picked).map(([key, spend]) => [key, { ...spend, tokens: spend.cost }]));
	};
	if (view === "heatmap") return renderHeatmap(html, svg, buckets, metric, figure, value, scaleOf, dimension, label, scale);
	const W = 480;
	const H = 140;
	// Bars stand on the bottom guide and stop at the top one.
	// Bars draws the largest series alone; stacked draws all of them on one column.
	const drawn = view === "bars" ? series.slice(0, 1) : series;
	const { rects, max } = stackedBars(buckets, drawn, W, H - 6, scaleOf);
	const { all, series: totals } = totalsOf(buckets, pick);
	const name = dimension === "accounts" ? label : (key: string) => key;
	const when = (start: number): string => (scale === "hours" ? hourLabel(start) : dayLabel(start));
	const unit = scale === "hours" ? "hour" : "day";
	const hover = pointer(buckets.length, true, (slot) => {
		const bucket = pick(buckets[slot]!);
		const rows = series.map((key, index) => ({ key, index, amount: bucket[key] === undefined ? 0 : value(bucket[key]!) })).filter((row) => row.amount > 0).sort((a, b) => b.amount - a.amount);
		const total = rows.reduce((sum, row) => sum + row.amount, 0);
		return {
			head: `${slot === buckets.length - 1 ? `this ${unit}` : when(buckets[slot]!.start)} · ${figure(total)}`,
			rows: rows.length === 0 ? [{ name: "no turns", text: "" }] : rows.map((row) => ({ colour: colourOf(row.index), name: name(row.key), text: figure(row.amount) })),
		};
	});
	return html`<div style="display:grid;gap:6px;padding:4px 0 8px">
		<div style=${MUTED}>${metric === "cost" ? "cost per" : "tokens per"} ${unit}${metric === "cost" ? ` · ${rates === "own" ? "your prices" : "card rates"}` : ""}</div>
		${plotFrame(html, svg, {
			height: H,
			label: `Tokens per ${unit} by ${dimension.slice(0, -1)}`,
			top: figure(max),
			bottom: "0",
			first: when(buckets[0]!.start),
			last: "now",
			body: svg`<g transform="translate(0,3)">${rects.map((rect) => svg`<rect x=${rect.x} y=${rect.y} width=${rect.width} height=${rect.height} fill=${drawn.length === 1 ? NEUTRAL : colourOf(rect.series)}></rect>`)}</g>`,
			hover,
		})}
		${legendWithTotals(html, totals, drawn, name, value, figure, all)}
		<div style=${MUTED}>tokens are input + output + cache writes; cache reads (${compact(all.cacheRead)}) are left out</div>
	</div>`;
}

/** The legend is the table: each entry carries its total, so no separate table is repeated under the chart. */
function legendWithTotals(
	html: HtmlTemplateTag,
	_totals: readonly [string, Spend][],
	series: readonly string[],
	name: (key: string) => string,
	value: (spend: Spend) => number,
	figure: (n: number) => string,
	all: Spend,
) {
	const totals = new Map(_totals.map(([key, spend]) => [key, value(spend)]));
	return html`<div style="display:flex;flex-wrap:wrap;gap:4px 14px;${MUTED}">
		${series.map((key, index) => html`<span style="display:inline-flex;align-items:center;gap:5px"><span style="width:8px;height:8px;border-radius:2px;background:${colourOf(index)}"></span>${name(key)}<span style="color:var(--pi-text);font-variant-numeric:tabular-nums">${figure(totals.get(key) ?? 0)}</span></span>`)}
		<span>${figure(value(all))} total</span>
	</div>`;
}

/**
 * A heatmap of the same buckets: one cell per bucket, intensity by the metric, a single sequential
 * ramp. The only view that reads "when" instead of "how much", and the only one where colour encodes a
 * magnitude rather than a series.
 */
function renderHeatmap(
	html: HtmlTemplateTag,
	_svg: SvgTag,
	buckets: readonly Bucket[],
	metric: "tokens" | "cost",
	figure: (n: number) => string,
	value: (spend: Spend) => number,
	scaleOf: (bucket: Pick2) => Readonly<Record<string, Spend>>,
	dimension: Dimension,
	name: (key: string) => string,
	scale: "hours" | "days" | "week",
) {
	const totals = buckets.map((bucket) => Object.values(scaleOf(bucket)).reduce((sum, spend) => sum + value(spend), 0));
	const max = Math.max(0, ...totals);
	const strongest = buckets.map((bucket) => Object.entries(scaleOf(bucket)).sort((a, b) => value(b[1]) - value(a[1]))[0]);
	const perWeek = scale === "week";
	const when = (start: number): string =>
		perWeek
			? new Date(start).toLocaleString([], { weekday: "short", hour: "numeric" })
			: scale === "hours" ? hourLabel(start) : dayLabel(start);
	// Twenty-four columns: one row for a day, seven for the week. The ramp is the only colour, so the
	// grid says "when", which no axis on the other views does.
	const cell = (index: number) => {
		const share = max === 0 ? 0 : totals[index]! / max;
		const fill = totals[index] === 0 ? TRACK : `color-mix(in srgb, ${strongest[index] === undefined ? NEUTRAL : "var(--pi-accent)"} ${String(Math.round(18 + share * 82))}%, transparent)`;
		return html`<div title=${`${when(buckets[index]!.start)} · ${figure(totals[index]!)}`} style="height:${perWeek ? "12px" : "26px"};border-radius:3px;background:${fill}"></div>`;
	};
	const rows: unknown[] = [];
	if (perWeek) {
		for (let day = 0; day < Math.ceil(buckets.length / 24); day += 1)
			rows.push(html`<div style="display:grid;grid-template-columns:auto repeat(24,minmax(0,1fr));gap:2px;align-items:center">
				<span style="${AXIS};text-align:right">${buckets[day * 24] === undefined ? "" : new Date(buckets[day * 24]!.start).toLocaleDateString([], { weekday: "narrow" })}</span>
				${Array.from({ length: 24 }, (_, hour) => day * 24 + hour).map((index) => (buckets[index] === undefined ? html`<div></div>` : cell(index)))}
			</div>`);
	} else {
		rows.push(html`<div style="display:grid;grid-template-columns:repeat(${String(buckets.length)},minmax(0,1fr));gap:2px">${buckets.map((_, index) => cell(index))}</div>`);
	}
	const busy = [...new Set(strongest.filter(Boolean).map((entry) => name(entry![0])))].slice(0, 3);
	return html`<div style="display:grid;gap:6px;padding:4px 0 8px">
		<div style=${MUTED}>${metric === "cost" ? "cost" : "tokens"} per ${perWeek ? "hour, this week" : scale === "hours" ? "hour, today" : "day, this week"} · the darkest cell is ${figure(max)}</div>
		${rows}
		<div style="display:flex;justify-content:space-between;${AXIS}"><span>${perWeek || scale === "hours" ? hourLabel(buckets[0]!.start) : dayLabel(buckets[0]!.start)}</span><span>now</span></div>
		${busy.length === 0 ? "" : html`<div style=${MUTED}>busiest: ${busy.join(", ")}</div>`}
	</div>`;
}

/** One account's panel: a bar per quota window, the week's remaining-share line, and its own hourly bars. */
export function renderAccountCharts(
	html: HtmlTemplateTag,
	svg: SvgTag,
	input: {
		readonly now: number;
		readonly windows: readonly { readonly id: string; readonly label: string; readonly left: number; readonly reset?: string }[];
		readonly quota: Record<string, readonly QuotaPoint[]> | undefined;
		readonly hours: readonly Bucket[];
		readonly key: string;
	},
) {
	const W = 480;
	const QH = 80;
	const HH = 56;
	// The axis starts at the first sample (at least 6 h back): a fixed week would squeeze a young
	// history into the last pixels. Too little history draws nothing rather than a dot.
	const { from, lines } = quotaWindow(input.quota, input.now);
	const own = input.hours.map((bucket) => ({ start: bucket.start, accounts: bucket.accounts[input.key] === undefined ? {} : { [input.key]: bucket.accounts[input.key]! } }));
	const { rects, max } = stackedBars(own, [input.key], W, HH - 6);
	const span = Math.max(1, input.now - from);
	// The remaining-share line is read at 96 points across its window: enough to land on any step.
	const QUOTA_SLOTS = 96;
	const quotaHover = pointer(QUOTA_SLOTS, false, (slot) => {
		const at = from + span * (slot / (QUOTA_SLOTS - 1));
		return {
			head: slot === QUOTA_SLOTS - 1 ? "now" : timeLabel(at),
			rows: lines.map(([id, points], index) => {
				const left = valueAt(points, at);
				return { colour: colourOf(index), name: id, text: left === undefined ? "no reading" : `${String(left)}% left` };
			}),
		};
	});
	const hourHover = pointer(own.length, true, (slot) => ({
		head: slot === own.length - 1 ? "this hour" : hourLabel(own[slot]!.start),
		rows: [{ colour: NEUTRAL, name: "tokens", text: compact(own[slot]!.accounts[input.key]?.tokens ?? 0) }],
	}));
	return html`<div style="display:grid;gap:10px;padding:2px 0 8px">
		${input.windows.length === 0 ? "" : html`<div style="display:grid;gap:6px">
			${input.windows.map((window) => html`<div style="display:grid;gap:4px">
				<div style="display:flex;justify-content:space-between;gap:8px;font-size:var(--pi-text-xs,12px)"><span>${window.label}</span><span style="color:var(--pi-muted);font-variant-numeric:tabular-nums"><span style=${window.left < 20 ? `color:${quotaColour(window.left)}` : ""}>${String(window.left)}% left</span>${window.reset === undefined ? "" : ` · ${window.reset}`}</span></div>
				<div role="meter" aria-label=${`${window.label} remaining`} aria-valuemin="0" aria-valuemax="100" aria-valuenow=${window.left} style="height:6px;border-radius:999px;background:${TRACK};overflow:hidden">
					<div style="height:100%;border-radius:999px;width:${window.left}%;background:${quotaColour(window.left)}"></div>
				</div>
			</div>`)}
		</div>`}
		${lines.length === 0 ? "" : html`<div style="display:grid;gap:4px">
			<div style=${MUTED}>remaining ${input.now - from >= 6.9 * 24 * 3_600_000 ? "over the last 7 days" : `since ${timeLabel(from)}`}</div>
			${plotFrame(html, svg, {
				height: QH,
				label: "Remaining allowance over time",
				top: "100%",
				bottom: "0%",
				first: timeLabel(from),
				last: "now",
				body: lines.map(([, points], index) => svg`<polyline fill="none" stroke=${colourOf(index)} stroke-width="1.6" stroke-linejoin="round" vector-effect="non-scaling-stroke" points=${quotaPath(points, from, input.now, W, QH)}></polyline>`),
				hover: quotaHover,
			})}
			${legend(html, lines.map(([id]) => id))}
		</div>`}
		${max === 0 ? html`<div style=${MUTED}>no turns on this account in the last 24 hours</div>` : html`<div style="display:grid;gap:4px">
			<div style=${MUTED}>tokens per hour, last 24 h</div>
			${plotFrame(html, svg, {
				height: HH,
				label: "Tokens per hour on this account",
				top: compact(max),
				bottom: "0",
				first: hourLabel(own[0]!.start),
				last: "now",
				body: svg`<g transform="translate(0,3)">${rects.map((rect) => svg`<rect x=${rect.x} y=${rect.y} width=${rect.width} height=${rect.height} fill=${NEUTRAL}></rect>`)}</g>`,
				hover: hourHover,
			})}
		</div>`}
	</div>`;
}
