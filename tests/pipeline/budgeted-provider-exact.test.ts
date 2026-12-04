/*
 * Offline exact-behaviour tests for the budget wrapper: the precise error text,
 * the logged hit/miss notes, the inclusive dollar-ceiling boundary, and the exact
 * shape of what is stored and returned. Real CostAccumulator + temp-dir cache;
 * the inner provider is a hand-rolled stub (no network).
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CostAccumulator, ResponseCache } from '../../src/llm/index';
import type { LLMProvider, JsonSchema, ProviderRequest, ProviderResult } from '../../src/llm/types';
import { BudgetExceededError, createBudgetedProvider } from '../../src/pipeline/budgeted-provider';

const SCHEMA: JsonSchema = { type: 'object' };
const KEY = 'abcdefghijklmnopqrstuvwxyz';

function req(over: Partial<ProviderRequest> = {}): ProviderRequest {
    return { prompt: 'p', schema: SCHEMA, cacheKey: KEY, ...over };
}

/** An inner provider returning a fixed result and counting its calls. */
function stub(result: Partial<ProviderResult<unknown>> = {}): LLMProvider & { count: number } {
    const inner = {
        name: 'stub',
        count: 0,
        generate<T>(): Promise<ProviderResult<T>> {
            inner.count += 1;
            return Promise.resolve({
                value: { v: 1 } as T,
                costUsd: 0.25,
                model: 'served',
                cached: false,
                ...result,
            } as ProviderResult<T>);
        },
    };
    return inner;
}

describe('budget wrapper exact behaviour', () => {
    let dir: string;
    let cache: ResponseCache;
    let cost: CostAccumulator;
    let notes: string[];

    beforeEach(async () => {
        dir = await mkdtemp(join(tmpdir(), 'stryker-llm-budget-exact-'));
        cache = new ResponseCache(dir);
        cost = new CostAccumulator();
        notes = [];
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
            defaultModel: 'default-model',
            log: line => notes.push(line),
            ...over,
        });
    }

    it('describes a tripped dollar ceiling with the snapshot in its message', async () => {
        const p = wrap(stub({ costUsd: 6.123456 }));
        await p.generate(req({ cacheKey: 'one' }));
        const error = await p.generate(req({ cacheKey: 'two' })).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(BudgetExceededError);
        const e = error as BudgetExceededError;
        expect(e.name).toBe('BudgetExceededError');
        expect(e.reason).toBe('maxCostUsd');
        expect(e.message).toBe(
            'LLM budget ceiling reached (maxCostUsd): $6.1235 across 1 call(s).',
        );
        expect(e.snapshot).toStrictEqual({ totalUsd: 6.123456, calls: 1 });
    });

    it('describes a tripped call cap with the snapshot in its message', async () => {
        const p = wrap(stub({ costUsd: 0.5 }), { maxLlmCallsPerRun: 1 });
        await p.generate(req({ cacheKey: 'one' }));
        const error = await p.generate(req({ cacheKey: 'two' })).catch((e: unknown) => e);
        expect((error as BudgetExceededError).message).toBe(
            'LLM budget ceiling reached (maxLlmCallsPerRun): $0.5000 across 1 call(s).',
        );
    });

    it('trips the dollar ceiling when spend EQUALS it, but not just below', async () => {
        const inner = stub({ costUsd: 3 });
        const exact = wrap(inner, { maxCostUsd: 3 });
        await exact.generate(req({ cacheKey: 'a' }));
        await expect(exact.generate(req({ cacheKey: 'b' }))).rejects.toBeInstanceOf(
            BudgetExceededError,
        );
        expect(inner.count).toBe(1);

        const below = stub({ costUsd: 2.99 });
        const roomy = wrap(below, { maxCostUsd: 3, cost: new CostAccumulator() });
        await roomy.generate(req({ cacheKey: 'c' }));
        await roomy.generate(req({ cacheKey: 'd' }));
        expect(below.count).toBe(2);
    });

    it('checks the dollar ceiling before the call cap', async () => {
        const p = wrap(stub({ costUsd: 9 }), { maxCostUsd: 1, maxLlmCallsPerRun: 1 });
        await p.generate(req({ cacheKey: 'a' }));
        const error = await p.generate(req({ cacheKey: 'b' })).catch((e: unknown) => e);
        expect((error as BudgetExceededError).reason).toBe('maxCostUsd');
    });

    it('logs a cache hit with the first 12 key characters and returns the exact cached result', async () => {
        await cache.set(KEY, { value: { v: 9 }, costUsd: 4, model: 'old-model' });
        const inner = stub();
        const result = await wrap(inner).generate(req());
        expect(notes).toStrictEqual(['cache hit (abcdefghijkl…) — $0.00']);
        expect(result).toStrictEqual({
            value: { v: 9 },
            costUsd: 0,
            model: 'old-model',
            cached: true,
        });
        expect(inner.count).toBe(0);
        expect(cost.snapshot()).toStrictEqual({ totalUsd: 0, calls: 1 });
    });

    it('includes rawText on a hit only when the entry carries it', async () => {
        await cache.set('with-raw', { value: 1, costUsd: 0, model: 'm', rawText: 'RAW' });
        await cache.set('no-raw', { value: 1, costUsd: 0, model: 'm' });
        const p = wrap(stub());
        expect(await p.generate(req({ cacheKey: 'with-raw' }))).toStrictEqual({
            value: 1,
            costUsd: 0,
            model: 'm',
            cached: true,
            rawText: 'RAW',
        });
        expect(await p.generate(req({ cacheKey: 'no-raw' }))).toStrictEqual({
            value: 1,
            costUsd: 0,
            model: 'm',
            cached: true,
        });
    });

    it('logs a frozen miss and returns the exact empty-candidates result', async () => {
        const inner = stub();
        const result = await wrap(inner, { cacheOnly: true }).generate(req());
        expect(notes).toStrictEqual(['frozen miss (abcdefghijkl…) — $0.00, no candidates']);
        expect(result).toStrictEqual({
            value: { candidates: [] },
            costUsd: 0,
            model: 'default-model',
            cached: true,
        });
        expect(inner.count).toBe(0);
        expect(await cache.get(KEY)).toBeUndefined();
        expect(cost.snapshot()).toStrictEqual({ totalUsd: 0, calls: 1 });
    });

    it('stores rawText and meta on a new entry exactly when present, and returns the inner result untouched', async () => {
        const meta = { fingerprint: 'f'.repeat(64), fileName: '/a.ts', functionName: 'fn' };
        const p = wrap(stub({ rawText: 'RAW TEXT' }));
        const result = await p.generate(req({ cacheKey: 'full', cacheMeta: meta }));
        expect(result).toStrictEqual({
            value: { v: 1 },
            costUsd: 0.25,
            model: 'served',
            cached: false,
            rawText: 'RAW TEXT',
        });
        expect(JSON.parse(await readFile(join(dir, 'full.json'), 'utf8'))).toStrictEqual({
            value: { v: 1 },
            costUsd: 0.25,
            model: 'served',
            rawText: 'RAW TEXT',
            meta,
        });

        await wrap(stub()).generate(req({ cacheKey: 'bare' }));
        expect(JSON.parse(await readFile(join(dir, 'bare.json'), 'utf8'))).toStrictEqual({
            value: { v: 1 },
            costUsd: 0.25,
            model: 'served',
        });
    });

    it('derives the content key from the request model, then the default model', async () => {
        const inner = stub();
        const p = wrap(inner);
        const base = { prompt: 'p', schema: SCHEMA, system: 'sys' };
        await p.generate(base);
        await p.generate({ ...base, model: 'other' });
        await p.generate(base);
        await p.generate({ ...base, model: 'other' });
        expect(inner.count).toBe(2);
        expect((await cache.keys()).size).toBe(2);
    });

    it('keys on system instructions and schema as well as the prompt', async () => {
        const inner = stub();
        const p = wrap(inner);
        const base = { prompt: 'p', schema: SCHEMA };
        await p.generate(base);
        await p.generate({ ...base, system: 'sys' });
        await p.generate({ ...base, schema: { type: 'array' } });
        expect(inner.count).toBe(3);
    });
});
