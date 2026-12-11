import { rm } from "node:fs/promises";
import * as esbuild from "esbuild";

/**
 * PI WEB loads a plugin's browser module as-is, so it is bundled into one file; the server module is
 * loaded by the daemon the same way. Neither may keep a runtime dependency, hence the bundling.
 */
await rm("dist/web", { recursive: true, force: true });
const shared = { bundle: true, format: "esm", target: "es2022", legalComments: "eof", logLevel: "info" };
await esbuild.build({ ...shared, entryPoints: ["web/pi-web-plugin.ts"], outfile: "dist/web/browser/pi-web-plugin.v2.js", platform: "browser" });
await esbuild.build({ ...shared, entryPoints: ["web/server-plugin.ts"], outfile: "dist/web/server-plugin.js", platform: "node" });
// The bin is run by npm, outside pi, where the peer packages are not guaranteed to be installed: it
// carries them. `src/` stays for pi's own loader, which has them.
await esbuild.build({ ...shared, entryPoints: ["src/cli.ts"], outfile: "dist/cli.js", platform: "node", external: ["node:*"], banner: { js: "#!/usr/bin/env node\nimport { createRequire as __cr } from \"node:module\";\nconst require = __cr(import.meta.url);" } });
