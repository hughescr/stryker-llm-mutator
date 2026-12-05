/*
 * Offline unit tests for the driver orchestration (`executeRun`) and its small
 * helpers. Every side effect — config read, pre-pass, directive alias, registry
 * injection, chdir, Stryker, the report write — is an injected fake that records
 * the order and the arguments, so the whole run (including the `--live` branch the
 * Node-only `run.ts` wires to real Stryker) is covered without Stryker.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import type { MutantResult } from '@stryker-mutator/api/core';
import type { Node } from '@babel/types';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { llmMutatorConfigSchema, ProviderName } from '../../src/config';
import type { RunOptions } from '../../src/driver/cli-args';
import { readTargetConfig } from '../../src/driver/config-reader';
import {
    type DynamicPrePassInput,
    FROZEN_MODE_LINE,
    runDynamicPrePass,
} from '../../src/driver/dynamic-prepass';
import {
    executeRun,
    filteredReportPath,
    filteredReportText,
    lineWriter,
    type RunDeps,
    writeTextFile,
} from '../../src/driver/execute';
import { type BuildLlmMutatorResult, MissingCredentialsError } from '../../src/driver/gate';
import type { MutateSelection } from '../../src/driver/read-sources';
import { locKeyFromBabelLoc, type LlmMutatorMap } from '../../src/pipeline/llm-map';
import { heuristicMutators, type NodeMutator } from '../../src/mutators/index';
import { formatReport } from '../../src/report/reporter';

const PROJECT = '/proj';

function options(partial: Partial<RunOptions> = {}): RunOptions {
    return { projectDir: PROJECT, mode: 'augment', live: false, mutate: [], ...partial };
}

/** One survived heuristic mutant, so the live report has something to list. */
const SURVIVOR = {
    id: '1',
    fileName: '/proj/src/a.ts',
    mutatorName: 'NumberLiteralValue',
    status: 'Survived',
    location: { start: { line: 3, column: 5 }, end: { line: 3, column: 6 } },
    replacement: '1',
} as MutantResult;

/** A survived LLM mutant correlated to the map below. */
const LLM_SURVIVOR = {
    id: '2',
    fileName: '/proj/src/b.ts',
    mutatorName: 'LlmComparison',
    status: 'Survived',
    location: { start: { line: 2, column: 12 }, end: { line: 2, column: 22 } },
    replacement: 'hour > 12',
} as MutantResult;

const LLM_MAP: LlmMutatorMap = new Map([
    [
        '/proj/src/b.ts',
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

const LLM_MUTATOR = { name: 'LlmComparison' } as NodeMutator;

/** The recording fakes plus the knobs a test turns. */
function harness(
    over: {
        config?: Record<string, unknown>;
        configFilePath?: string;
        excludedMutations?: readonly string[];
        /**
         * The target config file's own selection settings, as `readTargetConfig`
         * would surface them through its reader; left out, the result carries no reader.
         */
        selection?: MutateSelection;
        results?: MutantResult[];
        built?: BuildLlmMutatorResult;
        overrides?: Partial<RunDeps>;
    } = {},
) {
    const events: string[] = [];
    const calls = {
        read: [] as [string, string | undefined][],
        prePass: [] as DynamicPrePassInput[],
        alias: [] as unknown[],
        inject: [] as [readonly NodeMutator[], { mode: string }][],
        chdir: [] as string[],
        stryker: [] as unknown[],
        write: [] as [string, string][],
        selectionReads: 0,
    };
    const config = llmMutatorConfigSchema.parse(over.config ?? {});
    const built: BuildLlmMutatorResult = over.built ?? {
        mutators: [LLM_MUTATOR],
        map: LLM_MAP,
        costSnapshot: { totalUsd: 0.5, calls: 2 },
        droppedLog: [],
    };
    const deps: RunDeps = {
        readTargetConfig: (projectDir, configFile) => {
            events.push('read');
            calls.read.push([projectDir, configFile]);
            return Promise.resolve({
                config,
                ...(over.configFilePath === undefined
                    ? {}
                    : { configFilePath: over.configFilePath }),
                ...(over.excludedMutations === undefined
                    ? {}
                    : { excludedMutations: over.excludedMutations }),
                ...(over.selection === undefined
                    ? {}
                    : {
                          readSelection: () => {
                              calls.selectionReads += 1;
                              return over.selection ?? {};
                          },
                      }),
            });
        },
        runDynamicPrePass: input => {
            events.push('prepass');
            calls.prePass.push(input);
            return Promise.resolve(built);
        },
        installDirectiveAlias: log => {
            events.push('alias');
            calls.alias.push(log);
            return Promise.resolve(true);
        },
        injectMutators: (mutators, injectOptions) => {
            events.push('inject');
            calls.inject.push([[...mutators], injectOptions]);
        },
        chdir: dir => {
            events.push('chdir');
            calls.chdir.push(dir);
        },
        createStryker: strykerOptions => {
            events.push('stryker');
            calls.stryker.push(strykerOptions);
            return {
                runMutationTest: () => {
                    events.push('run');
                    return Promise.resolve(over.results ?? [SURVIVOR]);
                },
            };
        },
        writeFile: (path, text) => {
            events.push('write');
            calls.write.push([path, text]);
            return Promise.resolve();
        },
        ...over.overrides,
    };
    const lines: string[] = [];
    return { deps, events, calls, lines, log: (line: string) => lines.push(line), built };
}

const DYNAMIC = { provider: 'mock', dynamicLLM: { enabled: true } };
const DYNAMIC_ONLY = {
    provider: 'mock',
    heuristics: { enabled: false },
    dynamicLLM: { enabled: true },
};
const BOTH_OFF = { heuristics: { enabled: false } };

describe('executeRun — dry run', () => {
    it('plans, prints the plan and stops: no pre-pass, injection, chdir, Stryker or write', async () => {
        const h = harness();
        const result = await executeRun(options(), h.log, h.deps);
        expect(h.events).toStrictEqual(['read']);
        expect(result.results).toBeUndefined();
        expect('results' in result).toBe(false);
        expect(result.plan.live).toBe(false);
        expect(result.plan.projectDir).toBe(PROJECT);
        expect(h.lines).toStrictEqual([
            'stryker-llm: project=/proj mode=augment DRY-RUN',
            `injecting ${String(heuristicMutators.length)} heuristic mutator(s): ${heuristicMutators.map(m => m.name).join(', ')}`,
            'dry-run: plan validated; Stryker NOT invoked (pass --live to run).',
        ]);
    });

    it('reads the config from the project dir honouring --config-file', async () => {
        const h = harness();
        await executeRun(options({ projectDir: '/p2', configFile: 'x.mjs' }), h.log, h.deps);
        expect(h.calls.read).toStrictEqual([['/p2', 'x.mjs']]);
        const none = harness();
        await executeRun(options(), none.log, none.deps);
        expect(none.calls.read).toStrictEqual([[PROJECT, undefined]]);
    });

    it('builds the plan from what the reader returned (config file, excludedMutations)', async () => {
        const h = harness({
            config: DYNAMIC,
            configFilePath: '/proj/stryker.config.json',
            excludedMutations: ['llm'],
        });
        const { plan } = await executeRun(options(), h.log, h.deps);
        expect(plan.strykerOptions.configFile).toBe('/proj/stryker.config.json');
        expect(plan.strykerOptions.excludedMutations?.[0]).toBe('llm');
        expect(h.lines).toContain(
            `excludedMutations: llm → expanded to ${String(plan.strykerOptions.excludedMutations?.length)} name(s)`,
        );
    });

    it('with dynamicLLM on: runs the pre-pass with the plan inputs, appends its mutators, logs the cost, but installs no alias', async () => {
        const h = harness({ config: DYNAMIC });
        const result = await executeRun(
            options({ mutate: ['src/a.ts'], frozen: true }),
            h.log,
            h.deps,
        );
        expect(h.events).toStrictEqual(['read', 'prepass']);
        expect(h.calls.prePass).toHaveLength(1);
        const input = h.calls.prePass[0]!;
        expect(input.projectDir).toBe(PROJECT);
        expect(input.selection).toStrictEqual({ mutate: ['src/a.ts'] });
        expect(input.frozen).toBe(true);
        expect(input.config.dynamicLLM.enabled).toBe(true);
        expect(input.log).toBe(h.log);
        // The heuristics selection AND the LLM mutators are in the plan.
        expect(result.plan.injectedMutators.at(-1)).toBe(LLM_MUTATOR);
        expect(result.plan.injectedMutators).toHaveLength(heuristicMutators.length + 1);
        expect(h.lines.slice(-2)).toStrictEqual([
            'stryker-llm: LLM pre-pass cost $0.50 / 2 calls',
            'dry-run: plan validated; Stryker NOT invoked (pass --live to run).',
        ]);
    });

    it.each([
        [undefined, undefined],
        [false, false],
        [true, true],
    ])('forwards --frozen=%s to the pre-pass as %s', async (frozen, expected) => {
        const h = harness({ config: DYNAMIC });
        await executeRun(options({ frozen }), h.log, h.deps);
        expect(h.calls.prePass[0]?.frozen).toBe(expected);
    });

    it('with no flags and no config settings the pre-pass gets an empty selection (all Stryker defaults)', async () => {
        const h = harness({ config: DYNAMIC });
        await executeRun(options(), h.log, h.deps);
        expect(h.calls.prePass[0]?.selection).toStrictEqual({});
    });

    it("with no --mutate the pre-pass gets the target config's own mutate, and Stryker still gets no override", async () => {
        const h = harness({
            config: DYNAMIC,
            selection: { mutate: ['lib/**/*.ts', '!lib/x.ts'] },
        });
        const { plan } = await executeRun(options({ live: true }), h.log, h.deps);
        expect(h.calls.prePass[0]?.selection).toStrictEqual({
            mutate: ['lib/**/*.ts', '!lib/x.ts'],
        });
        expect('mutate' in plan.strykerOptions).toBe(false);
        expect('mutate' in (h.calls.stryker[0] as object)).toBe(false);
    });

    it('the --mutate flag beats the config mutate for both the pre-pass and Stryker', async () => {
        const h = harness({ config: DYNAMIC, selection: { mutate: ['lib/**/*.ts'] } });
        await executeRun(options({ live: true, mutate: ['src/a.ts'] }), h.log, h.deps);
        expect(h.calls.prePass[0]?.selection).toStrictEqual({ mutate: ['src/a.ts'] });
        expect((h.calls.stryker[0] as { mutate?: string[] }).mutate).toStrictEqual(['src/a.ts']);
    });

    it('an explicit empty config mutate reaches the pre-pass as empty (no files), not as the default', async () => {
        const h = harness({ config: DYNAMIC, selection: { mutate: [] } });
        await executeRun(options(), h.log, h.deps);
        expect(h.calls.prePass[0]?.selection).toStrictEqual({ mutate: [] });
    });

    it('a --mutate flag still beats an explicit empty config mutate', async () => {
        const h = harness({ config: DYNAMIC, selection: { mutate: [] } });
        await executeRun(options({ mutate: ['src/a.ts'] }), h.log, h.deps);
        expect(h.calls.prePass[0]?.selection).toStrictEqual({ mutate: ['src/a.ts'] });
    });

    it('a reader result without a selection reader gives the pre-pass just the flags', async () => {
        const h = harness({ config: DYNAMIC });
        await executeRun(options({ mutate: ['src/a.ts'], tempDirName: 't' }), h.log, h.deps);
        expect(h.calls.prePass[0]?.selection).toStrictEqual({
            mutate: ['src/a.ts'],
            tempDirName: 't',
        });
        const bare = harness({ config: DYNAMIC });
        await executeRun(options(), bare.log, bare.deps);
        expect(bare.calls.prePass[0]?.selection).toStrictEqual({});
    });

    it('reads the config selection exactly once when the pre-pass runs, and never when it does not', async () => {
        const on = harness({ config: DYNAMIC, selection: { mutate: ['a'] } });
        await executeRun(options(), on.log, on.deps);
        expect(on.calls.selectionReads).toBe(1);
        const off = harness({ selection: { mutate: ['a'] } });
        await executeRun(options({ live: true }), off.log, off.deps);
        expect(off.calls.selectionReads).toBe(0);
    });

    it("hands the pre-pass the config's ignorePatterns, temp dir, incremental file and report files", async () => {
        const selection: MutateSelection = {
            mutate: ['src/**/*.ts'],
            ignorePatterns: ['**', '!src/**/*.ts'],
            tempDirName: 'cfg-tmp',
            incrementalFile: 'cfg/inc.json',
            htmlReporterFileName: 'cfg/r.html',
            jsonReporterFileName: 'cfg/r.json',
        };
        const h = harness({ config: DYNAMIC, selection });
        await executeRun(options(), h.log, h.deps);
        expect(h.calls.prePass[0]?.selection).toStrictEqual(selection);
    });

    it('the --temp-dir flag beats the config tempDirName for the pre-pass and for Stryker', async () => {
        const h = harness({
            config: DYNAMIC,
            selection: { tempDirName: 'cfg-tmp', ignorePatterns: ['x'] },
        });
        await executeRun(options({ live: true, tempDirName: 'flag-tmp' }), h.log, h.deps);
        expect(h.calls.prePass[0]?.selection).toStrictEqual({
            tempDirName: 'flag-tmp',
            ignorePatterns: ['x'],
        });
        expect((h.calls.stryker[0] as { tempDirName?: string }).tempDirName).toBe('flag-tmp');
    });

    it('without --temp-dir the config tempDirName reaches the pre-pass and Stryker gets no override', async () => {
        const h = harness({ config: DYNAMIC, selection: { tempDirName: 'cfg-tmp' } });
        await executeRun(options({ live: true }), h.log, h.deps);
        expect(h.calls.prePass[0]?.selection).toStrictEqual({ tempDirName: 'cfg-tmp' });
        expect('tempDirName' in (h.calls.stryker[0] as object)).toBe(false);
    });

    it('does NOT run the pre-pass when dynamicLLM is off', async () => {
        const h = harness();
        await executeRun(options({ live: true }), h.log, h.deps);
        expect(h.calls.prePass).toStrictEqual([]);
    });

    it('propagates a credentials failure before anything else happens', async () => {
        const h = harness({
            config: DYNAMIC,
            overrides: {
                runDynamicPrePass: () => Promise.reject(new MissingCredentialsError('no key', 'x')),
            },
        });
        await expect(executeRun(options({ live: true }), h.log, h.deps)).rejects.toThrow(
            MissingCredentialsError,
        );
        expect(h.events).toStrictEqual(['read']);
        expect(h.lines.some(l => l.includes('dry-run') || l.includes('completed'))).toBe(false);
    });

    it('propagates a config-read failure without printing anything', async () => {
        const h = harness({
            overrides: { readTargetConfig: () => Promise.reject(new Error('unreadable')) },
        });
        await expect(executeRun(options(), h.log, h.deps)).rejects.toThrow('unreadable');
        expect(h.lines).toStrictEqual([]);
    });
});

describe('executeRun — live run', () => {
    it('heuristics-only: inject, chdir, run Stryker, then report — in that order', async () => {
        const h = harness();
        const result = await executeRun(options({ live: true, concurrency: 3 }), h.log, h.deps);
        expect(h.events).toStrictEqual(['read', 'inject', 'chdir', 'stryker', 'run', 'write']);
        expect(h.calls.chdir).toStrictEqual([PROJECT]);
        expect(h.calls.stryker).toStrictEqual([{ concurrency: 3 }]);
        expect(h.calls.stryker[0]).toBe(result.plan.strykerOptions);
        expect(result.results).toStrictEqual([SURVIVOR]);
        expect(result.plan.live).toBe(true);
    });

    it('injects exactly the plan mutators in the plan mode', async () => {
        const h = harness();
        const result = await executeRun(options({ live: true, mode: 'replace' }), h.log, h.deps);
        expect(h.calls.inject).toHaveLength(1);
        expect(h.calls.inject[0]?.[0]).toStrictEqual(result.plan.injectedMutators);
        expect(h.calls.inject[0]?.[1]).toStrictEqual({ mode: 'replace' });
        const augment = harness();
        await executeRun(options({ live: true }), augment.log, augment.deps);
        expect(augment.calls.inject[0]?.[1]).toStrictEqual({ mode: 'augment' });
    });

    it('injects nothing when there is nothing of ours (both switches off)', async () => {
        const h = harness({ config: BOTH_OFF });
        await executeRun(options({ live: true, mode: 'replace' }), h.log, h.deps);
        expect(h.events).toStrictEqual(['read', 'chdir', 'stryker', 'run', 'write']);
        expect(h.lines[1]).toMatch(/^WARNING: Both heuristics and dynamicLLM are disabled/);
    });

    it('dynamicLLM: pre-pass, then the directive alias with the log, then inject, chdir, run', async () => {
        const h = harness({ config: DYNAMIC_ONLY });
        const result = await executeRun(options({ live: true, mode: 'replace' }), h.log, h.deps);
        expect(h.events).toStrictEqual([
            'read',
            'prepass',
            'alias',
            'inject',
            'chdir',
            'stryker',
            'run',
            'write',
        ]);
        expect(h.calls.alias).toStrictEqual([h.log]);
        expect(h.calls.inject[0]).toStrictEqual([[LLM_MUTATOR], { mode: 'replace' }]);
        expect(result.plan.mode).toBe('replace');
    });

    it('does not install the alias for a heuristics-only live run', async () => {
        const h = harness();
        await executeRun(options({ live: true }), h.log, h.deps);
        expect(h.calls.alias).toStrictEqual([]);
    });

    it('logs the plan, the completion count, the survivors, the summary and nothing else', async () => {
        const h = harness();
        await executeRun(options({ live: true }), h.log, h.deps);
        const report = formatReport([SURVIVOR], { totalUsd: 0, calls: 0 });
        expect(h.lines).toStrictEqual([
            'stryker-llm: project=/proj mode=augment LIVE',
            `injecting ${String(heuristicMutators.length)} heuristic mutator(s): ${heuristicMutators.map(m => m.name).join(', ')}`,
            'stryker-llm: completed with 1 mutant result(s).',
            report.survivorsText,
            report.summaryText,
        ]);
        expect(report.survivorsText).toContain('NumberLiteralValue');
    });

    it('a dynamicLLM run enriches the survivors from the map and reports the pre-pass cost', async () => {
        const h = harness({ config: DYNAMIC_ONLY, results: [LLM_SURVIVOR] });
        await executeRun(options({ live: true }), h.log, h.deps);
        const survivors = h.lines.find(l => l.startsWith('SURVIVORS'))!;
        expect(survivors).toContain(
            '/proj/src/b.ts:2:12  LlmComparison/boundary  hour >= 12 -> hour > 12  (edge)',
        );
        expect(h.lines.at(-1)).toContain('Total LLM cost: $0.50 across 2 calls');
    });

    it('a heuristics-only run reports zero cost and no enrichment', async () => {
        const h = harness({ results: [LLM_SURVIVOR] });
        await executeRun(options({ live: true }), h.log, h.deps);
        expect(h.lines.at(-1)).toContain('Total LLM cost: $0.00 across 0 calls');
        expect(h.lines.find(l => l.startsWith('SURVIVORS'))).not.toContain('boundary');
    });

    it('writes the filtered artifact under <projectDir>/reports/mutation-llm.json', async () => {
        const h = harness();
        await executeRun(options({ live: true }), h.log, h.deps);
        const report = formatReport([SURVIVOR], { totalUsd: 0, calls: 0 });
        expect(h.calls.write).toStrictEqual([
            [resolve(PROJECT, 'reports', 'mutation-llm.json'), filteredReportText(report)],
        ]);
    });

    it('reports an empty result set', async () => {
        const h = harness({ results: [] });
        const result = await executeRun(options({ live: true }), h.log, h.deps);
        expect(result.results).toStrictEqual([]);
        expect(h.lines).toContain('stryker-llm: completed with 0 mutant result(s).');
        expect(h.lines).toContain('SURVIVORS: none — every injected mutant was killed.');
    });

    it('does not write the report when Stryker fails', async () => {
        const h = harness({
            overrides: {
                createStryker: () => ({
                    runMutationTest: () => Promise.reject(new Error('stryker died')),
                }),
            },
        });
        await expect(executeRun(options({ live: true }), h.log, h.deps)).rejects.toThrow(
            'stryker died',
        );
        expect(h.calls.write).toStrictEqual([]);
        expect(h.lines.some(l => l.includes('completed'))).toBe(false);
    });
});

describe('executeRun — over the real reader and the real pre-pass', () => {
    let projectDir = '';
    const reads = globalThis as unknown as Record<string, unknown>;

    beforeEach(async () => {
        projectDir = await mkdtemp(join(tmpdir(), 'stryker-llm-execute-'));
        reads.__strykerLlmHtmlReads = 0;
    });

    afterEach(async () => {
        delete reads.__strykerLlmHtmlReads;
        await rm(projectDir, { recursive: true, force: true });
    });

    /** A real pre-pass whose provider factory records its calls and then fails the test. */
    function realPrePass(created: string[]): RunDeps['runDynamicPrePass'] {
        return input =>
            runDynamicPrePass(
                { ...input, env: {} },
                {
                    createProvider: cfg => {
                        created.push(cfg.provider);
                        throw new Error('the provider factory must not be called');
                    },
                    readSources: () => Promise.resolve([]),
                },
            );
    }

    it.each(ProviderName.options)(
        '--frozen with provider %s: no provider is built and no credentials are needed',
        async provider => {
            const created: string[] = [];
            const h = harness({
                config: { provider, dynamicLLM: { enabled: true } },
                overrides: { runDynamicPrePass: realPrePass(created) },
            });
            await executeRun(options({ projectDir, frozen: true }), h.log, h.deps);
            expect(created).toStrictEqual([]);
            expect(h.lines).toContain(FROZEN_MODE_LINE);
        },
    );

    it('a frozen config (no --frozen flag) builds no provider either, and an unfrozen run builds one', async () => {
        const created: string[] = [];
        const frozen = harness({
            config: { provider: 'anthropic-api', dynamicLLM: { enabled: true, frozen: true } },
            overrides: { runDynamicPrePass: realPrePass(created) },
        });
        await executeRun(options({ projectDir }), frozen.log, frozen.deps);
        expect(created).toStrictEqual([]);

        const unfrozen = harness({
            config: { provider: 'mock', dynamicLLM: { enabled: true } },
            overrides: { runDynamicPrePass: realPrePass(created) },
        });
        await expect(
            executeRun(options({ projectDir }), unfrozen.log, unfrozen.deps),
        ).rejects.toThrow('the provider factory must not be called');
        expect(created).toStrictEqual(['mock']);
    });

    /** A real config file whose `htmlReporter` getter counts its reads, then throws. */
    async function withThrowingGetter(dynamicEnabled: boolean): Promise<RunDeps> {
        await writeFile(
            join(projectDir, 'stryker.config.mjs'),
            `export default {\n` +
                `  llmMutator: { provider: 'mock', dynamicLLM: { enabled: ${String(dynamicEnabled)} } },\n` +
                `  get htmlReporter() {\n` +
                `    globalThis.__strykerLlmHtmlReads += 1;\n` +
                `    throw new Error('htmlReporter getter was read');\n` +
                `  },\n` +
                `};\n`,
        );
        return harness({ overrides: { readTargetConfig } }).deps;
    }

    it('dry run with dynamicLLM off never evaluates the file-selection getters', async () => {
        const deps = await withThrowingGetter(false);
        const result = await executeRun(options({ projectDir }), () => {}, deps);
        expect(result.plan.gate.runDynamicLLM).toBe(false);
        expect(reads.__strykerLlmHtmlReads).toBe(0);
    });

    it('with dynamicLLM on the pre-pass reads the file-selection settings (once)', async () => {
        const deps = await withThrowingGetter(true);
        await expect(executeRun(options({ projectDir }), () => {}, deps)).rejects.toThrow(
            'htmlReporter getter was read',
        );
        expect(reads.__strykerLlmHtmlReads).toBe(1);
    });
});

describe('executeRun helpers', () => {
    it('filteredReportPath is reports/mutation-llm.json under the resolved project dir', () => {
        expect(filteredReportPath('/a/b')).toBe(join('/a/b', 'reports', 'mutation-llm.json'));
        expect(filteredReportPath('rel')).toBe(resolve('rel', 'reports', 'mutation-llm.json'));
    });

    it('filteredReportText is 2-space JSON of the filtered artifact plus a newline', () => {
        const report = formatReport([SURVIVOR], { totalUsd: 0, calls: 0 });
        const text = filteredReportText(report);
        expect(text.endsWith('}\n')).toBe(true);
        expect(text).toBe(`${JSON.stringify(report.filtered, null, 2)}\n`);
        expect(text.startsWith('{\n  "mutants": [\n    {\n      "id": "1"')).toBe(true);
    });

    it('lineWriter appends exactly one newline to each line', () => {
        const written: string[] = [];
        const log = lineWriter(text => written.push(text));
        log('a');
        log('');
        log('b\nc');
        expect(written).toStrictEqual(['a\n', '\n', 'b\nc\n']);
    });
});

describe('writeTextFile', () => {
    let dir = '';

    beforeEach(async () => {
        dir = await mkdtemp(join(tmpdir(), 'stryker-llm-write-'));
    });

    afterEach(async () => {
        await rm(dir, { recursive: true, force: true });
    });

    it('creates missing parent directories and writes UTF-8 text', async () => {
        const path = join(dir, 'reports', 'deep', 'out.json');
        await writeTextFile(path, '{"é": "→"}\n');
        expect(await readFile(path, 'utf8')).toBe('{"é": "→"}\n');
    });

    it('overwrites an existing file in an existing directory', async () => {
        const path = join(dir, 'out.txt');
        await writeTextFile(path, 'first');
        await writeTextFile(path, 'second');
        expect(await readFile(path, 'utf8')).toBe('second');
    });
});
