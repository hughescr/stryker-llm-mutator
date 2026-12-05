/*
 * The driver's ORCHESTRATION, free of Stryker (functional-architecture §2 / §3.1 /
 * §6). `executeRun(opts, log, deps)` is the whole single-process run:
 *   (1) read + parse the target config (`readTargetConfig`);
 *   (2) build the PURE run plan (`buildRunPlan`) — gate switches, select
 *       heuristics, map flags → Stryker options, decide injection mode;
 *   (3) dynamicLLM gating: the shared pre-pass (`runDynamicPrePass`: effective
 *       frozen → credential fail-fast → budgeted provider → targeting → batched
 *       propose → filters → the precomputed map → the 17 injected synchronous LLM
 *       mutators);
 *   (4) install the legacy-`llm` directive alias (dynamic-LLM only), then
 *       inject the mutators into the registry in the plan's mode;
 *   (5) chdir to the project dir so Stryker resolves config/target/reporters
 *       from the project root;
 *   (6) construct Stryker and run it;
 *   (7) render the M4 report (survivor view + cost) over the `MutantResult[]` and
 *       write the filtered artifact.
 *
 * Every side effect — Stryker itself, the registry injection, chdir, the alias
 * install, reading the config, the report write — is an injected {@link RunDeps}
 * member, so this module imports NO `@stryker-mutator/core` (which throws under
 * Bun) and ALL the branching, defaulting and message building here runs under
 * `bun test`. `src/driver/run.ts` is the thin, Node-only wiring that supplies the
 * real dependencies.
 *
 * SAME-INSTANCE GUARANTEE (kept by `run.ts`): the injected `injectMutators`
 * deep-imports `allMutators` from THIS package's instrumenter, and the injected
 * `createStryker` constructs Stryker from THIS package's `@stryker-mutator/core`,
 * so Stryker's in-process executor reads the very array we mutated. Injection and
 * the Stryker run MUST be in the same process — they are.
 */

import { dirname, resolve } from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';

import type { MutantResult } from '@stryker-mutator/api/core';

import type { CostSnapshot } from '../llm/index';
import type { NodeMutator } from '../mutators/index';
import type { LlmMutatorMap } from '../pipeline/llm-map';
import { renderReport } from '../report/render';
import type { ReportOutput } from '../report/reporter';
import type { InjectionMode, RunOptions } from './cli-args';
import type { ReadTargetConfigResult } from './config-reader';
import { type DynamicPrePassInput, prePassCostLine } from './dynamic-prepass';
import type { BuildLlmMutatorResult } from './gate';
import { completedLine, describePlan, DRY_RUN_LINE } from './messages';
import { buildRunPlan, type PartialStrykerOptions, type RunPlan } from './plan';

/** A line emitter for the driver's human-facing output. Injectable for the bin. */
export type LogFn = (line: string) => void;

/** The outcome of a run. */
export interface RunLlmMutationResult {
    /** The plan that was built (always present, even on a dry run). */
    plan: RunPlan;
    /**
     * Stryker's `MutantResult[]` when `--live` actually ran, or `undefined` on a
     * `--dry-run` (which never constructs Stryker).
     */
    results?: MutantResult[];
}

/** The slice of a constructed Stryker the driver uses. */
interface StrykerRun {
    runMutationTest(): Promise<MutantResult[]>;
}

/** The side-effecting dependencies of {@link executeRun}. */
export interface RunDeps {
    /** Read + parse the target's stryker config (`readTargetConfig`). */
    readTargetConfig: (projectDir: string, configFile?: string) => Promise<ReadTargetConfigResult>;
    /** The shared dynamic-LLM pre-pass (`runDynamicPrePass`). */
    runDynamicPrePass: (input: DynamicPrePassInput) => Promise<BuildLlmMutatorResult>;
    /** Install the legacy-`llm` directive alias (`installLlmDirectiveAliasIntoStryker`). */
    installDirectiveAlias: (log: LogFn) => Promise<boolean>;
    /** Inject mutators into Stryker's `allMutators` registry (`injectMutators`). */
    injectMutators: (mutators: readonly NodeMutator[], options: { mode: InjectionMode }) => unknown;
    /** `process.chdir`. */
    chdir: (dir: string) => void;
    /** Construct stock Stryker with the assembled options (`new Stryker(options)`). */
    createStryker: (options: PartialStrykerOptions) => StrykerRun;
    /** Write a text file, creating its directory first (`writeTextFile`). */
    writeFile: (path: string, text: string) => Promise<void>;
}

/**
 * A {@link LogFn} that writes each line plus a newline through `write`
 * (`process.stdout.write` for the driver's output, `process.stderr.write` for the
 * bin's errors).
 */
export function lineWriter(write: (text: string) => unknown): LogFn {
    return line => {
        write(`${line}\n`);
    };
}

/** Write `text` to `path` (strings are written as UTF-8), creating the parent directory first. */
export async function writeTextFile(path: string, text: string): Promise<void> {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text);
}

/** The path of the filtered our-mutants-only artifact for a project. */
export function filteredReportPath(projectDir: string): string {
    return resolve(projectDir, 'reports', 'mutation-llm.json');
}

/** The serialized filtered artifact (2-space JSON plus a trailing newline). */
export function filteredReportText(report: ReportOutput): string {
    return `${JSON.stringify(report.filtered, null, 2)}\n`;
}

/**
 * Run (or dry-run) an LLM-augmented mutation test against `opts.projectDir`. The
 * decision logic is the PURE {@link buildRunPlan}; this function performs the side
 * effects the plan describes, through `deps`.
 *
 * @param opts The parsed CLI run options.
 * @param log Output sink.
 * @param deps The side-effecting dependencies.
 */
export async function executeRun(
    opts: RunOptions,
    log: LogFn,
    deps: RunDeps,
): Promise<RunLlmMutationResult> {
    // (1) Read the target config (fills all defaults; absent block → heuristics-on).
    //     `excludedMutations` is surfaced so the plan can expand a bare `llm`.
    //     The file-selection settings come back as a reader the plan calls only when the
    //     pre-pass will run, so a run without it never evaluates them on the user's config.
    const { config, configFilePath, excludedMutations, readSelection } =
        await deps.readTargetConfig(opts.projectDir, opts.configFile);

    // (2) Build the pure plan.
    const plan = buildRunPlan(opts, config, configFilePath, excludedMutations, readSelection);
    for (const line of describePlan(plan)) {
        log(line);
    }

    // (3) DynamicLLM gating: credential fail-fast, then the M3 pre-pass (both inside
    //     `runDynamicPrePass`, credentials first).
    let costSnapshot: CostSnapshot = { totalUsd: 0, calls: 0 };
    let llmMap: LlmMutatorMap | undefined;
    if (plan.gate.runDynamicLLM) {
        const built = await deps.runDynamicPrePass({
            config,
            projectDir: plan.projectDir,
            selection: plan.prePassSelection,
            frozen: opts.frozen,
            log,
        });
        plan.injectedMutators.push(...built.mutators);
        costSnapshot = built.costSnapshot;
        llmMap = built.map;
        log(prePassCostLine(costSnapshot));
    }

    // DRY-RUN: never construct Stryker (no child procs, sandbox-safe).
    if (!plan.live) {
        log(DRY_RUN_LINE);
        return { plan };
    }

    // (4) Inject our mutators into the shared `allMutators` registry. On a
    //     dynamic-LLM run, first install the bookkeeper alias so a plain
    //     `// Stryker disable … llm` covers every `Llm<Category>` (a loud
    //     warning, never a throw, if the seam is missing).
    if (plan.gate.runDynamicLLM) {
        await deps.installDirectiveAlias(log);
    }
    if (plan.injectedMutators.length > 0) {
        deps.injectMutators(plan.injectedMutators, { mode: plan.mode });
    }

    // (5) chdir so Stryker resolves config/target/reporters from the project root.
    deps.chdir(plan.projectDir);

    // (6) Construct stock Stryker with the assembled options and run.
    const stryker = deps.createStryker(plan.strykerOptions);
    const results = await stryker.runMutationTest();

    log(completedLine(results.length));

    // (7) M4 reporter: our survivor view + cost summary on top of Stryker's
    //     standard report (also called on the heuristics-only path — cost is 0).
    const report = renderReport(results, costSnapshot, llmMap);
    log(report.survivorsText);
    log(report.summaryText);
    await deps.writeFile(filteredReportPath(plan.projectDir), filteredReportText(report));

    return { plan, results };
}
