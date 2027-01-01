/**
 * Renaming an account, and everything in the agent directory that names it: pools, routes, chains, the
 * gateway's keys and pi's settings.
 *
 * Live sessions are not named here. Each one sees the store change and moves itself (pinned-sessions.ts),
 * with the recorded rename to tell it where its account went.
 */
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { getOwnCredential } from "@narumitw/pi-accounts/src/account-store.ts";
import type { AccountStore } from "@narumitw/pi-accounts/src/accounts.ts";
import type { AccountProviderId } from "@narumitw/pi-accounts/src/oauth.ts";
import type { LocklessReadAccountStore } from "./account-store.ts";
import { chainsPath } from "./chains-store.ts";
import { accountProviderId } from "./core/account-ids.ts";
import { renameChainAccount } from "./core/chains-file.ts";
import { recordRename } from "./core/renames.ts";
import { renameRouteAccount } from "./core/routes.ts";
import { logError } from "./debug-log.ts";
import { errorMessage } from "./errors.ts";
import { renameKeyScopes } from "./gateway/access.ts";
import { renameProviderInSettings } from "./pi-settings.ts";
import { renamePoolAccount } from "./pools-store.ts";

type Store = AccountStore & Partial<Pick<LocklessReadAccountStore, "withCredentialRefreshLock">>;
export type RenameOutcome =
	| { kind: "missing" }
	| { kind: "taken" }
	/** `stale` names what still says the old name, because its file could not be changed. */
	| { kind: "renamed"; stale: string[] };

export async function renameAccount(store: Store, provider: AccountProviderId, from: string, to: string): Promise<RenameOutcome> {
	let outcome: RenameOutcome = { kind: "renamed", stale: [] };
	const rename = async (): Promise<void> => {
		await store.updateProviderAsync(provider, async (current) => {
			if (!getOwnCredential(current.accounts, from)) outcome = { kind: "missing" };
			else if (getOwnCredential(current.accounts, to)) outcome = { kind: "taken" };
			if (outcome.kind !== "renamed") return current;
			// Before the store says the old name is gone, so that whoever misses it can look the new one up.
			await recordRename(getAgentDir(), provider, from, to);
			return {
				active: current.active === from ? to : current.active,
				accounts: Object.fromEntries(Object.entries(current.accounts).map(([name, credential]) => [name === from ? to : name, credential])),
			};
		});
	};
	// A refresh in flight saves its new token under the old name; renaming before it has would lose that token.
	await (store.withCredentialRefreshLock?.(provider, from, rename) ?? rename());
	return outcome.kind === "renamed" ? { kind: "renamed", stale: await renameReferences(provider, from, to) } : outcome;
}

async function renameReferences(provider: AccountProviderId, from: string, to: string): Promise<string[]> {
	const references: Record<string, () => unknown> = {
		pools: () => (provider === "anthropic" ? renamePoolAccount(from, to) : undefined),
		routes: () => renameRouteAccount(getAgentDir(), provider, from, to),
		chains: () => renameChainAccount(chainsPath(), provider, from, to),
		"gateway keys": () => renameKeyScopes(getAgentDir(), accountProviderId(provider, from), accountProviderId(provider, to)),
		"pi's settings": () => renameProviderInSettings(accountProviderId(provider, from), accountProviderId(provider, to)),
	};
	const stale: string[] = [];
	for (const [name, rename] of Object.entries(references)) {
		try {
			await rename();
		} catch (error) {
			stale.push(name);
			logError("account.rename_reference_failed", { reference: name, detail: errorMessage(error) });
		}
	}
	return stale;
}
