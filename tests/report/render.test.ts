/*
 * Offline unit tests for the shared report renderer (CLI driver + Reporter plugin).
 */

import { describe, expect, it } from 'bun:test';
import type { MutantResult } from '@stryker-mutator/api/core';
import type { Node } from '@babel/types';

import { locKeyFromBabelLoc, type LlmMutatorMap } from '../../src/pipeline/llm-map';
import { renderReport } from '../../src/report/render';

const COST = { totalUsd: 1.5, calls: 3 };

/** A survived `LlmComparison` result at 1-based line 2, column 12..22 of `/abs/a.ts`. */
const RESULT = {
    id: 'm1',
    fileName: '/abs/a.ts',
    mutatorName: 'LlmComparison',
    status: 'Survived',
    location: { start: { line: 2, column: 12 }, end: { line: 2, column: 22 } },
    replacement: 'hour > 12',
} as MutantResult;

/** The matching map entry (babel columns are 0-based, one less than the result's). */
const MAP: LlmMutatorMap = new Map([
    [
        '/abs/a.ts',
        new Map([
            [
                locKeyFromBabelLoc({
                    start: { line: 2, column: 11 },
                    end: { line: 2, column: 21 },
                }),
                [
                    {
                        node: {} as Node,
                        mutatorName: 'llm/boundary',
                        category: 'LlmComparison' as const,
                        replacement: 'hour > 12',
                        original: 'hour >= 12',
                        rationale: 'edge',
                    },
                ],
            ],
        ]),
    ],
]);

describe('renderReport', () => {
    it('enriches the survivor view from the map when one exists', () => {
        const report = renderReport([RESULT], COST, MAP);
        expect(report.survivorsText.split('\n')[1]).toBe(
            '/abs/a.ts:2:12  LlmComparison/boundary  hour >= 12 -> hour > 12  (edge)',
        );
        expect(report.filtered.mutants[0]?.original).toBe('hour >= 12');
    });

    it('renders without enrichment when there is no map (heuristics-only run)', () => {
        const report = renderReport([RESULT], COST, undefined);
        expect(report.survivorsText.split('\n')[1]).toBe(
            '/abs/a.ts:2:12  LlmComparison  hour > 12',
        );
        expect(report.filtered.mutants[0]).not.toHaveProperty('original');
    });

    it('carries the cost snapshot into the summary', () => {
        expect(renderReport([], COST, undefined).summaryText).toContain(
            'Total LLM cost: $1.50 across 3 calls',
        );
    });
});
