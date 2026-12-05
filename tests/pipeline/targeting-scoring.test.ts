/*
 * Exact-value tests for the Gate-1 risk formula inputs (branch / nesting /
 * off-by-one / richness / ignored-density), the `// Stryker disable` scope scan,
 * function naming, ordering and the coverage + log contracts in `targeting.ts`.
 *
 * Every row computes the expected risk by hand from the weights
 * (branch 1.0, nesting 0.5, off-by-one 1.5, ignored 2.0). `minRiskScore: 0`
 * lets cheap, low-risk functions through so each signal can be read in isolation.
 */

import { describe, expect, it, test } from 'bun:test';

import { llmMutatorConfigSchema, type LlmMutatorConfig } from '../../src/config';
import {
    buildProposeTargets,
    isLlmWorthy,
    RISK_WEIGHTS,
    type BuildProposeTargetsOptions,
    type SourceFileInput,
} from '../../src/pipeline/targeting';

function config(
    targeting: Record<string, unknown> = {},
    budget: Record<string, unknown> = {},
): LlmMutatorConfig {
    return llmMutatorConfigSchema.parse({
        dynamicLLM: { enabled: true, targeting: { minRiskScore: 0, ...targeting }, budget },
    });
}

function file(fileName: string, content: string): SourceFileInput {
    return { fileName, content };
}

/** The meta of the ONE target a single-function source yields (fails the test otherwise). */
function only(source: string, options: BuildProposeTargetsOptions = {}) {
    const { meta, targets } = buildProposeTargets([file('/abs/s.ts', source)], config(), options);
    expect(meta).toHaveLength(1);
    return { meta: meta[0]!, target: targets[0]! };
}

/** `function <name>(x) { if (x) x; … }` with `ifs` branch statements: risk = ifs + 1. */
function branchy(name: string, ifs: number): string {
    return `function ${name}(x) { ${'if (x) x; '.repeat(ifs)}}`;
}

const IF = 'if (x) x;';

describe('risk weights', () => {
    it('are the documented formula weights', () => {
        expect(RISK_WEIGHTS).toEqual({ branch: 1, nesting: 0.5, offByOne: 1.5, ignored: 2 });
    });
});

describe('branch and nesting node kinds', () => {
    test.each([
        ['if', 'if (x) x;', 2],
        ['for', 'for (;;) x;', 2],
        ['for-in', 'for (const k in x) x;', 2],
        ['for-of', 'for (const k of x) x;', 2],
        ['while', 'while (x) x;', 2],
        ['do-while', 'do x; while (x);', 2],
        ['switch (case is a branch, switch nests)', 'switch (x) { case x: x; }', 2],
        ['nested blocks nest each level', 'if (x) { if (x) x; }', 4],
    ])('%s: exact risk and no spans', (_name, body, risk) => {
        const { meta } = only(`function f(x) { ${body} }`);
        expect(meta.risk).toBe(risk);
        expect(meta.ev).toBe(risk);
        expect(meta.semanticRichness).toBe(1);
        expect(meta.eligibleSpanCount).toBe(0);
    });

    it('a ternary is a branch and one eligible span, but does not nest', () => {
        const { meta } = only('function f(x) { x ? x : x; }');
        expect(meta.risk).toBe(1.5);
        expect(meta.eligibleSpanCount).toBe(1);
    });
});

describe('Gate 2 (isLlmWorthy) through real sources', () => {
    it('statementCount counts only *Statement nodes: an expression-bodied arrow has none', () => {
        expect(
            buildProposeTargets([file('/a.ts', 'const g = x => x ? x : x;')], config()).targets,
        ).toHaveLength(0);
    });

    it('a branch inside a declaration (not a statement) in a block is one statement: skipped', () => {
        expect(
            buildProposeTargets([file('/a.ts', 'function f(x) { const a = x ? x : x; }')], config())
                .targets,
        ).toHaveLength(0);
    });

    it('a ternary expression statement is two statements and a branch: selected', () => {
        expect(
            buildProposeTargets([file('/a.ts', 'function f(x) { x ? x : x; }')], config()).targets,
        ).toHaveLength(1);
    });

    test.each([
        ['one statement with a branch', { statementCount: 1, hasBranch: true }, false],
        ['two statements without a branch', { statementCount: 2, hasBranch: false }, false],
        ['two statements with a branch', { statementCount: 2, hasBranch: true }, true],
    ])('isLlmWorthy: %s', (_name, signals, expected) => {
        const score = signals as unknown as Parameters<typeof isLlmWorthy>[1];
        expect(isLlmWorthy(1, score)).toBe(expected);
    });
});

describe('operators, calls, members and literals (each on top of `if (x) x;` = risk 2)', () => {
    test.each([
        // [name, statements, risk, spans, richness]
        ['non-comparison operator', 'x - x;', 2, 1, 1],
        ['logical operator', 'x && x;', 2, 1, 1],
        ['same operator twice is one distinct operator', 'x + x; x + x;', 2, 2, 1],
        ['two distinct operators are rich', 'x + x; x - x;', 2, 2, 2],
        ['<', 'x < x;', 3.5, 1, 1],
        ['<=', 'x <= x;', 3.5, 1, 1],
        ['>', 'x > x;', 3.5, 1, 1],
        ['>=', 'x >= x;', 3.5, 1, 1],
        ['computed member', 'x[x];', 3.5, 1, 1],
        ['plain member', 'x.x;', 2, 0, 1],
        ['literal 0', 'const a = 0;', 3.5, 0, 1],
        ['literal 1', 'const a = 1;', 3.5, 0, 1],
        ['negative one (unary minus over the literal 1)', 'const a = -1;', 3.5, 0, 1],
        ['literal 2', 'const a = 2;', 2, 0, 1],
        ['object construction is rich', 'const a = {};', 2, 0, 2],
        ['array construction is rich', 'const a = [];', 2, 0, 2],
        ['a call with no arguments has no span', 'g();', 2, 0, 1],
        ['a one-argument call is one span, not rich', 'g(x);', 2, 1, 1],
        ['a two-argument call is one span and rich', 'g(x, x);', 2, 1, 2],
        ['a three-argument call is one span and rich', 'g(x, x, x);', 2, 1, 2],
        ['an unlisted method is not off-by-one', 'x.foo();', 2, 0, 1],
        ['an optional-member callee is not off-by-one', '(x?.slice)();', 2, 0, 1],
        ['a quoted method name is not an Identifier property', "x['slice']();", 3.5, 1, 1],
    ])('%s', (_name, statements, risk, spans, richness) => {
        const { meta } = only(`function f(x) { ${IF} ${statements} }`);
        expect(meta.risk).toBe(risk);
        expect(meta.eligibleSpanCount).toBe(spans);
        expect(meta.semanticRichness).toBe(richness);
        expect(meta.ev).toBe(risk * richness);
    });

    test.each(['slice', 'substring', 'substr', 'splice', 'padStart', 'padEnd', 'repeat'])(
        'a .%s() call is off-by-one affinity',
        method => {
            const { meta } = only(`function f(x) { ${IF} x.${method}(); }`);
            expect(meta.risk).toBe(3.5);
            expect(meta.eligibleSpanCount).toBe(0);
        },
    );

    it('a one-argument off-by-one call also counts its span', () => {
        const { meta } = only(`function f(x) { ${IF} x.slice(x); }`);
        expect(meta.risk).toBe(3.5);
        expect(meta.eligibleSpanCount).toBe(1);
    });
});

describe('function kinds', () => {
    const kinds: Array<[string, string, string | undefined]> = [
        ['FunctionDeclaration', `function g(x) { ${IF} }`, 'g'],
        ['FunctionExpression', `const g = function (x) { ${IF} };`, undefined],
        ['named FunctionExpression', `const g = function named(x) { ${IF} };`, 'named'],
        ['ArrowFunctionExpression', `const g = (x) => { ${IF} };`, undefined],
        ['ObjectMethod', `const o = { m(x) { ${IF} } };`, 'm'],
        [
            'ObjectMethod with a string key',
            `const o = { 'quoted-name'(x) { ${IF} } };`,
            'quoted-name',
        ],
        ['ObjectMethod with a numeric key', `const o = { 2(x) { ${IF} } };`, undefined],
        ['ClassMethod', `class A { m(x) { ${IF} } }`, 'm'],
        ['ClassPrivateMethod', `class A { #m(x) { ${IF} } }`, '#m'],
    ];

    test.each(kinds)('%s is its own target (name %p, risk 2)', (_kind, source, name) => {
        const { meta, target } = only(source);
        expect(meta.risk).toBe(2);
        expect(target.functionName).toBe(name);
        expect(Object.hasOwn(target, 'functionName')).toBe(name !== undefined);
    });

    const nested: Array<[string, string]> = [
        ['FunctionDeclaration', `function g(x) { ${IF} ${IF} }`],
        ['FunctionExpression', `const g = function (x) { ${IF} ${IF} };`],
        ['ArrowFunctionExpression', `const g = (x) => { ${IF} ${IF} };`],
        ['ObjectMethod', `const g = { m(x) { ${IF} ${IF} } };`],
        ['ClassMethod', `const g = class { m(x) { ${IF} ${IF} } };`],
        ['ClassPrivateMethod', `const g = class { #m(x) { ${IF} ${IF} } };`],
    ];

    test.each(nested)(
        'a nested %s is scored on its own, not into the outer function',
        (_kind, inner) => {
            const { targets, meta } = buildProposeTargets(
                [file('/abs/n.ts', `function outer(x) { ${IF} ${inner} }`)],
                config(),
            );
            const outer = targets.findIndex(t => t.spanText.startsWith('function outer'));
            expect(outer).toBeGreaterThanOrEqual(0);
            expect(meta[outer]!.risk).toBe(2);
            expect(targets).toHaveLength(2);
            // The inner one: two ifs (2) + nesting. Method / class forms nest the
            // same way, so every kind scores the same on its own.
            expect(Math.max(...meta.map(m => m.risk))).toBeGreaterThanOrEqual(3);
        },
    );
});

describe('`// Stryker disable` scope', () => {
    // Thirty ifs = risk 31. A directive-covered `x;` line is two ignored nodes
    // (4 risk); a directive comment attached to a covered node is walked as a
    // child of it (and of its previous sibling), so a block directive inside the
    // range costs two more ignored nodes (4 risk) than the statements it covers.
    const IFS = Array.from({ length: 30 }, () => IF).join('\n');
    const fn = (...lines: string[]): string => `function f(x) {\n${IFS}\n${lines.join('\n')}\n}`;

    test.each([
        ['no directive', [], 31],
        [
            'next-line covers exactly the following line',
            ['// Stryker disable next-line all', 'x;', 'x;'],
            27,
        ],
        [
            'a block comment directive works too',
            ['/* Stryker disable next-line all */', 'x;', 'x;'],
            27,
        ],
        [
            'next-line skips the rest of the directive line, covering the one after it',
            ['/* Stryker disable next-line all */ x.y;', 'x;', 'x;'],
            27,
        ],
        [
            'block disable..restore covers the lines between',
            ['// Stryker disable all', 'x;', 'x;', '// Stryker restore all', 'x;'],
            19,
        ],
        [
            'a block disable with no restore runs to the end',
            ['// Stryker disable all', 'x;', 'x;'],
            19,
        ],
        [
            'a second disable inside an open block does not move its start',
            [
                '// Stryker disable all',
                'x;',
                '// Stryker disable all',
                'x;',
                '// Stryker restore all',
                'x;',
            ],
            15,
        ],
        [
            'an ordinary comment inside an open block does not close it',
            [
                '// Stryker disable all',
                'x;',
                '// just a note',
                'x;',
                '// Stryker restore all',
                'x;',
            ],
            15,
        ],
        [
            'a restore with no open block is a no-op',
            ['// Stryker restore all', 'x;', '// Stryker disable next-line all', 'x;'],
            27,
        ],
        [
            'a restore next-line directive does not close a block',
            [
                '// Stryker disable all',
                'x;',
                '// Stryker restore next-line',
                'x;',
                '// Stryker restore all',
            ],
            15,
        ],
        [
            'a second block can open after a restore',
            [
                '// Stryker disable all',
                'x;',
                '// Stryker restore all',
                'x;',
                '// Stryker disable all',
                'x;',
                '// Stryker restore all',
            ],
            15,
        ],
    ])('%s', (_name, lines, risk) => {
        expect(only(fn(...lines)).meta.risk).toBe(risk);
    });

    it('a node exactly spanning a next-line directive line is ignored (inclusive bounds)', () => {
        // Unindented `if (x) x;` starts at the line start and ends at the line end.
        const source = `function f(x) {\n${IFS}\n// Stryker disable next-line all\n${IF}\n}`;
        // 31 ifs = 32, minus the 4 nodes of the disabled one (8).
        expect(only(source).meta.risk).toBe(24);
    });

    it('a next-line directive on the last line of the file (no following line) ignores nothing', () => {
        // One line holding the whole function, then the directive with no next line.
        const source = `${branchy('f', 6)}\n// Stryker disable next-line all`;
        expect(only(source).meta.risk).toBe(7);
    });

    it('a next-line directive ignores a last line that has no trailing newline', () => {
        const source = `// Stryker disable next-line all\n${branchy('f', 6)}`;
        // Every node of the one-line function is on the disabled line.
        expect(only(source).meta.risk).toBe(0);
    });

    it('a next-line directive reaches only up to the next line break', () => {
        const source = `// Stryker disable next-line all\nfunction f(x) {\n${IFS}\n}`;
        // Only the header line is disabled: its two nodes (`f`, `x`) are ignored,
        // the multi-line block and the ifs below are not.
        expect(only(source).meta.risk).toBe(27);
    });
});

describe('ordering and budget', () => {
    const MIXED = [branchy('lo', 1), branchy('hi', 3), branchy('mid', 2)].join('\n');

    it('ranks the targets of a file by EV, highest first', () => {
        const { targets } = buildProposeTargets([file('/abs/m.ts', MIXED)], config());
        expect(targets.map(t => t.functionName)).toEqual(['hi', 'mid', 'lo']);
    });

    it('topSpansPerFile keeps the highest-EV functions, not the first ones', () => {
        const { targets } = buildProposeTargets(
            [file('/abs/m.ts', MIXED)],
            config({ topSpansPerFile: 2 }),
        );
        expect(targets.map(t => t.functionName)).toEqual(['hi', 'mid']);
    });

    it('the global cap keeps the highest-EV uncached function across files', () => {
        const { targets } = buildProposeTargets(
            [
                file('/abs/a.ts', branchy('a', 1)),
                file('/abs/b.ts', branchy('b', 2)),
                file('/abs/c.ts', branchy('c', 4)),
                file('/abs/d.ts', branchy('d', 3)),
            ],
            config({}, { maxLlmCallsPerRun: 2 }),
        );
        expect(targets.map(t => t.functionName)).toEqual(['c', 'd']);
    });

    it('cached and new targets are merged by EV', () => {
        const isCached = (t: { functionName?: string }): boolean =>
            t.functionName === 'f1' || t.functionName === 'f3';
        const { targets, meta } = buildProposeTargets(
            [file('/abs/m.ts', [1, 2, 3, 4].map(k => branchy(`f${String(k)}`, k)).join('\n'))],
            config(),
            { isCached },
        );
        expect(targets.map(t => t.functionName)).toEqual(['f4', 'f3', 'f2', 'f1']);
        expect(meta.map(m => m.cached)).toEqual([false, true, false, true]);
    });

    it('frozen drops every uncached target', () => {
        const { targets } = buildProposeTargets([file('/abs/m.ts', MIXED)], config(), {
            frozen: true,
            isCached: t => t.functionName === 'mid',
        });
        expect(targets.map(t => t.functionName)).toEqual(['mid']);
    });
});

describe('coverage gating and notes', () => {
    const SOURCE = branchy('f', 2);
    const NOTE =
        'note: no coverage signal available; treating all risk-eligible spans as ' +
        'covered (requireCoverage honored after first Stryker run)';

    test.each([
        [0, 0],
        [1, 1],
        [2, 1],
    ])('a probe reporting %i covering tests yields %i target(s)', (covered, count) => {
        const { targets } = buildProposeTargets([file('/abs/f.ts', SOURCE)], config(), {
            coverageLookup: () => covered,
        });
        expect(targets).toHaveLength(count);
    });

    it('logs the exact no-signal note once when there is no coverage probe', () => {
        const lines: string[] = [];
        buildProposeTargets([file('/abs/f.ts', SOURCE)], config(), { log: l => lines.push(l) });
        expect(lines.filter(l => l.startsWith('note:'))).toEqual([NOTE]);
    });

    it('does not log the no-signal note when a coverage probe is supplied', () => {
        const lines: string[] = [];
        buildProposeTargets([file('/abs/f.ts', SOURCE)], config(), {
            coverageLookup: () => 1,
            log: l => lines.push(l),
        });
        expect(lines.some(l => l.startsWith('note:'))).toBe(false);
        expect(lines).toHaveLength(1);
    });

    it('is quiet and does not throw when neither probe nor log is given', () => {
        expect(() => buildProposeTargets([file('/abs/f.ts', SOURCE)], config())).not.toThrow();
    });
});

describe('parsing', () => {
    it('throws on a recoverable syntax error instead of silently recovering', () => {
        const duplicate = `let a = 1;\nlet a = 2;\n${branchy('f', 2)}`;
        expect(() => buildProposeTargets([file('/abs/dup.ts', duplicate)], config())).toThrow();
    });
});
