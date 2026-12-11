#!/usr/bin/env node
// Built by build.mjs: the CLI is bundled so it runs without pi's peer packages installed.
import("../dist/cli.js")
	.then(({ main }) => main(process.argv.slice(2)))
	.catch((error) => {
		process.stderr.write(`pi-multi-account: ${error instanceof Error ? error.message : "command failed"}\n`);
		process.exitCode = 1;
	});
