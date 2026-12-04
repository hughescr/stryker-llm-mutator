/*
 * The `stryker-llm` bin entry (functional-architecture §6 CLI surface). Shipped
 * as built `dist/cli.js` (with a `#!/usr/bin/env node` shebang) so a consumer's
 * Node runs it without relying on >=23 type-stripping.
 *
 * This is the ONLY module that touches `process.argv` / `process.exitCode`, and it
 * holds no logic: it hands them to the PURE `runCli` (`driver/cli-main.ts`, which
 * parses argv, dispatches the single `run` subcommand and turns any failure into
 * a clear `error: …` line + a non-zero code) together with the Node-only
 * `runLlmMutation`. Because it imports `@stryker-mutator/core` via `run.ts`, it is
 * Node-only, coverage-exempt (like `scripts/`) and excluded from mutation
 * (stryker.conf.mjs `mutate`); everything it delegates to is covered offline.
 */

import process from 'node:process';

import { runCli } from './driver/cli-main';
import { lineWriter } from './driver/execute';
import { runLlmMutation } from './driver/run';

await runCli(
    process.argv.slice(2),
    process.cwd(),
    runLlmMutation,
    lineWriter(text => process.stderr.write(text)),
    code => {
        process.exitCode = code;
    },
);
