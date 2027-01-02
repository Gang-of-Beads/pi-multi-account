/**
 * Where each pool starts its next request.
 *
 * Rotation, not scheduling: a pool keeps using the account that last worked, and an error moves it to the next one,
 * one account at a time. There is no cooldown clock and no retry-after bookkeeping: a failing account simply stops
 * being the starting point.
 *
 * Held by the process, not by this module: PI WEB runs several copies of this package, and its Accounts page shows
 * where a pool starts and sends it back.
 */
interface PoolStarts {
	readonly starts: Map<string, { readonly account: string; readonly members: string }>;
	/** How often each pool was sent back to its first account. */
	readonly sentBack: Map<string, number>;
}
const { starts, sentBack } = ((globalThis as Record<symbol, unknown>)[Symbol.for("pi-multi-account.pool-starts.v1")] ??= {
	starts: new Map(),
	sentBack: new Map(),
} satisfies PoolStarts) as PoolStarts;

/** The account that answered last, as long as the list is the one it was found in. */
export function poolStart(pool: string, members: readonly string[]): string | undefined {
	const start = starts.get(pool);
	return start?.members === members.join() ? start.account : undefined;
}

/**
 * What one request moves its pool on with; tells whether it did. One that was sent before the pool went back to its
 * first account does not: its reply would undo that.
 */
export function poolMover(pool: string, members: readonly string[]): (account: string) => boolean {
	const before = sentBack.get(pool);
	return (account) => {
		if (sentBack.get(pool) !== before || poolStart(pool, members) === account) return false;
		starts.set(pool, { account, members: members.join() });
		return true;
	};
}

export function sendPoolBack(pool: string): void {
	starts.delete(pool);
	sentBack.set(pool, (sentBack.get(pool) ?? 0) + 1);
}

/** A text that changes whenever a pool starts elsewhere. */
export function poolStartsStamp(): string {
	return [...starts].map(([pool, { account, members }]) => `${pool}:${account}:${members}`).join("|");
}

/** Tests only. */
export function forgetPoolStarts(): void {
	starts.clear();
	sentBack.clear();
}
