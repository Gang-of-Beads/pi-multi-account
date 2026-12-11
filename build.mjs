import { readFile, rm, writeFile } from "node:fs/promises";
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
const module = `dist/web/browser/pi-web-plugin.${pkg.version}.js`;
if (pkg.piWeb.plugins[0].module !== module) {
	pkg.piWeb.plugins[0].module = module;
	await writeFile("package.json", `${JSON.stringify(pkg, null, "\t")}\n`);
}
await esbuild.build({ ...shared, entryPoints: ["web/pi-web-plugin.ts"], outfile: module, platform: "browser" });
await esbuild.build({ ...shared, entryPoints: ["web/server-plugin.ts"], outfile: "dist/web/server-plugin.js", platform: "node" });
// One bundle for the bin and the page's sign-in (which the daemon loads in-process): the two share
// nearly every library, and PI WEB caps a plugin package at 16 MB.
// The bin is run by npm, outside pi, where the peer packages are not guaranteed to be installed: it
// carries them. `src/` stays for pi's own loader, which has them.
await esbuild.build({ ...shared, entryPoints: ["src/cli-bundle.ts"], outfile: "dist/cli.js", platform: "node", external: ["node:*"], banner: { js: "#!/usr/bin/env node\nimport { createRequire as __cr } from \"node:module\";\nconst require = __cr(import.meta.url);" } });
