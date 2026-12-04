/*
 * Offline unit tests for the shared string comparator.
 */

import { describe, expect, it } from 'bun:test';

import { compareStrings } from '../src/compare';

describe('compareStrings', () => {
    it.each([
        ['a', 'b', -1],
        ['b', 'a', 1],
        ['a', 'a', 0],
        ['', '', 0],
        ['', 'a', -1],
        ['a', '', 1],
        ['LlmArithmetic', 'LlmComparison', -1],
        ['LlmNumber', 'LlmNull', 1],
        // Code-unit order: every upper-case letter sorts before every lower-case one.
        ['Z', 'a', -1],
        ['a', 'Z', 1],
    ] as const)('compareStrings(%j, %j) is %d', (a, b, expected) => {
        expect(compareStrings(a, b)).toBe(expected);
    });
});
