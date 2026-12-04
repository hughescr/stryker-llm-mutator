/*
 * Offline unit tests for `classifyNodes` over HAND-BUILT nodes: the paths real
 * Babel output cannot reach (a node type no parser option emits, a field a
 * parsed node never lacks, a non-node input) plus the shape memo. Each case
 * pins one guard of `src/pipeline/classify.ts` that a parsed pair leaves
 * unobservable. Pure, no Stryker, no network.
 */

import { afterEach, describe, expect, it, jest } from 'bun:test';

import type { Node } from '@babel/types';

import { classifyNodes } from '../../src/pipeline/classify';
import * as fingerprint from '../../src/pipeline/fingerprint';

/** Build a node from a plain record (the classifier reads nodes structurally). */
function node(fields: Record<string, unknown> & { type: string }): Node {
    return fields as unknown as Node;
}

const ident = (name: string): Node => node({ type: 'Identifier', name });
const num = (value: number): Node => node({ type: 'NumericLiteral', value });
const plus = (left: Node, right: Node): Node =>
    node({ type: 'BinaryExpression', operator: '+', left, right });

afterEach(() => {
    jest.restoreAllMocks();
});

describe('classifyNodes — normalization', () => {
    // `<T>x` and a parenthesized expression never survive a text parse (the pipeline's
    // JSX plugin reads `<T>x` as JSX and parens are not kept as nodes), so every
    // wrapper type is built by hand: the divergence AFTER it names the mutation.
    it.each([
        'TSAsExpression',
        'TSSatisfiesExpression',
        'TSNonNullExpression',
        'TSTypeAssertion',
        'TSInstantiationExpression',
        'ParenthesizedExpression',
    ])('looks through a %s wrapper', type => {
        const original = plus(node({ type, expression: ident('x') }), num(1));
        expect(classifyNodes(original, plus(ident('x'), num(2)))).toBe('LlmNumber');
    });

    it.each([
        'loc',
        'start',
        'end',
        'range',
        'extra',
        'leadingComments',
        'trailingComments',
        'innerComments',
        'comments',
        'errors',
        'typeAnnotation',
        'typeParameters',
        'typeArguments',
        'returnType',
        'declare',
        'definite',
        'decorators',
        'accessibility',
        'override',
        'readonly',
        'predicate',
    ])('drops the %s key before comparing', key => {
        // `zzz` sorts after every dropped key, so a kept key would diverge first.
        const original = node({ type: 'Foo', [key]: 1, zzz: ident('a') });
        const replacement = node({ type: 'Foo', [key]: 2, zzz: ident('b') });
        expect(classifyNodes(original, replacement)).toBe('LlmIdentifier');
    });

    it('names a PrivateName with no id like the bare `#` identifier', () => {
        expect(classifyNodes(node({ type: 'PrivateName' }), ident('#'))).toBe('LlmOther');
    });

    it('names a PrivateName by its id', () => {
        const original = node({ type: 'PrivateName', id: ident('x') });
        expect(classifyNodes(original, ident('#x'))).toBe('LlmOther');
        expect(classifyNodes(original, ident('#y'))).toBe('LlmIdentifier');
    });

    it('treats a key one node lacks as a scalar difference, not a crash', () => {
        expect(classifyNodes(node({ type: 'Foo', a: 1 }), node({ type: 'Foo' }))).toBe('LlmOther');
    });
});

describe('classifyNodes — non-node inputs', () => {
    const undef = ident('undefined');

    it('is LlmOther when either side is not a node, even if the other would name a category', () => {
        const garbage = null as unknown as Node;
        expect(classifyNodes(garbage, undef)).toBe('LlmOther');
        expect(classifyNodes(undef, garbage)).toBe('LlmOther');
    });
});

describe('classifyNodes — guards no parsed pair reaches', () => {
    it('counts `??` only on a LogicalExpression', () => {
        const original = node({ type: 'Foo', operator: '??' });
        expect(classifyNodes(original, node({ type: 'Foo', operator: '||' }))).toBe('LlmOther');
    });

    it('counts a `optional` flag only on an optional member or call', () => {
        const original = node({ type: 'Foo', optional: true });
        expect(classifyNodes(original, node({ type: 'Foo', optional: false }))).toBe('LlmOther');
    });

    it('names `!` as negation only on a UnaryExpression', () => {
        expect(classifyNodes(ident('x'), node({ type: 'Foo', operator: '!' }))).toBe('LlmOther');
    });

    it('names `undefined` as a constant only on an Identifier', () => {
        const original = node({ type: 'Foo', name: 'undefined' });
        expect(classifyNodes(original, node({ type: 'Bar' }))).toBe('LlmOther');
    });

    it('names a `callee` field a callee only on a call or `new`', () => {
        const original = node({ type: 'Foo', callee: ident('a') });
        expect(classifyNodes(original, node({ type: 'Foo', callee: num(1) }))).toBe('LlmNumber');
    });

    it('names a `property` field a member property only on a member expression', () => {
        const original = node({ type: 'Foo', property: ident('a') });
        expect(classifyNodes(original, node({ type: 'Foo', property: num(1) }))).toBe('LlmNumber');
    });

    it('compares the keys of BOTH nodes of an unlisted type', () => {
        const missing = node({ type: 'Foo' });
        const present = node({ type: 'Foo', zzz: ident('undefined') });
        expect(classifyNodes(missing, present)).toBe('LlmConstant');
        expect(classifyNodes(present, missing)).toBe('LlmConstant');
    });

    it('walks out of a callee only through MEMBER objects', () => {
        const call = (object: Node): Node =>
            node({
                type: 'CallExpression',
                callee: node({ type: 'Foo', object }),
                arguments: [],
            });
        expect(classifyNodes(call(ident('a')), call(num(1)))).toBe('LlmNumber');
    });
});

describe('classifyNodes — shape memo', () => {
    it('serializes each distinct node at most once', () => {
        const spy = jest.spyOn(fingerprint, 'nodeShape');
        const swapped = (a: string, b: string): Node =>
            node({
                type: 'ConditionalExpression',
                test: ident('flag'),
                consequent: ident(a),
                alternate: ident(b),
            });
        expect(classifyNodes(swapped('left', 'right'), swapped('right', 'left'))).toBe(
            'LlmTernary',
        );
        const objects = spy.mock.calls.map(([arg]) => arg).filter(arg => typeof arg === 'object');
        expect(objects.length).toBeGreaterThan(0);
        expect(new Set(objects).size).toBe(objects.length);
    });
});
