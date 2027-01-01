/**
 * The places in pi's settings.json that name a provider.
 *
 * Read and written as pi does it, in place and through a link, which a dotfiles repository makes of the
 * file. The account store's own reader and writer do neither: they refuse a link and make what they write
 * private.
 */
import { chmodSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { FileAccountStorageBackend } from "@narumitw/pi-accounts/src/storage.ts";
import { record } from "./core/storage.ts";

type Json = Record<string, unknown>;

/** One of pi's own files: empty when there is none, undefined when it cannot be read, as a models.json with comments. */
export function readPiFile(name: string): Json | undefined {
	try {
		const value: unknown = JSON.parse(readFileSync(join(getAgentDir(), name), "utf8"));
		return record(value) ? value : undefined;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT" ? {} : undefined;
	}
}

/** Give everything that names `from` the name `to`: the default, the models offered for cycling, and what is set per model. */
export async function renameProviderInSettings(from: string, to: string): Promise<void> {
	const ref = (model: string): string => (model.startsWith(`${from}/`) ? `${to}${model.slice(from.length)}` : model);
	const keys = (value: Json): Json => Object.fromEntries(Object.entries(value).map(([model, setting]) => [ref(model), setting]));
	await changeSettings((settings) => ({
		...settings,
		...(settings.defaultProvider === from ? { defaultProvider: to } : {}),
		...(Array.isArray(settings.enabledModels) ? { enabledModels: settings.enabledModels.map((model: unknown) => (typeof model === "string" ? ref(model) : model)) } : {}),
		...(record(settings.modelThinkingLevels) ? { modelThinkingLevels: keys(settings.modelThinkingLevels) } : {}),
		...(record(settings.compaction) && record(settings.compaction.modelOverrides) ? { compaction: { ...settings.compaction, modelOverrides: keys(settings.compaction.modelOverrides) } } : {}),
	}));
}

export async function changeDefaultProvider(from: string, to: string): Promise<void> {
	await changeSettings((settings) => (settings.defaultProvider === from ? { ...settings, defaultProvider: to } : settings));
}

/** Written only when something changes, so that a file this package may not write is no failure on its own. */
async function changeSettings(change: (settings: Json) => Json): Promise<void> {
	const path = join(getAgentDir(), "settings.json");
	const changed = (now: Json): string | undefined => {
		const next = JSON.stringify(change(now), null, 2);
		return next === JSON.stringify(now, null, 2) ? undefined : next;
	};
	// Unreadable may only mean that pi is writing it, which the lock waits for.
	const before = readPiFile("settings.json");
	if (before !== undefined && changed(before) === undefined) return;
	const write = (): void => {
		const now = readPiFile("settings.json");
		if (now === undefined) throw new Error(`Invalid JSON file: ${path}`);
		const next = changed(now);
		if (next !== undefined) writeFileSync(path, next, "utf8");
	};
	// Pi's own lock, which the store's backend takes too. It makes the file private, and refuses a link.
	const file = lstatSync(path);
	if (file.isSymbolicLink()) return write();
	try {
		await new FileAccountStorageBackend(path).withLockAsync(async () => ({ result: write() }));
	} finally {
		chmodSync(path, file.mode);
	}
}
