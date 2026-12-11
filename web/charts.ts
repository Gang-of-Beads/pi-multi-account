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

/** Series colours, readable on both themes; an account keeps its colour by its place in the legend. */
const PALETTE = ["#5b8def", "#e0a03b", "#4cb782", "#d0587e", "#9b6be0", "#3bb5c4", "#c9864a", "#7f8c9a"];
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
	const gap = Math.min(2, slot * 0.2);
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
			rects.push({ series: index, x: column * slot + gap / 2, y: Math.max(0, top), width: Math.max(0, slot - gap), height: Math.min(h, top + h) });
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

/** The tone of a remaining share: plenty, getting low, nearly gone. */
export const quotaColour = (left: number): string => (left >= 50 ? "var(--pi-success, #4cb782)" : left >= 20 ? "var(--pi-warning, #e0a03b)" : "var(--pi-danger, #d0587e)");

const MUTED = "color:var(--pi-muted);font-size:var(--pi-text-xs,12px)";

function hourLabel(start: number): string {
	return new Date(start).toLocaleTimeString([], { hour: "numeric" });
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
	scale: "hours" | "days",
	dimension: Dimension,
	label: (key: string) => string,
) {
	const pick = by(dimension);
	const series = seriesOf(buckets, pick);
	if (series.length === 0)
		return html`<p style=${MUTED}>No turns recorded in this window yet. Turns are counted from this version on, in pi sessions and through the gateway.</p>`;
	const W = 480;
	const H = 120;
	const { rects, max } = stackedBars(buckets, series, W, H, pick);
	const { all, series: totals } = totalsOf(buckets, pick);
	const name = dimension === "accounts" ? label : (key: string) => key;
	const ticks = scale === "hours" ? [0, 6, 12, 18, buckets.length - 1] : buckets.map((_, index) => index);
	return html`<div style="display:grid;gap:6px;padding:4px 0 8px">
		<div style="display:flex;justify-content:space-between;${MUTED}"><span>tokens per ${scale === "hours" ? "hour" : "day"}</span><span>peak ${compact(max)}</span></div>
		<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label=${`Tokens per ${scale === "hours" ? "hour" : "day"} by ${dimension.slice(0, -1)}`} style="width:100%;height:120px;display:block;border-bottom:1px solid var(--pi-border)">
			${rects.map((rect) => svg`<rect x=${rect.x} y=${rect.y} width=${rect.width} height=${rect.height} fill=${colourOf(rect.series)}><title>${name(series[rect.series]!)}</title></rect>`)}
		</svg>
		<div style="position:relative;height:14px;${MUTED}">
			${ticks.map((index) => html`<span style="position:absolute;left:${(index + 0.5) / buckets.length * 100}%;transform:translateX(${index === 0 ? "-10%" : index === buckets.length - 1 ? "-90%" : "-50%"});white-space:nowrap">${index === buckets.length - 1 ? "now" : scale === "hours" ? hourLabel(buckets[index]!.start) : dayLabel(buckets[index]!.start)}</span>`)}
		</div>
		<table style="width:100%;border-collapse:collapse;font-size:var(--pi-text-xs,12px)">
			<thead><tr style="color:var(--pi-muted);text-align:right"><th style="text-align:left;font-weight:normal;padding:2px 0">${dimension === "accounts" ? "account" : dimension === "models" ? "model" : "provider"}</th><th style="font-weight:normal">tokens</th><th style="font-weight:normal">share</th><th style="font-weight:normal">turns</th><th style="font-weight:normal">cost</th></tr></thead>
			<tbody>
				${totals.map(([key, spend]) => html`<tr style="text-align:right;border-top:1px solid var(--pi-border-muted, rgba(127,127,127,.2))">
					<td style="text-align:left;padding:3px 0;max-width:0;width:45%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap"><span style="display:inline-block;width:8px;height:8px;border-radius:2px;margin-right:6px;background:${colourOf(Math.max(0, series.indexOf(key)))}"></span>${name(key)}</td>
					<td>${compact(spend.tokens)}</td>
					<td>${all.tokens === 0 ? "–" : `${String(Math.round((spend.tokens / all.tokens) * 100))}%`}</td>
					<td>${String(spend.turns)}</td>
					<td>${spend.cost > 0 ? money(spend.cost) : "–"}</td>
				</tr>`)}
			</tbody>
		</table>
		<div style=${MUTED}>tokens are input + output + cache writes; cache reads (${compact(all.cacheRead)}) are left out</div>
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
	// The axis starts at the first sample (at least 6 h back): a fixed week would squeeze a young
	// history into the last pixels. Too little history draws nothing rather than a dot.
	const { from, lines } = quotaWindow(input.quota, input.now);
	const own = input.hours.map((bucket) => ({ start: bucket.start, accounts: bucket.accounts[input.key] === undefined ? {} : { [input.key]: bucket.accounts[input.key]! } }));
	const { rects, max } = stackedBars(own, [input.key], W, 48);
	return html`<div style="display:grid;gap:10px;padding:2px 0 8px">
		${input.windows.length === 0 ? "" : html`<div style="display:grid;gap:6px">
			${input.windows.map((window) => html`<div style="display:grid;gap:3px">
				<div style="display:flex;justify-content:space-between;font-size:var(--pi-text-xs,12px)"><span>${window.label}</span><span style="color:var(--pi-muted)">${String(window.left)}% left${window.reset === undefined ? "" : ` · ${window.reset}`}</span></div>
				<div role="meter" aria-label=${`${window.label} remaining`} aria-valuemin="0" aria-valuemax="100" aria-valuenow=${window.left} style="height:8px;border-radius:4px;background:var(--pi-border-muted, rgba(127,127,127,.2));overflow:hidden">
					<div style="height:100%;width:${window.left}%;background:${quotaColour(window.left)}"></div>
				</div>
			</div>`)}
		</div>`}
		${lines.length === 0 ? "" : html`<div style="display:grid;gap:3px">
			<div style=${MUTED}>remaining ${input.now - from >= 6.9 * 24 * 3_600_000 ? "over the last 7 days" : `since ${new Date(from).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" })}`}</div>
			<svg viewBox="0 0 ${W} 60" preserveAspectRatio="none" role="img" aria-label="Remaining allowance over the last 7 days" style="width:100%;height:60px;display:block;border-bottom:1px solid var(--pi-border)">
				${lines.map(([, points], index) => svg`<polyline fill="none" stroke=${colourOf(index)} stroke-width="2" vector-effect="non-scaling-stroke" points=${quotaPath(points, from, input.now, W, 60)}></polyline>`)}
			</svg>
			${lines.length > 1 ? html`<div style="display:flex;gap:10px;${MUTED}">${lines.map(([id], index) => html`<span><span style="color:${colourOf(index)}">■</span> ${id}</span>`)}</div>` : ""}
		</div>`}
		${max === 0 ? html`<div style=${MUTED}>no turns on this account in the last 24 hours</div>` : html`<div style="display:grid;gap:3px">
			<div style="display:flex;justify-content:space-between;${MUTED}"><span>tokens per hour, last 24 h</span><span>peak ${compact(max)}</span></div>
			<svg viewBox="0 0 ${W} 48" preserveAspectRatio="none" role="img" aria-label="Tokens per hour on this account" style="width:100%;height:48px;display:block;border-bottom:1px solid var(--pi-border)">
				${rects.map((rect) => svg`<rect x=${rect.x} y=${rect.y} width=${rect.width} height=${rect.height} fill=${colourOf(0)}></rect>`)}
			</svg>
		</div>`}
	</div>`;
}
