import { readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import * as esbuild from "esbuild";

/**
 * PI WEB loads a plugin's browser module as-is, so it is bundled into one file; the server module is
 * loaded by the daemon the same way. Neither may keep a runtime dependency, hence the bundling.
 */
await rm("dist/web", { recursive: true, force: true });
const shared = { bundle: true, format: "esm", target: "es2022", legalComments: "eof", logLevel: "info" };
// The browser module's name carries the version: a release is a new URL, so no browser cache can
// hand an old module to a new host (Safari keeps a URL's bytes across reloads).
const pkg = JSON.parse(await readFile("package.json", "utf8"));
const modules = pkg.piWeb.plugins.map((plugin) => ({ plugin, file: `dist/web/browser/${plugin.id}.${pkg.version}.js` }));
let renamed = false;
for (const { plugin, file } of modules) if (plugin.module !== file) { plugin.module = file; renamed = true; }
if (renamed) await writeFile("package.json", `${JSON.stringify(pkg, null, "\t")}\n`);
await Promise.all(modules.map(({ file }, index) => esbuild.build({ ...shared, entryPoints: [index === 0 ? "web/pi-web-plugin.ts" : "web/chains-plugin.ts"], outfile: file, platform: "browser" })));
// The daemon loads this as one ESM file, while a CJS dependency (proper-lockfile, through the
// account-store lock) still calls require("path"): give the bundle a real require of its own.
await esbuild.build({
	...shared,
	entryPoints: ["web/server-plugin.ts"],
	outfile: "dist/web/server-plugin.js",
	platform: "node",
	external: ["node:*"],
	banner: { js: 'import { createRequire as __cr } from "node:module";\nconst require = __cr(import.meta.url);' },
});
// One bundle for the bin and the page's sign-in (which the daemon loads in-process): the two share
// nearly every library, and PI WEB caps a plugin package at 16 MB.
// The bin is run by npm, outside pi, where the peer packages are not guaranteed to be installed: it
// carries them. `src/` stays for pi's own loader, which has them.
await esbuild.build({ ...shared, entryPoints: ["src/cli-bundle.ts"], outfile: "dist/cli.js", platform: "node", external: ["node:*"], banner: { js: "#!/usr/bin/env node\nimport { createRequire as __cr } from \"node:module\";\nconst require = __cr(import.meta.url);" } });
/**
 * The one import esbuild cannot see: `pi-accounts` fetches the built-in OAuth providers through a
 * variable specifier (`import(PROVIDERS_MODULE_ID)`), so it stays a bare
 * `@earendil-works/pi-ai/providers/all` in the bundle and fails on an install without the peer
 * (npm --legacy-peer-deps installed neither pi-ai nor pi-tui). The bin already carries that module,
 * so the specifier is pointed back at the bin itself, which re-exports it. No second copy, and the
 * guard fails the build if a bare specifier ever comes back.
 */
const bin = await readFile("dist/cli.js", "utf8");
const rewritten = bin.replace('= "@earendil-works/pi-ai/providers/all"', '= "./cli.js"');
if (rewritten === bin) throw new Error("dist/cli.js no longer names @earendil-works/pi-ai/providers/all: check where the providers module went");
await writeFile("dist/cli.js", rewritten);
const leftovers = [...rewritten.matchAll(/await import\("@[^"]+"\)/g)].map((match) => match[0]);
if (leftovers.length) throw new Error(`bare package imports left in the bin: ${leftovers.join(", ")}`);
console.log("[build] bin is self-contained (providers module resolves to itself)");

/**
 * PI WEB refuses a plugin artifact over 16 MiB and silently skips the whole plugin, so a page simply
 * vanishes. One import of a heavy package is enough (`pi-coding-agent` in a browser-adjacent module
 * once cost 9 MiB); measure the shipped tree and stop the build before that reaches a host.
 */
const LIMIT = 16_777_216;
const weight = async (path) => {
	const info = await stat(path).catch(() => undefined);
	if (info === undefined) return 0;
	if (!info.isDirectory()) return info.size;
	const entries = await readdir(path);
	return (await Promise.all(entries.map((entry) => weight(`${path}/${entry}`)))).reduce((sum, size) => sum + size, 0);
};
const shipped = (await weight("dist")) + (await weight("src"));
if (shipped > LIMIT) throw new Error(`shipped ${(shipped / 1_048_576).toFixed(1)} MiB of dist+src, over PI WEB's 16 MiB artifact limit`);
console.log(`[build] ${(shipped / 1_048_576).toFixed(1)} MiB shipped, under the 16 MiB host limit`);
/**
 * The OAuth flows themselves. `pi-ai` loads them through a *variable* specifier resolved against
 * `import.meta.url`, so in the bundle they point at `<bundle dir>/<provider>.js` and are not inlined
 * either. Each is built beside the bin under the name it asks for; a missing one is a failed sign-in
 * that no peer install can repair.
 */
const FLOW_DIR = "node_modules/@earendil-works/pi-ai/dist/auth/oauth";
const FLOWS = ["anthropic", "openai-codex", "openai-chatgpt", "github-copilot", "openrouter", "kimi-coding", "meta", "radius", "xai"];
await Promise.all(FLOWS.map((flow) => esbuild.build({ ...shared, entryPoints: [`${FLOW_DIR}/${flow}.js`], outfile: `dist/${flow}.js`, platform: "node", external: ["node:*"] })));
const missing = (await Promise.all(FLOWS.map(async (flow) => ((await readFile(`dist/${flow}.js`).catch(() => undefined)) === undefined ? flow : undefined)))).filter(Boolean);
if (missing.length) throw new Error(`OAuth flow modules missing beside the bin: ${missing.join(", ")}`);
