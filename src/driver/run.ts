/*
 * The Node-only WIRING of the driver (functional-architecture §2 / §3.1 / §6).
 *
 * `runLlmMutation(opts)` is the single-process driver, mirroring the proven
 * `scripts/m0-isambard-proof.mjs`. ALL of its logic — config read, run plan,
 * dynamic-LLM gating, injection, chdir, the Stryker run, the report — lives in
 * `execute.ts`'s `executeRun`, which takes every side effect as an injected
 * dependency. This file only supplies the REAL dependencies, the one of which that
 * pulls `@stryker-mutator/core` being `new Stryker(...)`.
 *
 * SAME-INSTANCE GUARANTEE: `injectMutators` deep-imports `allMutators` from THIS
 * package's `node_modules/@stryker-mutator/instrumenter/...`, and `Stryker` here
 * imports from THIS package's `@stryker-mutator/core`, so Stryker's in-process
 * `MutantInstrumenterExecutor` reads the very array we mutated. Injection + the
 * `new Stryker()` call MUST be in the same process — they are.
 *
 * NODE-ONLY: this module imports `@stryker-mutator/core`, whose instrumenter
 * throws `generator is not a function` under Bun. It therefore CANNOT be loaded by
 * `bun test`, is COVERAGE-EXEMPT (bunfig `coveragePathIgnorePatterns`, like
 * `scripts/`) and is EXCLUDED FROM MUTATION (stryker.conf.mjs `mutate`). It holds
 * no branching: every decision it makes is in the tested modules (`executeRun`,
 * `buildRunPlan`, `runDynamicPrePass`, `describePlan`, …). The live invocation is
 * the human-run isambard proof.
 */

import process from 'node:process';

import { Stryker } from '@stryker-mutator/core';
import type { PartialStrykerOptions } from '@stryker-mutator/api/core';

import { installLlmDirectiveAliasIntoStryker } from '../directive-alias';
import { injectMutators } from '../injection';
import type { RunOptions } from './cli-args';
import { readTargetConfig } from './config-reader';
import { runDynamicPrePass } from './dynamic-prepass';
import {
    executeRun,
    type LogFn,
    lineWriter,
    type RunDeps,
    type RunLlmMutationResult,
    writeTextFile,
} from './execute';

export type { LogFn, RunLlmMutationResult } from './execute';

/** The default logger writes a line to stdout. */
const defaultLog: LogFn = lineWriter(text => process.stdout.write(text));

/** The real side-effecting dependencies. */
const realDeps: RunDeps = {
    readTargetConfig,
    runDynamicPrePass,
    installDirectiveAlias: installLlmDirectiveAliasIntoStryker,
    injectMutators,
    chdir: dir => {
        process.chdir(dir);
    },
    createStryker: options => new Stryker(options as PartialStrykerOptions),
    writeFile: writeTextFile,
};

/**
 * Run (or dry-run) an LLM-augmented mutation test against `opts.projectDir`.
 *
 * @param opts The parsed CLI run options.
 * @param log Output sink (defaults to stdout); injectable for the bin/tests.
 */
export function runLlmMutation(
    opts: RunOptions,
    log: LogFn = defaultLog,
): Promise<RunLlmMutationResult> {
    return executeRun(opts, log, realDeps);
}
