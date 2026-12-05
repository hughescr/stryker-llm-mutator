/*
 * Offline exact-behaviour tests for the pre-pass orchestration: the precise
 * progress and stop log lines, the per-call yield bookkeeping, the
 * diminishing-returns boundary, abort-signal forwarding, and the cached-first
 * wave scheduling. A canned provider behind a real budgeted wrapper and an
 * in-memory cache; no network, no timers.
 */

import { beforeEach, describe, expect, it } from 'bun:test';

import { llmMutatorConfigSchema, type LlmMutatorConfig } from '../../src/config';
import { CostAccumulator, type ResponseCache } from '../../src/llm/index';
import type { LLMProvider, ProviderRequest, ProviderResult } from '../../src/llm/types';
import { createBudgetedProvider } from '../../src/pipeline/budgeted-provider';
import { runPrePass } from '../../src/pipeline/prepass';
import type { ProposeTarget } from '../../src/pipeline/propose';

function memoryCache(): ResponseCache {
    const store = new Map<string, unknown>();
    return {
        get: (key: string) => Promise.resolve(store.get(key)),
        set: (key: string, entry: unknown) => {
            store.set(key, entry);
            return Promise.resolve();
        },
    } as unknown as ResponseCache;
}

/** A target wrapping a unique `a + 1`; the function name makes each cache key distinct. */
function target(fileName: string, line: number, name: string): ProposeTarget {
    const fn = `function ${name}(a) {\n    return a + 1;\n}`;
    return {
        fileName,
        range: { start: { line, column: 0 }, end: { line, column: 10 } },
        spanText: fn,
        context: fn,
        fileContent: fn,
        spanStartOffset: 0,
        spanEndOffset: fn.length,
    };
}

function cand(replacement: string, tag: string) {
    return { original: 'a + 1', replacement, mutatorTag: tag, rationale: 'r' };
}

function cfg(over: Record<string, unknown> = {}): LlmMutatorConfig {
    return llmMutatorConfigSchema.parse({ dynamicLLM: { enabled: true, ...over } });
}

/**
 * A provider answering each call from `answers` in call order (the last answer
 * repeats), recording every request it receives.
 */
function scripted(
    answers: unknown[][],
    costUsd = 0,
): { provider: LLMProvider; seen: ProviderRequest[] } {
    const seen: ProviderRequest[] = [];
    const provider: LLMProvider = {
        name: 'scripted',
        generate<T>(request: ProviderRequest): Promise<ProviderResult<T>> {
            const candidates = answers[Math.min(seen.length, answers.length - 1)];
            seen.push(request);
            return Promise.resolve({
                value: { candidates } as T,
                costUsd,
                model: 'm',
                cached: false,
            });
        },
    };
    return { provider, seen };
}

describe('runPrePass exact behaviour', () => {
    let cost: CostAccumulator;

    beforeEach(() => {
        cost = new CostAccumulator();
    });

    function budgeted(inner: LLMProvider) {
        return createBudgetedProvider(inner, {
            cache: memoryCache(),
            cost,
            maxCostUsd: 50,
            maxLlmCallsPerRun: 500,
            defaultModel: 'haiku',
        });
    }

    it('logs one exact heartbeat per call with 1-based line, new-candidate yield, running totals and cost', async () => {
        const { provider } = scripted(
            [
                [cand('a - 1', 'dec'), cand('a * 2', 'dec')], // 2 new survivors + 1 new tag
                [cand('a / 2', 'dec')], // 1 new survivor, tag already seen
                [cand('a / 2', 'dec')], // nothing new at all
                [cand('a / 2', 'fresh')], // known survivor, new tag
            ],
            0.5,
        );
        const lines: string[] = [];
        await runPrePass(
            budgeted(provider),
            [
                target('/abs/a.ts', 4, 'fa'),
                target('/abs/a.ts', 9, 'fb'),
                target('/abs/a.ts', 11, 'fc'),
                target('/abs/a.ts', 12, 'fd'),
            ],
            cfg(),
            { cost, log: l => lines.push(l) },
        );
        expect(lines.filter(l => l.includes('pre-pass ['))).toStrictEqual([
            'stryker-llm: pre-pass [1/4] a.ts:5 — +3 cand, 2 total, $0.50',
            'stryker-llm: pre-pass [2/4] a.ts:10 — +1 cand, 3 total, $1.00',
            'stryker-llm: pre-pass [3/4] a.ts:12 — +0 cand, 3 total, $1.50',
            'stryker-llm: pre-pass [4/4] a.ts:13 — +1 cand, 3 total, $2.00',
        ]);
    });

    it('logs the near-equivalent drop reason verbatim in the drop log', async () => {
        const { provider } = scripted([[cand('(a + 1)', 'parens'), cand('a - 1', 'real')]]);
        const result = await runPrePass(budgeted(provider), [target('/abs/a.ts', 0, 'fa')], cfg(), {
            cost,
        });
        const nearEquivalent = result.dropped.filter(d => d.replacement === '(a + 1)');
        expect(nearEquivalent.map(d => d.reason)).toStrictEqual([
            'near-equivalent to original (conservative AST normalization)',
        ]);
    });

    describe('diminishing returns', () => {
        const targets = [
            target('/abs/a.ts', 0, 'fa'),
            target('/abs/a.ts', 1, 'fb'),
            target('/abs/a.ts', 2, 'fc'),
        ];

        it('does NOT stop while the window mean equals the floor, and stops once it falls below, logging both numbers', async () => {
            // Call 1 yields 3 (2 new survivors + 1 new tag); call 2 repeats them: 0.
            const { provider, seen } = scripted([[cand('a - 1', 'dec'), cand('a * 2', 'dec')]]);
            const lines: string[] = [];
            const result = await runPrePass(
                budgeted(provider),
                targets,
                cfg({ diminishingReturns: { window: 1, minYieldPerCall: 3 } }),
                { cost, log: l => lines.push(l) },
            );
            expect(result.stopReason).toBe('diminishing-returns');
            expect(result.callsIssued).toBe(2);
            expect(seen).toHaveLength(2);
            expect(lines.filter(l => l.includes('STOP'))).toStrictEqual([
                'Pre-pass STOP: diminishing returns (window mean 0.000 < 3)',
            ]);
        });

        it('formats a fractional window mean to three decimals', async () => {
            // Window of 2: yields 3 then 0 -> mean 1.5 < 2.
            const { provider } = scripted([[cand('a - 1', 'dec'), cand('a * 2', 'dec')]]);
            const lines: string[] = [];
            await runPrePass(
                budgeted(provider),
                targets,
                cfg({ diminishingReturns: { window: 2, minYieldPerCall: 2 } }),
                { cost, log: l => lines.push(l) },
            );
            expect(lines.filter(l => l.includes('STOP'))).toStrictEqual([
                'Pre-pass STOP: diminishing returns (window mean 1.500 < 2)',
            ]);
        });
    });

    it('forwards the abort signal to every provider call, and none when there is none', async () => {
        const controller = new AbortController();
        const withSignal = scripted([[cand('a - 1', 'dec')]]);
        await runPrePass(budgeted(withSignal.provider), [target('/abs/a.ts', 0, 'fa')], cfg(), {
            cost,
            signal: controller.signal,
        });
        expect(withSignal.seen[0]?.signal).toBe(controller.signal);

        const without = scripted([[cand('a - 1', 'dec')]]);
        await runPrePass(budgeted(without.provider), [target('/abs/a.ts', 0, 'fa')], cfg(), {
            cost: new CostAccumulator(),
        });
        expect(without.seen[0]?.signal).toBeUndefined();
    });

    describe('cached-first scheduling', () => {
        const names = ['fa', 'fb', 'fc', 'fd', 'fe'];
        const targets = names.map((name, k) => target('/abs/a.ts', k, name));

        it('replays cached targets first, then paid ones, each exactly once', async () => {
            const { provider } = scripted([[cand('a - 1', 'dec')]]);
            const lines: string[] = [];
            const cachedNames = new Set(['fa', 'fc', 'fe']);
            const result = await runPrePass(budgeted(provider), targets, cfg(), {
                cost,
                log: l => lines.push(l),
                isCached: t => cachedNames.has(/function (\w+)/.exec(t.spanText)?.[1] ?? ''),
            });
            const beats = lines.filter(l => l.includes('pre-pass ['));
            expect(
                beats.map(l => /\[(\d)\/5\] a\.ts:(\d)/.exec(l)?.slice(1).join(' ')),
            ).toStrictEqual(['1 1', '2 3', '3 5', '4 2', '5 4']);
            expect(result.stopReason).toBe('queue-exhausted');
        });

        it.each([1, 2, 3, 5, 8])(
            'processes every target exactly once in waves of %i',
            async parallelBatches => {
                const { provider, seen } = scripted([[cand('a - 1', 'dec')]]);
                const lines: string[] = [];
                const cachedNames = new Set(['fa', 'fb', 'fc']);
                await runPrePass(budgeted(provider), targets, cfg({ parallelBatches }), {
                    cost,
                    log: l => lines.push(l),
                    isCached: t => cachedNames.has(/function (\w+)/.exec(t.spanText)?.[1] ?? ''),
                });
                expect(seen).toHaveLength(5);
                expect(
                    lines
                        .filter(l => l.includes('pre-pass ['))
                        .map(l => /\[(\d)\/5\]/.exec(l)?.[1]),
                ).toStrictEqual(['1', '2', '3', '4', '5']);
            },
        );

        it('runs the waves over a snapshot of the queue, so growing the given array mid-run adds nothing', async () => {
            const queue = targets.slice(0, 2);
            const { provider, seen } = scripted([[cand('a - 1', 'dec')]]);
            const growing: LLMProvider = {
                name: 'growing',
                generate<T>(request: ProviderRequest): Promise<ProviderResult<T>> {
                    queue.push(target('/abs/a.ts', 9, 'late'));
                    return provider.generate<T>(request);
                },
            };
            const result = await runPrePass(budgeted(growing), queue, cfg(), { cost });
            expect(result.callsIssued).toBe(2);
            expect(seen).toHaveLength(2);
        });

        it('treats every target as paid when there is no probe, and stops the queue at the first stop', async () => {
            const { provider, seen } = scripted([[cand('a - 1', 'dec')]]);
            const capped = createBudgetedProvider(provider, {
                cache: memoryCache(),
                cost,
                maxCostUsd: 50,
                maxLlmCallsPerRun: 2,
                defaultModel: 'haiku',
            });
            const result = await runPrePass(capped, targets, cfg(), { cost });
            expect(result.stopReason).toBe('call-cap');
            expect(result.callsIssued).toBe(2);
            expect(seen).toHaveLength(2);
        });
    });
});
