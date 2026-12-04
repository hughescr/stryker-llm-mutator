/*
 * Offline unit tests for the `llmMutator` config schema (functional-architecture
 * §6). These pin the two switch blocks added for M1/M2 — `heuristics` (default
 * ON) and `dynamicLLM` (default OFF) — plus the defaulting behaviour that makes
 * an empty `llmMutator: {}` parse to a complete, usable, heuristics-only config.
 * Pure zod parsing; no network, no Stryker.
 */

import { describe, expect, it } from 'bun:test';

import {
    DEFAULT_MODEL,
    HeuristicOperator,
    llmMutatorConfigSchema,
    type LlmMutatorConfig,
    ProviderName,
    Stage3Mode,
} from '../src/config';

describe('llmMutatorConfigSchema — empty block defaults', () => {
    it('parses an empty {} to heuristics-on / dynamicLLM-off with all defaults', () => {
        const cfg: LlmMutatorConfig = llmMutatorConfigSchema.parse({});

        // Top-level (unchanged) defaults still apply.
        expect(cfg.provider).toBe('anthropic-agent-sdk');
        expect(DEFAULT_MODEL).toBe('haiku');
        expect(cfg.model).toBe('haiku');
        expect(cfg.cacheDir).toBe('.stryker-llm-cache');

        // OpenAI-compatible provider knobs: real OpenAI root, json-mode on, no pricing.
        expect(cfg.openAiBaseUrl).toBe('https://api.openai.com/v1');
        expect(cfg.openAiJsonMode).toBe(true);
        expect(cfg.openAiPricing).toBeUndefined();

        // Heuristics: ON by default, empty allow-list (= all), skipUncovered on.
        expect(cfg.heuristics.enabled).toBe(true);
        expect(cfg.heuristics.operators).toEqual([]);
        expect(cfg.heuristics.skipUncovered).toBe(true);

        // DynamicLLM: OFF by default, with all nested sub-block defaults filled.
        expect(cfg.dynamicLLM.enabled).toBe(false);
        expect(cfg.dynamicLLM.targeting.topSpansPerFile).toBe(10);
        expect(cfg.dynamicLLM.targeting.minRiskScore).toBe(1);
        expect(cfg.dynamicLLM.targeting.requireCoverage).toBe(true);
        expect(cfg.dynamicLLM.budget.maxCandidatesPerFile).toBe(20);
        expect(cfg.dynamicLLM.budget.maxLlmCallsPerRun).toBe(500);
        expect(cfg.dynamicLLM.budget.maxCostUsd).toBe(5);
        expect(cfg.dynamicLLM.diminishingReturns.window).toBe(20);
        expect(cfg.dynamicLLM.diminishingReturns.minYieldPerCall).toBe(0.1);

        // Frozen-set / CI-gating mode is OFF by default (the live network path).
        expect(cfg.dynamicLLM.frozen).toBe(false);
    });

    it('fills the inner heuristics/dynamicLLM defaults when the blocks are absent entirely', () => {
        // Same outcome whether the blocks are `{}` or simply omitted — `.prefault({})`.
        const cfg = llmMutatorConfigSchema.parse({ provider: 'mock' });
        expect(cfg.heuristics.enabled).toBe(true);
        expect(cfg.dynamicLLM.enabled).toBe(false);
    });
});

describe('llmMutatorConfigSchema — heuristics block', () => {
    it('accepts a populated operators allow-list of valid catalog names', () => {
        const cfg = llmMutatorConfigSchema.parse({
            heuristics: { operators: ['NumberLiteralValue', 'CallArgumentTweak'] },
        });
        expect(cfg.heuristics.operators).toEqual(['NumberLiteralValue', 'CallArgumentTweak']);
        // Other fields still defaulted.
        expect(cfg.heuristics.enabled).toBe(true);
        expect(cfg.heuristics.skipUncovered).toBe(true);
    });

    it('honors an explicit heuristics.enabled = false', () => {
        const cfg = llmMutatorConfigSchema.parse({ heuristics: { enabled: false } });
        expect(cfg.heuristics.enabled).toBe(false);
    });

    it('rejects unknown and removed operator names (closed allow-list)', () => {
        expect(() =>
            llmMutatorConfigSchema.parse({ heuristics: { operators: ['NotARealOperator'] } }),
        ).toThrow();
        expect(() =>
            llmMutatorConfigSchema.parse({ heuristics: { operators: ['OptionalChainForce'] } }),
        ).toThrow();
        expect(() =>
            llmMutatorConfigSchema.parse({ heuristics: { operators: ['EarlyReturnInjection'] } }),
        ).toThrow();
        expect(() =>
            llmMutatorConfigSchema.parse({ heuristics: { operators: ['TernaryBranchSwap'] } }),
        ).toThrow();
        for (const removed of [
            'BoundaryOffByOne',
            'ComparisonBoundaryShift',
            'DefaultParamValueTweak',
            'FallbackOperandSubstitution',
        ]) {
            expect(() =>
                llmMutatorConfigSchema.parse({ heuristics: { operators: [removed] } }),
            ).toThrow();
        }
    });
});

describe('llmMutatorConfigSchema — dynamicLLM block', () => {
    it('accepts enabling dynamicLLM with overridden budget caps', () => {
        const cfg = llmMutatorConfigSchema.parse({
            dynamicLLM: { enabled: true, budget: { maxCostUsd: 2 } },
        });
        expect(cfg.dynamicLLM.enabled).toBe(true);
        expect(cfg.dynamicLLM.budget.maxCostUsd).toBe(2);
        // Other budget fields still defaulted.
        expect(cfg.dynamicLLM.budget.maxLlmCallsPerRun).toBe(500);
    });

    it('rejects a non-positive maxCostUsd', () => {
        expect(() =>
            llmMutatorConfigSchema.parse({ dynamicLLM: { budget: { maxCostUsd: 0 } } }),
        ).toThrow();
    });

    it('honors an explicit dynamicLLM.frozen = true (CI cache-only gate)', () => {
        const cfg = llmMutatorConfigSchema.parse({ dynamicLLM: { enabled: true, frozen: true } });
        expect(cfg.dynamicLLM.frozen).toBe(true);
    });
});

describe('llmMutatorConfigSchema — OpenAI-compatible provider knobs', () => {
    it('accepts a custom (versionless) openAiBaseUrl for a local server', () => {
        const cfg = llmMutatorConfigSchema.parse({ openAiBaseUrl: 'http://10.0.230.76:1234' });
        expect(cfg.openAiBaseUrl).toBe('http://10.0.230.76:1234');
    });

    it('rejects an openAiBaseUrl that is not a URL', () => {
        expect(() => llmMutatorConfigSchema.parse({ openAiBaseUrl: 'not a url' })).toThrow();
    });

    it('honors an explicit openAiJsonMode = false (prompt-mode fallback)', () => {
        const cfg = llmMutatorConfigSchema.parse({ openAiJsonMode: false });
        expect(cfg.openAiJsonMode).toBe(false);
    });

    it('accepts metered openAiPricing in dollars per million tokens', () => {
        const cfg = llmMutatorConfigSchema.parse({
            openAiPricing: { inputPerMTok: 0.15, outputPerMTok: 0.6 },
        });
        expect(cfg.openAiPricing).toEqual({ inputPerMTok: 0.15, outputPerMTok: 0.6 });
    });

    it('rejects negative openAiPricing rates (.nonnegative())', () => {
        expect(() =>
            llmMutatorConfigSchema.parse({
                openAiPricing: { inputPerMTok: -1, outputPerMTok: 0.6 },
            }),
        ).toThrow();
    });

    it('rejects an openAiPricing object missing a required rate', () => {
        expect(() =>
            llmMutatorConfigSchema.parse({ openAiPricing: { inputPerMTok: 0.15 } }),
        ).toThrow();
    });
});

describe('llmMutatorConfigSchema — strictness', () => {
    it('rejects unknown top-level keys (.strict())', () => {
        expect(() => llmMutatorConfigSchema.parse({ nope: true })).toThrow();
    });
});

describe('llmMutatorConfigSchema — top-level budget and stage3 blocks', () => {
    it('fills the budget and stage3 defaults field by field', () => {
        const cfg = llmMutatorConfigSchema.parse({});
        expect(cfg.budget).toStrictEqual({ topSpansPerFile: 10, maxCandidatesPerFile: 20 });
        expect(cfg.stage3).toStrictEqual({ mode: 'off', retries: 3 });
    });

    it('accepts any subset of each block and keeps the other defaults', () => {
        const cfg = llmMutatorConfigSchema.parse({
            budget: { topSpansPerFile: 4 },
            stage3: { mode: 'confirm' },
        });
        expect(cfg.budget).toStrictEqual({ topSpansPerFile: 4, maxCandidatesPerFile: 20 });
        expect(cfg.stage3).toStrictEqual({ mode: 'confirm', retries: 3 });
        const other = llmMutatorConfigSchema.parse({
            budget: { maxCandidatesPerFile: 7 },
            stage3: { retries: 5 },
        });
        expect(other.budget).toStrictEqual({ topSpansPerFile: 10, maxCandidatesPerFile: 7 });
        expect(other.stage3).toStrictEqual({ mode: 'off', retries: 5 });
    });

    it.each([
        ['budget.topSpansPerFile = 0', { budget: { topSpansPerFile: 0 } }],
        ['budget.topSpansPerFile fractional', { budget: { topSpansPerFile: 1.5 } }],
        ['budget.maxCandidatesPerFile = 0', { budget: { maxCandidatesPerFile: 0 } }],
        ['stage3.retries = 0', { stage3: { retries: 0 } }],
        ['stage3.retries fractional', { stage3: { retries: 2.5 } }],
        ['stage3.mode unknown', { stage3: { mode: 'on' } }],
        ['stage3.mode empty', { stage3: { mode: '' } }],
    ])('rejects %s', (_name, input) => {
        expect(() => llmMutatorConfigSchema.parse(input)).toThrow();
    });
});

describe('closed enums', () => {
    it('Stage3Mode is exactly off | confirm', () => {
        expect(Stage3Mode.options).toStrictEqual(['off', 'confirm']);
        expect(Stage3Mode.safeParse('confirm').success).toBe(true);
        expect(Stage3Mode.safeParse('').success).toBe(false);
    });

    it('ProviderName is exactly the five providers', () => {
        expect(ProviderName.options).toStrictEqual([
            'anthropic-agent-sdk',
            'anthropic-api',
            'openai',
            'openai-compatible',
            'mock',
        ]);
    });

    it('HeuristicOperator lists every shipped operator, in catalog order', () => {
        expect(HeuristicOperator.options).toStrictEqual([
            'NumberLiteralValue',
            'CallArgumentTweak',
            'AwaitDrop',
            'SpreadOperandDrop',
            'ArrayMethodSwap',
            'PromiseCombinatorSwap',
            'StringMethodArgSwap',
        ]);
    });

    it.each([
        'NumberLiteralValue',
        'CallArgumentTweak',
        'AwaitDrop',
        'SpreadOperandDrop',
        'ArrayMethodSwap',
        'PromiseCombinatorSwap',
        'StringMethodArgSwap',
    ])('the config accepts %s as an operator allow-list entry', operator => {
        const cfg = llmMutatorConfigSchema.parse({ heuristics: { operators: [operator] } });
        expect(cfg.heuristics.operators).toStrictEqual([operator]);
    });

    it('the config rejects an empty operator name', () => {
        expect(() => llmMutatorConfigSchema.parse({ heuristics: { operators: [''] } })).toThrow();
    });
});

describe('HeuristicOperator enum', () => {
    it('contains retained catalog entries', () => {
        const options = HeuristicOperator.options;
        expect(options).toContain('NumberLiteralValue');
        expect(options).toContain('CallArgumentTweak');
    });
});
