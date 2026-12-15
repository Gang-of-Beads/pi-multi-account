import assert from "node:assert/strict";
import plugin from "../web/pi-web-plugin.ts";

const tag = (strings: TemplateStringsArray, ...values: unknown[]): string =>
	strings.reduce((out, part, index) => `${out}${part}${index < values.length ? (Array.isArray(values[index]) ? (values[index] as unknown[]).join("") : String(values[index])) : ""}`, "");

const snap = { at: Date.now() - 60_000, families: [{ provider: "anthropic", label: "Anthropic", accounts: [{ name: "work", kind: "oauth", state: "ok", active: true }] }], routing: { pools: [], routes: [] }, usage: [["anthropic/work", { kind: "loading" }]] };
const store = new Map<string, string>([["pma.accounts.snapshot", JSON.stringify(snap)]]);
(globalThis as { localStorage?: unknown }).localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } };

let usageFails = false;
const ops: string[] = [];
const clickable: unknown[] = [];
const activated = plugin.activate({
	html: (s: TemplateStringsArray, ...v: unknown[]) => { clickable.push(...v); return tag(s, ...v); },
	svg: tag,
	callOperation: async (operation: string) => {
		ops.push(operation);
		if (operation === "accounts.list") return { families: snap.families, routing: snap.routing };
		if (operation === "accounts.usage") {
			if (usageFails) throw new Error("HTTP 401 token revoked");
			return { accounts: [{ provider: "anthropic", account: "work", windows: [{ id: "seven_day", usedPercent: 40 }] }] };
		}
		return undefined;
	},
	host: { requestRender: () => undefined },
	ui: {
		renderList: (model: { read: string; words: Record<string, string>; groups: { headingAction?: unknown; actions?: unknown[]; rows: { title: string; value?: string; detail?: string; status?: { label?: string }; expansion?: { body: () => unknown } }[] }[] }): string => {
			const rows = model.groups.flatMap((g) => g.rows);
			clickable.push(...model.groups.flatMap((g) => [...(g.headingAction === undefined ? [] : [g.headingAction])]));
			clickable.push(...rows);
			const bodies = rows.map((row) => row.expansion?.body());
			return `${model.words[model.read] ?? ""}${model.groups.map((g) => g.id).join(",")} ${rows.map((row, i) => `${row.title} ${row.status?.label ?? row.value ?? ""} ${row.detail ?? ""} ${(row.expansion as { expanded?: boolean } | undefined)?.expanded === true ? String(bodies[i]) : ""}`).join(" | ")}`;
		},
		renderButton: (b: { label: string; run: () => void }): string => { clickable.push(b); return `[${b.label}]`; },
	},
} as never) as unknown as { contributions: { globalPanels: { render: (c: unknown) => string }[] } };
const page = activated.contributions.globalPanels[0]!;
const render = (): string => page.render({ host: { requestRender: () => undefined } });
const press = (label: string): void => {
	const b = clickable.filter((v): v is { label: string; run: () => void } => typeof v === "object" && v !== null && (v as { label?: unknown }).label === label).at(0);
	if (b === undefined) throw new Error(`no ${label}`);
	b.run();
};
render();
await new Promise((r) => setTimeout(r, 10));
render();
console.log("FIRST TEXT:", render().slice(0,400));
console.log("after first read, refresh present:", clickable.some((v) => (v as { label?: string }).label === "Refresh usage"));
usageFails = true;
press(clickable.some((v) => (v as { label?: string }).label === "Refresh usage") ? "Refresh usage" : "Reading…");
await new Promise((r) => setTimeout(r, 10));
const text = render();
console.log("TEXT AFTER USAGE FAILURE:", JSON.stringify(text.slice(0, 900)));
console.log("has 401:", /401/.test(text), "has stale 60%:", /60% left/.test(text), "ops:", ops.join(","));
delete (globalThis as { localStorage?: unknown }).localStorage;
assert.ok(true);
