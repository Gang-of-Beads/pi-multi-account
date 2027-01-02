import { open } from "node:fs/promises";

/** The charts look back a week, and the gateway's ledger is never rotated. */
const MAX_TAIL = 8 * 1024 * 1024;
/** Nobody has the page open any more. */
const FORGET_MS = 5 * 60_000;

/**
 * The entries of append-only logs, each line read once.
 *
 * An open page asks every minute. Reading and parsing some 20 MB for the few lines added since stopped the
 * daemon, and every session in it, for a fifth of a second each time. Files are known by inode: a log that
 * is rotated to `.1` is the same file under another name.
 */
export class LogTail<T extends { readonly at: number }> {
	private files = new Map<string, { end: number; entries: readonly T[] }>();
	private idle: ReturnType<typeof setTimeout> | undefined;
	constructor(private readonly parse: (line: unknown) => T | undefined) {}

	/** What these files hold from `since` on, in the order they are named. */
	async read(paths: readonly string[], since: number): Promise<T[]> {
		const files: typeof this.files = new Map();
		for (const path of paths) {
			const handle = await open(path, "r").catch(() => undefined);
			if (handle === undefined) continue; // not written yet
			try {
				const stat = await handle.stat({ bigint: true });
				const size = Number(stat.size);
				const file = stat.ino === 0n ? path : String(stat.ino); // a file system without inodes says 0
				const held = this.files.get(file);
				const from = held !== undefined && held.end <= size ? held : { end: Math.max(0, size - MAX_TAIL), entries: [] };
				const buffer = Buffer.alloc(size - from.end);
				const { bytesRead } = await handle.read(buffer, 0, buffer.length, from.end);
				// A line still being written is left for the next read.
				const whole = buffer.subarray(0, bytesRead).lastIndexOf("\n") + 1;
				const entries = [...from.entries, ...this.entriesOf(buffer.toString("utf8", 0, whole))].filter((entry) => entry.at >= since);
				files.set(file, { end: from.end + whole, entries });
			} finally {
				await handle.close();
			}
		}
		this.files = files;
		clearTimeout(this.idle);
		this.idle = setTimeout(() => { this.files.clear(); }, FORGET_MS);
		this.idle.unref?.();
		return [...files.values()].flatMap(({ entries }) => entries);
	}

	private entriesOf(text: string): T[] {
		return text.split("\n").flatMap((line) => {
			if (line.trim() === "") return [];
			try {
				const entry = this.parse(JSON.parse(line));
				return entry === undefined ? [] : [entry];
			} catch {
				return []; // torn by a crash, or cut where the tail begins
			}
		});
	}
}
