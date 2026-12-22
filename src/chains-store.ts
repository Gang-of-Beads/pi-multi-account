import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { chainsPathFrom, deleteChainAt, readChainsAt, saveChainAt, type ChainDefinition } from "./core/chains-file.ts";

export type { ChainDefinition, ChainTarget } from "./core/chains-file.ts";
export { chainCycle, chainsPathFrom, checkChain } from "./core/chains-file.ts";

export const chainsPath = (): string => chainsPathFrom(getAgentDir());
export const readChains = (): ChainDefinition[] => readChainsAt(chainsPath());
export const saveChain = (chain: ChainDefinition): Promise<ChainDefinition> => saveChainAt(chainsPath(), chain);
export const deleteChain = (name: string): Promise<boolean> => deleteChainAt(chainsPath(), name);
