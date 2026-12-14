import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";

// The published bin must run where only the package itself is installed: npm with
// --legacy-peer-deps installs no peers, which is how the phone's host installed it. Two things
// therefore have to hold, and both broke sign-in once.
const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { files: string[]; piWeb: { plugins: { module: string }[] } };
assert.ok(pkg.files.includes("dist"), "dist/ is shipped whole: the OAuth flow modules live beside the bin");

const binPath = new URL("../dist/cli.js", import.meta.url);
if (!existsSync(binPath)) {
	console.log("ok: bin packaging rules recorded (dist not built here)");
} else {
	const bin = readFileSync(binPath, "utf8");
	assert.deepEqual([...bin.matchAll(/await import\("@[^"]+"\)/g)].map((match) => match[0]), [], "no bare package specifier survives into the bin");
	// pi-ai resolves these against the bin's own directory, so an inlined flow module is a broken sign-in.
	const asked = [...bin.matchAll(/importOAuthModule\("\.\/([a-z-]+)\.ts"\)|"\.\/providers-all\.js"/g)].map((match) => match[1]).filter(Boolean);

	assert.match(bin, /PROVIDERS_MODULE_ID = "\.\/cli\.js"/, "the providers module resolves to the bin itself, not a peer package");
	for (const flow of new Set(asked)) assert.ok(existsSync(new URL(`../dist/${flow}.js`, import.meta.url)), `dist/${flow}.js is next to the bin`);
	console.log(`ok: the bin is self-contained (${[...new Set(asked)].length} flow modules beside it)`);
}
