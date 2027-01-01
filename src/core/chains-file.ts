import { join } from "node:path";
import { accountProviderId, activeProviderId } from "./account-ids.ts";
import { readJson, record, updateJson } from "./storage.ts";
const ALIAS_PREFIX = "anthropic-"; // aliases.ts drags pi-coding-agent into the server bundle

export interface ChainTarget {
	/** An upstream provider, or a chain (`chain` set instead). */
	provider?: string;
	chain?: string;
	/** Accounts of that provider, in order; empty means its active account. */
	accounts?: string[];
}

export interface ChainDefinition {
	name: string;
	targets: ChainTarget[];
	/** Model ids the chain serves; empty means the upstreams' shared ids. */
	models: string[];
}

interface ChainsFile {
	version: 1;
	chains: ChainDefinition[];
}

export function chainsPathFrom(dir: string): string {
	return process.env.PI_MULTI_ACCOUNT_CHAINS_FILE || join(dir, "pi-multi-account-chains.json");
}
const NAME = /^[A-Za-z0-9._-]{1,64}$/;
const MODEL = /^[A-Za-z0-9._:/-]{1,200}$/;

export function readChainsAt(path: string): ChainDefinition[] {
	const file = readJson<ChainsFile>(path, { version: 1, chains: [] });
	if (file.version !== 1 || !Array.isArray(file.chains)) return [];
	return file.chains.filter((chain) => record(chain) && typeof chain.name === "string" && Array.isArray(chain.targets) && Array.isArray(chain.models));
}

async function mutateAt<T>(path: string, update: (chains: ChainDefinition[]) => Promise<{ result: T; changed: boolean }>): Promise<T> {
	return updateJson<ChainsFile, T>(path, { version: 1, chains: [] }, async (file) => {
		const chains = Array.isArray(file.chains) ? file.chains : [];
		const { result, changed } = await update(chains);
		return { value: { version: 1, chains }, result, next: `${JSON.stringify({ version: 1, chains }, null, 2)}\n`, changed } as never;
	});
}

/** Every reference a name would need to resolve, or why it cannot be used. */
export function checkChain(name: string, chains: readonly ChainDefinition[], self?: string): string | undefined {
	if (!NAME.test(name)) return 'Chain names may use letters, digits, ".", "_", "-" (max 64 chars).';
	if (name.startsWith(ALIAS_PREFIX)) return `Names starting with "${ALIAS_PREFIX}" are reserved for per-account aliases.`;
	const taken = chains.find((chain) => chain.name === name && chain.name !== self);
	return taken === undefined ? undefined : `"${name}" is already a chain`;
}

/** The chains `name` reaches, depth-first; a cycle is reported by the first name repeated. */
export function chainCycle(chains: readonly ChainDefinition[], name: string, seen: string[] = []): string | undefined {
	const chain = chains.find((candidate) => candidate.name === name);
	if (chain === undefined) return undefined;
	if (seen.includes(name)) return [...seen, name].join(" → ");
	for (const target of chain.targets) {
		if (target.chain === undefined) continue;
		const cycle = chainCycle(chains, target.chain, [...seen, name]);
		if (cycle !== undefined) return cycle;
	}
	return undefined;
}

export async function saveChainAt(path: string, chain: ChainDefinition): Promise<ChainDefinition> {
	const clean: ChainDefinition = {
		name: chain.name,
		targets: chain.targets.map((target) => ({
			...(target.provider === undefined ? {} : { provider: target.provider }),
			...(target.chain === undefined ? {} : { chain: target.chain }),
			...(target.accounts === undefined || target.accounts.length === 0 ? {} : { accounts: [...target.accounts] }),
		})),
		models: [...new Set(chain.models.filter((model) => MODEL.test(model)))],
	};
	return mutateAt(path, async (chains) => {
		const at = chains.findIndex((candidate) => candidate.name === clean.name);
		if (at < 0) chains.push(clean);
		else chains[at] = clean;
		const cycle = chainCycle(chains, clean.name);
		if (cycle !== undefined) throw new Error(`that would make a loop: ${cycle}`);
		return { result: clean, changed: true };
	});
}

/** Every target that names an account by its old name, in its list or as the account's alias. */
export async function renameChainAccount(path: string, provider: string, from: string, to: string): Promise<void> {
	const ids = [provider, activeProviderId(provider)];
	const renamed = (target: ChainTarget): ChainTarget =>
		target.provider === accountProviderId(provider, from) ? { ...target, provider: accountProviderId(provider, to) }
			: target.provider !== undefined && ids.includes(target.provider) && target.accounts?.includes(from) ? { ...target, accounts: [...new Set(target.accounts.map((name) => (name === from ? to : name)))] }
				: target;
	if (!readChainsAt(path).some((chain) => chain.targets.some((target) => renamed(target) !== target))) return;
	await mutateAt(path, async (chains) => {
		for (const chain of chains) chain.targets = chain.targets.map(renamed);
		return { result: undefined, changed: true };
	});
}

/** Forget a chain and every reference to it; a reference left behind would be dead weight. */
export async function deleteChainAt(path: string, name: string): Promise<boolean> {
	return mutateAt(path, async (chains) => {
		const at = chains.findIndex((candidate) => candidate.name === name);
		if (at < 0) return { result: false, changed: false };
		chains.splice(at, 1);
		for (const chain of chains) chain.targets = chain.targets.filter((target) => target.chain !== name);
		return { result: true, changed: true };
	});
}
