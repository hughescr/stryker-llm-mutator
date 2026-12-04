/*
 * The driver's human-facing LINES — pure string builders shared by the
 * `stryker-llm` CLI driver (`execute.ts`) and the `withLlmMutators(...)` config
 * wrapper (`with-llm-mutators.ts`). No I/O, no Stryker, no logger: each function
 * returns the text the caller logs, so the exact wording is unit-testable.
 */

import type { RunPlan } from './plan';

/** The line logged on a dry run, instead of invoking Stryker. */
export const DRY_RUN_LINE = 'dry-run: plan validated; Stryker NOT invoked (pass --live to run).';

/**
 * The note for requested-but-unimplemented heuristic operators: an empty array
 * when there are none, otherwise a single line. An array (not an optional string)
 * so callers can `for…of` over it with no branch of their own.
 */
export function unimplementedNotices(unimplemented: readonly string[]): string[] {
    return unimplemented.length > 0
        ? [`requested operators not yet implemented (ignored): ${unimplemented.join(', ')}`]
        : [];
}

/** The wrapper's line after injecting the heuristic mutators. */
export function heuristicInjectionLine(names: readonly string[]): string {
    return `stryker-llm: injected ${String(names.length)} heuristic mutator(s): ${names.join(', ')}`;
}

/** The wrapper's line after injecting the LLM mutators (`llm` wildcard first, then the categories). */
export function llmInjectionLine(names: readonly string[]): string {
    const [wildcard = '', ...categories] = names;
    return (
        `stryker-llm: injected ${String(names.length)} LLM mutator name(s): ` +
        `${wildcard} (wildcard), ${categories.join(', ')}`
    );
}

/** The line the CLI logs once Stryker has finished. */
export function completedLine(resultCount: number): string {
    return `stryker-llm: completed with ${String(resultCount)} mutant result(s).`;
}

/** The human-readable plan summary (shared by dry-run and live), one entry per output line. */
export function describePlan(plan: RunPlan): string[] {
    const names = plan.injectedMutators.map(m => m.name);
    const excluded = plan.strykerOptions.excludedMutations;
    return [
        `stryker-llm: project=${plan.projectDir} mode=${plan.mode} ${plan.live ? 'LIVE' : 'DRY-RUN'}`,
        ...(plan.gate.warning === undefined ? [] : [`WARNING: ${plan.gate.warning}`]),
        ...unimplementedNotices(plan.selection.unimplemented).map(note => `note: ${note}`),
        names.length > 0
            ? `injecting ${String(names.length)} heuristic mutator(s): ${names.join(', ')}`
            : 'no custom heuristic mutators selected',
        ...(excluded === undefined
            ? []
            : [`excludedMutations: llm → expanded to ${String(excluded.length)} name(s)`]),
    ];
}
