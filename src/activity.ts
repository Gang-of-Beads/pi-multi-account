/**
 * One line per finished assistant turn: when, which provider and *which account* served it, the model,
 * and what it cost. The Accounts page charts these per hour; nothing else reads them.
 *
 * The account is resolved the way the request was routed: a pool names the account that last answered,
 * a per-account provider (`anthropic-work`, `codex-work`) names its own, and a native provider id means
 * its active account. A provider this package does not manage is recorded without an account.
 */
import { appendFile, open, rename, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

/** Canonical provider for each id this package registers per account (`codex-work` → openai-codex). */
const PREFIXES: Record<string, string> = { anthropic: "anthropic", codex: "openai-codex", xai: "xai", copilot: "github-copilot" };
const NATIVE: Record<string, string> = { anthropic: "anthropic", "openai-codex": "openai-codex", codex: "openai-codex", xai: "xai", "github-copilot": "github-copilot", copilot: "github-copilot" };

/** Rotate past this, keeping one older file: a few months of turns at most. */
const MAX_BYTES = 8 * 1024 * 1024;

export const activityPath = (dir = getAgentDir()): string => join(dir, "pi-multi-account-activity.jsonl");

export interface ActivityLine {
	readonly at: number;
	readonly provider: string;
	readonly account?: string;
	readonly model: string;
	readonly input: number;
	readonly output: number;
	readonly cacheRead: number;
	readonly cacheWrite: number;
	readonly cost: number;
}

export interface AccountLookup {
	/** Stored account names per canonical provider, and its active one. */
	readonly accounts: (canonical: string) => { names: readonly string[]; active?: string };
	/** The account a pool provider last served with. */
	readonly poolAccount: (providerId: string) => string | undefined;
	readonly isPool: (providerId: string) => boolean;
}

/** Which account served a turn on this provider id, as far as the store and the pools can tell. */
export function resolveAccount(providerId: string, lookup: AccountLookup): { provider: string; account?: string } {
	if (lookup.isPool(providerId)) return { provider: "anthropic", account: lookup.poolAccount(providerId) ?? lookup.accounts("anthropic").active };
	const native = NATIVE[providerId];
	if (native !== undefined) return { provider: native, account: lookup.accounts(native).active };
	for (const [prefix, canonical] of Object.entries(PREFIXES)) {
		if (!providerId.startsWith(`${prefix}-`)) continue;
		const name = providerId.slice(prefix.length + 1);
		if (lookup.accounts(canonical).names.includes(name)) return { provider: canonical, account: name };
	}
	return { provider: providerId };
}

/** The line for an assistant message, or undefined when it carries no usage to count. */
export function activityLine(message: unknown, resolved: { provider: string; account?: string }, now = Date.now()): ActivityLine | undefined {
	if (typeof message !== "object" || message === null || Reflect.get(message, "role") !== "assistant") return undefined;
	const usage: unknown = Reflect.get(message, "usage");
	if (typeof usage !== "object" || usage === null) return undefined;
	const n = (key: string): number => {
		const value: unknown = Reflect.get(usage, key);
		return typeof value === "number" && Number.isFinite(value) ? value : 0;
	};
	const cost: unknown = Reflect.get(usage, "cost");
	const total = typeof cost === "object" && cost !== null ? Reflect.get(cost, "total") : undefined;
	const line = {
		at: typeof Reflect.get(message, "timestamp") === "number" ? (Reflect.get(message, "timestamp") as number) : now,
		provider: resolved.provider,
		...(resolved.account === undefined ? {} : { account: resolved.account }),
		model: String(Reflect.get(message, "model") ?? ""),
		input: n("input"),
		output: n("output"),
		cacheRead: n("cacheRead"),
		cacheWrite: n("cacheWrite"),
		cost: typeof total === "number" && Number.isFinite(total) ? total : 0,
	};
	return line.input + line.output + line.cacheRead + line.cacheWrite === 0 ? undefined : line;
}

/**
 * Append text to a log that rotates to `.1` past `max` bytes. Many processes append at once, so the
 * rotation runs under an exclusive lock file and re-checks the size inside it: a writer that saw the
 * file full before another one rotated it must not rotate the fresh file over the old history.
 * Never throws; a log is never worth a turn.
 */
export async function appendRotating(path: string, text: string, max = MAX_BYTES): Promise<void> {
	try {
		if ((await stat(path).then((s) => s.size, () => 0)) > max) {
			const lock = `${path}.rotating`;
			// A lock left by a crashed writer is cleared after a minute.
			const age = await stat(lock).then((s) => Date.now() - s.mtimeMs, () => undefined);
			if (age !== undefined && age > 60_000) await unlink(lock).catch(() => undefined);
			const handle = await open(lock, "wx").catch(() => undefined);
			if (handle !== undefined) {
				try {
					if ((await stat(path).then((s) => s.size, () => 0)) > max) await rename(path, `${path}.1`);
				} finally {
					await handle.close();
					await unlink(lock).catch(() => undefined);
				}
			}
		}
		await appendFile(path, text, "utf8");
	} catch {
		// a read-only or missing agent dir: no chart, no harm
	}
}

/** Append one activity line. */
export async function recordActivity(line: ActivityLine, path = activityPath()): Promise<void> {
	await appendRotating(path, `${JSON.stringify(line)}\n`);
}
