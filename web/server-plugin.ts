import type { JsonValue, PiWebServerPlugin, ServerPluginActivationContext } from "@gang-of-beads/pi-web-plugin-api/server-plugin-api";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * The Accounts page's server half: it reads and changes pi-multi-account's own store through that
 * package's CLI, which is the surface its author already maintains (a JSON print, an exit code, no
 * private import). Accounts are machine-wide, so nothing here needs a session.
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

interface Account {
	readonly name: string;
	readonly kind: "oauth" | "api_key" | "builtin";
	readonly expires?: number;
	readonly key?: string;
	/** Only on the login row: whether pi itself holds a credential, so the row cannot lie. */
	readonly signedIn?: boolean;
}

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

function nameOf(input: unknown): string {
	const name = stringField(input, "name") ?? "";
	if (!NAME.test(name)) throw new Error("an account name is needed");
	return name;
}

export interface CliRunner {
	(args: string[], signal: AbortSignal): Promise<{ stdout: string; stderr: string; code: number }>;
}

/** The CLI's answer for one provider, or its complaint. */
async function accountsOf(run: CliRunner, provider: string, signal: AbortSignal): Promise<{ active?: string; accounts: Account[] }> {
	const { stdout, code, stderr } = await run(["account", "list", provider], signal);
	if (code !== 0) throw new Error(stderr.trim() || `account list ${provider} failed`);
	const answer = JSON.parse(stdout) as { active?: unknown; accounts?: unknown };
	const accounts = Array.isArray(answer.accounts) ? (answer.accounts as Account[]) : [];
	return { ...(typeof answer.active === "string" ? { active: answer.active } : {}), accounts };
}

/** What the page draws, one entry per provider: the accounts, never the key itself, only its fingerprint. */
async function list(run: CliRunner, agentDir: string, signal: AbortSignal): Promise<{ families: Record<string, unknown>[]; at: number }> {
	const now = Date.now();
	const signedIn = piLogins(agentDir);
	const families = await Promise.all(
		PROVIDERS.map(async (provider) => {
			try {
				const state = await accountsOf(run, provider, signal);
				return {
					provider,
					label: LABELS[provider] ?? provider,
					active: state.active ?? null,
					// pi's own login is "no active account" in the store: it is the row that leads back from an
					// account. It says whether pi is signed in at all, so it is never a claim without a credential.
					accounts: [
						{ name: "default", kind: "builtin", active: state.active === undefined, state: "builtin", signedIn: signedIn.has(provider) },
						...state.accounts.map((account) => ({
						name: account.name,
						kind: account.kind,
						active: account.name === state.active,
						// Health is what the page colours by: an API key does not expire, an OAuth token does.
						state: account.kind === "api_key" ? "key" : account.expires === undefined ? "unknown" : account.expires <= now ? "expired" : account.expires <= now + 15 * 60_000 ? "expiring" : "ok",
						...(account.expires === undefined ? {} : { expiresAt: account.expires }),
						...(account.key === undefined ? {} : { key: account.key }),
					})),
					],
				};
			} catch (error) {
				return { provider, label: LABELS[provider] ?? provider, active: null, accounts: [], error: error instanceof Error ? error.message : String(error) };
			}
		}),
	);
	return { families: families as unknown as Record<string, unknown>[], at: now };
}

/**
 * The agent directory the CLI must read: the one the daemon's active profile uses, which is where
 * accounts live. That is pi's default unless the operator points it elsewhere; the instance's data
 * directory is only a fallback because a host may run PI WEB without any profile.
 */
export function agentDirOf(env: Record<string, string | undefined>): string {
	if (env["PI_CODING_AGENT_DIR"]) return env["PI_CODING_AGENT_DIR"];
	if (env["PI_WEB_AGENT_DIR"]) return env["PI_WEB_AGENT_DIR"];
	return join(homedir(), ".pi", "agent");
}

/** The CLI path of this package, beside the server module that asks for it. */
function cliPath(context: ServerPluginActivationContext): string {
	return join(context.packageRoot, "bin", "pi-multi-account.mjs");
}

function runnerFor(context: ServerPluginActivationContext): CliRunner {
	return async (args, signal) => {
		const answer = await context.execFile({
			// The daemon runs Node itself; `process.execPath` is that same binary, so no PATH is assumed.
			file: process.execPath,
			args: [cliPath(context), ...args, "--agent-dir", agentDirOf(process.env)],
			signal,
			timeoutMs: 20_000,
		});
		if (answer.exitCode === null) throw new Error(answer.signal === null ? "the CLI ended without an exit code" : `the CLI was killed by ${answer.signal}`);
		return { stdout: answer.stdout, stderr: answer.stderr, code: answer.exitCode ?? 0 };
	};
}

export function operationsFor(run: CliRunner, agentDir: string = agentDirOf({})): Record<string, (input: unknown, options: { signal: AbortSignal }) => Promise<JsonValue>> {
	const write = (args: (input: unknown) => string[]) => async (input: unknown, { signal }: { signal: AbortSignal }): Promise<JsonValue> => {
		const { stdout, stderr, code } = await run(args(input), signal);
		if (code !== 0) throw new Error(stderr.trim() || "the change was refused");
		return { ok: true, message: stdout.trim() };
	};
	return {
		"accounts.list": async (_input, { signal }): Promise<JsonValue> => (await list(run, agentDir, signal)) as unknown as JsonValue,
		// A cheap fingerprint: the page polls this and only reads the full list when it moved. The
		// store alone is not enough, since the login row's status is read from pi's own auth file.
		"accounts.revision": async (): Promise<JsonValue> => {
			const stamp = (file: string): string => {
				try {
					const stat = statSync(join(agentDir, file));
					return `${String(stat.mtimeMs)}:${String(stat.size)}`;
				} catch {
					return "none";
				}
			};
			return { at: `${stamp("pi-accounts.json")}|${stamp("auth.json")}` };
		},
		"accounts.activate": write((input) => ["account", "activate", providerOf(input), nameOf(input)]),
		"accounts.remove": write((input) => ["account", "remove", providerOf(input), nameOf(input)]),
		"accounts.usage": async (input, { signal }): Promise<JsonValue> => {
			const provider = providerOf(input);
			const name = nameOf(input);
			const { stdout, stderr, code } = await run(["usage", provider, name, "--json"], signal);
			if (code !== 0) throw new Error(stderr.trim() || "usage could not be read");
			return JSON.parse(stdout) as JsonValue;
		},
	};
}

const plugin: PiWebServerPlugin = {
	apiVersion: 1,
	name: "Account manager",
	activate: (context) => ({ operations: operationsFor(runnerFor(context), agentDirOf(process.env)) }),
};

export default plugin;
