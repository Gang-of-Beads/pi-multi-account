import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager, SettingsManager, createAgentSessionServices, createAgentSessionFromServices } from "@earendil-works/pi-coding-agent";

const dir = mkdtempSync(join(tmpdir(), "pma-share-"));
const g: any = globalThis as any;
g.__activations = 0;
const factory = (pi: any) => {
	g.__activations += 1;
	(globalThis as any).__ctxs ??= [];
	pi.on("session_start", (_e: unknown, ctx: unknown) => { (globalThis as any).__ctxs.push(ctx); });
};
const services = await createAgentSessionServices({
	cwd: dir,
	agentDir: dir,
	settingsManager: SettingsManager.create(dir, dir),
	resourceLoaderOptions: { extensionFactories: [factory] as never },
});
const mk = async () => (await createAgentSessionFromServices({ services, sessionManager: SessionManager.inMemory(dir) } as never)) as any;
const s1 = await mk();
const s2 = await mk();
console.log("activations after two sessions:", g.__activations);
console.log("runners share extension objects:", s1.session.extensionRunner?.extensions === s2.session.extensionRunner?.extensions);
