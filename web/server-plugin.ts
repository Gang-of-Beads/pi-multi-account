import type { JsonValue, PiWebServerPlugin, ServerPluginActivationContext } from "@gang-of-beads/pi-web-plugin-api/server-plugin-api";
import { readFileSync, statSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { USAGE_PROVIDERS } from "./accountsList.js";
import { activityTurn, gatewayTurn, HISTORY_MS, historyOf, quotaSample } from "./history.js";
import { LogTail } from "./logTail.js";
import { agentDirFrom, pricesFromModels } from "../src/model-costs.ts";
import { poolStart, poolStartsStamp, sendPoolBack } from "../src/core/pool-start.ts";
import { currentName, readRenames } from "../src/core/renames.ts";
import { fingerprint, readJson, updateJson } from "../src/core/storage.ts";
import { chainsPathFrom, checkChain, deleteChainAt, readChainsAt, saveChainAt, type ChainDefinition } from "../src/core/chains-file.ts";
import { join } from "node:path";

/**
 * The Accounts page's server half. It changes pi-multi-account's own store and reads the vendors through
 * that package's CLI, which is the surface its author already maintains (a JSON print, an exit code, no
 * private import). What is only on disk it reads there: a process per provider took half a second for a
 * file of a few kilobytes. Accounts are machine-wide, so nothing here needs a session.
 */

/**
 * Every provider this build can hold accounts for, the build's own list first. Spelled out rather
 * than imported: pi-accounts' module drags pi-ai into the server bundle (4 KB -> 8.6 MB).
 */
export const PROVIDERS: readonly string[] = ["anthropic", "openai-codex", "xai", "github-copilot", "kimi-coding", "meta", "openai", "openrouter", "radius", "google-antigravity"];

const LABELS: Record<string, string> = {
	anthropic: "Anthropic",
	"openai-codex": "ChatGPT / Codex",
	xai: "xAI",
	"github-copilot": "GitHub Copilot",
	openai: "OpenAI",
	openrouter: "OpenRouter",
	"kimi-coding": "Kimi Coding",
	meta: "Meta",
	radius: "Radius",
	"google-antigravity": "Google Antigravity (retired)",
};

/**
 * The store's name grammar, minus a leading dash: the CLI's argument parser would take a name like
 * `--active` for an option. Anything the store holds outside it is listed but cannot be driven here.
 */
const NAME = /^[A-Za-z0-9._][A-Za-z0-9._-]{0,63}$/;

/** The account store, as far as the page reads it. */
type Stored = Record<string, { active?: string; accounts?: Record<string, { type?: string; key?: string; access?: string; expires?: number }> }>;
const storedIn = (agentDir: string): Stored => readJson<{ providers?: Stored }>(join(agentDir, "pi-accounts.json"), {}).providers ?? {};

/** The providers pi itself is signed in to: its own login is what answers where no account is set. */
function piLogins(agentDir: string): Set<string> {
	try {
		const auth = JSON.parse(readFileSync(join(agentDir, "auth.json"), "utf8")) as Record<string, unknown>;
		return new Set(Object.keys(auth));
	} catch {
		return new Set(); // no file yet, or mid-write
	}
}

function stringField(input: unknown, key: string): string | undefined {
	const value: unknown = typeof input === "object" && input !== null ? Reflect.get(input, key) : undefined;
	return typeof value === "string" ? value : undefined;
}

/** A provider id from the page, or the reason it is not one the page manages. */
function providerOf(input: unknown): string {
	const provider = stringField(input, "provider") ?? "";
	if (!PROVIDERS.includes(provider)) throw new Error(`unknown provider "${provider}"`);
	return provider;
}

/** A pool is called whatever the reader called it, which need not be a provider id. */
function poolOf(input: unknown): string {
	const name = stringField(input, "provider") ?? "";
	if (!/^[A-Za-z0-9._-]{1,64}$/.test(name)) throw new Error("a pool name is needed");
	return name;
}

function nameOf(input: unknown): string {
	const name = stringField(input, "name") ?? "";
	if (!NAME.test(name)) throw new Error("an account name is needed");
	return name;
}

export interface CliRunner {
	(args: string[], signal: AbortSignal, timeoutMs?: number): Promise<{ stdout: string; stderr: string; code: number }>;
}

/** A usage read may renew tokens (up to 30 s each, in parallel) before asking the vendors. */
export const USAGE_TIMEOUT_MS = 75_000;

const ROUTES_FILE = "pi-multi-account-routes.json";
/** What the runtime notes of tokens that could not be renewed (src/refresh.ts). */
const REFUSALS_FILE = "pi-multi-account-refresh-failures.json";
const poolsPath = (agentDir: string): string => process.env["PI_MULTI_ACCOUNT_POOLS_FILE"] ?? join(agentDir, "pi-multi-account-pools.json");

function readJsonFile(path: string): unknown {
	try {
		return JSON.parse(readFileSync(path, "utf8")) as unknown;
	} catch {
		return undefined; // missing, or mid-write: nothing to show of it this time
	}
}

/** An order as the next request tries it, where that is another one; `planAccountOrder` in src/pool.ts. */
function triedOrder(pool: string, order: readonly string[]): string[] | undefined {
	const start = order.indexOf(poolStart(pool, order) ?? "");
	return start > 0 ? [...order.slice(start), ...order.slice(0, start)] : undefined;
}

/** Whether renewing this very token was refused for good: only a sign-in helps. */
function refusedIn(agentDir: string): (provider: string, name: string, access: string | undefined) => boolean {
	const noted = (readJsonFile(join(agentDir, REFUSALS_FILE)) ?? {}) as Record<string, { permanent?: boolean; credential?: string } | undefined>;
	return (provider, name, access) => {
		const refusal = noted[`${provider}:${name}`];
		return refusal?.permanent === true && refusal.credential === fingerprint(access);
	};
}

/**
 * How requests are routed, as the runtime will do it. Pools are Anthropic's aggregates: `all` is
 * every stored account with the active one first, a list is its own order minus names no longer
 * stored (the runtime's `expandPoolAccounts`). Routes are `pma/<id>` and their targets in order.
 */
export function routingOf(agentDir: string, active: string | undefined, stored: readonly string[]): { pools: { name: string; provider: string; order: string[]; tried?: string[]; all?: true }[]; routes: { id: string; mode: string; targets: string[] }[] } {
	const pools: { name: string; provider: string; order: string[]; tried?: string[]; all?: true }[] = [];
	const poolsFile = readJsonFile(poolsPath(agentDir));
	const poolList: unknown = typeof poolsFile === "object" && poolsFile !== null ? Reflect.get(poolsFile, "pools") : undefined;
	if (Array.isArray(poolList))
		for (const pool of poolList as unknown[]) {
			const name = stringField(pool, "name");
			const accounts: unknown = typeof pool === "object" && pool !== null ? Reflect.get(pool, "accounts") : undefined;
			if (name === undefined) continue;
			const order = accounts === "all"
				? active !== undefined && stored.includes(active) ? [active, ...stored.filter((n) => n !== active)] : [...stored]
				: Array.isArray(accounts) ? accounts.filter((n): n is string => typeof n === "string" && stored.includes(n)) : [];
			const tried = triedOrder(name, order);
			pools.push({ name, provider: "anthropic", order, ...(tried === undefined ? {} : { tried }), ...(accounts === "all" ? { all: true } : {}) });
		}
	const routesFile = readJsonFile(join(agentDir, ROUTES_FILE));
	const routeList: unknown = typeof routesFile === "object" && routesFile !== null ? Reflect.get(routesFile, "routes") : undefined;
	const routes = Array.isArray(routeList)
		? (routeList as unknown[]).flatMap((route) => {
				const id = stringField(route, "id");
				const targets: unknown = typeof route === "object" && route !== null ? Reflect.get(route, "targets") : undefined;
				if (id === undefined || !Array.isArray(targets)) return [];
				return [{
					id,
					mode: stringField(route, "mode") ?? "order",
					targets: (targets as unknown[]).flatMap((target) => {
						const provider = stringField(target, "provider");
						const model = stringField(target, "model");
						const account = stringField(target, "account");
						return provider === undefined || model === undefined ? [] : [`${provider}${account === undefined ? "" : `@${account}`}/${model}`];
					}),
				}];
			})
		: [];
	return { pools, routes };
}

/** Moves with everything the list is made of, so that an open page knows when to read it again. */
function revisionOf(agentDir: string): string {
	const stamp = (file: string): string => {
		const stat = statSync(file, { throwIfNoEntry: false });
		return stat === undefined ? "none" : `${String(stat.mtimeMs)}:${String(stat.size)}`;
	};
	const files = [...["pi-accounts.json", "auth.json", ROUTES_FILE, REFUSALS_FILE].map((name) => join(agentDir, name)), poolsPath(agentDir)];
	return [...files.map(stamp), poolStartsStamp()].join("|");
}

/** What the page draws, one entry per provider: the accounts, never the key itself, only its fingerprint. */
function list(agentDir: string): JsonValue {
	const now = Date.now();
	const revision = revisionOf(agentDir); // before the files are read, so that a later change is another one
	const signedIn = piLogins(agentDir);
	const stored = storedIn(agentDir);
	const refused = refusedIn(agentDir);
	const families = PROVIDERS.map((provider) => {
		const { active, accounts = {} } = stored[provider] ?? {};
		return {
			provider,
			label: LABELS[provider] ?? provider,
			active: active ?? null,
			// pi's own login is "no active account" in the store: it is the row that leads back from an
			// account. It says whether pi is signed in at all, so it is never a claim without a credential.
			accounts: [
				{ name: "default", kind: "builtin", active: active === undefined, state: "builtin", signedIn: signedIn.has(provider) },
				...Object.entries(accounts).map(([name, { type, key, access, expires }]) => ({
					name,
					active: name === active,
					...(type === "api_key"
						? { kind: "api_key", state: "key", key: fingerprint(key) ?? "" }
						// A token about to lapse is fine: it is renewed a few minutes before it does, on some vendors every hour.
						: { kind: "oauth", state: expires === undefined ? "unknown" : expires > now ? "ok" : refused(provider, name, access) ? "refused" : "expired", ...(expires === undefined ? {} : { expiresAt: expires }) }),
				})),
			],
		};
	});
	const anthropic = stored["anthropic"];
	return { families, routing: routingOf(agentDir, anthropic?.active, Object.keys(anthropic?.accounts ?? {})), revision, at: now };
}

/**
 * The agent directory the CLI must read: the one the daemon's active profile uses, which is where
 * accounts live. That is pi's default unless the operator points it elsewhere; the instance's data
 * directory is only a fallback because a host may run PI WEB without any profile.
 */
export function agentDirOf(env: Record<string, string | undefined>): string {
	// PI WEB's own override first, then pi's data directory rule (`agentDirFrom`, shared with the
	// price reader so both answer the same place).
	return env["PI_WEB_AGENT_DIR"] ?? agentDirFrom(env);
}

/** The CLI path of this package, beside the server module that asks for it. */
function cliPath(context: ServerPluginActivationContext): string {
	return join(context.packageRoot, "bin", "pi-multi-account.mjs");
}

function runnerFor(context: ServerPluginActivationContext): CliRunner {
	return async (args, signal, timeoutMs = 20_000) => {
		const answer = await context.execFile({
			// The daemon runs Node itself; `process.execPath` is that same binary, so no PATH is assumed.
			file: process.execPath,
			args: [cliPath(context), ...args, "--agent-dir", agentDirOf(process.env)],
			signal,
			timeoutMs,
		});
		if (answer.exitCode === null) throw new Error(answer.signal === null ? "the CLI ended without an exit code" : `the CLI was killed by ${answer.signal}`);
		return { stdout: answer.stdout, stderr: answer.stderr, code: answer.exitCode ?? 0 };
	};
}

/** The sign-in surface of `dist/cli.js`, loaded on first use. */
export interface LoginModule {
	startLogin(request: { provider: string; name: string; mode: "add" | "renew"; agentDir: string }): Promise<unknown>;
	loginState(id: string): unknown;
	answerLogin(id: string, text: string): unknown;
	cancelLogin(id: string): unknown;
}

export function operationsFor(
	run: CliRunner,
	agentDir: string = agentDirOf({}),
	login: () => Promise<LoginModule> = () => Promise.reject(new Error("sign-in is not available on this host")),
	// The host's durable per-plugin storage: where the saved chart view lives. Absent on a host that
	// offers none, and the page then keeps the view for the visit only.
	storage: { read: (key: string) => Promise<JsonValue | undefined>; write: (key: string, value: JsonValue) => Promise<void>; remove: (key: string) => Promise<void> } | undefined = undefined,
): Record<string, (input: unknown, options: { signal: AbortSignal }) => Promise<JsonValue>> {
	const idOf = (input: unknown): string => {
		const id = stringField(input, "id");
		if (id === undefined || !/^login-\d+-\d+$/.test(id)) throw new Error("a sign-in id is needed");
		return id;
	};
	const write = (args: (input: unknown) => string[]) => async (input: unknown, { signal }: { signal: AbortSignal }): Promise<JsonValue> => {
		const { stdout, stderr, code } = await run(args(input), signal);
		if (code !== 0) throw new Error(stderr.trim() || "the change was refused");
		return { ok: true, message: stdout.trim() };
	};
	const turns = new LogTail(activityTurn);
	const requests = new LogTail(gatewayTurn);
	const samples = new LogTail(quotaSample);
	return {
		"accounts.list": async (): Promise<JsonValue> => list(agentDir),
		// Cheap: the page polls this and only reads the list when it moved.
		"accounts.revision": async (): Promise<JsonValue> => ({ at: revisionOf(agentDir) }),
		// The charts: hourly and daily spend per account, and the allowance over the last week.
		"accounts.history": async (): Promise<JsonValue> => {
			const now = Date.now();
			// The activity and quota logs rotate to `.1`, which still holds a part of the week.
			const both = (file: string): string[] => [join(agentDir, `${file}.1`), join(agentDir, file)];
			const [answered, requested, sampled] = await Promise.all([
				turns.read(both("pi-multi-account-activity.jsonl"), now - HISTORY_MS),
				requests.read([join(agentDir, "pi-multi-account-usage.jsonl")], now - HISTORY_MS),
				samples.read(both("pi-multi-account-quota.jsonl"), now - HISTORY_MS),
			]);
			return historyOf({ turns: [...answered, ...requested], samples: sampled }, now, { stored: storedIn(agentDir), renames: readRenames(agentDir), rates: pricesFromModels(agentDir) }) as unknown as JsonValue;
		},
		// Sign-in runs in the daemon; the page starts it, reads where it stands, answers, or cancels.
		"accounts.login.start": async (input): Promise<JsonValue> => {
			const mode = stringField(input, "mode");
			if (mode !== "add" && mode !== "renew") throw new Error('mode is "add" or "renew"');
			// The store the page lists, wherever the daemon's profile put it.
			return (await (await login()).startLogin({ provider: providerOf(input), name: nameOf(input), mode, agentDir })) as JsonValue;
		},
		"accounts.login.state": async (input): Promise<JsonValue> => (await login()).loginState(idOf(input)) as JsonValue,
		"accounts.login.answer": async (input): Promise<JsonValue> => {
			const text = stringField(input, "text");
			if (text === undefined || text.length > 8192) throw new Error("an answer is needed");
			return (await login()).answerLogin(idOf(input), text) as JsonValue;
		},
		"accounts.login.cancel": async (input): Promise<JsonValue> => (await login()).cancelLogin(idOf(input)) as JsonValue,
		// The saved chart view. Explicit saves only: a page opened elsewhere must not change the view
		// this one loads with.
		"accounts.view.read": async (): Promise<JsonValue> => (await storage?.read("view")) ?? null,
		"accounts.view.save": async (input): Promise<JsonValue> => {
			const view = savedViewOf(input);
			await storage?.write("view", view);
			return view;
		},
		"accounts.view.reset": async (): Promise<JsonValue> => {
			await storage?.remove("view");
			return null;
		},
		// Declared prices come from pi's own models.json, so the page only reads them.
		"accounts.rates.read": async (): Promise<JsonValue> => pricesFromModels(agentDir) as unknown as JsonValue,
		// The page shows every pool's order on a row of its own, so choosing an account here changes no other row.
		"accounts.activate": write((input) => ["account", "activate", providerOf(input), nameOf(input), "--keep-pools"]),
		"chains.list": async (): Promise<JsonValue> => readChainsAt(chainsPathFrom(agentDir)) as unknown as JsonValue,
		/** The whole chain, as the page holds it; the store validates and refuses a loop. */
		"chains.save": async (input): Promise<JsonValue> => {
			const raw = (input ?? {}) as Record<string, unknown>;
			const name = typeof raw["name"] === "string" ? raw["name"] : "";
			const known = readChainsAt(chainsPathFrom(agentDir));
			const existing = known.find((chain) => chain.name === name);
			// A new chain must not overwrite one of the same name made elsewhere since the page was read.
			const problem = checkChain(name, known, raw["create"] === true ? undefined : existing?.name);
			if (problem !== undefined) throw new Error(problem);
			const listed: unknown[] = Array.isArray(raw["targets"]) ? (raw["targets"] as unknown[]) : [];
			const models = Array.isArray(raw["models"]) ? raw["models"].filter((model): model is string => typeof model === "string") : [];
			const chain: ChainDefinition = {
				name,
				models,
				targets: listed.flatMap((target): ChainDefinition["targets"] => {
					if (typeof target !== "object" || target === null) return [];
					const provider = Reflect.get(target, "provider");
					const chainRef = Reflect.get(target, "chain");
					const accounts = Reflect.get(target, "accounts");
					const list = Array.isArray(accounts) ? accounts.filter((account): account is string => typeof account === "string") : undefined;
					if (typeof chainRef === "string") return [{ chain: chainRef }];
					if (typeof provider === "string") return [{ provider, ...(list === undefined || list.length === 0 ? {} : { accounts: list }) }];
					return [];
				}),
			};
			await saveChainAt(chainsPathFrom(agentDir), chain);
			return readChainsAt(chainsPathFrom(agentDir)) as unknown as JsonValue;
		},
		"chains.delete": async (input): Promise<JsonValue> => {
			const name = typeof (input as { name?: unknown })?.name === "string" ? (input as { name: string }).name : "";
			if (!(await deleteChainAt(chainsPathFrom(agentDir), name))) throw new Error(`no chain "${name}"`);
			return readChainsAt(chainsPathFrom(agentDir)) as unknown as JsonValue;
		},
		/** A pool's order, as the page shows it. A member the page has not heard of yet keeps its place behind the others. */
		"accounts.reorder": async (input): Promise<JsonValue> => {
			const provider = poolOf(input);
			const asked = Array.isArray((input as { order?: unknown })?.order) ? ((input as { order: unknown[] }).order).filter((name): name is string => typeof name === "string") : [];
			// The page may still show the name an account had before it was renamed.
			const known = storedIn(agentDir)["anthropic"]?.accounts ?? {};
			const order = [...new Set(asked.map((name) => currentName(agentDir, "anthropic", name, known) ?? name))];
			const kept = await updateJson(poolsPath(agentDir), { version: 1, pools: [] as unknown[] }, async (data) => {
				const pools = Array.isArray((data as { pools?: unknown }).pools) ? ((data as { pools: unknown[] }).pools) : [];
				const pool = pools.find((entry) => typeof entry === "object" && entry !== null && Reflect.get(entry, "name") === provider);
				const accounts: unknown = pool !== undefined && typeof pool === "object" && pool !== null ? Reflect.get(pool, "accounts") : undefined;
				if (pool === undefined) throw new Error(`"${provider}" has no pool`);
				if (!Array.isArray(accounts)) return { value: data as never, result: undefined };
				const members = accounts as unknown[];
				const ordered = [...new Set([...order.filter((name) => members.includes(name)), ...members])] as string[];
				Reflect.set(pool as object, "accounts", ordered);
				return { value: data as never, result: ordered };
			});
			if (!kept) throw new Error(`"${provider}" has no ordered pool`);
			sendPoolBack(provider);
			// The pool that stands in for the provider: its first member is also the default, so the next request starts
			// where the list says. A pool of another name leaves the active account alone.
			const first = kept.find((name) => Object.hasOwn(known, name));
			if (provider === "anthropic" && first !== undefined) await write(() => ["account", "activate", provider, first, "--keep-pools"])({ provider, name: first }, { signal: AbortSignal.timeout(30_000) });
			return kept;
		},
		// A pool goes on with the account that answered last, also when one before it can answer again.
		"accounts.restart": async (input): Promise<JsonValue> => {
			sendPoolBack(poolOf(input));
			return null;
		},
		"accounts.remove": async (input, { signal }): Promise<JsonValue> => {
			const provider = providerOf(input);
			const name = nameOf(input);
			const answer = await write((value) => ["account", "remove", providerOf(value), nameOf(value)])(input, { signal });
			const key = usageKey(agentDir, provider, name);
			usageCache.delete(key);
			usageRetryAfter.delete(key);
			return answer;
		},
		// Every subscription at once (no provider), one provider's, or one account's.
		"accounts.usage": async (input, { signal }): Promise<JsonValue> => {
			const provider = stringField(input, "provider") === undefined ? undefined : providerOf(input);
			if (provider !== undefined && !USAGE_PROVIDERS.has(provider)) return []; // the vendor tells nobody
			const name = provider === undefined || stringField(input, "name") === undefined ? undefined : nameOf(input);
			const answer = await readUsage(run, agentDir, provider, name, signal);
			// Nothing to ask is an empty answer, not a failure: a key-only provider has no allowance.
			if (answer === undefined) return [];
			// Every entry failed and none carried data: a real failure, said as one. A single failed
			// account among good ones stays data, so the rows can show "failed" side by side.
			const entries = Array.isArray(answer) ? answer : [answer];
			const failed = entries.filter((entry) => typeof entry === "object" && entry !== null && Reflect.get(entry, "error") !== undefined && (Reflect.get(entry, "windows") as unknown[] | undefined)?.length === 0);
			if (entries.length > 0 && failed.length === entries.length) throw new Error(String(Reflect.get(failed[0] as object, "error")));
			return answer;
		},
	};
}

const VIEWS = ["bars", "stacked", "heatmap"] as const;
const METRICS = ["tokens", "cost"] as const;
const SCALES = ["hours", "days", "week"] as const;
const DIMENSIONS = ["accounts", "models", "providers"] as const;

/** A saved view, with anything unknown dropped rather than stored as a broken preference. */
export function savedViewOf(input: unknown): JsonValue {
	const value = (input ?? {}) as Record<string, unknown>;
	const pick = <T extends string>(field: string, options: readonly T[], fallback: T): T => (options.includes(value[field] as T) ? (value[field] as T) : fallback);
	return {
		view: pick("view", VIEWS, "stacked"),
		metric: pick("metric", METRICS, "tokens"),
		scale: pick("scale", SCALES, "hours"),
		dimension: pick("dimension", DIMENSIONS, "accounts"),
	};
}

/**
 * How long an answer is reused before the same account is asked again.
 *
 * Measured 2026-12-15: the endpoint answered five reads in a few seconds, then 429 with
 * `retry-after: 178`. Spacing lives here, per account, so a page may poll freely — 60 s stays well
 * inside that budget and still feels live.
 */
export const USAGE_FRESH_MS = 60_000;
/** Wait after a 429 that came without a `retry-after`. */
const USAGE_BLIND_BACKOFF_MS = 5 * 60_000;

interface UsageCacheEntry {
	readonly at: number;
	readonly value: JsonValue;
}
const usageCache = new Map<string, UsageCacheEntry>();
const usageRetryAfter = new Map<string, number>();
/** One read at a time across the process: a burst, not a press, is what trips the 429. */
let usageQueue: Promise<unknown> = Promise.resolve();

/** Per profile as well as per account: two agent dirs behind one daemon must not share an answer. */
const usageKey = (agentDir: string, provider: string, account: string): string => `${agentDir}\u0000${provider}\u0000${account}`;

/** Tests: forget cached answers, which a real daemon keeps for its lifetime. */
export function resetUsageCacheForTesting(): void {
	usageCache.clear();
	usageRetryAfter.clear();
}

/**
 * Read allowances, spending a request only where the last answer is old.
 *
 * An account inside its retry window answers from cache (or says how long to wait), so pressing
 * Refresh repeatedly costs at most one request per account per minute.
 */
async function readUsage(run: CliRunner, agentDir: string, provider: string | undefined, name: string | undefined, signal: AbortSignal): Promise<JsonValue | undefined> {
	const queued = <T>(task: () => Promise<T>): Promise<T> => {
		const next = usageQueue.then(task, task);
		usageQueue = next.catch(() => undefined);
		return next;
	};
	if (provider === undefined || name === undefined) return await queued(() => invokeUsage(run, agentDir, provider, name, signal));
	return await queued(async () => {
		const key = usageKey(agentDir, provider, name);
		const cached = usageCache.get(key);
		const retryAt = usageRetryAfter.get(key);
		// The wait is checked first: an entry cached from a failure is fresh, but the honest answer while
		// the endpoint said "later" is how long, not the same complaint again.
		if (retryAt !== undefined && Date.now() < retryAt) {
			const wait = `${String(Math.ceil((retryAt - Date.now()) / 1000))}s`;
			// Keep what the last answer said (an error or the allowance) and only add how long to wait:
			// a reader must not be told "rate limited" when the real failure was a 401.
			if (cached !== undefined) {
				const previous = cached.value as { error?: string };
				return [{ ...(cached.value as object), ...(previous.error === undefined ? {} : { error: `${previous.error}, retry in ${wait}` }) }];
			}
			return [{ provider, account: name, windows: [], error: `HTTP 429, retry in ${wait}` }];
		}
		if (cached !== undefined && Date.now() - cached.at < USAGE_FRESH_MS) return [cached.value];
		const answer = await invokeUsage(run, agentDir, provider, name, signal);
		if (answer === undefined) return undefined;
		const single = Array.isArray(answer) ? answer[0] : undefined;
		if (single !== undefined && typeof single === "object" && single !== null) {
			const waitS = Number(Reflect.get(single, "retryAfterS"));
			// A 429 carries `retry-after`; anything else clears the wait.
			if (Number.isFinite(waitS) && waitS > 0) usageRetryAfter.set(key, Date.now() + waitS * 1000);
			else usageRetryAfter.delete(key);
			usageCache.set(key, { at: Date.now(), value: single as JsonValue });
		}
		return answer;
	});
}

/** One CLI call; `undefined` when there is nothing to ask. */
async function invokeUsage(run: CliRunner, agentDir: string, provider: string | undefined, name: string | undefined, signal: AbortSignal): Promise<JsonValue | undefined> {
	const { stdout, stderr, code } = await run(["usage", ...(provider === undefined ? [] : [provider]), ...(name === undefined ? [] : [name]), "--json"], signal, USAGE_TIMEOUT_MS);
	if (code !== 0 && /no OAuth account/.test(stderr)) return undefined;
	if (code !== 0) {
		// The CLI reports the status only, not the endpoint's headers, so a 429 gets the blind wait
		// through the same field the reader honours; the caller's single write path applies it.
		const rate = /HTTP 429/u.test(stderr);
		return [{
			provider: provider ?? "",
			account: name ?? "",
			windows: [],
			error: stderr.trim() || "usage could not be read",
			...(rate ? { retryAfterS: USAGE_BLIND_BACKOFF_MS / 1000 } : {}),
		}];
	}
	return JSON.parse(stdout) as JsonValue;
}

/** How often the allowance is sampled while PI WEB runs, so the quota curve has points with the page closed. */
export const SAMPLE_EVERY_MS = 15 * 60_000;
let sampler: ReturnType<typeof setInterval> | undefined;

/** One sampler per process: a re-activation replaces it instead of adding a second. */
function startQuotaSampler(run: CliRunner, agentDir: string): void {
	if (sampler !== undefined) clearInterval(sampler);
	sampler = setInterval(() => {
		const controller = new AbortController();
		// Through the same path as a page read: it honours the cache and the 429 waits, and does not
		// burst alongside a poll. The CLI renews a token within 20 minutes of lapsing, which is what
		// keeps an idle account here from losing its refresh token.
		void readUsage(run, agentDir, undefined, undefined, controller.signal).catch(() => undefined);
	}, SAMPLE_EVERY_MS);
	sampler.unref?.();
}

const plugin: PiWebServerPlugin = {
	apiVersion: 1,
	name: "Account manager",
	activate: (context) => {
		const run = runnerFor(context);
		startQuotaSampler(run, agentDirOf(process.env));
		// Loaded once, on the first sign-in: it is large and most page loads never need it.
		let loaded: Promise<LoginModule> | undefined;
		// A failed load (the bundle mid-update) is not kept: the next sign-in tries again.
		const login = (): Promise<LoginModule> =>
			(loaded ??= (import(pathToFileURL(join(context.packageRoot, "dist", "cli.js")).href) as Promise<LoginModule>).catch((error: unknown) => {
				loaded = undefined;
				throw error;
			}));
		return { operations: operationsFor(run, agentDirOf(process.env), login, context.storage) };
	},
};

export default plugin;
