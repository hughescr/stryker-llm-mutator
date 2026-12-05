/*
 * The dynamic-LLM PRE-PASS step shared by the `stryker-llm` CLI driver
 * (`execute.ts`) and the `withLlmMutators(...)` config wrapper
 * (`with-llm-mutators.ts`): effective-frozen resolution → credential fail-fast →
 * budgeted provider (a real one, or none when frozen) → source read of the files Stryker will mutate → `buildLlmMutator`. One
 * implementation, so the two entry paths cannot drift.
 *
 * It imports NO Stryker core (the CLI's `run.ts` is the only module that does), so
 * it is fully unit-testable under `bun test`; the two side-effecting dependencies
 * (provider construction, source reading) are injectable seams that default to the
 * real implementations.
 */

import { resolve } from 'node:path';

import type { LlmMutatorConfig } from '../config';
import { type CostSnapshot, CostAccumulator, type LLMProvider, ResponseCache } from '../llm/index';
import { createProvider } from '../llm/factory';
import { createBudgetedProvider, createUnreachableProvider } from '../pipeline/budgeted-provider';
import type { SourceFileInput } from '../pipeline/targeting';
import { assertLlmCredentials, buildLlmMutator, type BuildLlmMutatorResult } from './gate';
import { type MutateSelection, readMutateSources } from './read-sources';

/** The notice logged when a run is frozen (cache-only). */
export const FROZEN_MODE_LINE =
    'stryker-llm: frozen-set mode (cache-only): re-scoring only already-cached ' +
    'LLM proposals; cache misses yield no mutant — deterministic re-score.';

/**
 * The notice logged when the Stryker config's `mutate` is an explicit empty list.
 * Stryker then mutates no files, so the pre-pass has nothing to propose.
 */
export const EMPTY_MUTATE_LINE =
    'stryker-llm: the Stryker config\'s "mutate" is an empty list: no files are selected, ' +
    'so the LLM pre-pass proposes nothing.';

/**
 * Resolve the EFFECTIVE frozen flag. FROZEN-SET / CI-gating mode: `--frozen`
 * (CLI) overrides the config's `dynamicLLM.frozen`; when the override is absent the
 * config value stands (so a config `frozen: true` still takes effect). A frozen
 * run never calls the provider, so it needs no credentials and builds none — the
 * credential check and the provider construction are given this EFFECTIVE value
 * (the config alone would miss the CLI override).
 */
export function resolveFrozen(override: boolean | undefined, config: LlmMutatorConfig): boolean {
    return override ?? config.dynamicLLM.frozen;
}

/** The pre-pass cost line the CLI and the wrapper both log once the pre-pass is done. */
export function prePassCostLine(cost: CostSnapshot): string {
    return (
        `stryker-llm: LLM pre-pass cost $${cost.totalUsd.toFixed(2)} / ` +
        `${String(cost.calls)} calls`
    );
}

/** Everything {@link runDynamicPrePass} needs. */
export interface DynamicPrePassInput {
    /** The parsed config (dynamicLLM must be enabled by the caller's gate). */
    config: LlmMutatorConfig;
    /** The project root: `mutate` globs, the cache dir and absolute fileNames resolve against it. */
    projectDir: string;
    /**
     * The Stryker config values that decide which files the pre-pass reads (`mutate`,
     * `ignorePatterns`, the temp dir, the incremental and report files); an absent
     * value means Stryker's default, and no selection at all means all defaults. An
     * explicit empty `mutate` selects no files (see {@link EMPTY_MUTATE_LINE}).
     */
    selection?: MutateSelection;
    /** The CLI `--frozen` override, or `undefined` to let `config.dynamicLLM.frozen` stand. */
    frozen: boolean | undefined;
    /** Note sink (budget notes, targeting notes, the frozen notice). */
    log: (line: string) => void;
    /** The ambient environment for the credential check (defaults to `process.env`). */
    env?: Record<string, string | undefined>;
}

/** The injectable side-effecting dependencies of {@link runDynamicPrePass}. */
export interface DynamicPrePassSeams {
    /** Construct the (un-budgeted) provider the config selects; never called on a frozen run. */
    createProvider: (config: LlmMutatorConfig) => LLMProvider;
    /** Read the sources Stryker will mutate. */
    readSources: (projectDir: string, selection: MutateSelection) => Promise<SourceFileInput[]>;
}

const REAL_SEAMS: DynamicPrePassSeams = {
    createProvider,
    readSources: readMutateSources,
};

/**
 * Run the dynamic-LLM pre-pass and return the injected mutators, the map and the
 * cost snapshot. The credential check runs FIRST, so missing credentials surface as
 * a `MissingCredentialsError` before any provider is constructed; a frozen run
 * (effective value, see {@link resolveFrozen}) skips it, constructs NO provider
 * (the provider factory is not called) and runs the budgeted provider CACHE-ONLY —
 * a cache miss yields no mutant (no network), a deterministic, free re-score of
 * the already-cached proposals.
 */
export async function runDynamicPrePass(
    input: DynamicPrePassInput,
    seams: DynamicPrePassSeams = REAL_SEAMS,
): Promise<BuildLlmMutatorResult> {
    const { config, projectDir, selection = {}, log, env = process.env } = input;
    const frozen = resolveFrozen(input.frozen, config);
    assertLlmCredentials(config, env, frozen);

    // Construct the provider, wrap it with cache + cost + budget enforcement, read
    // the mutate-glob sources, and run the async pre-pass → precomputed map → the 17
    // injected LLM mutators (the seam invariant: all LLM work is the pre-pass; the
    // injected mutators are synchronous). A frozen run never calls a model, so it
    // builds NO real provider (no client, no constructor validation, no
    // `NotImplementedError` for a provider that is not implemented yet): the
    // cache-only wrapper gets an inert inner provider it can never reach. The cache
    // keys come from the config's model (`proposeCacheIdentity`), not from a provider
    // instance, so a frozen run still hits the entries a normal run wrote.
    const cost = new CostAccumulator();
    const cache = new ResponseCache(resolve(projectDir, config.cacheDir));
    const inner = frozen ? createUnreachableProvider() : seams.createProvider(config);
    const provider = createBudgetedProvider(inner, {
        cache,
        cost,
        maxCostUsd: config.dynamicLLM.budget.maxCostUsd,
        maxLlmCallsPerRun: config.dynamicLLM.budget.maxLlmCallsPerRun,
        defaultModel: config.model,
        log,
        cacheOnly: frozen,
    });
    if (frozen) {
        log(FROZEN_MODE_LINE);
    }
    if (selection.mutate?.length === 0) {
        log(EMPTY_MUTATE_LINE);
    }
    const files = await seams.readSources(projectDir, selection);
    // `cache` + `frozen` drive MONOTONE targeting: every already-cached function is
    // always (freely) re-proposed; the caps bound only the new, paid ones.
    return buildLlmMutator(config, {
        provider,
        costAccumulator: cost,
        files,
        cwd: resolve(projectDir),
        log,
        cache,
        frozen,
    });
}
