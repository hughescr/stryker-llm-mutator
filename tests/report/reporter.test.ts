/*
 * Offline unit tests for the M4 reporter.
 *
 * Hands synthetic `MutantResult[]` (mixed statuses + mutatorNames: built-ins,
 * heuristics, llm) + a synthetic CostSnapshot + an enrichment side-map and
 * asserts the rendered SURVIVORS section, the not-comparable note, the cost line,
 * the 1-based location verbatim (no re-subtract), the precise `llm/<tag>` from
 * enrichment, and the filtered our-mutants-only artifact. No Stryker, no network.
 */

import { describe, expect, it } from 'bun:test';
import type { MutantResult } from '@stryker-mutator/api/core';

import { formatReport, isOurMutant, type MutantEnrichment } from '../../src/report/reporter';
import type { CostSnapshot } from '../../src/llm/index';
import { heuristicMutators, LLM_MUTATOR_NAMES } from '../../src/mutators/index';

/** Build a synthetic MutantResult with sensible defaults. */
function mutant(over: Partial<MutantResult> & Pick<MutantResult, 'id'>): MutantResult {
    return {
        fileName: '/abs/a.ts',
        mutatorName: 'llm',
        status: 'Survived',
        location: { start: { line: 10, column: 4 }, end: { line: 10, column: 9 } },
        replacement: 'a - 1',
        ...over,
    } as MutantResult;
}

const COST: CostSnapshot = { totalUsd: 3.456, calls: 42 };

describe('isOurMutant', () => {
    it('recognizes llm, llm/<tag>, heuristic/<op>, and bare heuristic names', () => {
        expect(isOurMutant('llm')).toBe(true);
        expect(isOurMutant('llm/off-by-one')).toBe(true);
        expect(isOurMutant('heuristic/NumberLiteralValue')).toBe(true);
        expect(isOurMutant('NumberLiteralValue')).toBe(true);
        expect(isOurMutant('CallArgumentTweak')).toBe(true);
    });

    it('rejects built-in mutator names', () => {
        expect(isOurMutant('ArithmeticOperator')).toBe(false);
        expect(isOurMutant('BooleanLiteral')).toBe(false);
    });

    it('recognizes every registered LLM mutator name (llm + 16 categories), not the bare prefix', () => {
        for (const name of LLM_MUTATOR_NAMES) {
            expect(isOurMutant(name)).toBe(true);
        }
        expect(isOurMutant('Llm')).toBe(false);
        expect(isOurMutant('LlmNope')).toBe(false);
    });

    it('tags EVERY registered heuristic mutator name (no catalog drift)', () => {
        // The anti-drift guard: HEURISTIC_NAMES is derived from the heuristicMutators
        // barrel, so isOurMutant must tag exactly the names the tool actually injects.
        // A future operator added to the catalog is covered automatically.
        for (const m of heuristicMutators) {
            expect(isOurMutant(m.name)).toBe(true);
        }
        expect(heuristicMutators).toHaveLength(7);
    });
});

describe('formatReport — survivors', () => {
    it('lists only OUR survived mutants, sorted by file/line/col', () => {
        const results = [
            mutant({ id: '1', mutatorName: 'llm', fileName: '/abs/b.ts', location: loc(5, 2) }),
            mutant({
                id: '2',
                mutatorName: 'NumberLiteralValue',
                fileName: '/abs/a.ts',
                location: loc(20, 0),
            }),
            mutant({
                id: '3',
                mutatorName: 'ArithmeticOperator',
                fileName: '/abs/a.ts',
                location: loc(1, 0),
            }), // built-in → excluded
            mutant({ id: '4', mutatorName: 'llm', fileName: '/abs/a.ts', status: 'Killed' }), // killed → not a survivor
        ];
        const out = formatReport(results, COST);
        const lines = out.survivorsText.split('\n');
        expect(lines[0]).toContain('SURVIVORS');
        // /abs/a.ts:20 before /abs/b.ts:5 (file then line).
        expect(lines[1]).toContain('/abs/a.ts:20:0');
        expect(lines[1]).toContain('NumberLiteralValue');
        expect(lines[2]).toContain('/abs/b.ts:5:2');
    });

    it('sorts same-file survivors by line then column', () => {
        const results = [
            mutant({ id: '1', fileName: '/abs/a.ts', location: loc(10, 8) }),
            mutant({ id: '2', fileName: '/abs/a.ts', location: loc(10, 2) }), // same line, lower col
            mutant({ id: '3', fileName: '/abs/a.ts', location: loc(3, 0) }), // earlier line
        ];
        const out = formatReport(results, COST);
        const lines = out.survivorsText.split('\n');
        expect(lines[1]).toContain(':3:0');
        expect(lines[2]).toContain(':10:2');
        expect(lines[3]).toContain(':10:8');
    });

    it('renders the "none" line when no injected mutant survived', () => {
        const out = formatReport([mutant({ id: '1', status: 'Killed' })], COST);
        expect(out.survivorsText).toContain('none');
    });

    it('uses the 1-based Stryker location VERBATIM (does not re-subtract)', () => {
        const out = formatReport([mutant({ id: '1', location: loc(7, 3) })], COST);
        expect(out.survivorsText).toContain(':7:3');
    });

    it('shows original -> replacement and the rationale from enrichment', () => {
        const enrichment = new Map<string, MutantEnrichment>([
            ['1', { original: 'x + 1', tag: 'off-by-one', rationale: 'classic boundary bug' }],
        ]);
        const out = formatReport([mutant({ id: '1', replacement: 'x - 1' })], COST, {
            enrichment,
        });
        expect(out.survivorsText).toContain('x + 1 -> x - 1');
        expect(out.survivorsText).toContain('llm/off-by-one');
        expect(out.survivorsText).toContain('(classic boundary bug)');
    });

    it('renders a category-named survivor as Llm<Category>/<tag>', () => {
        const enrichment = new Map<string, MutantEnrichment>([
            ['1', { original: 'a > 0', tag: 'off-by-one' }],
        ]);
        const out = formatReport(
            [mutant({ id: '1', mutatorName: 'LlmComparison', replacement: 'a >= 0' })],
            COST,
            { enrichment },
        );
        expect(out.survivorsText).toContain('LlmComparison/off-by-one');
        expect(out.filtered.mutants[0]!.mutatorName).toBe('LlmComparison/off-by-one');
        // Without enrichment the bare category stands.
        const bare = formatReport([mutant({ id: '1', mutatorName: 'LlmComparison' })], COST);
        expect(bare.survivorsText).toContain('  LlmComparison  ');
    });

    it('shows just the replacement when there is no enrichment original', () => {
        const out = formatReport([mutant({ id: '1', replacement: 'a - 1' })], COST);
        const line = out.survivorsText.split('\n')[1]!;
        expect(line).toContain('  a - 1');
        expect(line).not.toContain(' -> ');
    });

    it('handles a survived mutant with no replacement text', () => {
        const out = formatReport([mutant({ id: '1', replacement: undefined })], COST);
        expect(out.survivorsText).toContain('SURVIVORS');
    });
});

describe('formatReport — summary + cost', () => {
    it('counts killed/survived/no-coverage/timeout among OUR mutants and prints the note + cost', () => {
        const results = [
            mutant({ id: '1', status: 'Survived' }),
            mutant({ id: '2', status: 'Killed' }),
            mutant({ id: '3', status: 'NoCoverage' }),
            mutant({ id: '4', status: 'Timeout' }),
            mutant({ id: '5', status: 'Survived', mutatorName: 'ArithmeticOperator' }), // built-in → not counted
        ];
        const out = formatReport(results, COST);
        expect(out.summaryText).toContain('Injected mutants: 4');
        expect(out.summaryText).toContain('killed 1');
        expect(out.summaryText).toContain('survived 1');
        expect(out.summaryText).toContain('no-coverage 1');
        expect(out.summaryText).toContain('timeout 1');
        expect(out.summaryText).toContain('NOT comparable');
        expect(out.summaryText).toContain('Total LLM cost: $3.46 across 42 calls');
    });

    it('formats a zero-cost heuristics-only run', () => {
        const out = formatReport([mutant({ id: '1', mutatorName: 'NumberLiteralValue' })], {
            totalUsd: 0,
            calls: 0,
        });
        expect(out.summaryText).toContain('Total LLM cost: $0.00 across 0 calls');
    });

    it('adds a per-category line (count desc, survived only when > 0) right after the injected line', () => {
        const results = [
            mutant({ id: '1', mutatorName: 'LlmComparison', status: 'Survived' }),
            mutant({ id: '2', mutatorName: 'LlmComparison', status: 'Killed' }),
            mutant({ id: '3', mutatorName: 'LlmLogical', status: 'Killed' }),
            mutant({ id: '4', mutatorName: 'NumberLiteralValue', status: 'Killed' }),
            mutant({ id: '5', mutatorName: 'llm', status: 'Killed' }),
            mutant({ id: '6', mutatorName: 'LlmNumber', status: 'Killed' }),
            mutant({ id: '7', mutatorName: 'LlmNumber', status: 'Killed' }),
        ];
        const lines = formatReport(results, COST).summaryText.split('\n');
        expect(lines[0]).toContain('Injected mutants: 7');
        expect(lines[1]).toBe(
            'LLM mutants by category: LlmComparison 2 (survived 1), LlmNumber 2, LlmLogical 1, llm 1',
        );
    });

    it('omits the per-category line when no LLM mutant exists', () => {
        const out = formatReport([mutant({ id: '1', mutatorName: 'NumberLiteralValue' })], COST);
        expect(out.summaryText).not.toContain('by category');
    });
});

describe('formatReport — filtered artifact', () => {
    it('contains ONLY our mutants, across all statuses, with enriched names + fields', () => {
        const enrichment = new Map<string, MutantEnrichment>([
            ['1', { original: 'x + 1', tag: 'flip', rationale: 'r' }],
        ]);
        const results = [
            mutant({ id: '1', mutatorName: 'llm', status: 'Survived', replacement: 'x - 1' }),
            mutant({ id: '2', mutatorName: 'NumberLiteralValue', status: 'Killed' }),
            mutant({ id: '3', mutatorName: 'ArithmeticOperator', status: 'Survived' }), // built-in → excluded
        ];
        const out = formatReport(results, COST, { enrichment });
        expect(out.filtered.mutants).toHaveLength(2);

        const m1 = out.filtered.mutants.find(m => m.id === '1')!;
        expect(m1.mutatorName).toBe('llm/flip');
        expect(m1.original).toBe('x + 1');
        expect(m1.rationale).toBe('r');
        expect(m1.line).toBe(10);
        expect(m1.column).toBe(4);
        expect(m1.status).toBe('Survived');

        const m2 = out.filtered.mutants.find(m => m.id === '2')!;
        expect(m2.mutatorName).toBe('NumberLiteralValue');
        expect(m2.original).toBeUndefined();
        expect(m2.rationale).toBeUndefined();
    });

    it('omits replacement in the artifact when Stryker carried none', () => {
        const out = formatReport([mutant({ id: '1', replacement: undefined })], COST);
        expect(out.filtered.mutants[0]!.replacement).toBeUndefined();
    });
});

describe('formatReport — exact survivor lines', () => {
    it('renders file:line:col, two spaces, name, two spaces, then the replacement', () => {
        const out = formatReport(
            [mutant({ id: '1', mutatorName: 'NumberLiteralValue', replacement: '0' })],
            COST,
        );
        expect(out.survivorsText).toBe(
            'SURVIVORS (test holes — our mutants the suite did not kill):\n' +
                '/abs/a.ts:10:4  NumberLiteralValue  0',
        );
    });

    it('renders a survivor with no replacement text as an empty tail', () => {
        const out = formatReport([mutant({ id: '1', replacement: undefined })], COST);
        expect(out.survivorsText.split('\n')[1]).toBe('/abs/a.ts:10:4  llm  ');
    });

    it('renders original -> replacement and the parenthesised rationale', () => {
        const enrichment = new Map<string, MutantEnrichment>([
            ['1', { original: 'x + 1', tag: 'flip', rationale: 'why' }],
        ]);
        const out = formatReport([mutant({ id: '1', replacement: 'x - 1' })], COST, {
            enrichment,
        });
        expect(out.survivorsText.split('\n')[1]).toBe(
            '/abs/a.ts:10:4  llm/flip  x + 1 -> x - 1  (why)',
        );
    });

    it('ignores EMPTY enrichment strings (tag, original, rationale)', () => {
        const enrichment = new Map<string, MutantEnrichment>([
            ['1', { original: '', tag: '', rationale: '' }],
        ]);
        const out = formatReport([mutant({ id: '1', replacement: 'a - 1' })], COST, {
            enrichment,
        });
        expect(out.survivorsText.split('\n')[1]).toBe('/abs/a.ts:10:4  llm  a - 1');
        // The filtered artifact still carries the (empty) fields verbatim, but the
        // mutator name has no dangling "/".
        expect(out.filtered.mutants[0]?.mutatorName).toBe('llm');
    });

    it('shows only the survivors among our mutants (killed, timed-out and no-coverage are omitted)', () => {
        const results = [
            mutant({ id: '1', status: 'Killed', location: loc(1, 0) }),
            mutant({ id: '2', status: 'Survived', location: loc(2, 0) }),
            mutant({ id: '3', status: 'NoCoverage', location: loc(3, 0) }),
            mutant({ id: '4', status: 'Timeout', location: loc(4, 0) }),
            mutant({ id: '5', status: 'Ignored', location: loc(5, 0) }),
        ];
        const lines = formatReport(results, COST).survivorsText.split('\n');
        expect(lines).toEqual([
            'SURVIVORS (test holes — our mutants the suite did not kill):',
            '/abs/a.ts:2:0  llm  a - 1',
        ]);
    });

    it('does not reorder or mutate the caller results array', () => {
        const results = [
            mutant({ id: '1', location: loc(9, 0) }),
            mutant({ id: '2', location: loc(1, 0) }),
        ];
        formatReport(results, COST);
        expect(results.map(r => r.id)).toEqual(['1', '2']);
    });

    it.each([
        [
            'file name decides first',
            { fileName: '/abs/a.ts', line: 99, column: 99 },
            { fileName: '/abs/b.ts', line: 1, column: 0 },
        ],
        [
            'then the line',
            { fileName: '/abs/a.ts', line: 3, column: 99 },
            { fileName: '/abs/a.ts', line: 4, column: 0 },
        ],
        [
            'then the column',
            { fileName: '/abs/a.ts', line: 4, column: 1 },
            { fileName: '/abs/a.ts', line: 4, column: 2 },
        ],
    ])('sort order: %s', (_name, first, second) => {
        const at = (id: string, k: typeof first) =>
            mutant({ id, fileName: k.fileName, location: loc(k.line, k.column) });
        const survivors = (list: MutantResult[]) =>
            formatReport(list, COST)
                .survivorsText.split('\n')
                .slice(1)
                .map(l => l.split('  ')[0]);
        const expected = [
            `${first.fileName}:${String(first.line)}:${String(first.column)}`,
            `${second.fileName}:${String(second.line)}:${String(second.column)}`,
        ];
        expect(survivors([at('1', first), at('2', second)])).toEqual(expected);
        expect(survivors([at('2', second), at('1', first)])).toEqual(expected);
    });
});

describe('formatReport — exact summary', () => {
    it('is the four-line summary without a category line for non-LLM mutants', () => {
        const out = formatReport(
            [
                mutant({ id: '1', mutatorName: 'NumberLiteralValue', status: 'Survived' }),
                mutant({ id: '2', mutatorName: 'NumberLiteralValue', status: 'Killed' }),
            ],
            COST,
        );
        expect(out.summaryText).toBe(
            'Injected mutants: 2 (killed 1, survived 1, no-coverage 0, timeout 0)\n' +
                'NOTE: the standard Stryker score is BLENDED — it includes these injected ' +
                'mutants and is NOT comparable to a vanilla Stryker mutation score.\n' +
                'Total LLM cost: $3.46 across 42 calls',
        );
    });

    it('puts the category line between the counts and the NOTE', () => {
        const out = formatReport(
            [
                mutant({ id: '1', mutatorName: 'LlmNumber', status: 'Killed' }),
                mutant({ id: '2', mutatorName: 'LlmArithmetic', status: 'Killed' }),
                mutant({ id: '3', mutatorName: 'LlmArithmetic', status: 'Killed' }),
                mutant({ id: '4', mutatorName: 'LlmComparison', status: 'Killed' }),
            ],
            COST,
        );
        // Insertion order is Number, Arithmetic, Comparison: neither it nor its
        // reversal is the expected count-desc / name-asc order.
        expect(out.summaryText.split('\n')[1]).toBe(
            'LLM mutants by category: LlmArithmetic 2, LlmComparison 1, LlmNumber 1',
        );
        expect(out.summaryText.split('\n')).toHaveLength(4);
    });
});

describe('formatReport — exact filtered artifact', () => {
    it('carries exactly the fields Stryker and the enrichment supply', () => {
        const enrichment = new Map<string, MutantEnrichment>([
            ['1', { original: 'x + 1', tag: 'flip', rationale: 'r' }],
        ]);
        const out = formatReport(
            [
                mutant({ id: '1', replacement: 'x - 1' }),
                mutant({ id: '2', mutatorName: 'NumberLiteralValue', status: 'Killed' }),
                mutant({ id: '3', replacement: undefined, status: 'NoCoverage' }),
            ],
            COST,
            { enrichment },
        );
        expect(out.filtered).toStrictEqual({
            mutants: [
                {
                    id: '1',
                    fileName: '/abs/a.ts',
                    line: 10,
                    column: 4,
                    mutatorName: 'llm/flip',
                    status: 'Survived',
                    replacement: 'x - 1',
                    original: 'x + 1',
                    rationale: 'r',
                },
                {
                    id: '2',
                    fileName: '/abs/a.ts',
                    line: 10,
                    column: 4,
                    mutatorName: 'NumberLiteralValue',
                    status: 'Killed',
                    replacement: 'a - 1',
                },
                {
                    id: '3',
                    fileName: '/abs/a.ts',
                    line: 10,
                    column: 4,
                    mutatorName: 'llm',
                    status: 'NoCoverage',
                },
            ],
        });
    });
});

/** A 1-based Stryker location helper. */
function loc(line: number, column: number): MutantResult['location'] {
    return { start: { line, column }, end: { line, column: column + 3 } };
}
