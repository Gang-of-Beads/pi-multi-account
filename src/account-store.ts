import { constants } from "node:fs";
import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { readJson } from "./core/storage.ts";
import { ACCOUNTS_FILE, type AccountsData, AccountStore, parseAccountsData } from "@narumitw/pi-accounts/src/account-store.ts";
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
	 * pi-accounts owns the schema, so a store carrying facts this build does not know
	 * (an API key profile read by a build from before 1.3.0, say) fails here. Say so:
	 * otherwise the report is "credential type must be oauth" with no way forward.
	 */
	private parse(text: string | undefined): AccountsData {
		try {
			return parseAccountsData(text);
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			throw new Error(`${detail}. If this host was started before the account file was last written, restart it so it loads the current schema.`);
		}
	}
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
