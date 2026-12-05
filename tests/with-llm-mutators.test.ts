/*
 * Offline behavioral tests for `withLlmMutators` — the heuristics + clean-config +
 * idempotency + gating paths (the dynamicLLM branch is exercised offline via the
 * buildLlmMutator/run tests with a MockProvider, and live by the human-run proof;
 * the whole file is coverage-exempt, so these are CORRECTNESS assertions).
 *
 * The heuristics path injects into the live `allMutators` (the registry's resolved
 * array), so each test snapshots + restores it via splice to avoid leaking to other
 * importers/tests. No Stryker run, no network — `dynamicLLM` stays off throughout.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { type LlmMutatorConfigInput, ProviderName } from '../src/config';
import { type DynamicPrePassSeams, EMPTY_MUTATE_LINE } from '../src/driver/dynamic-prepass';
import { MissingCredentialsError } from '../src/driver/gate';
import type { MutateSelection } from '../src/driver/read-sources';
import { withLlmMutators } from '../src/with-llm-mutators';
import { allMutators } from '../src/instrumenter-registry';
import { MockProvider } from '../src/llm/index';
import { heuristicMutators, type NodeMutator } from '../src/mutators/index';
import { LLM_MUTATOR_NAMES } from '../src/mutators/llm-mutator';
import { LLM_CATEGORIES } from '../src/pipeline/classify';
import { getRuntimeState, resetRuntimeState } from '../src/runtime-state';

let pristine: typeof allMutators = [];

beforeEach(() => {
    pristine = [...allMutators];
});

afterEach(() => {
    // Restore the live registry IN PLACE (keep the same instance).
    allMutators.splice(0, allMutators.length, ...pristine);
});

/** Count entries in the live registry whose name matches. */
function countByName(name: string): number {
    return allMutators.filter(m => m.name === name).length;
}

describe('withLlmMutators — heuristics path', () => {
    it('injects the named heuristic operators and strips llmMutator from the config', async () => {
        const clean = await withLlmMutators(
            {
                mutate: ['src/**/*.ts'],
                concurrency: 4,
                llmMutator: { heuristics: { operators: ['NumberLiteralValue'] } },
            },
            { log: () => {} },
        );

        // Clean config: llmMutator removed, other Stryker options preserved.
        expect('llmMutator' in clean).toBe(false);
        expect(clean.mutate).toEqual(['src/**/*.ts']);
        expect(clean.concurrency).toBe(4);
        // The named operator was augment-injected into the live registry.
        expect(countByName('NumberLiteralValue')).toBe(1);
        // Built-ins are preserved (augment, not replace).
        expect(allMutators.slice(0, -1)).toEqual(pristine);
    });

    it('injects ALL heuristics when llmMutator is absent (default posture)', async () => {
        const clean = await withLlmMutators({ mutate: ['src/**/*.ts'] }, { log: () => {} });
        expect('llmMutator' in clean).toBe(false);
        // The current P1–P4 catalog (7 operators) plus this version's built-ins.
        expect(allMutators).toHaveLength(pristine.length + 7);
        expect(countByName('NumberLiteralValue')).toBe(1);
        expect(countByName('StringMethodArgSwap')).toBe(1);
        expect(countByName('OptionalChainForce')).toBe(0);
        expect(countByName('EarlyReturnInjection')).toBe(0);
        expect(countByName('TernaryBranchSwap')).toBe(0);
        expect(countByName('BoundaryOffByOne')).toBe(0);
        expect(countByName('ComparisonBoundaryShift')).toBe(0);
        expect(countByName('DefaultParamValueTweak')).toBe(0);
        expect(countByName('FallbackOperandSubstitution')).toBe(0);
    });

    it('is idempotent: re-calling with the returned (stamped) config does NOT double-register', async () => {
        const clean = await withLlmMutators(
            {
                mutate: ['x'],
                llmMutator: { heuristics: { operators: ['NumberLiteralValue'] } },
            },
            { log: () => {} },
        );
        expect(countByName('NumberLiteralValue')).toBe(1);
        // A second call with the previously-returned config must be a no-op.
        const clean2 = await withLlmMutators(clean, { log: () => {} });
        expect(countByName('NumberLiteralValue')).toBe(1);
        expect('llmMutator' in clean2).toBe(false);
    });

    it('both switches off: injects nothing, warns, returns clean config', async () => {
        const warnings: string[] = [];
        const clean = await withLlmMutators(
            { mutate: ['x'], llmMutator: { heuristics: { enabled: false } } },
            { log: line => warnings.push(line) },
        );
        // Nothing injected (registry unchanged from pristine).
        expect(allMutators.length).toBe(pristine.length);
        expect('llmMutator' in clean).toBe(false);
        // A both-off warning was surfaced.
        expect(warnings.some(w => w.includes('Both heuristics and dynamicLLM are disabled'))).toBe(
            true,
        );
    });

    it('rejects an operator name outside the closed catalog (zod parse error)', async () => {
        // `heuristics.operators` is a closed enum allow-list, so a typo'd/unknown
        // operator is a config ERROR (parse throws), not a silent unimplemented skip.
        await expect(
            withLlmMutators(
                {
                    mutate: ['x'],
                    llmMutator: { heuristics: { operators: ['NotARealOperator' as never] } },
                },
                { log: () => {} },
            ),
        ).rejects.toThrow();
        // Nothing was injected (the parse threw before any injection).
        expect(allMutators.length).toBe(pristine.length);
    });

    it('returns a Promise even on the synchronous heuristics path (uniform type)', async () => {
        const result = withLlmMutators({ mutate: ['x'] }, { log: () => {} });
        expect(result).toBeInstanceOf(Promise);
        const clean = await result;
        expect('llmMutator' in clean).toBe(false);
    });

    it('registers NO Llm* name and leaves excludedMutations untouched (heuristics-only is byte-identical)', async () => {
        const excluded = ['llm', 'StringLiteral'];
        const clean = await withLlmMutators(
            { mutate: ['x'], excludedMutations: excluded },
            { log: () => {} },
        );
        for (const name of LLM_MUTATOR_NAMES) {
            expect(countByName(name)).toBe(0);
        }
        expect(clean.excludedMutations).toBe(excluded);
        expect(clean.excludedMutations).toEqual(['llm', 'StringLiteral']);
    });
});

describe('withLlmMutators — exact notes and the processed marker', () => {
    const PROCESSED = Symbol.for('@hughescr/stryker-llm-mutator/processed');
    const HEURISTIC_NAMES = heuristicMutators.map(m => m.name).join(', ');

    it('stamps the returned config with a hidden, read-only marker under a stable global symbol', async () => {
        const clean = await withLlmMutators({ mutate: ['x'] }, { log: () => {} });
        expect(Object.getOwnPropertyDescriptor(clean, PROCESSED)).toStrictEqual({
            value: true,
            writable: false,
            enumerable: false,
            configurable: true,
        });
        expect(Object.keys(clean)).toStrictEqual(['mutate']);
        expect(Object.getOwnPropertySymbols(clean)).toContain(PROCESSED);
    });

    it('skips parsing and injection for a config that already carries the marker', async () => {
        const stamped = Object.defineProperty(
            {
                mutate: ['x'],
                llmMutator: { heuristics: { operators: ['NotARealOperator' as never] } },
            },
            PROCESSED,
            { value: true },
        );
        const lines: string[] = [];
        const clean = await withLlmMutators(stamped, { log: line => lines.push(line) });
        expect(lines).toStrictEqual([]);
        expect(allMutators.length).toBe(pristine.length);
        expect('llmMutator' in clean).toBe(false);
        expect(Object.getOwnPropertyDescriptor(clean, PROCESSED)?.value).toBe(true);
    });

    it('a heuristics-only run logs exactly the injection line, no warning, no unimplemented note', async () => {
        const lines: string[] = [];
        await withLlmMutators({ mutate: ['x'] }, { log: line => lines.push(line) });
        expect(lines).toStrictEqual([
            `stryker-llm: injected ${String(heuristicMutators.length)} heuristic mutator(s): ${HEURISTIC_NAMES}`,
        ]);
    });

    it('injects the allow-listed operators and names exactly those', async () => {
        const lines: string[] = [];
        await withLlmMutators(
            { llmMutator: { heuristics: { operators: ['AwaitDrop', 'NumberLiteralValue'] } } },
            { log: line => lines.push(line) },
        );
        // Barrel order, not allow-list order.
        const injected = heuristicMutators
            .map(m => m.name)
            .filter(name => name === 'AwaitDrop' || name === 'NumberLiteralValue');
        expect(lines).toStrictEqual([
            `stryker-llm: injected 2 heuristic mutator(s): ${injected.join(', ')}`,
        ]);
        expect(allMutators.slice(-2).map(m => m.name)).toStrictEqual(injected);
    });

    it('logs the not-yet-implemented note before the injection line for an operator with no mutator', async () => {
        // Every catalog name has a mutator, so a config cannot name an unshipped one.
        // Stand in for "a catalog entry added before its mutator" by taking one out of
        // the live barrel array for this test only (the `readonly` is type-level).
        const barrel = heuristicMutators as NodeMutator[];
        const index = barrel.findIndex(m => m.name === 'AwaitDrop');
        const [removed] = barrel.splice(index, 1);
        const lines: string[] = [];
        try {
            await withLlmMutators(
                { llmMutator: { heuristics: { operators: ['AwaitDrop', 'NumberLiteralValue'] } } },
                { log: line => lines.push(line) },
            );
        } finally {
            barrel.splice(index, 0, removed as NodeMutator);
        }
        expect(lines).toStrictEqual([
            'stryker-llm: requested operators not yet implemented (ignored): AwaitDrop',
            'stryker-llm: injected 1 heuristic mutator(s): NumberLiteralValue',
        ]);
    });

    it('both switches off: exactly the one warning line and nothing injected', async () => {
        const lines: string[] = [];
        await withLlmMutators(
            { llmMutator: { heuristics: { enabled: false } } },
            { log: line => lines.push(line) },
        );
        expect(lines).toStrictEqual([
            'stryker-llm: Both heuristics and dynamicLLM are disabled: no custom mutators will be ' +
                'injected; running STOCK Stryker (built-in mutators only).',
        ]);
        expect(allMutators.length).toBe(pristine.length);
    });

    it('defaults the note sink to console.warn', async () => {
        const warn = spyOn(console, 'warn').mockImplementation(() => {});
        try {
            await withLlmMutators({ llmMutator: { heuristics: { enabled: false } } });
            expect(warn.mock.calls).toStrictEqual([
                [
                    'stryker-llm: Both heuristics and dynamicLLM are disabled: no custom mutators will be ' +
                        'injected; running STOCK Stryker (built-in mutators only).',
                ],
            ]);
        } finally {
            warn.mockRestore();
        }
    });

    it('does not expand excludedMutations of a non-array shape on a dynamicLLM run', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'stryker-llm-wrapper-'));
        try {
            const clean = await withLlmMutators(
                {
                    excludedMutations: 'llm' as never,
                    llmMutator: {
                        provider: 'mock',
                        heuristics: { enabled: false },
                        dynamicLLM: { enabled: true },
                    },
                },
                { log: () => {}, projectDir: dir, seams: noFilesSeams() },
            );
            expect(clean.excludedMutations).toBe('llm' as never);
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });
});

/** Seams for the dynamic path that never touch the network or the disk. */
function noFilesSeams(candidates: unknown[] = [], costUsd = 0): DynamicPrePassSeams {
    return {
        createProvider: () => new MockProvider({ responder: () => ({ candidates }), costUsd }),
        readSources: () => Promise.resolve([]),
    };
}

describe('withLlmMutators — dynamicLLM path with injected seams', () => {
    const FN = `
function classify(items, threshold) {
    let count = 0;
    for (let i = 0; i < items.length - 1; i++) {
        if (items[i] > threshold && items[i + 1] <= threshold) {
            count = count + 1;
        }
    }
    return { count: count, ok: count >= 2 };
}
`;
    const dynamicOnly: { llmMutator: LlmMutatorConfigInput } = {
        llmMutator: {
            provider: 'mock',
            heuristics: { enabled: false },
            dynamicLLM: { enabled: true },
        },
    };
    let projectDir = '';

    beforeEach(async () => {
        projectDir = await mkdtemp(join(tmpdir(), 'stryker-llm-wrapper-'));
    });

    afterEach(async () => {
        resetRuntimeState();
        await rm(projectDir, { recursive: true, force: true });
    });

    const seamsWithFile = (costUsd: number): DynamicPrePassSeams => ({
        createProvider: () =>
            new MockProvider({
                responder: () => ({
                    candidates: [
                        {
                            original: 'count >= 2',
                            replacement: 'count > 2',
                            mutatorTag: 'off-by-one',
                            rationale: 'boundary',
                        },
                    ],
                }),
                costUsd,
            }),
        readSources: () => Promise.resolve([{ fileName: '/abs/classify.ts', content: FN }]),
    });

    it('runs the pre-pass through the seams, stashes cost + map, and injects the 17 names', async () => {
        const lines: string[] = [];
        await withLlmMutators(
            { mutate: ['x'], ...dynamicOnly },
            { log: line => lines.push(line), projectDir, seams: seamsWithFile(0.02) },
        );
        const state = getRuntimeState();
        expect(state.cost).toStrictEqual({ totalUsd: 0.02, calls: 1 });
        expect([...(state.map?.keys() ?? [])]).toStrictEqual(['/abs/classify.ts']);

        const own = lines.filter(l => l.startsWith('stryker-llm:'));
        expect(own.slice(-2)).toStrictEqual([
            `stryker-llm: injected ${String(LLM_MUTATOR_NAMES.length)} LLM mutator name(s): ` +
                `llm (wildcard), ${LLM_MUTATOR_NAMES.slice(1).join(', ')}`,
            'stryker-llm: LLM pre-pass cost $0.02 / 1 calls',
        ]);
        // The pre-pass's own log lines flow through the same sink.
        expect(lines.some(l => l.startsWith('LLM pre-pass:'))).toBe(true);
        expect(lines.some(l => l.startsWith('WARNING'))).toBe(false);
        // Heuristics are off, so nothing is injected (or announced) on their behalf.
        expect(lines.some(l => l.includes('heuristic mutator'))).toBe(false);
    });

    it('hands the project dir to source reading', async () => {
        const reads: [string, MutateSelection][] = [];
        await withLlmMutators(dynamicOnly, {
            log: () => {},
            projectDir,
            seams: {
                ...noFilesSeams(),
                readSources: (dir, selection) => {
                    reads.push([dir, selection]);
                    return Promise.resolve([]);
                },
            },
        });
        expect(reads).toStrictEqual([[projectDir, {}]]);
    });

    /** Run the wrapper over `dynamicOnly` plus `extra` Stryker options; return the selection source reading received. */
    async function selectionSeenFor(extra: Record<string, unknown>): Promise<MutateSelection> {
        let seen: MutateSelection | undefined;
        await withLlmMutators(
            { ...dynamicOnly, ...extra },
            {
                log: () => {},
                projectDir,
                seams: {
                    ...noFilesSeams(),
                    readSources: (_dir, selection) => {
                        seen = selection;
                        return Promise.resolve([]);
                    },
                },
            },
        );
        return seen ?? {};
    }

    it("hands the wrapped config's own mutate globs to source reading", async () => {
        const mutate = ['src/**/*.ts', '!src/index.ts', 'tools/**/*.ts'];
        expect(await selectionSeenFor({ mutate })).toStrictEqual({ mutate });
    });

    it("hands the wrapped config's ignorePatterns, temp dir, incremental file and reporter files too", async () => {
        const options = {
            mutate: ['src/**/*.ts', '!src/index.ts', 'tools/**/*.ts'],
            ignorePatterns: ['**', '!src/**/*.ts', '!tests/**/*.ts', '!tools/**/*.ts'],
            tempDirName: '.my-tmp',
            incrementalFile: 'out/inc.json',
            htmlReporter: { fileName: 'out/r.html' },
            jsonReporter: { fileName: 'out/r.json' },
        };
        expect(await selectionSeenFor(options)).toStrictEqual({
            mutate: options.mutate,
            ignorePatterns: options.ignorePatterns,
            tempDirName: '.my-tmp',
            incrementalFile: 'out/inc.json',
            htmlReporterFileName: 'out/r.html',
            jsonReporterFileName: 'out/r.json',
        });
    });

    it('hands an explicit empty mutate array through (it selects no files, as in Stryker)', async () => {
        expect(await selectionSeenFor({ mutate: [] })).toStrictEqual({ mutate: [] });
    });

    it('says once that an explicit empty mutate leaves the pre-pass nothing to propose', async () => {
        const lines: string[] = [];
        await withLlmMutators(
            { ...dynamicOnly, mutate: [] },
            { log: line => lines.push(line), projectDir, seams: noFilesSeams() },
        );
        expect(lines.filter(l => l === EMPTY_MUTATE_LINE)).toStrictEqual([EMPTY_MUTATE_LINE]);
        const absent: string[] = [];
        await withLlmMutators(dynamicOnly, {
            log: line => absent.push(line),
            projectDir,
            seams: noFilesSeams(),
        });
        expect(absent).not.toContain(EMPTY_MUTATE_LINE);
    });

    it.each(ProviderName.options)(
        'a frozen config builds no provider for %s and still injects the 17 mutators',
        async provider => {
            const created: string[] = [];
            await withLlmMutators(
                {
                    llmMutator: {
                        provider,
                        heuristics: { enabled: false },
                        dynamicLLM: { enabled: true, frozen: true },
                    },
                },
                {
                    log: () => {},
                    projectDir,
                    seams: {
                        createProvider: cfg => {
                            created.push(cfg.provider);
                            throw new Error('the provider factory must not be called');
                        },
                        readSources: () => Promise.resolve([]),
                    },
                },
            );
            expect(created).toStrictEqual([]);
            expect(allMutators.length).toBe(pristine.length + LLM_MUTATOR_NAMES.length);
        },
    );

    it('an unfrozen config builds the provider through the seam, once', async () => {
        const created: string[] = [];
        await withLlmMutators(dynamicOnly, {
            log: () => {},
            projectDir,
            seams: {
                createProvider: cfg => {
                    created.push(cfg.provider);
                    return new MockProvider();
                },
                readSources: () => Promise.resolve([]),
            },
        });
        expect(created).toStrictEqual(['mock']);
    });

    it('treats malformed values as absent', async () => {
        expect(
            await selectionSeenFor({
                mutate: 'src/**/*.ts',
                ignorePatterns: null,
                tempDirName: 3,
                incrementalFile: ['x'],
                htmlReporter: 'r.html',
                jsonReporter: { fileName: 3 },
            }),
        ).toStrictEqual({});
    });

    it('injects with augment semantics: built-ins stay registered', async () => {
        await withLlmMutators(dynamicOnly, { log: () => {}, projectDir, seams: noFilesSeams() });
        expect(allMutators.slice(0, pristine.length)).toStrictEqual(pristine);
        expect(allMutators.slice(pristine.length).map(m => m.name)).toStrictEqual([
            ...LLM_MUTATOR_NAMES,
        ]);
    });

    it('the frozen notice appears once for a frozen config', async () => {
        const lines: string[] = [];
        await withLlmMutators(
            {
                llmMutator: {
                    ...dynamicOnly.llmMutator,
                    dynamicLLM: { enabled: true, frozen: true },
                },
            },
            { log: line => lines.push(line), projectDir, seams: noFilesSeams() },
        );
        expect(lines.filter(l => l.includes('frozen-set mode (cache-only)'))).toStrictEqual([
            'stryker-llm: frozen-set mode (cache-only): re-scoring only already-cached ' +
                'LLM proposals; cache misses yield no mutant — deterministic re-score.',
        ]);
    });

    it('has no frozen notice for a non-frozen config', async () => {
        const lines: string[] = [];
        await withLlmMutators(dynamicOnly, {
            log: line => lines.push(line),
            projectDir,
            seams: noFilesSeams(),
        });
        expect(lines.some(l => l.includes('frozen'))).toBe(false);
    });
});

describe('withLlmMutators — dynamicLLM path (offline: mock provider, empty project)', () => {
    let projectDir = '';

    beforeEach(async () => {
        projectDir = await mkdtemp(join(tmpdir(), 'stryker-llm-wrapper-'));
    });

    afterEach(async () => {
        await rm(projectDir, { recursive: true, force: true });
    });

    /** A dynamicLLM-on config over the mock provider (no network, no credentials). */
    const dynamic = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
        mutate: ['src/**/*.ts'],
        llmMutator: {
            provider: 'mock',
            heuristics: { enabled: false },
            dynamicLLM: { enabled: true },
            cacheDir: '.cache',
        },
        ...extra,
    });

    it('registers the 17 LLM mutator names (llm wildcard + 16 categories) before instrumentation', async () => {
        const lines: string[] = [];
        await withLlmMutators(dynamic(), { log: line => lines.push(line), projectDir });
        for (const name of LLM_MUTATOR_NAMES) {
            expect(countByName(name)).toBe(1);
        }
        expect(allMutators.length).toBe(pristine.length + LLM_MUTATOR_NAMES.length);
        expect(
            lines.some(l =>
                l.includes('injected 17 LLM mutator name(s): llm (wildcard), LlmComparison'),
            ),
        ).toBe(true);
        // The directive alias installed without a warning.
        expect(lines.some(l => l.includes('WARNING'))).toBe(false);
    });

    it("expands excludedMutations: ['llm'] on the returned clean config", async () => {
        const clean = await withLlmMutators(
            dynamic({ excludedMutations: ['llm', 'StringLiteral'] }),
            { log: () => {}, projectDir },
        );
        expect(clean.excludedMutations).toEqual(['llm', 'StringLiteral', ...LLM_CATEGORIES]);
        expect('llmMutator' in clean).toBe(false);
    });

    it("leaves an excludedMutations list without 'llm' as-is, and no list absent", async () => {
        const clean = await withLlmMutators(dynamic({ excludedMutations: ['StringLiteral'] }), {
            log: () => {},
            projectDir,
        });
        expect(clean.excludedMutations).toEqual(['StringLiteral']);
        const none = await withLlmMutators(dynamic(), { log: () => {}, projectDir });
        expect('excludedMutations' in none).toBe(false);
    });

    describe('credentials (anthropic-agent-sdk, empty project, no CLAUDE_CODE_OAUTH_TOKEN)', () => {
        const TOKEN = 'CLAUDE_CODE_OAUTH_TOKEN';
        let savedToken: string | undefined;

        beforeEach(() => {
            savedToken = process.env[TOKEN];
            delete process.env[TOKEN];
        });

        afterEach(() => {
            if (savedToken === undefined) {
                delete process.env[TOKEN];
            } else {
                process.env[TOKEN] = savedToken;
            }
        });

        const sdk = (frozen: boolean): Record<string, unknown> =>
            dynamic({
                llmMutator: {
                    provider: 'anthropic-agent-sdk',
                    heuristics: { enabled: false },
                    dynamicLLM: { enabled: true, frozen },
                    cacheDir: '.cache',
                },
            });

        it('a frozen run needs no credentials: it injects the 17 mutators without a token', async () => {
            const lines: string[] = [];
            await withLlmMutators(sdk(true), { log: line => lines.push(line), projectDir });
            expect(allMutators.length).toBe(pristine.length + LLM_MUTATOR_NAMES.length);
            expect(lines.some(l => l.includes('frozen-set mode (cache-only)'))).toBe(true);
        });

        it('an unfrozen run still fails fast with MissingCredentialsError before injecting anything', async () => {
            await expect(
                withLlmMutators(sdk(false), { log: () => {}, projectDir }),
            ).rejects.toThrow(MissingCredentialsError);
            expect(allMutators.length).toBe(pristine.length);
        });
    });
});
