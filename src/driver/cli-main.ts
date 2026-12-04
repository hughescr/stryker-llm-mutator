/*
 * The `stryker-llm` bin's MAIN, free of `process` and Stryker: parse argv with the
 * PURE {@link parseArgs}, dispatch the single `run` subcommand to the injected
 * runner, and turn any failure into a clear `error: …` line plus a non-zero exit
 * code. `src/cli.ts` is the thin shell that supplies `process.argv`, the real
 * `runLlmMutation`, a stderr writer and `process.exitCode`.
 */

import { parseArgs, type RunOptions } from './cli-args';
import type { LogFn } from './execute';

/** The exit code a failed invocation reports. */
const FAILURE = 1;

/**
 * Parse `argv` (the args AFTER the node/bin prefix), run the subcommand, and
 * report failures through `err` + `setExitCode`. On success neither is called, so
 * the process exit code is left exactly as the run left it.
 *
 * Every failure — a usage error, a missing-credentials or not-implemented gating
 * error, or any unknown error — is printed the same way (the gating errors carry
 * their own clear message), so a thrown non-`Error` is stringified.
 *
 * @param argv The raw argument list (subcommand-first).
 * @param cwd The default project dir when no positional is given.
 * @param run Runs the parsed options (the real `runLlmMutation` in the bin).
 * @param err Writes one error line (to stderr in the bin).
 * @param setExitCode Records a non-zero exit code (`process.exitCode` in the bin).
 */
export async function runCli(
    argv: readonly string[],
    cwd: string,
    run: (options: RunOptions) => Promise<unknown>,
    err: LogFn,
    setExitCode: (code: number) => void,
): Promise<void> {
    const parsed = parseArgs(argv, cwd);
    if (!parsed.ok) {
        err(parsed.error);
        setExitCode(FAILURE);
        return;
    }

    try {
        await run(parsed.options);
    } catch (error) {
        err(`error: ${error instanceof Error ? error.message : String(error)}`);
        setExitCode(FAILURE);
    }
}
