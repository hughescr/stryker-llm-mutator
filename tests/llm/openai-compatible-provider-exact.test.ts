/*
 * OFFLINE, exact-behaviour tests for the OpenAI-compatible provider: URL
 * normalization edge cases, response/usage extraction boundaries, the precise
 * request shape, error messages and subtypes, the transport retry/backoff table
 * and signal wiring. Every test injects a fake `fetch` and an instant (recording)
 * `sleepImpl`, so nothing opens a socket or waits; the two tests that touch the
 * default sleep / the per-request timeout signal use fake timers.
 */

import { afterEach, describe, expect, it, jest } from 'bun:test';

import {
    extractMessageContent,
    mapUsage,
    OpenAiCompatibleProvider,
    OpenAiProviderError,
    resolveChatCompletionsUrl,
    sleep,
} from '../../src/llm/openai-compatible-provider';
import type { JsonSchema } from '../../src/llm/types';

const BASE_URL = 'http://h:1234';
const URL_FULL = 'http://h:1234/v1/chat/completions';

const numberSchema: JsonSchema = {
    type: 'object',
    required: ['x'],
    properties: { x: { type: 'number' } },
};

interface Call {
    url: string;
    init: RequestInit;
}

/** A fake fetch recording every call; `handler` gets the zero-based call index. */
function fakeFetch(handler: (index: number) => Response | Promise<Response>): {
    fetchImpl: typeof fetch;
    calls: Call[];
} {
    const calls: Call[] = [];
    const fetchImpl = ((input: unknown, init?: RequestInit): Promise<Response> => {
        calls.push({ url: String(input), init: init ?? {} });
        return Promise.resolve().then(() => handler(calls.length - 1));
    }) as unknown as typeof fetch;
    return { fetchImpl, calls };
}

/** A recording stand-in for the backoff sleep. */
function recordingSleep(): { sleepImpl: (ms: number) => Promise<void>; delays: number[] } {
    const delays: number[] = [];
    return {
        delays,
        sleepImpl: (ms: number) => {
            delays.push(ms);
            return Promise.resolve();
        },
    };
}

function ok(content: string, extra: Record<string, unknown> = {}): Response {
    return new Response(JSON.stringify({ choices: [{ message: { content } }], ...extra }), {
        status: 200,
    });
}

async function rejection(promise: Promise<unknown>): Promise<OpenAiProviderError> {
    try {
        await promise;
    } catch (error) {
        expect(error).toBeInstanceOf(OpenAiProviderError);
        return error as OpenAiProviderError;
    }
    throw new Error('expected the promise to reject');
}

function make(
    fetchImpl: typeof fetch,
    extra: Partial<ConstructorParameters<typeof OpenAiCompatibleProvider>[0]> = {},
): OpenAiCompatibleProvider {
    return new OpenAiCompatibleProvider({
        baseUrl: BASE_URL,
        model: 'cfg-model',
        fetchImpl,
        sleepImpl: () => Promise.resolve(),
        ...extra,
    });
}

afterEach(() => {
    jest.useRealTimers();
});

describe('resolveChatCompletionsUrl edge cases', () => {
    it.each([
        ['http://h:1234///', URL_FULL],
        ['http://h:1234', URL_FULL],
        ['https://h/v1//', 'https://h/v1/chat/completions'],
        ['https://h/v1/chat/completions/', 'https://h/v1/chat/completions'],
        ['https://h/v1/chat/completions//', 'https://h/v1/chat/completions'],
        ['https://h/chat/completions', 'https://h/chat/completions'],
        ['https://h/chat/completions/v1', 'https://h/chat/completions/v1/chat/completions'],
        ['https://h/api/v1', 'https://h/api/v1/chat/completions'],
    ])('normalizes %s', (input, expected) => {
        expect(resolveChatCompletionsUrl(input)).toBe(expected);
    });
});

describe('resolveChatCompletionsUrl keeps query, fragment and whitespace out of the path', () => {
    const FULL = '/v1/chat/completions';
    // [input path (after the origin), resolved path]
    const PATHS: [string, string][] = [
        ['', FULL],
        ['/', FULL],
        ['//', FULL],
        ['/v1', FULL],
        ['/v1/', FULL],
        ['/v1//', FULL],
        [FULL, FULL],
        [`${FULL}/`, FULL],
        [`${FULL}//`, FULL],
        ['/proxy/openai/v1', '/proxy/openai/v1/chat/completions'],
        ['/proxy/openai/v1/', '/proxy/openai/v1/chat/completions'],
    ];
    const TAILS = ['', '?q=1', '#f', '?q=1#f'];
    const WRAPS: [string, string][] = [
        ['', ''],
        [' ', ' '],
        ['  ', ' \t\n'],
    ];
    const ORIGINS = ['https://h', 'http://h:1234'];

    const CASES = ORIGINS.flatMap(origin =>
        PATHS.flatMap(([path, resolved]) =>
            TAILS.flatMap(tail =>
                WRAPS.map(([before, after]): [string, string] => [
                    `${before}${origin}${path}${tail}${after}`,
                    `${origin}${resolved}${tail}`,
                ]),
            ),
        ),
    );

    it.each(CASES)('resolves %j to %s', (input, expected) => {
        expect(resolveChatCompletionsUrl(input)).toBe(expected);
    });

    it.each([
        ['https://h/v1/chat/completions/?q=1', 'https://h/v1/chat/completions?q=1'],
        ['https://h//?q=1', 'https://h/v1/chat/completions?q=1'],
        ['https://h/v1?tenant=a', 'https://h/v1/chat/completions?tenant=a'],
        ['https://h/v1/chat/completions/ ', 'https://h/v1/chat/completions'],
        ['https://h/chat/completions/v1', 'https://h/chat/completions/v1/chat/completions'],
        ['https://h/api/chat/completionsX', 'https://h/api/chat/completionsX/chat/completions'],
        ['https://h/a%3Fb?x=1', 'https://h/a%3Fb/chat/completions?x=1'],
    ])('reviewer case %s', (input, expected) => {
        expect(resolveChatCompletionsUrl(input)).toBe(expected);
    });

    it('is idempotent on its own output', () => {
        const once = resolveChatCompletionsUrl('https://h/proxy/v1/?q=1#f');
        expect(resolveChatCompletionsUrl(once)).toBe(once);
    });

    it('still rejects an unparseable base URL', () => {
        expect(() => resolveChatCompletionsUrl('not a url')).toThrow(TypeError);
    });
});

describe('extractMessageContent shape tolerance', () => {
    const BAD = 'OpenAiCompatibleProvider: response had no string choices[0].message.content.';

    it.each([
        ['an empty root', {}],
        ['an empty choices array', { choices: [] }],
        ['an empty choice', { choices: [{}] }],
        ['a null choice', { choices: [null] }],
        ['a null message', { choices: [{ message: null }] }],
        ['a message without content', { choices: [{ message: {} }] }],
        ['non-string content', { choices: [{ message: { content: 5 } }] }],
        ['null content', { choices: [{ message: { content: null } }] }],
    ])('reports openai_bad_response for %s', (_name, response) => {
        let thrown: unknown;
        try {
            extractMessageContent(response);
        } catch (error) {
            thrown = error;
        }
        expect(thrown).toBeInstanceOf(OpenAiProviderError);
        expect((thrown as OpenAiProviderError).message).toBe(BAD);
        expect((thrown as OpenAiProviderError).subtype).toBe('openai_bad_response');
        expect((thrown as OpenAiProviderError).costUsd).toBe(0);
    });

    it('accepts an empty-string content as a string', () => {
        expect(extractMessageContent({ choices: [{ message: { content: '' } }] })).toBe('');
    });

    it('reads only the first choice', () => {
        expect(
            extractMessageContent({
                choices: [{ message: { content: 'first' } }, { message: { content: 'second' } }],
            }),
        ).toBe('first');
    });
});

describe('mapUsage exact shape', () => {
    it('omits both cache keys when the server reports neither', () => {
        expect(mapUsage({ prompt_tokens: 1, completion_tokens: 2 })).toStrictEqual({
            inputTokens: 1,
            outputTokens: 2,
        });
    });

    it('leaves missing token counters undefined but present', () => {
        expect(mapUsage({})).toStrictEqual({ inputTokens: undefined, outputTokens: undefined });
    });

    it('reports a read counter without inventing a write counter', () => {
        expect(mapUsage({ cache_read_input_tokens: 4 })).toStrictEqual({
            inputTokens: undefined,
            outputTokens: undefined,
            cacheReadTokens: 4,
        });
    });

    it('reports a write counter without inventing a read counter', () => {
        expect(mapUsage({ cache_creation_input_tokens: 6 })).toStrictEqual({
            inputTokens: undefined,
            outputTokens: undefined,
            cacheWriteTokens: 6,
        });
    });

    it('keeps zero counters rather than dropping them', () => {
        expect(
            mapUsage({
                prompt_tokens_details: { cached_tokens: 0 },
                cache_creation_input_tokens: 0,
            }),
        ).toStrictEqual({
            inputTokens: undefined,
            outputTokens: undefined,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
        });
    });

    it('prefers the details object over the Anthropic-style read counter, even when details has none', () => {
        expect(mapUsage({ prompt_tokens_details: {}, cache_read_input_tokens: 9 })).toStrictEqual({
            inputTokens: undefined,
            outputTokens: undefined,
        });
    });

    it('ignores a non-object details value and falls back to the read counter', () => {
        expect(mapUsage({ prompt_tokens_details: [1], cache_read_input_tokens: 9 })).toStrictEqual({
            inputTokens: undefined,
            outputTokens: undefined,
            cacheReadTokens: 9,
        });
        expect(mapUsage([1, 2])).toBeUndefined();
    });
});

describe('generate: request shape', () => {
    it('POSTs the exact default request', async () => {
        const { fetchImpl, calls } = fakeFetch(() => ok('{"x":1}'));
        await make(fetchImpl).generate({ prompt: 'the prompt', schema: numberSchema });

        expect(calls).toHaveLength(1);
        expect(calls[0]?.url).toBe(URL_FULL);
        expect(calls[0]?.init.method).toBe('POST');
        expect(calls[0]?.init.headers).toStrictEqual({ 'content-type': 'application/json' });
        expect(JSON.parse(calls[0]?.init.body as string)).toStrictEqual({
            model: 'cfg-model',
            messages: [{ role: 'user', content: 'the prompt' }],
            temperature: 0,
            response_format: {
                type: 'json_schema',
                json_schema: { name: 'response', strict: true, schema: numberSchema },
            },
        });
    });

    it('sends the bearer token alongside the content type when a key is set', async () => {
        const { fetchImpl, calls } = fakeFetch(() => ok('{"x":1}'));
        await make(fetchImpl, { apiKey: 'sk-abc' }).generate({ prompt: 'p', schema: numberSchema });
        expect(calls[0]?.init.headers).toStrictEqual({
            'content-type': 'application/json',
            authorization: 'Bearer sk-abc',
        });
    });

    it('sends a configured temperature, request model and system message', async () => {
        const { fetchImpl, calls } = fakeFetch(() => ok('{"x":1}'));
        await make(fetchImpl, { temperature: 0.7, jsonMode: false }).generate({
            prompt: 'p',
            schema: numberSchema,
            system: 'sys',
            model: 'request-model',
        });
        const body = JSON.parse(calls[0]?.init.body as string) as Record<string, unknown>;
        expect(body.model).toBe('request-model');
        expect(body.temperature).toBe(0.7);
        expect((body.messages as { role: string }[]).map(m => m.role)).toStrictEqual([
            'system',
            'user',
        ]);
        expect('response_format' in body).toBe(false);
    });

    it('treats an empty system prompt as present', async () => {
        const { fetchImpl, calls } = fakeFetch(() => ok('{"x":1}'));
        await make(fetchImpl).generate({ prompt: 'p', schema: numberSchema, system: '' });
        const body = JSON.parse(calls[0]?.init.body as string) as { messages: unknown[] };
        expect(body.messages[0]).toStrictEqual({ role: 'system', content: '' });
    });
});

describe('generate: results', () => {
    it('returns the full result with the served model, usage and metered cost', async () => {
        const { fetchImpl } = fakeFetch(() =>
            ok('{"x":3}', {
                model: 'served',
                usage: { prompt_tokens: 2_000_000, completion_tokens: 1_000_000 },
            }),
        );
        const result = await make(fetchImpl, {
            pricing: { inputPerMTok: 1, outputPerMTok: 3 },
        }).generate<{ x: number }>({ prompt: 'p', schema: numberSchema });
        expect(result).toStrictEqual({
            value: { x: 3 },
            costUsd: 5,
            model: 'served',
            rawText: '{"x":3}',
            usage: { inputTokens: 2_000_000, outputTokens: 1_000_000 },
            cached: false,
        });
    });

    it('falls back to the request model, then the config model, when the response model is not a string', async () => {
        const { fetchImpl } = fakeFetch(() => ok('{"x":3}', { model: 5 }));
        const provider = make(fetchImpl);
        expect(
            (await provider.generate({ prompt: 'p', schema: numberSchema, model: 'req' })).model,
        ).toBe('req');
        expect((await provider.generate({ prompt: 'p', schema: numberSchema })).model).toBe(
            'cfg-model',
        );
    });

    it('strips a code fence and surrounding prose before validating', async () => {
        const { fetchImpl } = fakeFetch(() => ok('Sure!\n```json\n{"x": 8}\n```'));
        const result = await make(fetchImpl).generate({ prompt: 'p', schema: numberSchema });
        expect(result.value).toStrictEqual({ x: 8 });
    });
});

describe('generate: abort pre-check', () => {
    it('rejects an aborted request with the exact message, subtype and cost', async () => {
        const { fetchImpl, calls } = fakeFetch(() => ok('{"x":1}'));
        const controller = new AbortController();
        controller.abort();
        const error = await rejection(
            make(fetchImpl).generate({
                prompt: 'p',
                schema: numberSchema,
                signal: controller.signal,
            }),
        );
        expect(error.message).toBe('OpenAiCompatibleProvider.generate: request aborted.');
        expect(error.subtype).toBe('aborted');
        expect(error.costUsd).toBe(0);
        expect(calls).toHaveLength(0);
    });
});

describe('generate: parse/validate retry', () => {
    const FAILED =
        'OpenAiCompatibleProvider: failed to produce a schema-valid object after a retry';

    it('fails with the parse reason after exactly two attempts', async () => {
        const controller = new AbortController();
        const { fetchImpl, calls } = fakeFetch(index => {
            if (index >= 4) {
                controller.abort();
                throw new Error('runaway retry loop');
            }
            return ok('just prose');
        });
        const error = await rejection(
            make(fetchImpl).generate({
                prompt: 'p',
                schema: numberSchema,
                signal: controller.signal,
            }),
        );
        expect(error.message).toBe(
            `${FAILED} (AnthropicAgentProvider: prompt-mode output contained no JSON object.).`,
        );
        expect(error.subtype).toBe('openai_parse_failed');
        expect(error.costUsd).toBe(0);
        expect(calls).toHaveLength(2);
    });

    it('fails with the validation reason when the object misses the schema', async () => {
        const { fetchImpl, calls } = fakeFetch(() => ok('{"y": 1}'));
        const error = await rejection(
            make(fetchImpl).generate({ prompt: 'p', schema: numberSchema }),
        );
        expect(error.message).toBe(`${FAILED} (output failed schema validation).`);
        expect(error.subtype).toBe('openai_parse_failed');
        expect(calls).toHaveLength(2);
    });

    it('reports only the LAST attempt failure reason', async () => {
        const { fetchImpl } = fakeFetch(index => ok(index === 0 ? 'prose' : '{"y": 1}'));
        const error = await rejection(
            make(fetchImpl).generate({ prompt: 'p', schema: numberSchema }),
        );
        expect(error.message).toBe(`${FAILED} (output failed schema validation).`);
    });

    it('recovers when the second attempt is valid, re-sending the identical request', async () => {
        const { fetchImpl, calls } = fakeFetch(index => ok(index === 0 ? '{"y": 1}' : '{"x": 2}'));
        const result = await make(fetchImpl).generate<{ x: number }>({
            prompt: 'p',
            schema: numberSchema,
        });
        expect(result.value).toStrictEqual({ x: 2 });
        expect(calls).toHaveLength(2);
        expect(calls[1]?.init.body).toBe(calls[0]?.init.body);
    });

    it('propagates a non-provider error from validation without retrying', async () => {
        const hostile: JsonSchema = { type: 'object', properties: { x: null } };
        const { fetchImpl, calls } = fakeFetch(() => ok('{}'));
        await expect(
            make(fetchImpl).generate({ prompt: 'p', schema: hostile }),
        ).rejects.toBeInstanceOf(TypeError);
        expect(calls).toHaveLength(1);
    });
});

describe('generate: transport status table', () => {
    it.each([
        [429, 3],
        [500, 3],
        [502, 3],
        [599, 3],
        [400, 1],
        [401, 1],
        [403, 1],
        [404, 1],
        [428, 1],
        [430, 1],
        [499, 1],
    ])('status %i is attempted %i time(s) with maxRetries 2', async (status, expectedCalls) => {
        const { fetchImpl, calls } = fakeFetch(() => new Response('the body', { status }));
        const error = await rejection(
            make(fetchImpl, { maxRetries: 2 }).generate({ prompt: 'p', schema: numberSchema }),
        );
        expect(calls).toHaveLength(expectedCalls);
        expect(error.subtype).toBe(`openai_http_${String(status)}`);
        expect(error.costUsd).toBe(0);
    });

    it('describes an exhausted retryable status without the body', async () => {
        const { fetchImpl } = fakeFetch(() => new Response('the body', { status: 503 }));
        const error = await rejection(
            make(fetchImpl).generate({ prompt: 'p', schema: numberSchema }),
        );
        expect(error.message).toBe(`OpenAiCompatibleProvider: HTTP 503 from ${URL_FULL}.`);
    });

    it('describes a non-retryable status with the response body', async () => {
        const { fetchImpl } = fakeFetch(() => new Response('invalid api key', { status: 401 }));
        const error = await rejection(
            make(fetchImpl).generate({ prompt: 'p', schema: numberSchema }),
        );
        expect(error.message).toBe(
            `OpenAiCompatibleProvider: HTTP 401 from ${URL_FULL}: invalid api key`,
        );
    });

    it('substitutes a placeholder when the error body cannot be read', async () => {
        const unreadable = {
            ok: false,
            status: 400,
            text: () => Promise.reject(new Error('stream broke')),
        } as unknown as Response;
        const { fetchImpl } = fakeFetch(() => unreadable);
        const error = await rejection(
            make(fetchImpl).generate({ prompt: 'p', schema: numberSchema }),
        );
        expect(error.message).toBe(
            `OpenAiCompatibleProvider: HTTP 400 from ${URL_FULL}: <unreadable body>`,
        );
    });

    it('recovers from a retryable status followed by success', async () => {
        const { fetchImpl, calls } = fakeFetch(index =>
            index === 0 ? new Response('busy', { status: 429 }) : ok('{"x":5}'),
        );
        const result = await make(fetchImpl).generate({ prompt: 'p', schema: numberSchema });
        expect(result.value).toStrictEqual({ x: 5 });
        expect(calls).toHaveLength(2);
    });

    it('defaults to two transport retries', async () => {
        const { fetchImpl, calls } = fakeFetch(() => new Response('', { status: 500 }));
        await rejection(make(fetchImpl).generate({ prompt: 'p', schema: numberSchema }));
        expect(calls).toHaveLength(3);
    });

    it('makes a single attempt with maxRetries 0', async () => {
        const { fetchImpl, calls } = fakeFetch(() => new Response('', { status: 500 }));
        const slept = recordingSleep();
        await rejection(
            make(fetchImpl, { maxRetries: 0, ...slept }).generate({
                prompt: 'p',
                schema: numberSchema,
            }),
        );
        expect(calls).toHaveLength(1);
        expect(slept.delays).toStrictEqual([]);
    });
});

describe('generate: backoff', () => {
    it('sleeps 50, 100, 150 ms between four attempts and not after the last', async () => {
        const { fetchImpl, calls } = fakeFetch(() => new Response('', { status: 500 }));
        const slept = recordingSleep();
        await rejection(
            make(fetchImpl, { maxRetries: 3, ...slept }).generate({
                prompt: 'p',
                schema: numberSchema,
            }),
        );
        expect(calls).toHaveLength(4);
        expect(slept.delays).toStrictEqual([50, 100, 150]);
    });

    it('backs off the same way after network errors', async () => {
        const { fetchImpl, calls } = fakeFetch(() => {
            throw new Error('ECONNRESET');
        });
        const slept = recordingSleep();
        await rejection(
            make(fetchImpl, { maxRetries: 2, ...slept }).generate({
                prompt: 'p',
                schema: numberSchema,
            }),
        );
        expect(calls).toHaveLength(3);
        expect(slept.delays).toStrictEqual([50, 100]);
    });

    it('waits for the sleep to settle before retrying', async () => {
        let release: () => void = () => undefined;
        const gate = new Promise<void>(resolve => {
            release = resolve;
        });
        const { fetchImpl, calls } = fakeFetch(index =>
            index === 0 ? new Response('', { status: 500 }) : ok('{"x":1}'),
        );
        const pending = make(fetchImpl, { sleepImpl: () => gate }).generate({
            prompt: 'p',
            schema: numberSchema,
        });
        for (let i = 0; i < 20; i++) {
            // eslint-disable-next-line no-await-in-loop -- drain the microtask queue so the first attempt and its backoff have started
            await Promise.resolve();
        }
        expect(calls).toHaveLength(1);
        release();
        expect((await pending).value).toStrictEqual({ x: 1 });
        expect(calls).toHaveLength(2);
    });

    it('the default sleep resolves only once its delay has elapsed', async () => {
        jest.useFakeTimers();
        let done = false;
        const pending = sleep(50).then(() => {
            done = true;
            return done;
        });
        jest.advanceTimersByTime(49);
        await Promise.resolve();
        expect(done).toBe(false);
        jest.advanceTimersByTime(1);
        await pending;
        expect(done).toBe(true);
    });

    it('uses the default sleep when none is injected', async () => {
        jest.useFakeTimers();
        const { fetchImpl, calls } = fakeFetch(index =>
            index === 0 ? new Response('', { status: 500 }) : ok('{"x":1}'),
        );
        const provider = new OpenAiCompatibleProvider({
            baseUrl: BASE_URL,
            model: 'cfg-model',
            fetchImpl,
        });
        const pending = provider.generate({ prompt: 'p', schema: numberSchema });
        for (let i = 0; i < 20; i++) {
            // eslint-disable-next-line no-await-in-loop -- let the first attempt fail and arm the 50ms backoff timer
            await Promise.resolve();
        }
        expect(calls).toHaveLength(1);
        jest.advanceTimersByTime(49);
        await Promise.resolve();
        expect(calls).toHaveLength(1);
        jest.advanceTimersByTime(1);
        expect((await pending).value).toStrictEqual({ x: 1 });
        expect(calls).toHaveLength(2);
    });
});

describe('generate: network errors', () => {
    it('describes a network failure with the URL and the underlying message', async () => {
        const { fetchImpl } = fakeFetch(() => {
            throw new Error('ECONNREFUSED');
        });
        const error = await rejection(
            make(fetchImpl, { maxRetries: 0 }).generate({ prompt: 'p', schema: numberSchema }),
        );
        expect(error.message).toBe(
            `OpenAiCompatibleProvider: network error contacting ${URL_FULL}: ECONNREFUSED`,
        );
        expect(error.subtype).toBe('openai_network_error');
        expect(error.costUsd).toBe(0);
    });

    it('stringifies a non-Error rejection', async () => {
        const { fetchImpl } = fakeFetch(() => {
            // oxlint-disable-next-line no-throw-literal -- a fetch implementation may reject with any value.
            throw 'plain string failure';
        });
        const error = await rejection(
            make(fetchImpl, { maxRetries: 0 }).generate({ prompt: 'p', schema: numberSchema }),
        );
        expect(error.message).toBe(
            `OpenAiCompatibleProvider: network error contacting ${URL_FULL}: plain string failure`,
        );
    });

    it('stops with a no-attempts error when maxRetries leaves no attempt to make', async () => {
        const { fetchImpl, calls } = fakeFetch(() => ok('{"x":1}'));
        const error = await rejection(
            make(fetchImpl, { maxRetries: -1 }).generate({ prompt: 'p', schema: numberSchema }),
        );
        expect(calls).toHaveLength(0);
        expect(error.message).toBe(
            `OpenAiCompatibleProvider: request to ${URL_FULL} failed after 0 attempts.`,
        );
        expect(error.subtype).toBe('openai_network_error');
        expect(error.costUsd).toBe(0);
    });

    it('treats a caller abort during fetch as terminal: no retry, no backoff', async () => {
        const controller = new AbortController();
        const { fetchImpl, calls } = fakeFetch(() => {
            controller.abort();
            throw new DOMException('aborted', 'AbortError');
        });
        const slept = recordingSleep();
        const error = await rejection(
            make(fetchImpl, { maxRetries: 3, ...slept }).generate({
                prompt: 'p',
                schema: numberSchema,
                signal: controller.signal,
            }),
        );
        expect(error.message).toBe('OpenAiCompatibleProvider: request aborted.');
        expect(error.subtype).toBe('aborted');
        expect(error.costUsd).toBe(0);
        expect(calls).toHaveLength(1);
        expect(slept.delays).toStrictEqual([]);
    });

    it('retries a transport error when the caller signal exists but has not fired', async () => {
        const controller = new AbortController();
        const { fetchImpl, calls } = fakeFetch(index => {
            if (index === 0) {
                throw new Error('blip');
            }
            return ok('{"x":4}');
        });
        const result = await make(fetchImpl).generate({
            prompt: 'p',
            schema: numberSchema,
            signal: controller.signal,
        });
        expect(result.value).toStrictEqual({ x: 4 });
        expect(calls).toHaveLength(2);
    });
});

describe('generate: abort and timeout signals', () => {
    it('passes a live, unaborted timeout signal when the caller supplies none', async () => {
        const { fetchImpl, calls } = fakeFetch(() => ok('{"x":1}'));
        await make(fetchImpl).generate({ prompt: 'p', schema: numberSchema });
        const signal = calls[0]?.init.signal as AbortSignal;
        expect(signal).toBeInstanceOf(AbortSignal);
        expect(signal.aborted).toBe(false);
    });

    it('aborts the fetch signal when the caller signal fires', async () => {
        const controller = new AbortController();
        const { fetchImpl, calls } = fakeFetch(() => ok('{"x":1}'));
        await make(fetchImpl).generate({
            prompt: 'p',
            schema: numberSchema,
            signal: controller.signal,
        });
        const signal = calls[0]?.init.signal as AbortSignal;
        expect(signal.aborted).toBe(false);
        controller.abort();
        expect(signal.aborted).toBe(true);
    });

    it('aborts the fetch signal at the default 60s deadline and not before', async () => {
        jest.useFakeTimers();
        const { fetchImpl, calls } = fakeFetch(() => ok('{"x":1}'));
        await make(fetchImpl).generate({ prompt: 'p', schema: numberSchema });
        const signal = calls[0]?.init.signal as AbortSignal;
        jest.advanceTimersByTime(59_999);
        expect(signal.aborted).toBe(false);
        jest.advanceTimersByTime(1);
        expect(signal.aborted).toBe(true);
    });

    it('honours a configured timeout, also when combined with a caller signal', async () => {
        jest.useFakeTimers();
        const controller = new AbortController();
        const { fetchImpl, calls } = fakeFetch(() => ok('{"x":1}'));
        await make(fetchImpl, { timeoutMs: 1000 }).generate({
            prompt: 'p',
            schema: numberSchema,
            signal: controller.signal,
        });
        const signal = calls[0]?.init.signal as AbortSignal;
        jest.advanceTimersByTime(999);
        expect(signal.aborted).toBe(false);
        jest.advanceTimersByTime(1);
        expect(signal.aborted).toBe(true);
    });
});
