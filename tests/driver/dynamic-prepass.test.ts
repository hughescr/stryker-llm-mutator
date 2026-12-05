/*
 * Offline unit tests for the shared dynamic-LLM pre-pass step (`runDynamicPrePass`):
 * effective-frozen resolution, the credential fail-fast ORDERING (before any
 * provider is built), the frozen/cache-only provider, forwarding of the project
 * dir / mutate globs / cache dir / budget, and the exact notice lines. The provider
 * and the source reader are injected seams, so nothing touches the network.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { llmMutatorConfigSchema, type LlmMutatorConfig, ProviderName } from '../../src/config';
import {
    type DynamicPrePassSeams,
    EMPTY_MUTATE_LINE,
    FROZEN_MODE_LINE,
    prePassCostLine,
    resolveFrozen,
    runDynamicPrePass,
} from '../../src/driver/dynamic-prepass';
import { MissingCredentialsError, NotImplementedError } from '../../src/driver/gate';
import { type MutateSelection, readMutateSources } from '../../src/driver/read-sources';
import { MockProvider } from '../../src/llm/index';
import { LLM_MUTATOR_NAMES } from '../../src/mutators/llm-mutator';
import type { SourceFileInput } from '../../src/pipeline/targeting';

/** Parse a partial llmMutator block into the fully-defaulted config. */
function config(partial: Record<string, unknown>): LlmMutatorConfig {
    return llmMutatorConfigSchema.parse({
        provider: 'mock',
        cacheDir: '.cache',
        ...partial,
    });
}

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
const FN_B = FN.replace('function classify(', 'function classifyB(').replace(
    'count >= 2',
    'count >= 3',
);
const FILES: SourceFileInput[] = [
    { fileName: '/abs/classify.ts', content: FN },
    { fileName: '/abs/classify-b.ts', content: FN_B },
];
const CANDIDATE = {
    original: 'count = count + 1',
    replacement: 'count = count - 1',
    mutatorTag: 'dec',
    rationale: 'r',
};

/** Recording seams over a MockProvider answering one candidate per call. */
function recordingSeams(files: SourceFileInput[] = FILES, costUsd = 0.02) {
    const inner = new MockProvider({ responder: () => ({ candidates: [CANDIDATE] }), costUsd });
    const created: LlmMutatorConfig[] = [];
    const reads: [string, MutateSelection][] = [];
    const seams: DynamicPrePassSeams = {
        createProvider: cfg => {
            created.push(cfg);
            return inner;
        },
        readSources: (projectDir, selection) => {
            reads.push([projectDir, selection]);
            return Promise.resolve(files);
        },
    };
    return { seams, inner, created, reads };
}

describe('resolveFrozen', () => {
    it.each([
        [undefined, false, false],
        [undefined, true, true],
        [true, false, true],
        [false, true, false],
        [true, true, true],
        [false, false, false],
    ])('override %s over config.frozen %s is %s', (override, configured, expected) => {
        const cfg = config({ dynamicLLM: { enabled: true, frozen: configured } });
        expect(resolveFrozen(override, cfg)).toBe(expected);
    });
});

describe('line builders', () => {
    it('prePassCostLine formats dollars to cents and the call count', () => {
        expect(prePassCostLine({ totalUsd: 1.234, calls: 7 })).toBe(
            'stryker-llm: LLM pre-pass cost $1.23 / 7 calls',
        );
        expect(prePassCostLine({ totalUsd: 0, calls: 0 })).toBe(
            'stryker-llm: LLM pre-pass cost $0.00 / 0 calls',
        );
    });

    it('FROZEN_MODE_LINE is the exact cache-only notice', () => {
        expect(FROZEN_MODE_LINE).toBe(
            'stryker-llm: frozen-set mode (cache-only): re-scoring only already-cached ' +
                'LLM proposals; cache misses yield no mutant — deterministic re-score.',
        );
    });
});

describe('runDynamicPrePass', () => {
    let projectDir = '';

    beforeEach(async () => {
        projectDir = await mkdtemp(join(tmpdir(), 'stryker-llm-prepass-'));
    });

    afterEach(async () => {
        await rm(projectDir, { recursive: true, force: true });
    });

    const run = (
        cfg: LlmMutatorConfig,
        seams: DynamicPrePassSeams,
        extra: { frozen?: boolean; selection?: MutateSelection; env?: Record<string, string> } = {},
    ) => {
        const lines: string[] = [];
        const result = runDynamicPrePass(
            {
                config: cfg,
                projectDir,
                selection: extra.selection ?? {},
                frozen: extra.frozen,
                log: line => lines.push(line),
                env: extra.env ?? {},
            },
            seams,
        );
        return { result, lines };
    };

    describe('credential ordering', () => {
        const sdk = (dynamicLLM: Record<string, unknown>) =>
            config({
                provider: 'anthropic-agent-sdk',
                dynamicLLM: { enabled: true, ...dynamicLLM },
            });

        it('fails fast with MissingCredentialsError BEFORE any provider or source read', async () => {
            const { seams, created, reads } = recordingSeams();
            await expect(run(sdk({}), seams).result).rejects.toThrow(MissingCredentialsError);
            expect(created).toStrictEqual([]);
            expect(reads).toStrictEqual([]);
        });

        it('passes with the credentials present in the injected environment', async () => {
            const { seams, created } = recordingSeams([]);
            const { result } = run(sdk({}), seams, { env: { CLAUDE_CODE_OAUTH_TOKEN: 't' } });
            await result;
            expect(created).toHaveLength(1);
        });

        it('a config-frozen run needs no credentials', async () => {
            const { seams, created } = recordingSeams([]);
            await run(sdk({ frozen: true }), seams).result;
            expect(created).toStrictEqual([]);
        });

        it('the CLI --frozen override (true) waives the credential check for an unfrozen config', async () => {
            const { seams, created } = recordingSeams([]);
            await run(sdk({}), seams, { frozen: true }).result;
            expect(created).toStrictEqual([]);
        });

        it('the CLI override (false) re-imposes the check on a frozen config', async () => {
            const { seams, created } = recordingSeams();
            await expect(
                run(sdk({ frozen: true }), seams, { frozen: false }).result,
            ).rejects.toThrow(MissingCredentialsError);
            expect(created).toStrictEqual([]);
        });

        it('checks nothing for the mock provider', async () => {
            const { seams } = recordingSeams([]);
            await run(config({ dynamicLLM: { enabled: true } }), seams).result;
        });
    });

    describe('frozen (cache-only) provider', () => {
        it.each([
            ['config frozen', { dynamicLLM: { enabled: true, frozen: true } }, undefined],
            ['CLI --frozen', { dynamicLLM: { enabled: true } }, true],
        ])(
            '%s: a cache miss never reaches the inner provider and logs the notice once',
            async (_n, partial, override) => {
                const { seams, inner, created } = recordingSeams();
                const { result, lines } = run(config(partial), seams, { frozen: override });
                const built = await result;
                expect(inner.calls).toStrictEqual([]);
                expect(created).toStrictEqual([]);
                expect(built.map.size).toBe(0);
                expect(built.costSnapshot).toStrictEqual({ totalUsd: 0, calls: 0 });
                expect(lines.filter(l => l === FROZEN_MODE_LINE)).toStrictEqual([FROZEN_MODE_LINE]);
            },
        );

        it('an unfrozen run reaches the inner provider and logs no frozen notice', async () => {
            const { seams, inner } = recordingSeams();
            const { result, lines } = run(config({ dynamicLLM: { enabled: true } }), seams);
            const built = await result;
            expect(inner.calls).toHaveLength(2);
            expect(built.map.size).toBe(2);
            expect(lines).not.toContain(FROZEN_MODE_LINE);
        });

        it('the CLI override (false) un-freezes a frozen config', async () => {
            // Credentials are needed again for a real provider; the mock needs none.
            const { seams, inner } = recordingSeams();
            const { result, lines } = run(
                config({ dynamicLLM: { enabled: true, frozen: true } }),
                seams,
                { frozen: false },
            );
            await result;
            expect(inner.calls).toHaveLength(2);
            expect(lines).not.toContain(FROZEN_MODE_LINE);
        });

        it('serves entries already in the cache when frozen', async () => {
            const cfg = config({ dynamicLLM: { enabled: true } });
            // Warm the cache with one unfrozen run, then replay it frozen.
            const warm = recordingSeams();
            await run(cfg, warm.seams).result;
            const frozen = recordingSeams();
            const built = await run(cfg, frozen.seams, { frozen: true }).result;
            expect(frozen.inner.calls).toStrictEqual([]);
            expect(built.map.size).toBe(2);
            expect(built.costSnapshot.totalUsd).toBe(0);
            expect(frozen.created).toStrictEqual([]);
        });

        it('a frozen run never calls the inner provider even for a listed-but-unreadable cache entry', async () => {
            // A corrupt entry is LISTED by the cache (so targeting treats the function
            // as cached) yet reads as a miss: only the cache-only provider keeps that
            // miss away from the inner provider.
            const cfg = config({ dynamicLLM: { enabled: true } });
            await run(cfg, recordingSeams().seams).result;
            const cacheDir = join(projectDir, '.cache');
            const names = await readdir(cacheDir);
            expect(names.length).toBeGreaterThan(0);
            await Promise.all(names.map(name => writeFile(join(cacheDir, name), 'not json')));

            const frozen = recordingSeams();
            const built = await run(cfg, frozen.seams, { frozen: true }).result;
            expect(frozen.inner.calls).toStrictEqual([]);
            expect(frozen.created).toStrictEqual([]);
            // A miss answers with no candidates (the inert inner would reject otherwise).
            expect(built.map.size).toBe(0);

            // Un-frozen, the same corrupt cache falls through to the inner provider.
            const thawed = recordingSeams();
            await run(cfg, thawed.seams).result;
            expect(thawed.inner.calls).toHaveLength(2);
        });
    });

    describe('a frozen run builds no real provider', () => {
        const ALL_CREDENTIALS = {
            CLAUDE_CODE_OAUTH_TOKEN: 't',
            ANTHROPIC_API_KEY: 'k',
            OPENAI_API_KEY: 'k',
        };

        /** Seams whose provider factory records the call and then fails the test. */
        function forbiddenSeams() {
            const created: LlmMutatorConfig[] = [];
            const seams: DynamicPrePassSeams = {
                createProvider: cfg => {
                    created.push(cfg);
                    throw new Error('the provider factory must not be called in a frozen run');
                },
                readSources: () => Promise.resolve(FILES),
            };
            return { seams, created };
        }

        const providerOf = (provider: string, dynamicLLM: Record<string, unknown>) =>
            config({ provider, model: 'sonnet', dynamicLLM: { enabled: true, ...dynamicLLM } });

        const FROZEN_HOW: [string, boolean, boolean | undefined][] = [
            ['config frozen', true, undefined],
            ['CLI --frozen', false, true],
        ];

        describe.each(ProviderName.options)('provider %s', provider => {
            it.each(FROZEN_HOW)(
                '%s: no provider is built, no credentials are needed, cached mutants are returned',
                async (_how, configFrozen, override) => {
                    // A normal run writes the cache entries first (credentials present).
                    await run(providerOf(provider, {}), recordingSeams().seams, {
                        env: ALL_CREDENTIALS,
                    }).result;

                    // The same config, frozen, with NO credentials in the environment and
                    // a factory that fails the test if it is called.
                    const { seams, created } = forbiddenSeams();
                    const built = await run(providerOf(provider, { frozen: configFrozen }), seams, {
                        frozen: override,
                        env: {},
                    }).result;
                    expect(created).toStrictEqual([]);
                    // The frozen run hits the entries the normal run wrote: the cache key
                    // comes from the config's model, not from any provider instance.
                    expect(built.map.size).toBe(2);
                    expect(built.costSnapshot.totalUsd).toBe(0);
                },
            );

            it('an unfrozen run builds the provider exactly once, from the given config', async () => {
                const { seams, created } = recordingSeams([]);
                const cfg = providerOf(provider, {});
                await run(cfg, seams, { env: ALL_CREDENTIALS }).result;
                expect(created).toStrictEqual([cfg]);
            });
        });

        it('a frozen run does not hit entries written under another model', async () => {
            await run(providerOf('mock', {}), recordingSeams().seams).result;
            const { seams } = forbiddenSeams();
            const other = config({
                provider: 'mock',
                model: 'opus',
                dynamicLLM: { enabled: true, frozen: true },
            });
            expect((await run(other, seams).result).map.size).toBe(0);
        });

        it('the real provider factory is not reached either: anthropic-api (not implemented) runs frozen', async () => {
            // No seams: the real factory would throw NotImplementedError for this provider.
            const lines: string[] = [];
            const built = await runDynamicPrePass({
                config: providerOf('anthropic-api', { frozen: true }),
                projectDir,
                selection: {},
                frozen: undefined,
                log: line => lines.push(line),
                env: {},
            });
            expect(built.map.size).toBe(0);
            expect(lines).toContain(FROZEN_MODE_LINE);
            // Unfrozen, the same config does reach the real factory.
            await expect(
                runDynamicPrePass({
                    config: providerOf('anthropic-api', {}),
                    projectDir,
                    selection: {},
                    frozen: undefined,
                    log: () => {},
                    env: { ANTHROPIC_API_KEY: 'k' },
                }),
            ).rejects.toThrow(NotImplementedError);
        });
    });

    describe('an explicit empty mutate list', () => {
        /** The real source reader over a project holding one function under src/. */
        async function withRealReader() {
            await mkdir(join(projectDir, 'src'), { recursive: true });
            await writeFile(join(projectDir, 'src', 'classify.ts'), FN);
            const recording = recordingSeams();
            const seams: DynamicPrePassSeams = {
                createProvider: recording.seams.createProvider,
                readSources: readMutateSources,
            };
            return { ...recording, seams };
        }

        it('selects no files, proposes nothing and says so once', async () => {
            const { seams, inner } = await withRealReader();
            const { result, lines } = run(config({ dynamicLLM: { enabled: true } }), seams, {
                selection: { mutate: [] },
            });
            const built = await result;
            expect(built.map.size).toBe(0);
            expect(inner.calls).toStrictEqual([]);
            expect(lines.filter(l => l === EMPTY_MUTATE_LINE)).toStrictEqual([EMPTY_MUTATE_LINE]);
        });

        it.each([
            ['no mutate setting (the default src/**/*.ts)', {}],
            ['a non-empty mutate', { mutate: ['src/**/*.ts'] }],
        ] as [string, MutateSelection][])(
            '%s selects the files and logs no notice',
            async (_n, selection) => {
                const { seams, inner } = await withRealReader();
                const { result, lines } = run(config({ dynamicLLM: { enabled: true } }), seams, {
                    selection,
                });
                expect((await result).map.size).toBe(1);
                expect(inner.calls).toHaveLength(1);
                expect(lines).not.toContain(EMPTY_MUTATE_LINE);
            },
        );

        it('EMPTY_MUTATE_LINE is the exact notice', () => {
            expect(EMPTY_MUTATE_LINE).toBe(
                'stryker-llm: the Stryker config\'s "mutate" is an empty list: no files are ' +
                    'selected, so the LLM pre-pass proposes nothing.',
            );
        });
    });

    describe('forwarding', () => {
        it('reads sources from the project dir with the given selection, unchanged', async () => {
            const { seams, reads } = recordingSeams([]);
            const selection: MutateSelection = {
                mutate: ['src/a.ts', 'src/b.ts'],
                ignorePatterns: ['**', '!src/**'],
                tempDirName: 'tmp',
                incrementalFile: 'inc.json',
                htmlReporterFileName: 'r.html',
                jsonReporterFileName: 'r.json',
            };
            await run(config({ dynamicLLM: { enabled: true } }), seams, { selection }).result;
            expect(reads).toStrictEqual([[projectDir, selection]]);
            expect(reads[0]?.[1]).toBe(selection);
        });

        it('passes an empty selection through unchanged', async () => {
            const { seams, reads } = recordingSeams([]);
            await run(config({ dynamicLLM: { enabled: true } }), seams).result;
            expect(reads).toStrictEqual([[projectDir, {}]]);
        });

        it('reads with an empty selection (all defaults) when given no selection at all', async () => {
            const { seams, reads } = recordingSeams([]);
            await runDynamicPrePass(
                {
                    config: config({ dynamicLLM: { enabled: true } }),
                    projectDir,
                    frozen: undefined,
                    log: () => {},
                    env: {},
                },
                seams,
            );
            expect(reads).toStrictEqual([[projectDir, {}]]);
        });

        it('constructs the provider from the config it was given', async () => {
            const { seams, created } = recordingSeams([]);
            const cfg = config({ dynamicLLM: { enabled: true } });
            await run(cfg, seams).result;
            expect(created).toStrictEqual([cfg]);
        });

        it('resolves the cache dir against the project dir', async () => {
            const { seams } = recordingSeams();
            await run(config({ dynamicLLM: { enabled: true }, cacheDir: 'rel/cache' }), seams)
                .result;
            expect((await readdir(join(projectDir, 'rel', 'cache'))).length).toBeGreaterThan(0);
        });

        it('keys the map by absolute file name and logs through the given sink', async () => {
            const { seams } = recordingSeams();
            const { result, lines } = run(config({ dynamicLLM: { enabled: true } }), seams);
            const built = await result;
            expect([...built.map.keys()].toSorted()).toStrictEqual([
                '/abs/classify-b.ts',
                '/abs/classify.ts',
            ]);
            expect(built.mutators.map(m => m.name)).toStrictEqual([...LLM_MUTATOR_NAMES]);
            expect(lines.some(l => l.startsWith('LLM pre-pass:'))).toBe(true);
        });

        it('relative file names resolve against the project dir', async () => {
            const { seams } = recordingSeams([{ fileName: 'rel/classify.ts', content: FN }]);
            const built = await run(config({ dynamicLLM: { enabled: true } }), seams).result;
            expect([...built.map.keys()]).toStrictEqual([join(projectDir, 'rel', 'classify.ts')]);
        });

        it('enforces the cost ceiling and the call cap through the budgeted provider', async () => {
            const ceiling = recordingSeams();
            const stopped = await run(
                config({ dynamicLLM: { enabled: true, budget: { maxCostUsd: 0.01 } } }),
                ceiling.seams,
            ).result;
            expect(ceiling.inner.calls).toHaveLength(1);
            expect(stopped.costSnapshot.calls).toBe(1);

            const capped = recordingSeams();
            await run(
                config({ dynamicLLM: { enabled: true, budget: { maxLlmCallsPerRun: 1 } } }),
                capped.seams,
            ).result;
            expect(capped.inner.calls).toHaveLength(1);
        });
    });
});
