/*
 * OFFLINE tests for AnthropicAgentProvider.generate through its injected `queryFn`
 * seam. A fake async stream stands in for the Agent SDK's `query()`, so option
 * building, streamed-message handling, error mapping and result parsing are all
 * exercised WITHOUT any network call, subprocess or credential. Every provider
 * built here is given a `queryFn`; none may ever reach the real SDK.
 */

import { afterEach, describe, expect, it, jest } from 'bun:test';

import {
    AgentProviderError,
    AnthropicAgentProvider,
    buildPromptModePrompt,
    extractResult,
    pickServedModel,
    type AnthropicAgentProviderOptions,
} from '../../src/llm/anthropic-agent-provider';
import type { JsonSchema } from '../../src/llm/types';
import type { Options, SDKMessage, SDKResultMessage } from '@anthropic-ai/claude-agent-sdk';

type QueryFn = NonNullable<AnthropicAgentProviderOptions['queryFn']>;
type QueryParams = Parameters<QueryFn>[0];

const schema: JsonSchema = {
    type: 'object',
    required: ['answer'],
    properties: { answer: { type: 'number' } },
};

const baseEnv = { CLAUDE_CODE_OAUTH_TOKEN: 'tok', PATH: '/usr/bin', ANTHROPIC_API_KEY: 'sk-leak' };

function msg(value: Record<string, unknown>): SDKMessage {
    return value as unknown as SDKMessage;
}

function success(overrides: Record<string, unknown> = {}): SDKMessage {
    return msg({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: '{"answer":42}',
        total_cost_usd: 0.25,
        modelUsage: { 'claude-test': { inputTokens: 1, outputTokens: 2 } },
        usage: {
            input_tokens: 11,
            output_tokens: 22,
            cache_read_input_tokens: 33,
            cache_creation_input_tokens: 44,
        },
        structured_output: { answer: 42 },
        ...overrides,
    });
}

function failure(subtype: string, overrides: Record<string, unknown> = {}): SDKMessage {
    return msg({
        type: 'result',
        subtype,
        is_error: true,
        total_cost_usd: 0.5,
        errors: ['first', 'second'],
        ...overrides,
    });
}

/** A fake `query()` that replays one scripted stream per call and records its inputs. */
function scripted(...streams: SDKMessage[][]): { queryFn: QueryFn; calls: QueryParams[] } {
    const calls: QueryParams[] = [];
    const queryFn: QueryFn = params => {
        calls.push(params);
        const stream = streams[calls.length - 1];
        if (stream === undefined) {
            throw new Error(`unexpected query() call #${String(calls.length)}`);
        }
        return (async function* () {
            await Promise.resolve();
            yield* stream;
        })();
    };
    return { queryFn, calls };
}

function build(
    fake: { queryFn: QueryFn },
    extra: Partial<AnthropicAgentProviderOptions> = {},
): AnthropicAgentProvider {
    return new AnthropicAgentProvider({ env: baseEnv, queryFn: fake.queryFn, ...extra });
}

async function rejection(promise: Promise<unknown>): Promise<AgentProviderError> {
    try {
        await promise;
    } catch (error) {
        expect(error).toBeInstanceOf(AgentProviderError);
        return error as AgentProviderError;
    }
    throw new Error('expected the promise to reject');
}

const DISALLOWED_TOOLS = [
    'Bash',
    'Write',
    'Edit',
    'MultiEdit',
    'NotebookEdit',
    'WebFetch',
    'WebSearch',
    'Task',
];

const HERMETIC = {
    settingSources: [],
    mcpServers: {},
    strictMcpConfig: true,
    managedSettings: { disableClaudeAiConnectors: true },
};

const EXPECTED_ENV = { CLAUDE_CODE_OAUTH_TOKEN: 'tok', PATH: '/usr/bin' };

afterEach(() => {
    jest.restoreAllMocks();
});

describe('generate: json_schema mode options', () => {
    it('sends exactly the hermetic, tool-locked, schema-bound options by default', async () => {
        const fake = scripted([success()]);
        await build(fake).generate({ prompt: 'the prompt', schema });

        expect(fake.calls).toHaveLength(1);
        expect(fake.calls[0]?.prompt).toBe('the prompt');
        expect(fake.calls[0]?.options).toStrictEqual({
            model: 'haiku',
            ...HERMETIC,
            env: EXPECTED_ENV,
            disallowedTools: DISALLOWED_TOOLS,
            permissionMode: 'dontAsk',
            outputFormat: { type: 'json_schema', schema },
            maxTurns: 6,
        });
    });

    it('prefers the request model, then the constructor model, then the default', async () => {
        const fake = scripted([success()], [success()], [success()]);
        await build(fake, { model: 'ctor-model' }).generate({
            prompt: 'p',
            schema,
            model: 'request-model',
        });
        await build(fake, { model: 'ctor-model' }).generate({ prompt: 'p', schema });
        await build(fake).generate({ prompt: 'p', schema });
        expect(fake.calls.map(call => call.options.model)).toStrictEqual([
            'request-model',
            'ctor-model',
            'haiku',
        ]);
    });

    it('forwards an explicit oauth token and never the ambient api key', async () => {
        const fake = scripted([success()]);
        await new AnthropicAgentProvider({
            env: { ANTHROPIC_API_KEY: 'sk-leak', HOME: '/h' },
            oauthToken: 'explicit',
            queryFn: fake.queryFn,
        }).generate({ prompt: 'p', schema });
        expect(fake.calls[0]?.options.env).toStrictEqual({
            HOME: '/h',
            CLAUDE_CODE_OAUTH_TOKEN: 'explicit',
        });
    });

    it('omits the isolation keys entirely when isolate is false', async () => {
        const fake = scripted([success()]);
        await build(fake, { isolate: false }).generate({ prompt: 'p', schema });
        const options = fake.calls[0]?.options as Options;
        expect(Object.keys(options).sort()).toStrictEqual(
            [
                'disallowedTools',
                'env',
                'maxTurns',
                'model',
                'outputFormat',
                'permissionMode',
            ].sort(),
        );
    });

    it('omits only managedSettings when claude.ai connector suppression is off', async () => {
        const fake = scripted([success()]);
        await build(fake, { disableClaudeAiConnectors: false }).generate({ prompt: 'p', schema });
        const options = fake.calls[0]?.options as Options;
        expect(options.settingSources).toStrictEqual([]);
        expect(options.mcpServers).toStrictEqual({});
        expect(options.strictMcpConfig).toBe(true);
        expect('managedSettings' in options).toBe(false);
    });

    it('still isolates and suppresses connectors when both are set explicitly true', async () => {
        const fake = scripted([success()]);
        await build(fake, { isolate: true, disableClaudeAiConnectors: true }).generate({
            prompt: 'p',
            schema,
        });
        expect(fake.calls[0]?.options).toMatchObject(HERMETIC);
    });

    it('forwards effort and thinking only when they are set', async () => {
        const fake = scripted([success()], [success()]);
        await build(fake).generate({ prompt: 'p', schema });
        await build(fake, { effort: 'low', thinking: { type: 'disabled' } }).generate({
            prompt: 'p',
            schema,
        });
        const [plain, tuned] = fake.calls.map(call => call.options);
        expect('effort' in (plain as Options)).toBe(false);
        expect('thinking' in (plain as Options)).toBe(false);
        expect(tuned?.effort).toBe('low');
        expect(tuned?.thinking).toStrictEqual({ type: 'disabled' });
    });

    it('forwards effort and thinking independently of each other', async () => {
        const fake = scripted([success()], [success()]);
        await build(fake, { effort: 'max' }).generate({ prompt: 'p', schema });
        await build(fake, { thinking: { type: 'adaptive' } }).generate({ prompt: 'p', schema });
        const [onlyEffort, onlyThinking] = fake.calls.map(call => call.options as Options);
        expect(onlyEffort?.effort).toBe('max');
        expect('thinking' in (onlyEffort as Options)).toBe(false);
        expect(onlyThinking?.thinking).toStrictEqual({ type: 'adaptive' });
        expect('effort' in (onlyThinking as Options)).toBe(false);
    });

    it('forwards the system prompt only when one is given', async () => {
        const fake = scripted([success()], [success()]);
        await build(fake).generate({ prompt: 'p', schema });
        await build(fake).generate({ prompt: 'p', schema, system: 'be terse' });
        const [withoutSystem] = fake.calls.map(call => call.options);
        expect(Object.keys(withoutSystem as Options)).not.toContain('systemPrompt');
        expect(fake.calls[1]?.options.systemPrompt).toBe('be terse');
    });

    it('forwards an empty-string system prompt rather than dropping it', async () => {
        const fake = scripted([success()]);
        await build(fake).generate({ prompt: 'p', schema, system: '' });
        expect(fake.calls[0]?.options.systemPrompt).toBe('');
    });

    it('passes no abortController without a signal and mirrors a later abort with one', async () => {
        const fake = scripted([success()], [success()]);
        await build(fake).generate({ prompt: 'p', schema });
        const [withoutSignal] = fake.calls.map(call => call.options);
        expect(Object.keys(withoutSignal as Options)).not.toContain('abortController');

        const caller = new AbortController();
        const addListener = jest.spyOn(caller.signal, 'addEventListener');
        await build(fake).generate({ prompt: 'p', schema, signal: caller.signal });
        const forwarded = fake.calls[1]?.options.abortController;
        expect(forwarded).toBeInstanceOf(AbortController);
        expect(addListener).toHaveBeenCalledTimes(1);
        expect(addListener).toHaveBeenCalledWith('abort', expect.any(Function), { once: true });
        expect(forwarded?.signal.aborted).toBe(false);

        const reason = new Error('stop now');
        caller.abort(reason);
        expect(forwarded?.signal.aborted).toBe(true);
        expect(forwarded?.signal.reason).toBe(reason);
    });
});

describe('generate: json_schema mode result handling', () => {
    it('returns the structured output with cost, served model, raw text and usage', async () => {
        const fake = scripted([success()]);
        const result = await build(fake).generate<{ answer: number }>({ prompt: 'p', schema });
        expect(result).toStrictEqual({
            value: { answer: 42 },
            costUsd: 0.25,
            model: 'claude-test',
            rawText: '{"answer":42}',
            usage: {
                inputTokens: 11,
                outputTokens: 22,
                cacheReadTokens: 33,
                cacheWriteTokens: 44,
            },
            cached: false,
        });
    });

    it('reports the request model as served when the SDK reports no model usage', async () => {
        const fake = scripted([success({ modelUsage: {} })]);
        const result = await build(fake, { model: 'ctor' }).generate({
            prompt: 'p',
            schema,
            model: 'req',
        });
        expect(result.model).toBe('req');
    });

    it('keeps the LAST terminal result and ignores non-result messages', async () => {
        const fake = scripted([
            msg({ type: 'system', subtype: 'init' }),
            success({ structured_output: { answer: 1 } }),
            msg({ type: 'assistant', message: {} }),
            success({ structured_output: { answer: 2 } }),
            msg({ type: 'stream_event' }),
        ]);
        const result = await build(fake).generate<{ answer: number }>({ prompt: 'p', schema });
        expect(result.value).toStrictEqual({ answer: 2 });
    });

    it('rejects when the stream ends without any terminal result', async () => {
        const fake = scripted([
            msg({ type: 'system', subtype: 'init' }),
            msg({ type: 'assistant' }),
        ]);
        const error = await rejection(build(fake).generate({ prompt: 'p', schema }));
        expect(error.message).toBe(
            'AnthropicAgentProvider: Agent SDK stream ended without a terminal result message.',
        );
        expect(error.subtype).toBe('no_terminal_result');
        expect(error.costUsd).toBe(0);
    });

    it('rejects with the SDK error subtype, listed errors and accrued cost', async () => {
        const fake = scripted([failure('error_max_turns')]);
        const error = await rejection(build(fake).generate({ prompt: 'p', schema }));
        expect(error.message).toBe(
            "AnthropicAgentProvider: Agent SDK terminated with 'error_max_turns': first; second",
        );
        expect(error.subtype).toBe('error_max_turns');
        expect(error.costUsd).toBe(0.5);
    });

    it('does not retry in json_schema mode', async () => {
        const fake = scripted([failure('error_during_execution')]);
        await rejection(build(fake).generate({ prompt: 'p', schema }));
        expect(fake.calls).toHaveLength(1);
    });

    it('lets a thrown SDK error propagate unchanged', async () => {
        const boom = new Error('socket hang up');
        const queryFn: QueryFn = () => {
            throw boom;
        };
        await expect(
            new AnthropicAgentProvider({ env: baseEnv, queryFn }).generate({ prompt: 'p', schema }),
        ).rejects.toBe(boom);
    });

    it('rejects a missing subscription token before any query is issued', async () => {
        const fake = scripted([success()]);
        const provider = new AnthropicAgentProvider({
            env: { PATH: '/usr/bin' },
            queryFn: fake.queryFn,
        });
        const error = await rejection(provider.generate({ prompt: 'p', schema }));
        expect(error.subtype).toBe('missing_oauth_token');
        expect(fake.calls).toHaveLength(0);
    });
});

describe('generate: abort pre-check', () => {
    it('rejects an already-aborted request without issuing a query', async () => {
        const fake = scripted([success()]);
        const controller = new AbortController();
        controller.abort();
        const error = await rejection(
            build(fake).generate({ prompt: 'p', schema, signal: controller.signal }),
        );
        expect(error.message).toBe('AnthropicAgentProvider.generate: request aborted.');
        expect(error.subtype).toBe('aborted');
        expect(error.costUsd).toBe(0);
        expect(fake.calls).toHaveLength(0);
    });

    it('rejects an already-aborted request in prompt mode too', async () => {
        const fake = scripted([success()]);
        const controller = new AbortController();
        controller.abort();
        const error = await rejection(
            build(fake, { outputMode: 'prompt' }).generate({
                prompt: 'p',
                schema,
                signal: controller.signal,
            }),
        );
        expect(error.subtype).toBe('aborted');
        expect(fake.calls).toHaveLength(0);
    });

    it.each([
        ['json_schema', 'json_schema' as const],
        ['prompt', 'prompt' as const],
    ])(
        'hands the SDK an already-aborted controller when the signal fires after the entry guard (%s mode)',
        async (_name, outputMode) => {
            const fake = scripted([success()]);
            const caller = new AbortController();
            const reason = new Error('fired mid-build');
            let reads = 0;
            const request = {
                prompt: 'p',
                schema,
                signal: caller.signal,
                // Read while the options are being built: after the entry guard
                // passed, before the signal is adapted to a controller.
                get model(): string | undefined {
                    reads += 1;
                    caller.abort(reason);
                    return undefined;
                },
            };
            await build(fake, { outputMode }).generate(request);
            expect(reads).toBeGreaterThan(0);
            const forwarded = fake.calls[0]?.options.abortController;
            expect(forwarded?.signal.aborted).toBe(true);
            expect(forwarded?.signal.reason).toBe(reason);
        },
    );

    it('runs normally with a signal that has not fired', async () => {
        const fake = scripted([success()]);
        const result = await build(fake).generate({
            prompt: 'p',
            schema,
            signal: new AbortController().signal,
        });
        expect(result.value).toStrictEqual({ answer: 42 });
    });
});

describe('generate: prompt mode', () => {
    const promptProvider = (fake: { queryFn: QueryFn }) => build(fake, { outputMode: 'prompt' });

    it('asks for raw JSON with no outputFormat and the small turn budget', async () => {
        const fake = scripted([success()]);
        await promptProvider(fake).generate({ prompt: 'the prompt', schema, system: 'sys' });

        expect(fake.calls[0]?.prompt).toBe(buildPromptModePrompt('the prompt', schema));
        expect(fake.calls[0]?.options).toStrictEqual({
            model: 'haiku',
            ...HERMETIC,
            env: EXPECTED_ENV,
            disallowedTools: DISALLOWED_TOOLS,
            permissionMode: 'dontAsk',
            systemPrompt: 'sys',
            maxTurns: 2,
        });
    });

    it('parses and validates the terminal text locally', async () => {
        const fake = scripted([success({ result: 'Here:\n```json\n{"answer": 7}\n```' })]);
        const result = await promptProvider(fake).generate<{ answer: number }>({
            prompt: 'p',
            schema,
        });
        expect(result).toStrictEqual({
            value: { answer: 7 },
            costUsd: 0.25,
            model: 'claude-test',
            rawText: 'Here:\n```json\n{"answer": 7}\n```',
            usage: {
                inputTokens: 11,
                outputTokens: 22,
                cacheReadTokens: 33,
                cacheWriteTokens: 44,
            },
            cached: false,
        });
        expect(fake.calls).toHaveLength(1);
    });

    it('falls back to the request model, then the constructor model, when none is served', async () => {
        const fake = scripted([success({ modelUsage: {} })], [success({ modelUsage: {} })]);
        const provider = promptProvider(fake);
        expect((await provider.generate({ prompt: 'p', schema, model: 'req' })).model).toBe('req');
        expect((await provider.generate({ prompt: 'p', schema })).model).toBe('haiku');
    });

    it('omits usage when the terminal result carries none', async () => {
        const fake = scripted([success({ usage: undefined })]);
        const result = await promptProvider(fake).generate({ prompt: 'p', schema });
        expect(result.usage).toBeUndefined();
    });

    it('retries once after unparseable text and sums the cost of both attempts', async () => {
        const fake = scripted(
            [success({ result: 'no json at all', total_cost_usd: 0.1 })],
            [success({ result: '{"answer": 3}', total_cost_usd: 0.2 })],
        );
        const result = await promptProvider(fake).generate<{ answer: number }>({
            prompt: 'p',
            schema,
        });
        expect(result.value).toStrictEqual({ answer: 3 });
        expect(result.costUsd).toBeCloseTo(0.3, 10);
        expect(fake.calls).toHaveLength(2);
        expect(fake.calls[1]).toStrictEqual(fake.calls[0]);
    });

    it('retries once after output that fails schema validation', async () => {
        const fake = scripted(
            [success({ result: '{"other": 1}', total_cost_usd: 0.1 })],
            [success({ result: '{"answer": 4}', total_cost_usd: 0.4 })],
        );
        const result = await promptProvider(fake).generate<{ answer: number }>({
            prompt: 'p',
            schema,
        });
        expect(result.value).toStrictEqual({ answer: 4 });
        expect(result.costUsd).toBeCloseTo(0.5, 10);
    });

    it('fails after exactly two attempts, with both costs and the last failure reason', async () => {
        const fake = scripted(
            [success({ result: '{"other": 1}', total_cost_usd: 0.1 })],
            [success({ result: 'still prose', total_cost_usd: 0.2 })],
        );
        const error = await rejection(promptProvider(fake).generate({ prompt: 'p', schema }));
        expect(fake.calls).toHaveLength(2);
        expect(error.message).toBe(
            'AnthropicAgentProvider: prompt-mode failed to produce a valid object after a retry: ' +
                'AnthropicAgentProvider: prompt-mode output contained no JSON object.',
        );
        expect(error.subtype).toBe('prompt_parse_failed');
        expect(error.costUsd).toBeCloseTo(0.3, 10);
    });

    it('names a schema-validation failure as the last reason when that is what failed', async () => {
        const fake = scripted(
            [success({ result: '{"other": 1}' })],
            [success({ result: '{"x": 1}' })],
        );
        const error = await rejection(promptProvider(fake).generate({ prompt: 'p', schema }));
        expect(error.message).toBe(
            'AnthropicAgentProvider: prompt-mode failed to produce a valid object after a retry: ' +
                'AnthropicAgentProvider: prompt-mode output failed schema validation.',
        );
        expect(error.costUsd).toBeCloseTo(0.5, 10);
    });

    it('throws a terminal SDK error on the first attempt without retrying', async () => {
        const fake = scripted([failure('error_max_turns', { total_cost_usd: 0.6 })]);
        const error = await rejection(promptProvider(fake).generate({ prompt: 'p', schema }));
        expect(error.message).toBe(
            "AnthropicAgentProvider: Agent SDK terminated with 'error_max_turns': first; second",
        );
        expect(error.subtype).toBe('error_max_turns');
        expect(error.costUsd).toBe(0.6);
        expect(fake.calls).toHaveLength(1);
    });

    it('omits the error list from a terminal error that carries none', async () => {
        const fake = scripted([failure('error_during_execution', { errors: [] })]);
        const error = await rejection(promptProvider(fake).generate({ prompt: 'p', schema }));
        expect(error.message).toBe(
            "AnthropicAgentProvider: Agent SDK terminated with 'error_during_execution'",
        );
    });

    it('omits the error list when the terminal error has no errors field at all', async () => {
        const fake = scripted([failure('error_during_execution', { errors: undefined })]);
        const error = await rejection(promptProvider(fake).generate({ prompt: 'p', schema }));
        expect(error.message).toBe(
            "AnthropicAgentProvider: Agent SDK terminated with 'error_during_execution'",
        );
    });

    it('adds the cost already accrued to a terminal error on the retry attempt', async () => {
        const fake = scripted(
            [success({ result: 'prose', total_cost_usd: 0.1 })],
            [failure('error_max_budget_usd', { total_cost_usd: 0.7 })],
        );
        const error = await rejection(promptProvider(fake).generate({ prompt: 'p', schema }));
        expect(error.subtype).toBe('error_max_budget_usd');
        expect(error.costUsd).toBeCloseTo(0.8, 10);
        expect(fake.calls).toHaveLength(2);
    });

    it('propagates an unexpected non-provider error from validation instead of retrying', async () => {
        const hostile: JsonSchema = { type: 'object', properties: { x: null } };
        const fake = scripted([success({ result: '{}' })], [success({ result: '{}' })]);
        await expect(
            promptProvider(fake).generate({ prompt: 'p', schema: hostile }),
        ).rejects.toBeInstanceOf(TypeError);
        expect(fake.calls).toHaveLength(1);
    });
});

describe('extractResult messages', () => {
    const asResult = (message: SDKMessage): SDKResultMessage => message as SDKResultMessage;

    it('lists multiple SDK errors joined by "; "', () => {
        expect(() => extractResult(asResult(failure('error_max_turns')), 'm')).toThrow(
            "AnthropicAgentProvider: Agent SDK terminated with 'error_max_turns': first; second",
        );
    });

    it('omits the list for an empty or absent errors field', () => {
        for (const errors of [[], undefined]) {
            expect(() =>
                extractResult(asResult(failure('error_max_turns', { errors })), 'm'),
            ).toThrow(
                new AgentProviderError(
                    "AnthropicAgentProvider: Agent SDK terminated with 'error_max_turns'",
                    'error_max_turns',
                    0.5,
                ),
            );
        }
    });

    it('describes a success without structured_output exactly', () => {
        try {
            extractResult(asResult(success({ structured_output: undefined })), 'm');
            expect.unreachable('should have thrown');
        } catch (error) {
            const e = error as AgentProviderError;
            expect(e.message).toBe(
                'AnthropicAgentProvider: Agent SDK returned success but no structured_output (schema mode produced no object).',
            );
            expect(e.subtype).toBe('missing_structured_output');
            expect(e.costUsd).toBe(0.25);
        }
    });

    it('accepts falsy-but-defined structured output values', () => {
        for (const value of [0, '', false, null]) {
            const result = extractResult(asResult(success({ structured_output: value })), 'm');
            expect(result.value).toBe(value);
        }
    });

    it('yields no usage when the result has none', () => {
        expect(extractResult(asResult(success({ usage: undefined })), 'm').usage).toBeUndefined();
    });

    it('maps absent or non-numeric usage counters to undefined, keeping numeric ones', () => {
        const result = extractResult(
            asResult(
                success({
                    usage: { input_tokens: 5, output_tokens: '7', cache_read_input_tokens: 0 },
                }),
            ),
            'm',
        );
        expect(result.usage).toStrictEqual({
            inputTokens: 5,
            outputTokens: undefined,
            cacheReadTokens: 0,
            cacheWriteTokens: undefined,
        });
    });
});

describe('pickServedModel ties and sums', () => {
    const usage = (entries: Record<string, Record<string, unknown>>) =>
        entries as unknown as SDKResultMessage['modelUsage'];

    it('adds input and output tokens when ranking models', () => {
        // Subtracting instead would rank "a" (10 - 9 = 1) below "b" (3 - 0 = 3).
        const modelUsage = usage({
            a: { inputTokens: 10, outputTokens: 9 },
            b: { inputTokens: 3, outputTokens: 0 },
        });
        expect(pickServedModel(modelUsage, 'fb')).toBe('a');
    });

    it('keeps the first model on an exact tie', () => {
        const modelUsage = usage({
            first: { inputTokens: 4, outputTokens: 6 },
            second: { inputTokens: 5, outputTokens: 5 },
        });
        expect(pickServedModel(modelUsage, 'fb')).toBe('first');
    });

    it('prefers a later model that is strictly larger', () => {
        const modelUsage = usage({
            small: { inputTokens: 1, outputTokens: 1 },
            big: { inputTokens: 1, outputTokens: 2 },
        });
        expect(pickServedModel(modelUsage, 'fb')).toBe('big');
    });

    it('treats non-numeric counters as zero and still picks a model with no counters', () => {
        expect(
            pickServedModel(usage({ only: { inputTokens: 'x', outputTokens: null } }), 'fb'),
        ).toBe('only');
        expect(
            pickServedModel(
                usage({ a: { inputTokens: 'x' }, b: { inputTokens: 2, outputTokens: 'y' } }),
                'fb',
            ),
        ).toBe('b');
    });
});
