/*
 * Offline unit tests for the driver's pure message builders. Exact wording, since
 * the CLI output and the wrapper's notes are user-facing.
 */

import { describe, expect, it } from 'bun:test';

import {
    completedLine,
    describePlan,
    DRY_RUN_LINE,
    heuristicInjectionLine,
    llmInjectionLine,
    unimplementedNotices,
} from '../../src/driver/messages';
import type { RunPlan } from '../../src/driver/plan';
import type { NodeMutator } from '../../src/mutators/index';

/** A hand-built plan; override per test. */
function plan(over: Partial<RunPlan> = {}): RunPlan {
    return {
        projectDir: '/proj',
        live: false,
        gate: { runHeuristics: true, runDynamicLLM: false, bothOff: false },
        selection: { mutators: [], unimplemented: [] },
        injectedMutators: [{ name: 'AwaitDrop' }, { name: 'NumberLiteralValue' }] as NodeMutator[],
        mode: 'augment',
        strykerOptions: {},
        prePassMutate: undefined,
        ...over,
    };
}

describe('constants and one-line builders', () => {
    it('DRY_RUN_LINE', () => {
        expect(DRY_RUN_LINE).toBe(
            'dry-run: plan validated; Stryker NOT invoked (pass --live to run).',
        );
    });

    it('completedLine', () => {
        expect(completedLine(0)).toBe('stryker-llm: completed with 0 mutant result(s).');
        expect(completedLine(12)).toBe('stryker-llm: completed with 12 mutant result(s).');
    });

    it('heuristicInjectionLine', () => {
        expect(heuristicInjectionLine(['A', 'B'])).toBe(
            'stryker-llm: injected 2 heuristic mutator(s): A, B',
        );
        expect(heuristicInjectionLine([])).toBe('stryker-llm: injected 0 heuristic mutator(s): ');
    });

    it('llmInjectionLine names the wildcard first and lists the categories', () => {
        expect(llmInjectionLine(['llm', 'LlmA', 'LlmB'])).toBe(
            'stryker-llm: injected 3 LLM mutator name(s): llm (wildcard), LlmA, LlmB',
        );
        expect(llmInjectionLine(['llm'])).toBe(
            'stryker-llm: injected 1 LLM mutator name(s): llm (wildcard), ',
        );
        expect(llmInjectionLine([])).toBe(
            'stryker-llm: injected 0 LLM mutator name(s):  (wildcard), ',
        );
    });
});

describe('unimplementedNotices', () => {
    it('is empty when nothing is unimplemented', () => {
        expect(unimplementedNotices([])).toStrictEqual([]);
    });

    it('is one line listing every unimplemented operator', () => {
        expect(unimplementedNotices(['A'])).toStrictEqual([
            'requested operators not yet implemented (ignored): A',
        ]);
        expect(unimplementedNotices(['A', 'B'])).toStrictEqual([
            'requested operators not yet implemented (ignored): A, B',
        ]);
    });
});

describe('describePlan', () => {
    it('describes a dry run with injected heuristics and nothing else', () => {
        expect(describePlan(plan())).toStrictEqual([
            'stryker-llm: project=/proj mode=augment DRY-RUN',
            'injecting 2 heuristic mutator(s): AwaitDrop, NumberLiteralValue',
        ]);
    });

    it('labels a live run and shows the mode', () => {
        expect(describePlan(plan({ live: true, mode: 'replace' }))[0]).toBe(
            'stryker-llm: project=/proj mode=replace LIVE',
        );
    });

    it('says so when no heuristic mutators are selected', () => {
        expect(describePlan(plan({ injectedMutators: [] }))).toStrictEqual([
            'stryker-llm: project=/proj mode=augment DRY-RUN',
            'no custom heuristic mutators selected',
        ]);
    });

    it('surfaces the both-off warning right after the header', () => {
        const lines = describePlan(
            plan({
                injectedMutators: [],
                gate: {
                    runHeuristics: false,
                    runDynamicLLM: false,
                    bothOff: true,
                    warning: 'both off',
                },
            }),
        );
        expect(lines).toStrictEqual([
            'stryker-llm: project=/proj mode=augment DRY-RUN',
            'WARNING: both off',
            'no custom heuristic mutators selected',
        ]);
    });

    it('notes unimplemented operators before the injection line', () => {
        const lines = describePlan(
            plan({ selection: { mutators: [], unimplemented: ['Future', 'Other'] as never } }),
        );
        expect(lines).toStrictEqual([
            'stryker-llm: project=/proj mode=augment DRY-RUN',
            'note: requested operators not yet implemented (ignored): Future, Other',
            'injecting 2 heuristic mutator(s): AwaitDrop, NumberLiteralValue',
        ]);
    });

    it('reports an expanded excludedMutations list last, with its size', () => {
        const lines = describePlan(
            plan({ strykerOptions: { excludedMutations: ['llm', 'LlmA', 'LlmB'] } }),
        );
        expect(lines).toStrictEqual([
            'stryker-llm: project=/proj mode=augment DRY-RUN',
            'injecting 2 heuristic mutator(s): AwaitDrop, NumberLiteralValue',
            'excludedMutations: llm → expanded to 3 name(s)',
        ]);
    });

    it('reports an empty excludedMutations list too (present, zero names)', () => {
        const lines = describePlan(plan({ strykerOptions: { excludedMutations: [] } }));
        expect(lines.at(-1)).toBe('excludedMutations: llm → expanded to 0 name(s)');
    });

    it('prints every part in order for a fully-loaded plan', () => {
        const lines = describePlan(
            plan({
                live: true,
                gate: { runHeuristics: true, runDynamicLLM: true, bothOff: false, warning: 'w' },
                selection: { mutators: [], unimplemented: ['X'] as never },
                strykerOptions: { excludedMutations: ['llm'] },
            }),
        );
        expect(lines).toStrictEqual([
            'stryker-llm: project=/proj mode=augment LIVE',
            'WARNING: w',
            'note: requested operators not yet implemented (ignored): X',
            'injecting 2 heuristic mutator(s): AwaitDrop, NumberLiteralValue',
            'excludedMutations: llm → expanded to 1 name(s)',
        ]);
    });
});
