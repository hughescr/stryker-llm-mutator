/*
 * OFFLINE tests for the shared structured-JSON helpers.
 *
 * These cover the PURE, provider-agnostic parse/validate/prompt-build core that
 * was extracted from the Anthropic Agent SDK provider into `src/llm/structured-json`
 * so the OpenAI-compatible provider can reuse it without pulling the Agent SDK.
 * They NEVER touch the network — exactly the fenced / unfenced / prose-wrapped /
 * malformed / schema-shape cases the prompt path relies on. The Anthropic
 * provider re-exports these same helpers, and its own test file exercises them
 * through that re-export; this file pins the canonical module directly.
 */

import { describe, expect, it } from 'bun:test';

import {
    AgentProviderError,
    buildPromptModePrompt,
    extractJsonObject,
    validateAgainstSchema,
} from '../../src/llm/structured-json';
import type { JsonSchema } from '../../src/llm/types';

describe('buildPromptModePrompt', () => {
    const schema: JsonSchema = {
        type: 'object',
        required: ['x'],
        properties: { x: { type: 'number' } },
    };

    it('appends the raw-JSON directive and the stringified schema after the base prompt', () => {
        const out = buildPromptModePrompt('Do the thing.', schema);
        expect(out.startsWith('Do the thing.')).toBe(true);
        expect(out).toContain('Output ONLY a single raw JSON object');
        expect(out).toContain('no markdown code fences');
        expect(out).toContain(JSON.stringify(schema));
    });

    it('leaves the schema JSON intact so the model sees the exact contract', () => {
        const out = buildPromptModePrompt('p', schema);
        // The schema appears verbatim as JSON, parseable back out of the prompt.
        const tail = out.slice(out.indexOf('{'));
        expect(JSON.parse(tail)).toEqual(schema);
    });
});

describe('extractJsonObject', () => {
    it('parses an unfenced bare JSON object', () => {
        expect(extractJsonObject('{"a":1,"b":"two"}')).toEqual({ a: 1, b: 'two' });
    });

    it('strips a ```json fence and parses the object inside', () => {
        const text = '```json\n{"candidates":[{"original":"a"}]}\n```';
        expect(extractJsonObject(text)).toEqual({ candidates: [{ original: 'a' }] });
    });

    it('strips a bare ``` fence (no language tag)', () => {
        expect(extractJsonObject('```\n{"ok":true}\n```')).toEqual({ ok: true });
    });

    it('extracts the first balanced object from prose-wrapped text', () => {
        const text = 'Sure! Here is the result:\n{"x": {"y": 2}}\nLet me know if you need more.';
        expect(extractJsonObject(text)).toEqual({ x: { y: 2 } });
    });

    it('honors braces inside JSON strings when balancing', () => {
        expect(extractJsonObject('{"s":"a } b { c"}')).toEqual({ s: 'a } b { c' });
    });

    it('throws prompt_parse_failed when there is no object at all', () => {
        try {
            extractJsonObject('no json here, just prose');
            expect.unreachable('should have thrown');
        } catch (err) {
            expect(err).toBeInstanceOf(AgentProviderError);
            expect((err as AgentProviderError).subtype).toBe('prompt_parse_failed');
        }
    });

    it('throws prompt_parse_failed when the braces never balance', () => {
        expect(() => extractJsonObject('{"a": 1, "b": ')).toThrow(AgentProviderError);
    });

    it('throws prompt_parse_failed when the slice is malformed JSON', () => {
        // Balanced braces but not valid JSON (single quotes / bare keys).
        expect(() => extractJsonObject("{a: 'b'}")).toThrow(/did not parse/);
    });
});

/** Run `fn`, returning the AgentProviderError it threw (failing the test if it did not throw one). */
function thrownAgentError(fn: () => unknown): AgentProviderError {
    try {
        fn();
    } catch (error) {
        expect(error).toBeInstanceOf(AgentProviderError);
        return error as AgentProviderError;
    }
    throw new Error('expected the call to throw an AgentProviderError');
}

describe('extractJsonObject exact failures', () => {
    it('reports a missing object with its message, subtype and zero cost', () => {
        const error = thrownAgentError(() => extractJsonObject('just prose'));
        expect(error.message).toBe(
            'AnthropicAgentProvider: prompt-mode output contained no JSON object.',
        );
        expect(error.subtype).toBe('prompt_parse_failed');
        expect(error.costUsd).toBe(0);
    });

    it('reports unbalanced braces with their own message, subtype and zero cost', () => {
        const error = thrownAgentError(() => extractJsonObject('{"a": {"b": 1}'));
        expect(error.message).toBe(
            'AnthropicAgentProvider: prompt-mode output had no balanced top-level JSON object.',
        );
        expect(error.subtype).toBe('prompt_parse_failed');
        expect(error.costUsd).toBe(0);
    });

    it('reports a balanced but malformed slice with the parser message appended', () => {
        const error = thrownAgentError(() => extractJsonObject("{a: 'b'}"));
        let parserMessage = '';
        try {
            JSON.parse("{a: 'b'}");
        } catch (parserError) {
            parserMessage = (parserError as Error).message;
        }
        expect(parserMessage).not.toBe('');
        expect(error.message).toBe(
            `AnthropicAgentProvider: prompt-mode JSON did not parse: ${parserMessage}`,
        );
        expect(error.subtype).toBe('prompt_parse_failed');
        expect(error.costUsd).toBe(0);
    });

    it('treats an empty object as balanced', () => {
        expect(extractJsonObject('{}')).toEqual({});
    });
});

describe('extractJsonObject scanning', () => {
    it.each([
        ['an escaped quote inside a string', '{"s":"a\\"b","t":"}"}', { s: 'a"b', t: '}' }],
        [
            'an escaped backslash before the closing quote',
            '{"s":"a\\\\","t":"}"}',
            { s: 'a\\', t: '}' },
        ],
        ['a brace-bearing string after an escape', '{"s":"\\n{","t":1}', { s: '\n{', t: 1 }],
        ['text after the object', '{"a":1} trailing {"b":2}', { a: 1 }],
        [
            'an object whose last char is the very last char of the text',
            'x{"a":{"b":2}}',
            { a: { b: 2 } },
        ],
        ['a closing fence glued to the object', '{"a":1}```', { a: 1 }],
        ['an opening fence glued to the object', '```{"a":1}\n```', { a: 1 }],
        ['a fence marker inside a string value', '{"s":"x```y"}', { s: 'x```y' }],
        ['an object that is the entire text', '{"a":1}', { a: 1 }],
        ['an astral character before the closing brace', '{"s":"😀"}', { s: '😀' }],
        [
            'several astral characters and a trailing tail',
            '{"s":"😀😀","t":"}"}😀}',
            { s: '😀😀', t: '}' },
        ],
        ['a lone surrogate in a string', '{"s":"\ud83d","t":1}', { s: '\ud83d', t: 1 }],
        ['an astral character in prose before the object', '😀 {"a":1} 😀', { a: 1 }],
    ])('extracts %s', (_name, text, expected) => {
        expect(extractJsonObject(text)).toEqual(expected);
    });

    it.each([
        ['an object cut off right after its last member', '{"a":1'],
        ['an unclosed object holding astral characters', '{"s":"😀😀"'],
        ['a closing brace that only appears inside a string', '{"s":"}😀'],
    ])('reports %s as unbalanced', (_name, text) => {
        const error = thrownAgentError(() => extractJsonObject(text));
        expect(error.message).toBe(
            'AnthropicAgentProvider: prompt-mode output had no balanced top-level JSON object.',
        );
    });

    it('ignores a stray backslash outside any string rather than escaping the next char', () => {
        // Outside a string the backslash is NOT an escape: the quote after it still opens
        // a string, so the braces never balance (instead of the slice reaching the parser).
        const error = thrownAgentError(() => extractJsonObject('{\\"a\\":1}'));
        expect(error.message).toBe(
            'AnthropicAgentProvider: prompt-mode output had no balanced top-level JSON object.',
        );
    });

    it('slices from the first brace so prose before it never reaches the parser', () => {
        expect(extractJsonObject('prefix } text {"a":[{"b":1}]} suffix')).toEqual({
            a: [{ b: 1 }],
        });
    });
});

describe('validateAgainstSchema', () => {
    const schema: JsonSchema = {
        type: 'object',
        required: ['candidates'],
        properties: {
            candidates: {
                type: 'array',
                items: {
                    type: 'object',
                    required: ['original', 'replacement'],
                    properties: {
                        original: { type: 'string' },
                        replacement: { type: 'string' },
                    },
                },
            },
        },
    };

    it('returns a valid object unchanged', () => {
        const value = { candidates: [{ original: 'a', replacement: 'b' }] };
        expect(validateAgainstSchema(value, schema)).toEqual(value);
    });

    it('returns undefined when a required top-level key is missing', () => {
        expect(validateAgainstSchema({ other: 1 }, schema)).toBeUndefined();
    });

    it('returns undefined when the value is not an object', () => {
        expect(validateAgainstSchema([1, 2, 3], schema)).toBeUndefined();
        expect(validateAgainstSchema('nope', schema)).toBeUndefined();
        expect(validateAgainstSchema(null, schema)).toBeUndefined();
    });

    it('returns undefined when a required array property is present but not an array', () => {
        expect(validateAgainstSchema({ candidates: 'not-an-array' }, schema)).toBeUndefined();
    });

    it('drops array items that fail the item sub-schema, keeping valid ones', () => {
        const value = {
            candidates: [
                { original: 'a', replacement: 'b' }, // valid
                { original: 'c' }, // missing required replacement -> dropped
                { original: 1, replacement: 'd' }, // original not a string -> dropped
                'garbage', // not an object -> dropped
            ],
        };
        const out = validateAgainstSchema(value, schema) as { candidates: unknown[] };
        expect(out.candidates).toEqual([{ original: 'a', replacement: 'b' }]);
    });

    it('accepts any parsed value when the schema declares no object contract', () => {
        const loose: JsonSchema = { type: 'string' };
        expect(validateAgainstSchema('hello', loose)).toBe('hello');
    });

    it('passes through extra (non-array) properties without altering them', () => {
        const value = { candidates: [], note: 'kept' };
        expect(validateAgainstSchema(value, schema)).toEqual({ candidates: [], note: 'kept' });
    });
});

describe('validateAgainstSchema required-key and item rules', () => {
    const arraySchema = (extra: Record<string, unknown>): JsonSchema => ({
        type: 'object',
        properties: { list: { type: 'array', items: { type: 'object', ...extra } } },
    });

    it('requires EVERY listed key, not just one of them', () => {
        const s: JsonSchema = { type: 'object', required: ['a', 'b'] };
        expect(validateAgainstSchema({ a: 1 }, s)).toBeUndefined();
        expect(validateAgainstSchema({ b: 1 }, s)).toBeUndefined();
        expect(validateAgainstSchema({ a: 1, b: 2 }, s)).toEqual({ a: 1, b: 2 });
    });

    it('rejects a non-string entry in required even when the value has that key', () => {
        const s: JsonSchema = { type: 'object', required: [0] };
        expect(validateAgainstSchema({ '0': 'present' }, s)).toBeUndefined();
    });

    it('imposes no key requirement when the schema has no required array', () => {
        const value = { a: 1 };
        expect(validateAgainstSchema(value, { type: 'object' })).toBe(value);
        expect(validateAgainstSchema(value, { type: 'object', required: 'a' })).toBe(value);
    });

    it('leaves an absent or malformed non-required array property untouched', () => {
        const s: JsonSchema = {
            type: 'object',
            required: ['other'],
            properties: { other: { type: 'string' }, list: { type: 'array' } },
        };
        expect(validateAgainstSchema({ other: 'x', list: 'oops' }, s)).toEqual({
            other: 'x',
            list: 'oops',
        });
        expect(validateAgainstSchema({ other: 'x' }, s)).toEqual({ other: 'x' });
    });

    it('does not fail a missing array property when the schema has no required array', () => {
        const s: JsonSchema = { type: 'object', properties: { list: { type: 'array' } } };
        expect(validateAgainstSchema({}, s)).toEqual({});
    });

    it('fails a required array property that is absent', () => {
        const s: JsonSchema = {
            type: 'object',
            required: ['list'],
            properties: { list: { type: 'array' } },
        };
        expect(validateAgainstSchema({ list: 1 }, s)).toBeUndefined();
    });

    it('keeps array items untouched when the array property declares no items schema', () => {
        const s: JsonSchema = { type: 'object', properties: { list: { type: 'array' } } };
        expect(validateAgainstSchema({ list: [1, 'x', null] }, s)).toEqual({
            list: [1, 'x', null],
        });
    });

    it('does not filter items of a non-object items schema', () => {
        const s: JsonSchema = {
            type: 'object',
            properties: { list: { type: 'array', items: { type: 'string' } } },
        };
        expect(validateAgainstSchema({ list: [1, 'x'] }, s)).toEqual({ list: [1, 'x'] });
    });

    it('drops an item that lacks a required key even when that key is not a string type', () => {
        const s = arraySchema({ required: ['n'], properties: { n: { type: 'number' } } });
        expect(validateAgainstSchema({ list: [{ n: 1 }, {}, { m: 2 }] }, s)).toEqual({
            list: [{ n: 1 }],
        });
    });

    it('does not type-check required item keys that are not declared strings', () => {
        const s = arraySchema({ required: ['n', 'u'], properties: { n: { type: 'number' } } });
        expect(validateAgainstSchema({ list: [{ n: 'text', u: 5 }] }, s)).toEqual({
            list: [{ n: 'text', u: 5 }],
        });
    });

    it('drops an item whose declared-string key holds a non-string', () => {
        const s = arraySchema({ required: ['s'], properties: { s: { type: 'string' } } });
        expect(validateAgainstSchema({ list: [{ s: 'ok' }, { s: 3 }] }, s)).toEqual({
            list: [{ s: 'ok' }],
        });
    });

    it('keeps required-key-only items when the items schema declares no properties', () => {
        const s = arraySchema({ required: ['a'] });
        expect(validateAgainstSchema({ list: [{ a: 1 }, { b: 1 }] }, s)).toEqual({
            list: [{ a: 1 }],
        });
    });

    it('keeps any object item when the items schema declares properties but no required list', () => {
        const s = arraySchema({ properties: { s: { type: 'string' } } });
        expect(validateAgainstSchema({ list: [{}, { s: 1 }] }, s)).toEqual({
            list: [{}, { s: 1 }],
        });
    });

    it('rejects an array or null item against an object items schema', () => {
        const s = arraySchema({});
        expect(validateAgainstSchema({ list: [[1], null, { ok: true }] }, s)).toEqual({
            list: [{ ok: true }],
        });
    });

    it('returns the value as-is (same reference) when the schema declares no properties', () => {
        const value = { a: 1 };
        expect(validateAgainstSchema(value, { type: 'object', required: ['a'] })).toBe(value);
    });

    it('does not mutate the input and returns a copy when it filters', () => {
        const s = arraySchema({ required: ['s'] });
        const value = { list: [{ s: 1 }, {}] };
        const out = validateAgainstSchema(value, s);
        expect(out).toEqual({ list: [{ s: 1 }] });
        expect(value.list).toHaveLength(2);
    });
});

describe('AgentProviderError', () => {
    it('carries subtype and costUsd', () => {
        const err = new AgentProviderError('msg', 'some_subtype', 1.23);
        expect(err.name).toBe('AgentProviderError');
        expect(err.subtype).toBe('some_subtype');
        expect(err.costUsd).toBe(1.23);
        expect(err).toBeInstanceOf(Error);
    });
});
