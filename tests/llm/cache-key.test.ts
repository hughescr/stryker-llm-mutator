/*
 * OFFLINE tests pinning the exact canonical form hashed into a cache key, so the
 * stable schema serialization (null / primitive / undefined values, nested
 * arrays and objects, key order) and the empty-system default cannot drift
 * without changing every stored cache key.
 */

import { createHash } from 'node:crypto';

import { describe, expect, it } from 'bun:test';

import { computeCacheKey } from '../../src/llm/cache';

/** The SHA-256 of `model \0 prompt \0 system \0 canonicalSchema`, computed independently. */
function digest(model: string, prompt: string, system: string, canonicalSchema: string): string {
    return createHash('sha256')
        .update(`${model}\0${prompt}\0${system}\0${canonicalSchema}`)
        .digest('hex');
}

describe('computeCacheKey canonical form', () => {
    it.each([
        ['an empty object', {}, '{}'],
        ['sorted keys', { b: 1, a: 2 }, '{"a":2,"b":1}'],
        ['a null value', { a: null }, '{"a":null}'],
        ['an undefined value serialized as null', { a: undefined }, '{"a":null}'],
        [
            'primitives',
            { s: 'x', n: 1.5, t: true, f: false },
            '{"f":false,"n":1.5,"s":"x","t":true}',
        ],
        ['an array of mixed values', { a: [1, 'x', null, [2]] }, '{"a":[1,"x",null,[2]]}'],
        ['an empty array', { a: [] }, '{"a":[]}'],
        [
            'nested objects sorted at every level',
            { z: { y: 1, x: 2 }, a: 0 },
            '{"a":0,"z":{"x":2,"y":1}}',
        ],
        ['objects inside arrays', { a: [{ d: 1, c: 2 }] }, '{"a":[{"c":2,"d":1}]}'],
        ['keys needing JSON escaping', { 'a"b': 1 }, '{"a\\"b":1}'],
    ])('hashes %s as its canonical JSON', (_name, schema, canonical) => {
        expect(computeCacheKey({ model: 'm', prompt: 'p', schema })).toBe(
            digest('m', 'p', '', canonical),
        );
    });

    it('hashes an absent system prompt as the empty string and a given one verbatim', () => {
        const schema = { type: 'object' };
        expect(computeCacheKey({ model: 'm', prompt: 'p', schema })).toBe(
            digest('m', 'p', '', '{"type":"object"}'),
        );
        expect(computeCacheKey({ model: 'm', prompt: 'p', system: 'sys', schema })).toBe(
            digest('m', 'p', 'sys', '{"type":"object"}'),
        );
    });

    it('separates model, prompt and system with delimiters so shifting text between them changes the key', () => {
        const schema = {};
        expect(computeCacheKey({ model: 'ab', prompt: 'c', schema })).not.toBe(
            computeCacheKey({ model: 'a', prompt: 'bc', schema }),
        );
        expect(computeCacheKey({ model: 'm', prompt: 'ab', system: 'c', schema })).not.toBe(
            computeCacheKey({ model: 'm', prompt: 'a', system: 'bc', schema }),
        );
    });
});
