/*
 * Offline unit tests for the budget-enforcing, cache-backed provider wrapper.
 *
 * Uses a real {@link CostAccumulator}, a real temp-dir {@link ResponseCache}, and
 * a {@link MockProvider} returning synthetic cost + canned values — no network.
 * Asserts: cache hit returns $0 + cached and never calls the inner provider;
 * cache miss delegates, records cost, and stores; the dollar ceiling and the
 * call cap each throw BudgetExceededError BETWEEN calls; the request cacheKey is
 * honored over the content-addressed default.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CostAccumulator, MockProvider, ResponseCache } from '../../src/llm/index';
import {
    BudgetExceededError,
    createBudgetedProvider,
    createUnreachableProvider,
} from '../../src/pipeline/budgeted-provider';
import type { JsonSchema, LLMProvider, ProviderRequest } from '../../src/llm/types';

const SCHEMA: JsonSchema = { type: 'object' };

function req(over: Partial<ProviderRequest> = {}): ProviderRequest {
    return { prompt: 'p', schema: SCHEMA, ...over };
}

describe('createBudgetedProvider', () => {
    let dir: string;
    let cache: ResponseCache;
    let cost: CostAccumulator;

    beforeEach(async () => {
        dir = await mkdtemp(join(tmpdir(), 'stryker-llm-budget-'));
        cache = new ResponseCache(dir);
        cost = new CostAccumulator();
    });

    afterEach(async () => {
        await rm(dir, { recursive: true, force: true });
    });

    function wrap(
        inner: LLMProvider,
        over: Partial<Parameters<typeof createBudgetedProvider>[1]> = {},
    ) {
        return createBudgetedProvider(inner, {
            cache,
            cost,
            maxCostUsd: 5,
            maxLlmCallsPerRun: 500,
            defaultModel: 'claude-haiku-4-5',
            ...over,
        });
    }

    it('exposes a budgeted name wrapping the inner provider', () => {
        const p = wrap(new MockProvider({ responder: () => ({ ok: true }) }));
        expect(p.name).toBe('budgeted(mock)');
    });

    it('MISS: delegates, records the real cost, and stores the entry', async () => {
        const inner = new MockProvider({ responder: () => ({ v: 1 }), costUsd: 0.5 });
        const p = wrap(inner);

        const result = await p.generate(req());
        expect(result.value).toEqual({ v: 1 });
        expect(result.costUsd).toBe(0.5);
        expect(cost.snapshot()).toEqual({ totalUsd: 0.5, calls: 1 });
        expect(inner.calls).toHaveLength(1);
    });

    it('HIT: a second call with the same content returns $0 cached and does NOT hit the inner provider', async () => {
        const inner = new MockProvider({ responder: () => ({ v: 2 }), costUsd: 0.5, model: 'm1' });
        const p = wrap(inner);

        await p.generate(req());
        const second = await p.generate(req());

        expect(second.cached).toBe(true);
        expect(second.costUsd).toBe(0);
        expect(second.value).toEqual({ v: 2 });
        expect(second.model).toBe('m1');
        // The inner provider was called exactly once (the first, MISS, call).
        expect(inner.calls).toHaveLength(1);
        // Both calls are counted; only the first cost money.
        expect(cost.snapshot()).toEqual({ totalUsd: 0.5, calls: 2 });
    });

    it('MISS: changed system instructions do not reuse a cached response', async () => {
        const inner = new MockProvider({ responder: () => ({ v: 7 }), costUsd: 0.5 });
        const p = wrap(inner);

        await p.generate(req({ system: 'first instructions' }));
        const same = await p.generate(req({ system: 'first instructions' }));
        const changed = await p.generate(req({ system: 'changed instructions' }));

        expect(same.cached).toBe(true);
        expect(changed.cached).toBe(false);
        expect(inner.calls).toHaveLength(2);
    });

    it('honors a request-supplied cacheKey over the content-addressed default', async () => {
        const inner = new MockProvider({ responder: () => ({ v: 3 }), costUsd: 0.1 });
        const p = wrap(inner);

        await p.generate(req({ cacheKey: 'fixed-key', prompt: 'first' }));
        // Different prompt but SAME explicit cacheKey → hit.
        const second = await p.generate(req({ cacheKey: 'fixed-key', prompt: 'second' }));
        expect(second.cached).toBe(true);
        expect(inner.calls).toHaveLength(1);
    });

    it('throws BudgetExceededError (maxCostUsd) BETWEEN calls once the ceiling is crossed', async () => {
        const inner = new MockProvider({ responder: () => ({ v: 4 }), costUsd: 3 });
        const p = wrap(inner, { maxCostUsd: 5 });

        await p.generate(req({ prompt: 'a' })); // total 3
        await p.generate(req({ prompt: 'b' })); // total 6 — now over

        let thrown: unknown;
        try {
            await p.generate(req({ prompt: 'c' })); // checked BEFORE spending → throws
        } catch (error) {
            thrown = error;
        }
        expect(thrown).toBeInstanceOf(BudgetExceededError);
        expect((thrown as BudgetExceededError).reason).toBe('maxCostUsd');
        expect((thrown as BudgetExceededError).snapshot.totalUsd).toBe(6);
        // The inner provider was only called twice (the third was blocked).
        expect(inner.calls).toHaveLength(2);
    });

    it('throws BudgetExceededError (maxLlmCallsPerRun) once the call cap is reached', async () => {
        const inner = new MockProvider({ responder: () => ({ v: 5 }), costUsd: 0 });
        const p = wrap(inner, { maxLlmCallsPerRun: 1 });

        await p.generate(req({ prompt: 'a' })); // calls → 1
        let thrown: unknown;
        try {
            await p.generate(req({ prompt: 'b' })); // calls already 1 ≥ cap → throws
        } catch (error) {
            thrown = error;
        }
        expect(thrown).toBeInstanceOf(BudgetExceededError);
        expect((thrown as BudgetExceededError).reason).toBe('maxLlmCallsPerRun');
    });

    describe('createUnreachableProvider (the inert inner of a frozen run)', () => {
        it('has a fixed name, so a frozen wrapper names itself frozen(unreachable)', () => {
            expect(createUnreachableProvider().name).toBe('unreachable');
            expect(wrap(createUnreachableProvider(), { cacheOnly: true }).name).toBe(
                'frozen(unreachable)',
            );
        });

        it('rejects with a clear internal error if a call ever reaches it', async () => {
            await expect(createUnreachableProvider().generate(req())).rejects.toThrow(
                'internal error: a frozen (cache-only) run reached the LLM provider; ' +
                    'the cache-only wrapper must answer every call itself.',
            );
        });

        it('is never reached by a cache-only wrapper, on a hit or a miss', async () => {
            const warm = wrap(new MockProvider({ responder: () => ({ v: 1 }), costUsd: 0.1 }));
            await warm.generate(req({ prompt: 'seed' }));
            const frozen = wrap(createUnreachableProvider(), { cacheOnly: true });
            const hit = await frozen.generate<{ v: number }>(req({ prompt: 'seed' }));
            expect(hit.value).toEqual({ v: 1 });
            const miss = await frozen.generate<{ candidates: unknown[] }>(req({ prompt: 'other' }));
            expect(miss.value).toEqual({ candidates: [] });
        });
    });

    describe('frozen-set / cache-only mode', () => {
        it('names itself frozen(inner) when cacheOnly is set', () => {
            const p = wrap(new MockProvider({ responder: () => ({ candidates: [] }) }), {
                cacheOnly: true,
            });
            expect(p.name).toBe('frozen(mock)');
        });

        it('MISS: returns empty candidates, records a $0 call, and never calls the inner provider', async () => {
            const inner = new MockProvider({
                responder: () => ({ candidates: [{ x: 1 }] }),
                costUsd: 0.5,
            });
            const p = wrap(inner, { cacheOnly: true });

            const result = await p.generate<{ candidates: unknown[] }>(req());
            // Empty-candidates shape: the propose schema admits minItems 0.
            expect(result.value).toEqual({ candidates: [] });
            expect(result.costUsd).toBe(0);
            expect(result.cached).toBe(true);
            // The inner provider was NOT called, and nothing was written to cache.
            expect(inner.calls).toHaveLength(0);
            // The call COUNT advances (one $0 call), so diminishing-returns sees it.
            expect(cost.snapshot()).toEqual({ totalUsd: 0, calls: 1 });
            // A subsequent identical call is STILL a miss (no cache write happened).
            const again = await p.generate<{ candidates: unknown[] }>(req());
            expect(again.value).toEqual({ candidates: [] });
            expect(inner.calls).toHaveLength(0);
        });

        it('HIT: returns the cached value at $0 even in cacheOnly mode', async () => {
            // Pre-seed the cache via a NON-frozen wrapper, then read it back frozen.
            const inner = new MockProvider({
                responder: () => ({ candidates: [{ v: 9 }] }),
                costUsd: 0.2,
                model: 'm9',
            });
            const warm = wrap(inner);
            await warm.generate(req({ prompt: 'seed' }));
            expect(inner.calls).toHaveLength(1);

            const frozen = wrap(inner, { cacheOnly: true });
            const hit = await frozen.generate<{ candidates: unknown[] }>(req({ prompt: 'seed' }));
            expect(hit.cached).toBe(true);
            expect(hit.costUsd).toBe(0);
            expect(hit.value).toEqual({ candidates: [{ v: 9 }] });
            // Still only the one (seeding) inner call — the frozen read hit cache.
            expect(inner.calls).toHaveLength(1);
        });

        it('NEVER throws a budget error in cacheOnly mode (every call is $0)', async () => {
            const inner = new MockProvider({ responder: () => ({ candidates: [] }), costUsd: 99 });
            // Even with a $0 ceiling, frozen misses are free and must not trip it.
            const p = wrap(inner, { cacheOnly: true, maxCostUsd: 0.0001, maxLlmCallsPerRun: 1 });
            await p.generate(req({ prompt: 'a' }));
            // A second call would exceed the call cap in normal mode, but cacheOnly
            // short-circuits before the ceiling check.
            const second = await p.generate<{ candidates: unknown[] }>(req({ prompt: 'b' }));
            expect(second.value).toEqual({ candidates: [] });
            expect(inner.calls).toHaveLength(0);
        });
    });

    it('reconstructs rawText from a cached entry when present', async () => {
        const inner = new MockProvider({ responder: () => ({ v: 6 }), costUsd: 0.1 });
        // Pre-seed a cache entry that carries rawText, keyed by the default content key.
        const p = wrap(inner);
        const request = req({ prompt: 'with-raw' });
        // First call stores WITHOUT rawText (mock omits it); seed one manually instead.
        await p.generate(request);
        // Manually overwrite the stored entry to include rawText, then re-read.
        const { computeCacheKey } = await import('../../src/llm/index');
        const key = computeCacheKey({
            model: 'claude-haiku-4-5',
            prompt: 'with-raw',
            schema: SCHEMA,
        });
        await cache.set(key, { value: { v: 6 }, costUsd: 0.1, model: 'm', rawText: 'RAW' });

        const hit = await p.generate(request);
        expect(hit.cached).toBe(true);
        expect(hit.rawText).toBe('RAW');
    });
});

describe('createBudgetedProvider — fingerprint-keyed entries + paid-call cap', () => {
    let dir: string;
    let cache: ResponseCache;
    let cost: CostAccumulator;

    beforeEach(async () => {
        dir = await mkdtemp(join(tmpdir(), 'stryker-llm-budget-fp-'));
        cache = new ResponseCache(dir);
        cost = new CostAccumulator();
    });

    afterEach(async () => {
        await rm(dir, { recursive: true, force: true });
    });

    function wrap(
        inner: MockProvider,
        over: Partial<Parameters<typeof createBudgetedProvider>[1]> = {},
    ) {
        return createBudgetedProvider(inner, {
            cache,
            cost,
            maxCostUsd: 5,
            maxLlmCallsPerRun: 500,
            defaultModel: 'claude-haiku-4-5',
            ...over,
        });
    }

    it('writes the request cacheMeta onto a NEW entry (and omits it when absent)', async () => {
        const inner = new MockProvider({ responder: () => ({ v: 1 }), costUsd: 0.1 });
        const p = wrap(inner);
        const meta = { fingerprint: 'a'.repeat(64), fileName: '/abs/a.ts', functionName: 'f' };

        await p.generate(req({ cacheKey: 'with-meta', cacheMeta: meta }));
        expect((await cache.get('with-meta'))?.meta).toEqual(meta);

        await p.generate(req({ cacheKey: 'no-meta', prompt: 'other' }));
        expect((await cache.get('no-meta'))?.meta).toBeUndefined();
    });

    it('counts ONLY paid (uncached) calls toward maxLlmCallsPerRun — free hits never exhaust it', async () => {
        const inner = new MockProvider({ responder: () => ({ v: 2 }), costUsd: 0 });
        const p = wrap(inner, { maxLlmCallsPerRun: 2 });

        await p.generate(req({ prompt: 'a' })); // paid 1
        // Three FREE hits on the same key: the accumulator's call count climbs to
        // 4 (hits are still recorded calls), but none of them is a paid call.
        await p.generate(req({ prompt: 'a' }));
        await p.generate(req({ prompt: 'a' }));
        await p.generate(req({ prompt: 'a' }));
        expect(cost.calls).toBe(4);

        await p.generate(req({ prompt: 'b' })); // paid 2 — still allowed
        expect(inner.calls).toHaveLength(2);

        let thrown: unknown;
        try {
            await p.generate(req({ prompt: 'c' })); // paid 3 would exceed the cap of 2
        } catch (error) {
            thrown = error;
        }
        expect(thrown).toBeInstanceOf(BudgetExceededError);
        expect((thrown as BudgetExceededError).reason).toBe('maxLlmCallsPerRun');
    });
});
