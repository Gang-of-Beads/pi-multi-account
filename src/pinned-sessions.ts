/**
 * Keeps a pinned session on its account, whatever happens to the account's name.
 *
 * A pin is the account's name, so a rename or a removal made in any session leaves this one on a
 * provider that is gone. After a rename it moves to the new name; until it has, the old one still
 * answers (`PmaEngine.syncAccounts`). After a removal it follows the active account, as a session
 * without a pin does. Said once, never silently: whoever chose the pin is told where the session went
 * (#14, #16).
 *
 * Choosing a pin deliberately does not write the stored `active` account. An alias resolves its own
 * bound account, so the write bought the choosing session nothing -- while deciding, for every *other*
 * session, which account the canonical `anthropic` provider sends. One session opening on a pinned
 * model could move the whole machine, and an unrelated session mid-request could then fail with a 401
 * from an account it never chose.
 */
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AccountStore } from "@narumitw/pi-accounts/src/accounts.ts";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ALIAS_PREFIX } from "./aliases.ts";
import { accountProviderId, activeProviderId } from "./core/account-ids.ts";
import type { PmaEngine } from "./core/engine.ts";
import { currentName } from "./core/renames.ts";
import { REASONING_LEVELS } from "./core/routes.ts";
import { logError, logInfo } from "./debug-log.ts";
import { errorMessage } from "./errors.ts";
import { ROUTER_API } from "./models.ts";
import { isPoolProvider } from "./pool.ts";
import { sessionKeyOf } from "./session-state.ts";

/** Where a pin leads now: to the account, under the name it has today, or to the active one when it is gone. */
type Whereabouts =
	| { kind: "here" }
	| { kind: "renamed"; provider: string; from: string; to: string }
	| { kind: "gone"; provider: string; from: string }
	/** Gone, and no account is active to follow: the provider's own id may still hold the removed one's key. */
	| { kind: "orphaned"; from: string };

async function whereabouts(engine: PmaEngine, store: AccountStore, providerId: string): Promise<Whereabouts | undefined> {
	const pin = isPoolProvider(providerId) ? undefined : engine.pinnedAccount(providerId);
	if (pin === undefined) return undefined;
	const { accounts, active } = await store.readProviderAsync(pin.provider as Parameters<AccountStore["readProviderAsync"]>[0]);
	const now = currentName(engine.agentDir, pin.provider, pin.account, accounts);
	if (now === pin.account) return { kind: "here" };
	if (now !== undefined) return { kind: "renamed", provider: accountProviderId(pin.provider, now), from: pin.account, to: now };
	if (active === undefined || !Object.hasOwn(accounts, active)) return { kind: "orphaned", from: pin.account };
	return { kind: "gone", provider: activeProviderId(pin.provider), from: pin.account };
}

function movedWords(to: Extract<Whereabouts, { kind: "renamed" | "gone" }>, modelId: string): [string, "info" | "warning"] {
	return to.kind === "renamed"
		? [`Account "${to.from}" is now "${to.to}"; this session moved with it to ${to.provider}/${modelId}.`, "info"]
		: [`Account "${to.from}" is gone; this session now follows the active account (${to.provider}/${modelId}).`, "warning"];
}

const modelName = (model: ExtensionContext["model"]): string => (model === undefined ? "no model" : `${model.provider}/${model.id}`);

/**
 * Switch a session that is still on `from` to the first of these models the provider offers, and say which. Pi refuses a model whose
 * login it has not checked, and it checks a provider only after its registration returned. Pi also
 * starts a model at its default thinking level, so a session's own is given along.
 */
async function switchModel(pi: ExtensionAPI, ctx: ExtensionContext, from: string, provider: string, modelIds: readonly string[], level: ThinkingLevel | undefined): Promise<string | undefined> {
	await ctx.modelRegistry.refresh({ allowNetwork: false, providers: [provider] });
	const model = modelIds.map((id) => ctx.modelRegistry.find(provider, id)).find((found) => found !== undefined);
	// Whoever picked another model in the meantime has decided where this session goes.
	if (model === undefined || modelName(ctx.model) !== from) return undefined;
	if (!(await pi.setModel(model))) return undefined;
	if (level !== undefined) pi.setThinkingLevel(level);
	return model.id;
}

/**
 * How long after a store change a session that could not move tries again. Every session publishes for
 * itself into one registry, and one that has not read the change yet takes the new alias out again for
 * a moment, with no further change to tell anybody when it is back.
 */
const RETRY_MS = [500, 1_000, 2_000, 4_000, 8_000, 16_000, 32_000];
/** The failed try after which the reader is told that the session cannot follow. */
const REPORT_AT = 3;

type ThinkingLevel = ReturnType<ExtensionAPI["getThinkingLevel"]>;

interface Look {
	/** A change came while this one was under way, which may have been too early to see it. */
	again: boolean;
	running: boolean;
	/** Failed tries since the last change. */
	failed: number;
	retry?: ReturnType<typeof setTimeout>;
	/** The provider the reader has been told this session cannot leave. */
	reported?: string;
}

export class PinnedSessions {
	private readonly looks = new Map<string, Look>();
	/** Sessions `restore` is through with. */
	private readonly opened = new Set<string>();
	/** For a session with a turn that began before that, the last entry from before it. */
	private readonly early = new Map<string, string | null>();
	constructor(
		private readonly pi: ExtensionAPI,
		private readonly engine: PmaEngine,
		private readonly store: AccountStore,
	) {}

	/**
	 * Put a session back on the account alias, chain, route or pool it was last set to.
	 *
	 * pi resolves the initial model (settings default, or the model restored from a
	 * session) *before* an alias provider can report configured auth: alias
	 * providers are registered natively, and native registration only marks a
	 * provider "configured" after an async availability refresh. pi therefore falls
	 * back to another model and the choice is silently lost. It also reads the last
	 * reply's provider first, and replies are recorded under the vendor's own id.
	 * Restoring it here, once aliases are synced, is what makes an alias selection
	 * survive restarts and `--continue`.
	 *
	 * An explicit `--model` / `--models` / `--provider` on the command line always
	 * wins, and so does the model of a session another program opened for a run of its
	 * own: a subagent can start from a copy of its parent's conversation.
	 */
	async restore(ctx: ExtensionContext): Promise<void> {
		try {
			await this.bringBack(ctx);
		} finally {
			this.opened.add(sessionKeyOf(ctx));
		}
	}

	private async bringBack(ctx: ExtensionContext): Promise<void> {
		if (!ctx.model || commandLine(/^--(model|models|provider)(=|$)/)) return;
		const opened = modelName(ctx.model);

		// What the session recorded decides, not where pi fell back to: the saved default may be another
		// account's alias. Only a session with no selection at all falls back to the settings default.
		const recorded = recordedSelection(ctx, this.early.get(sessionKeyOf(ctx)));
		if (recorded && (ctx.mode === "print" || ctx.mode === "json") && !commandLine(/^(-c|-r|--(continue|resume|session|session-id|fork))(=|$)/)) return;
		const desired = recorded ?? (this.engine.pinnedAccount(ctx.model.provider) ? undefined : await desiredAliasFromSettings());
		const modelId = desired && this.modelToGoOnWith(ctx, desired);
		if (!desired || modelId === undefined) return;
		const now = await whereabouts(this.engine, this.store, desired.provider);
		if (!this.ours(desired.provider) && ctx.modelRegistry.find(desired.provider, modelId) !== undefined) return; // pi's to restore
		const provider = now?.kind === "renamed" ? now.provider : desired.provider;
		if (opened === `${provider}/${modelId}`) return;
		// A session whose account was removed before it opened stays where pi put it.
		const removed = now?.kind === "gone" || now?.kind === "orphaned";
		const restored = removed ? undefined : await switchModel(this.pi, ctx, opened, provider, now === undefined ? [modelId] : [modelId, ctx.model.id], askedLevel() ?? recorded?.level);
		if (restored === undefined && modelName(ctx.model) !== opened) return; // another was picked meanwhile
		if (restored === undefined) logError("alias.restore_failed", { wanted: `${provider}/${modelId}`, reason: removed ? "account removed" : "model not registered" });
		else logInfo("alias.restored", { from: opened, to: `${provider}/${restored}`, source: recorded ? "session" : "settings default" });
		if (restored !== undefined && now?.kind === "renamed") ctx.ui.notify(...movedWords(now, restored));
		// Nobody else says so: a host such as PI WEB does not show that pi has chosen another.
		if (recorded && restored !== modelId) ctx.ui.notify(`This session was on ${recorded.provider}/${modelId}, which is not available; it now uses ${modelName(ctx.model)}. Choose a model with /model.`, "warning");
	}

	/**
	 * Note on the branch which model a turn is asked of, wherever the branch says another. Pi records a model when
	 * it is chosen, not when `--model` or a move in the session tree brings it, and a reply names the vendor.
	 */
	note(ctx: ExtensionContext): void {
		const session = sessionKeyOf(ctx);
		if (!this.opened.has(session)) {
			// The model may be the one pi fell back to, and then the replies of this turn say nothing.
			if (!this.early.has(session)) this.early.set(session, ctx.sessionManager.getLeafId());
			return;
		}
		const model = ctx.model;
		const last = recordedSelection(ctx);
		if (model === undefined || (last?.provider === model.provider && last.modelId === model.id)) return;
		if (!this.ours(model.provider) && !(last && this.ours(last.provider))) return;
		this.pi.appendEntry(SELECTION, { provider: model.provider, modelId: model.id });
	}

	private ours(provider: string): boolean {
		return isPoolProvider(provider) || this.engine.answersAs(provider) || this.engine.pinnedAccount(provider) !== undefined;
	}

	/**
	 * The model a session goes on with on the provider it recorded, or undefined when its last reply came from
	 * elsewhere: a session from before `note` may have left an account with `--model` or in another branch. The
	 * replies of a router's model are other models'.
	 */
	private modelToGoOnWith(ctx: ExtensionContext, { provider, modelId, reply }: Selection): string | undefined {
		const vendor = isPoolProvider(provider) ? provider : this.engine.vendorOf(provider);
		if (reply === undefined || vendor === undefined || ctx.modelRegistry.find(provider, modelId)?.api === ROUTER_API) return modelId;
		if (reply.provider === vendor) return reply.model;
		return reply.provider === provider ? modelId : undefined; // a failure before the vendor was asked
	}

	/** The accounts may have changed: move this session if its own did. */
	async follow(ctx: ExtensionContext): Promise<void> {
		const session = sessionKeyOf(ctx);
		const look = this.looks.get(session) ?? { again: false, running: false, failed: 0 };
		this.looks.set(session, look);
		look.again = true;
		look.failed = 0;
		clearTimeout(look.retry);
		if (!look.running) await this.settle(ctx, session, look);
	}

	private async settle(ctx: ExtensionContext, session: string, look: Look): Promise<void> {
		look.running = true;
		let settled = false;
		do {
			look.again = false;
			settled = await this.move(ctx, look).catch((error: unknown) => {
				logError("alias.follow_failed", { detail: errorMessage(error) });
				return false;
			});
		} while (look.again);
		look.running = false;
		if (settled || this.looks.get(session) !== look) return;
		const wait = RETRY_MS[look.failed++];
		if (wait === undefined) return;
		look.retry = setTimeout(() => void this.settle(ctx, session, look), wait);
		look.retry.unref?.();
	}

	stop(ctx: ExtensionContext): void {
		const session = sessionKeyOf(ctx);
		clearTimeout(this.looks.get(session)?.retry);
		this.looks.delete(session);
		this.opened.delete(session);
		this.early.delete(session);
	}

	/** Whether the session is where it belongs. */
	private async move(ctx: ExtensionContext, look: Look): Promise<boolean> {
		const model = ctx.model;
		if (model === undefined) return true;
		const now = await whereabouts(this.engine, this.store, model.provider);
		if (now === undefined || now.kind === "here") return true;
		if (now.kind !== "orphaned" && (await switchModel(this.pi, ctx, modelName(model), now.provider, [model.id], this.pi.getThinkingLevel())) !== undefined) {
			logInfo("alias.account_moved", { pinned: `${model.provider}/${model.id}`, ...now });
			ctx.ui.notify(...movedWords(now, model.id));
			look.reported = undefined;
			return true;
		}
		logInfo("alias.move_deferred", { pinned: `${model.provider}/${model.id}`, ...now, failed: look.failed });
		if (now.kind !== "renamed" && look.failed >= REPORT_AT && look.reported !== model.provider) {
			look.reported = model.provider;
			const why = now.kind === "orphaned" ? "no other account is active" : `the active account does not offer ${model.id}`;
			ctx.ui.notify(`Account "${now.from}" is gone, and ${why}. Choose another model with /model, or an account with /accounts.`, "error");
		}
		return false;
	}
}

const commandLine = (option: RegExp): boolean => process.argv.slice(2).some((arg) => option.test(arg));
/** The level `--thinking` asks for, which pi may have lowered for the model it fell back to. */
const askedLevel = (): ThinkingLevel | undefined => REASONING_LEVELS.find((level) => level === process.argv[process.argv.lastIndexOf("--thinking") + 1]);

/** The custom entry `note` writes. Pi keeps such entries out of the model's context. */
const SELECTION = "pi-multi-account.selection";

/** The last model selected in a session, the last reply to a message sent since, and the thinking level it was set to. */
interface Selection {
	provider: string;
	modelId: string;
	reply?: { provider: string; model: string };
	level?: ThinkingLevel;
}

/** What the branch of a session says. Replies after the entry `end` do not count. */
function recordedSelection(ctx: ExtensionContext, end?: string | null): Selection | undefined {
	let last: Selection | undefined;
	let level: ThinkingLevel | undefined;
	let asked = false;
	let ended = false;
	try {
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type === "thinking_level_change") level = entry.thinkingLevel as ThinkingLevel;
			else if (entry.type === "model_change" || (entry.type === "custom" && entry.customType === SELECTION)) {
				const { provider, modelId } = entry.type === "custom" ? (entry.data as Selection) : entry;
				last = { provider, modelId };
				asked = false; // a reply still under way is the former model's
			} else if (entry.type === "message" && entry.message.role === "user") asked = true;
			else if (last !== undefined && asked && !ended && entry.type === "message" && entry.message.role === "assistant" && entry.message.provider) {
				// A failure that reached no vendor names none.
				last = { ...last, reply: { provider: entry.message.provider, model: entry.message.model } };
			}
			ended ||= entry.id === end;
		}
	} catch {
		return undefined;
	}
	return last && { ...last, level };
}

/** Alias model persisted as the settings default, if any. */
async function desiredAliasFromSettings(): Promise<Selection | undefined> {
	const settingsPath = join(getAgentDir(), "settings.json");
	try {
		const parsed = JSON.parse(await readFile(settingsPath, "utf8")) as Record<string, unknown>;
		const provider = typeof parsed.defaultProvider === "string" ? parsed.defaultProvider : undefined;
		const modelId = typeof parsed.defaultModel === "string" ? parsed.defaultModel : undefined;
		if (!provider?.startsWith(ALIAS_PREFIX) || !modelId) return undefined;
		return { provider, modelId };
	} catch {
		return undefined;
	}
}
