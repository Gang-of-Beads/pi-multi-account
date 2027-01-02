/**
 * Sign-in for the PI WEB Accounts page. The page cannot hold a provider's OAuth flow itself (the flow
 * waits for a code, a device approval or a local callback), so the daemon runs it here and the page
 * polls a plain view of where it stands, answering its prompts.
 *
 * Exported from `dist/cli.js` (through src/cli-bundle.ts), which the server module loads in-process on
 * first use: the flow must outlive one request. It uses the store `/accounts` uses; whether to write,
 * and what, is decided inside the store's lock, and it saves what `/accounts` saves: the provider's
 * credential with the previous one's metadata.
 */
import type { OAuthCredential } from "@earendil-works/pi-ai";
import { parseAccountName } from "@narumitw/pi-accounts/src/accounts.ts";
import { defineOwn, getOwnCredential, normalizeStoredCredential } from "@narumitw/pi-accounts/src/account-store.ts";
import type { AccountProviderAdapter } from "@narumitw/pi-accounts/src/oauth.ts";
import { redactTokenText } from "@narumitw/pi-accounts/src/runtime-auth.ts";
import { join } from "node:path";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import { ACCOUNTS_FILE } from "@narumitw/pi-accounts/src/account-store.ts";
import { LocklessReadAccountStore } from "./account-store.ts";
import { patchedProviders, preserveCredentialMetadata } from "./adapters.ts";
import { currentName } from "./core/renames.ts";
import { isDefaultPiLoginName } from "./names.ts";

/** Providers whose sign-in runs without a session's model registry (Radius needs one: `/accounts` only). */
export const WEB_LOGIN_PROVIDERS: readonly string[] = ["anthropic", "openai-codex", "xai", "github-copilot", "kimi-coding", "meta", "openai", "openrouter"];

/** A prompt the flow is waiting on, as the page shows it. */
export type LoginPrompt =
	| { readonly kind: "text" | "secret" | "manual_code"; readonly message: string; readonly placeholder?: string }
	| { readonly kind: "select"; readonly message: string; readonly options: readonly { readonly id: string; readonly label: string; readonly description?: string }[] };

/** Where a sign-in stands; everything the page draws, and nothing secret. */
export interface LoginView {
	readonly id: string;
	readonly provider: string;
	readonly name: string;
	readonly mode: "add" | "renew";
	readonly status: "running" | "done" | "failed" | "cancelled";
	readonly url?: string;
	readonly instructions?: string;
	readonly device?: { readonly code: string; readonly uri: string };
	readonly prompt?: LoginPrompt;
	readonly progress?: string;
	readonly info?: string;
	readonly error?: string;
}

interface Pending {
	view: LoginView;
	controller: AbortController;
	answer?: (text: string) => void;
	reject?: (error: Error) => void;
	finishedAt?: number;
}

const flows = new Map<string, Pending>();
/** Accounts whose sign-in is being set up: claimed before the first await, so two presses cannot both start one. */
const starting = new Set<string>();
let sequence = 0;
/** A finished flow is kept this long so the page can read how it ended, then forgotten. */
const KEEP_FINISHED_MS = 10 * 60_000;
/** A flow nobody answers is cancelled after this long: a provider's own codes expire well before. */
const ABANDON_MS = 15 * 60_000;

function sweep(now = Date.now()): void {
	for (const [id, flow] of flows) if (flow.finishedAt !== undefined && now - flow.finishedAt > KEEP_FINISHED_MS) flows.delete(id);
}

function update(flow: Pending, patch: Partial<LoginView>): void {
	flow.view = { ...flow.view, ...patch };
}

/** What a provider error says, without the tokens some of them echo, bare or labelled. */
export function reason(error: unknown): string {
	return redactTokenText(error instanceof Error ? error.message : String(error))
		// Bare keys and tokens in prose: vendor key prefixes, GitHub tokens, JWTs.
		.replace(/\b(sk-ant-[a-z0-9]+-|sk-|xai-|gh[opsu]_)[A-Za-z0-9_-]{8,}/gi, "$1<redacted>")
		.replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+/g, "<redacted jwt>")
		.slice(0, 300);
}

export interface StartLogin {
	readonly provider: string;
	readonly name: string;
	readonly mode: "add" | "renew";
	/** The agent dir the page lists: the store is there, and so is the device id a provider may ask for. */
	readonly agentDir: string;
	/** The adapter to sign in with; tests pass their own. */
	readonly adapter?: AccountProviderAdapter;
	readonly cwd?: string;
}

/** Start a sign-in; it runs in the background and the page polls `loginState(id)`. */
export async function startLogin(request: StartLogin): Promise<LoginView> {
	sweep();
	if (!WEB_LOGIN_PROVIDERS.includes(request.provider) && request.adapter === undefined) throw new Error(`sign-in for ${request.provider} is only in a session's /accounts`);
	const parsed = parseAccountName(request.name);
	if (!parsed.ok) throw new Error(parsed.error);
	if (isDefaultPiLoginName(parsed.name)) throw new Error('"default" is pi\'s own login; use /login in a session');
	// One sign-in per account at a time: two would race to write the same tokens. A second press joins it.
	const slot = `${request.provider}\u0000${parsed.name}`;
	for (const flow of flows.values())
		if (flow.view.status === "running" && flow.view.provider === request.provider && flow.view.name === parsed.name) return flow.view;
	if (starting.has(slot)) throw new Error(`a sign-in for ${parsed.name} is starting; try again in a moment`);
	starting.add(slot);
	let flow: Pending;
	let id: string;
	try {
		const adapter = request.adapter ?? patchedProviders().find((candidate) => candidate.id === request.provider);
		if (adapter === undefined) throw new Error(`unknown provider "${request.provider}"`);
		const existing = getOwnCredential((await storeOf(request.agentDir).readProviderAsync(adapter.id)).accounts, parsed.name);
		if (request.mode === "renew" && existing === undefined) throw new Error(`no ${adapter.id} account "${parsed.name}" to sign in again`);
		if (request.mode === "add" && existing !== undefined) throw new Error(`${adapter.id} already has an account "${parsed.name}"; sign it in again from its row`);
		id = `login-${String(++sequence)}-${String(Date.now())}`;
		flow = { view: { id, provider: adapter.id, name: parsed.name, mode: request.mode, status: "running", progress: "starting…" }, controller: new AbortController() };
		flows.set(id, flow);
		run(flow, adapter, parsed.name, request);
	} finally {
		starting.delete(slot);
	}
	return flow.view;
}

/** The store of an agent dir; `/accounts` and the page must name the same file. */
function storeOf(agentDir: string): LocklessReadAccountStore {
	return new LocklessReadAccountStore(join(agentDir, ACCOUNTS_FILE));
}

/** The flow itself, in the background: the provider's login, then the save. */
function run(flow: Pending, adapter: AccountProviderAdapter, asked: string, request: StartLogin): void {
	const controller = flow.controller;
	const abandon = setTimeout(() => { controller.abort(new Error("no answer for 15 minutes")); }, ABANDON_MS);
	abandon.unref?.();

	void (async () => {
		try {
			// Raced against the abort: a provider waiting on its own network call may not watch the signal.
			const aborted = new Promise<never>((_, reject) => {
				controller.signal.addEventListener("abort", () => { reject(controller.signal.reason instanceof Error ? controller.signal.reason : new Error("cancelled")); }, { once: true });
			});
			const credential = await Promise.race([aborted, adapter.oauth.login(
				{
					signal: controller.signal,
					notify: (event) => {
						if (event.type === "auth_url") update(flow, { url: event.url, ...(event.instructions === undefined ? {} : { instructions: event.instructions }), progress: undefined });
						else if (event.type === "device_code") update(flow, { device: { code: event.userCode, uri: event.verificationUri }, progress: undefined });
						else if (event.type === "progress") update(flow, { progress: event.message });
						else if (event.type === "info") update(flow, { info: event.message });
					},
					prompt: (prompt) =>
						new Promise<string>((resolve, reject) => {
							const shown: LoginPrompt = prompt.type === "select"
								? { kind: "select", message: prompt.message, options: prompt.options }
								: { kind: prompt.type, message: prompt.message, ...(prompt.placeholder === undefined ? {} : { placeholder: prompt.placeholder }) };
							update(flow, { prompt: shown });
							const clear = (): void => {
								flow.answer = undefined;
								flow.reject = undefined;
								if (flow.view.prompt === shown) update(flow, { prompt: undefined });
							};
							flow.answer = (text) => { clear(); resolve(text); };
							flow.reject = (error) => { clear(); reject(error); };
							// A callback that wins the race (Codex's local server) withdraws the prompt.
							prompt.signal?.addEventListener("abort", () => { clear(); reject(new Error("answered elsewhere")); }, { once: true });
						}),
				},
				// The device id some providers send lives in the same agent dir as the store.
				{ getDeviceId: () => SettingsManager.create(request.cwd ?? process.cwd(), request.agentDir).getOrCreateDeviceId() },
			)]);
			controller.signal.throwIfAborted();
			update(flow, { progress: "saving…" });
			// Decided inside the lock: the account may have been added, renamed, removed or replaced while the
			// reader was approving, and a cancel pressed during the save must win over it.
			await storeOf(request.agentDir).updateProvider(adapter.id, (state) => {
				controller.signal.throwIfAborted();
				const name = request.mode === "renew" ? (currentName(request.agentDir, adapter.id, asked, state.accounts) ?? asked) : asked;
				const current = getOwnCredential(state.accounts, name);
				if (request.mode === "add" && current !== undefined) throw new Error(`${adapter.id} account "${name}" was added elsewhere meanwhile; nothing was replaced`);
				if (request.mode === "renew" && current === undefined) throw new Error(`${adapter.id} account "${name}" was removed meanwhile; nothing was saved`);
				// Only an OAuth credential's metadata carries over, exactly as `/accounts` does.
				const saved = preserveCredentialMetadata(
					current?.type === "oauth" ? current : ({ type: "oauth", access: "", refresh: "", expires: 0 } as OAuthCredential),
					normalizeStoredCredential(credential, name),
				);
				// Signing in does not switch a session, but an unset default (pi's own login, which
				// is not signed in here) would otherwise outrank the account just saved.
				return { ...state, ...(state.active === undefined ? { active: name } : {}), accounts: defineOwn(state.accounts, name, saved) };
			});
			update(flow, { status: "done", prompt: undefined, progress: undefined, url: undefined, device: undefined });
		} catch (error) {
			const cancelled = controller.signal.aborted && controller.signal.reason instanceof Error && controller.signal.reason.message === "cancelled";
			update(flow, { status: cancelled ? "cancelled" : "failed", prompt: undefined, progress: undefined, ...(cancelled ? {} : { error: reason(controller.signal.aborted ? controller.signal.reason : error) }) });
		} finally {
			clearTimeout(abandon);
			// A prompt still open belongs to a flow that is over: nothing may answer it now.
			flow.reject?.(new Error("sign-in ended"));
			flow.finishedAt = Date.now();
		}
	})();
}

export function loginState(id: string): LoginView {
	sweep();
	const flow = flows.get(id);
	if (flow === undefined) throw new Error("this sign-in is no longer known; start it again");
	return flow.view;
}

/** Answer the prompt the flow is waiting on. */
export function answerLogin(id: string, text: string): LoginView {
	const flow = flows.get(id);
	if (flow === undefined) throw new Error("this sign-in is no longer known; start it again");
	if (flow.view.status !== "running" || flow.answer === undefined) throw new Error("this sign-in is not waiting for an answer");
	flow.answer(text.trim());
	return flow.view;
}

export function cancelLogin(id: string): LoginView {
	const flow = flows.get(id);
	if (flow === undefined) throw new Error("this sign-in is no longer known");
	if (flow.view.status === "running") {
		flow.reject?.(new Error("cancelled"));
		flow.controller.abort(new Error("cancelled"));
	}
	return flow.view;
}

/** Tests only. */
export function resetLoginsForTesting(): void {
	for (const flow of flows.values()) flow.controller.abort(new Error("cancelled"));
	flows.clear();
}
