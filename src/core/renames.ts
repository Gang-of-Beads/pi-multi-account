/**
 * The names accounts used to have.
 *
 * A session keeps its account by name (`anthropic-cc/<model>`), in memory and in its file, so a rename
 * used to leave every other session on a provider that no longer existed (#14). The rename is written
 * down here, under the same store lock, and is the same answer for every process and after a restart.
 */
import { join } from "node:path";
import { readJson, record, updateJson } from "./storage.ts";

/** Canonical provider → old name → the name that account has now. */
export type Renames = Record<string, Record<string, string>>;
interface RenamesFile {
	version: 1;
	renames: Renames;
}

const renamesPath = (dir: string): string => join(dir, "pi-multi-account-renames.json");
const empty = (): RenamesFile => ({ version: 1, renames: {} });

export function readRenames(dir: string): Renames {
	try {
		const { renames } = readJson(renamesPath(dir), empty());
		return record(renames) ? (renames as Renames) : {};
	} catch {
		return {};
	}
}

async function updateRenames(dir: string, change: (renames: Renames) => Renames): Promise<void> {
	await updateJson<RenamesFile, void>(renamesPath(dir), empty(), async (file) => ({ value: { version: 1, renames: change(record(file.renames) ? file.renames : {}) }, result: undefined }));
}

export async function recordRename(dir: string, provider: string, from: string, to: string): Promise<void> {
	await updateRenames(dir, (renames) => {
		const names = Object.entries(renames[provider] ?? {}).map(([old, now]) => [old, now === from ? to : now]);
		return { ...renames, [provider]: Object.fromEntries([...names, [from, to]].filter(([old]) => old !== to)) };
	});
}

/** Take back what was recorded for a change of the store that then could not be written, unless another rename was recorded since. */
export async function restoreRenames(dir: string, before: Renames, recorded: Renames): Promise<void> {
	if (JSON.stringify(recorded) === JSON.stringify(before)) return;
	await updateRenames(dir, (now) => (JSON.stringify(now) === JSON.stringify(recorded) ? before : now));
}

/** What the account called `name` is called now; undefined when it is gone. A stored account of that name always wins. */
export function currentName(dir: string, provider: string, name: string, accounts: Readonly<Record<string, unknown>>): string | undefined {
	if (Object.hasOwn(accounts, name)) return name;
	const now = readRenames(dir)[provider]?.[name];
	return now !== undefined && Object.hasOwn(accounts, now) ? now : undefined;
}

/**
 * A name given to a new account is nobody's old name any more, and the old names of a removed account
 * lead nowhere: whoever pins a name from now on means the account that has it then. Called with the
 * store's lock held, as a rename is recorded: decided from an earlier read of the store, it would take a
 * name that is just being renamed for one in use and forget the rename.
 */
export async function forgetNames(dir: string, provider: string, given: readonly string[], removed: readonly string[]): Promise<void> {
	const kept = (names: Record<string, string>): [string, string][] => Object.entries(names).filter(([old, now]) => !given.includes(old) && !removed.includes(now));
	const names = readRenames(dir)[provider] ?? {};
	if (kept(names).length === Object.keys(names).length) return;
	await updateRenames(dir, (renames) => ({ ...renames, [provider]: Object.fromEntries(kept(renames[provider] ?? {})) }));
}
