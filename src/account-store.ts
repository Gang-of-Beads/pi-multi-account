import { constants } from "node:fs";
import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { accountProviderId, activeProviderId } from "./core/account-ids.ts";
import { currentName, forgetNames, readRenames, restoreRenames, type Renames } from "./core/renames.ts";
import { readJson } from "./core/storage.ts";
import { logError } from "./debug-log.ts";
import { errorMessage } from "./errors.ts";
import { changeDefaultProvider } from "./pi-settings.ts";
import { ACCOUNTS_FILE, type AccountsData, AccountStore, parseAccountsData } from "@narumitw/pi-accounts/src/account-store.ts";
import { SUPPORTED_PROVIDER_IDS } from "@narumitw/pi-accounts/src/oauth.ts";
import { FileAccountStorageBackend, type AccountStorageBackend } from "@narumitw/pi-accounts/src/storage.ts";

/**
 * Account store whose reads skip the cross-process write lock.
 *
 * pi-accounts reads under the same exclusive proper-lockfile lock that
 * writers take. Every pi process sharing HOME (pi-web daemons, the TUI,
 * subagents, background tasks) reads on each turn, so readers queued on each
 * other and on writers until one ran out of retries and the model request
 * failed with "account store unreadable: Lock file is already being held".
 * Writers replace the file with an atomic rename, so a plain read always sees
 * one complete version; writes still go through the locked backend.
 *
 * The read keeps pi-accounts' guard on a credentials file: the path must be a
 * regular file, opened without following a symlink, so a link planted at the
 * store's path is refused instead of read.
 */
export class LocklessReadAccountStore extends AccountStore {
	constructor(
		readonly filePath: string = join(getAgentDir(), ACCOUNTS_FILE),
		backend?: AccountStorageBackend,
	) {
		super(backend ?? new FileAccountStorageBackend(filePath));
	}

	/** Serialize network rotations per account, not across the entire account file. */
	async withCredentialRefreshLock<T>(provider: string, account: string, task: () => Promise<T>): Promise<T> {
		const id = createHash("sha256").update(`${provider}\0${account}`).digest("hex").slice(0, 24);
		return new FileAccountStorageBackend(`${this.filePath}.refresh-${id}`).withLockAsync(async () => ({ result: await task() }));
	}

	override read(): AccountsData {
		const value = readJson<unknown>(this.filePath, undefined);
		return this.parse(value === undefined ? undefined : JSON.stringify(value));
	}

	override async readAsync(): Promise<AccountsData> {
		return this.parse(await readIfExists(this.filePath));
	}

	/**
	 * pi-accounts' own write path parses and normalizes with the closed provider list, so a foreign
	 * provider would fail the write as well. This keeps its locked, atomic write — only the two
	 * schema steps come from here.
	 */
	override async updateAsync(
		mutator: (data: AccountsData) => Promise<AccountsData>,
		signal?: AbortSignal,
	): Promise<AccountsData> {
		const dir = dirname(this.filePath);
		const run = async (): Promise<AccountsData> => {
			let names: { before: Renames; recorded: Renames } | undefined;
			let before: AccountsData | undefined;
			try {
				const stored = await new FileAccountStorageBackend(this.filePath).withLockAsync(async (current) => {
					const known = readRenames(dir);
					before = this.parse(current);
					const next = await mutator(before);
					await this.forgetNames(before, next);
					names = { before: known, recorded: readRenames(dir) };
					return { result: next, next: `${JSON.stringify(next, null, 2)}\n` };
				}, signal);
				await leaveRemovedDefault(dir, before!, stored);
				return stored;
			} catch (error) {
				// Nothing was stored, so the accounts go by the names they had.
				if (names !== undefined) await restoreRenames(dir, names.before, names.recorded).catch((failure: unknown) => logError("account.restore_names_failed", { detail: errorMessage(failure) }));
				throw error;
			}
		};
		const pending = this.writeTail.then(run, run);
		this.writeTail = pending.catch(() => undefined);
		return pending;
	}

	/** A sign-in must not fail over this note, so a failure is only logged. */
	private async forgetNames(before: AccountsData, next: AccountsData): Promise<void> {
		const names = (data: AccountsData, provider: string): string[] => Object.keys(data.providers[provider]?.accounts ?? {});
		for (const provider of new Set([...Object.keys(before.providers), ...Object.keys(next.providers)])) {
			const had = names(before, provider);
			const has = names(next, provider);
			await forgetNames(dirname(this.filePath), provider, has.filter((name) => !had.includes(name)), had.filter((name) => !has.includes(name)))
				.catch((error: unknown) => logError("account.forget_names_failed", { provider, detail: errorMessage(error) }));
		}
	}

	/** One write at a time in this process, as pi-accounts' own queue does. */
	private writeTail: Promise<unknown> = Promise.resolve();

	/**
	 * pi-accounts owns the schema, so a store carrying facts this build does not know
	 * (an API key profile read by a build from before 1.3.0, say) fails here. Say so:
	 * otherwise the report is "credential type must be oauth" with no way forward.
	 */
	private parse(text: string | undefined): AccountsData {
		if (text === undefined) return this.checked(text);
		const raw: unknown = JSON.parse(text);
		// pi-accounts validates provider ids against its own closed list, so a provider it does not
		// know (Google Antigravity, written by pma 1.6) would fail every read, for every provider.
		// Its state is checked against the same schema alone, under a known id, and put back:
		// unknown keys are tolerated, their contents are not.
		const foreign = foreignProviders(raw);
		if (foreign.size === 0) return this.checked(text);
		for (const id of foreign.keys()) delete (raw as { providers: Record<string, unknown> }).providers[id];
		const parsed = this.checked(JSON.stringify(raw));
		for (const [id, state] of foreign) {
			const alone = this.checked(JSON.stringify({ version: 1, providers: { [PROBE_PROVIDER]: state } }));
			parsed.providers[id] = alone.providers[PROBE_PROVIDER] as AccountsData["providers"][string];
		}
		return parsed;
	}

	private checked(text: string | undefined): AccountsData {
		try {
			return parseAccountsData(text);
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			throw new Error(`${detail}. If this host was started before the account file was last written, restart it so it loads the current schema.`);
		}
	}
}

/** Pi's default provider may be the alias of an account that is gone now, an id nobody will register again. */
async function leaveRemovedDefault(dir: string, before: AccountsData, now: AccountsData): Promise<void> {
	for (const [provider, { accounts }] of Object.entries(before.providers))
		for (const name of Object.keys(accounts))
			if (currentName(dir, provider, name, now.providers[provider]?.accounts ?? {}) === undefined)
				await changeDefaultProvider(accountProviderId(provider, name), activeProviderId(provider), dir)
					.catch((error: unknown) => logError("account.leave_default_failed", { provider, detail: errorMessage(error) }));
}

/** A known id used only to check one foreign provider's state on its own; a separate document, so no collision. */
const PROBE_PROVIDER = "radius";

function foreignProviders(raw: unknown): Map<string, unknown> {
	const found = new Map<string, unknown>();
	if (typeof raw !== "object" || raw === null) return found;
	const providers = (raw as { providers?: unknown }).providers;
	if (typeof providers !== "object" || providers === null) return found;
	for (const [id, state] of Object.entries(providers)) if (!SUPPORTED_PROVIDER_IDS.includes(id as never)) found.set(id, state);
	return found;
}

async function readIfExists(filePath: string): Promise<string | undefined> {
	let handle;
	try {
		handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
		if (error instanceof Error && "code" in error && error.code === "ELOOP") throw new Error(`Accounts path must be a regular file: ${filePath}`);
		throw error;
	}
	try {
		if (!(await handle.stat()).isFile()) throw new Error(`Accounts path must be a regular file: ${filePath}`);
		return await handle.readFile("utf8");
	} finally {
		await handle.close();
	}
}
