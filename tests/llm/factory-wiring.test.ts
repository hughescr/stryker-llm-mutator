/*
 * OFFLINE in-process tests for the provider factory's wiring. `createProvider`
 * accepts injected `env` / `queryFn` / `fetchImpl`, so each branch is driven
 * through a fake SDK stream or fake fetch and the exact options / requests the
 * production wiring produces are asserted, with no network and no subprocess.
 */

import { describe, expect, it } from 'bun:test';

import { llmMutatorConfigSchema, type LlmMutatorConfig } from '../../src/config';
import { NotImplementedError } from '../../src/driver/gate';
import type { AnthropicAgentProviderOptions } from '../../src/llm/anthropic-agent-provider';
import { createProvider } from '../../src/llm/factory';
import type { JsonSchema } from '../../src/llm/types';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';

type QueryFn = NonNullable<AnthropicAgentProviderOptions['queryFn']>;

const schema: JsonSchema = {
    type: 'object',
    required: ['answer'],
    properties: { answer: { type: 'number' } },
};

function cfg(raw: Record<string, unknown>): LlmMutatorConfig {
    return llmMutatorConfigSchema.parse(raw);
}

function recordingQuery(): { queryFn: QueryFn; calls: Parameters<QueryFn>[0][] } {
    const calls: Parameters<QueryFn>[0][] = [];
    const queryFn: QueryFn = params => {
        calls.push(params);
        return (async function* () {
            await Promise.resolve();
            yield {
                type: 'result',
                subtype: 'success',
                is_error: false,
                result: '{"answer":42}',
                structured_output: { answer: 42 },
                total_cost_usd: 0,
                modelUsage: {},
                usage: {},
            } as unknown as SDKMessage;
        })();
    };
    return { queryFn, calls };
}

function recordingFetch(): {
    fetchImpl: typeof fetch;
    calls: { url: string; init: RequestInit }[];
} {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchImpl = ((input: unknown, init?: RequestInit): Promise<Response> => {
        calls.push({ url: String(input), init: init ?? {} });
        return Promise.resolve(
            new Response(
                JSON.stringify({
                    choices: [{ message: { content: '{"answer":42}' } }],
                    usage: { prompt_tokens: 1_000_000, completion_tokens: 1_000_000 },
                }),
                { status: 200 },
            ),
        );
    }) as unknown as typeof fetch;
    return { fetchImpl, calls };
}

describe('createProvider: anthropic-agent-sdk wiring', () => {
    it('drives the SDK in json_schema mode with the configured model and thinking disabled', async () => {
        const fake = recordingQuery();
        const provider = createProvider(
            cfg({ provider: 'anthropic-agent-sdk', model: 'my-model' }),
            {
                env: { CLAUDE_CODE_OAUTH_TOKEN: 'tok', ANTHROPIC_API_KEY: 'sk-leak' },
                queryFn: fake.queryFn,
            },
        );
        expect(provider.name).toBe('anthropic-agent-sdk');

        const result = await provider.generate<{ answer: number }>({ prompt: 'p', schema });
        expect(result.value).toStrictEqual({ answer: 42 });
        expect(fake.calls).toHaveLength(1);
        expect(fake.calls[0]?.prompt).toBe('p');
        expect(fake.calls[0]?.options).toMatchObject({
            model: 'my-model',
            thinking: { type: 'disabled' },
            outputFormat: { type: 'json_schema', schema },
            maxTurns: 6,
            env: { CLAUDE_CODE_OAUTH_TOKEN: 'tok' },
        });
        expect('ANTHROPIC_API_KEY' in (fake.calls[0]?.options.env ?? {})).toBe(false);
    });

    it('uses the default model when the config does not name one', async () => {
        const fake = recordingQuery();
        await createProvider(cfg({ provider: 'anthropic-agent-sdk' }), {
            env: { CLAUDE_CODE_OAUTH_TOKEN: 'tok' },
            queryFn: fake.queryFn,
        }).generate({ prompt: 'p', schema });
        expect(fake.calls[0]?.options.model).toBe('haiku');
    });
});

describe('createProvider: OpenAI-compatible wiring', () => {
    it.each(['openai', 'openai-compatible'] as const)(
        '%s sends to the configured base URL with the configured model, key and json mode',
        async provider => {
            const fake = recordingFetch();
            const built = createProvider(
                cfg({
                    provider,
                    model: 'm-1',
                    openAiBaseUrl: 'http://lm.local:1234',
                    openAiJsonMode: false,
                }),
                { env: { OPENAI_API_KEY: 'sk-123' }, fetchImpl: fake.fetchImpl },
            );
            expect(built.name).toBe(`${provider}(m-1)`);

            await built.generate({ prompt: 'p', schema });
            expect(fake.calls).toHaveLength(1);
            expect(fake.calls[0]?.url).toBe('http://lm.local:1234/v1/chat/completions');
            expect(fake.calls[0]?.init.headers).toStrictEqual({
                'content-type': 'application/json',
                authorization: 'Bearer sk-123',
            });
            const body = JSON.parse(fake.calls[0]?.init.body as string) as Record<string, unknown>;
            expect(body.model).toBe('m-1');
            expect('response_format' in body).toBe(false);
        },
    );

    it.each(['openai', 'openai-compatible'] as const)(
        '%s defaults to native json_schema output and sends no auth header without a key',
        async provider => {
            const fake = recordingFetch();
            await createProvider(cfg({ provider }), {
                env: {},
                fetchImpl: fake.fetchImpl,
            }).generate({
                prompt: 'p',
                schema,
            });
            expect(fake.calls[0]?.url).toBe('https://api.openai.com/v1/chat/completions');
            expect(fake.calls[0]?.init.headers).toStrictEqual({
                'content-type': 'application/json',
            });
            const body = JSON.parse(fake.calls[0]?.init.body as string) as Record<string, unknown>;
            expect(body.response_format).toBeDefined();
        },
    );

    it.each(['openai', 'openai-compatible'] as const)(
        '%s meters cost from the configured pricing and reports $0 without it',
        async provider => {
            const priced = recordingFetch();
            const pricedResult = await createProvider(
                cfg({ provider, openAiPricing: { inputPerMTok: 2, outputPerMTok: 5 } }),
                { env: {}, fetchImpl: priced.fetchImpl },
            ).generate({ prompt: 'p', schema });
            expect(pricedResult.costUsd).toBe(7);

            const free = recordingFetch();
            const freeResult = await createProvider(cfg({ provider }), {
                env: {},
                fetchImpl: free.fetchImpl,
            }).generate({ prompt: 'p', schema });
            expect(freeResult.costUsd).toBe(0);
        },
    );
});

describe('createProvider: other branches', () => {
    it('constructs the dry mock provider', () => {
        expect(createProvider(cfg({ provider: 'mock' })).name).toBe('mock');
    });

    it('rejects anthropic-api with a message naming the supported alternative', () => {
        expect(() => createProvider(cfg({ provider: 'anthropic-api' }))).toThrow(
            new NotImplementedError(
                'provider "anthropic-api" is not implemented yet ' +
                    '(use anthropic-agent-sdk for the subscription path; the raw ' +
                    'Anthropic API-key path arrives in M5).',
            ),
        );
    });
});
