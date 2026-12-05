/*
 * Offline unit tests for the shared Babel traversal helpers (`babel-walk.ts`):
 * the node guard, the child iterator and the loc → Stryker range conversion.
 * Pure, synthetic nodes — no parse.
 */

import { describe, expect, it } from 'bun:test';

import {
    type AnyNode,
    BABEL_PLUGINS,
    childNodes,
    isNode,
    toStrykerRange,
} from '../../src/pipeline/babel-walk';

/** Build a synthetic node of an arbitrary type with arbitrary fields. */
function node(type: string, fields: Record<string, unknown> = {}): AnyNode {
    return { type, ...fields } as unknown as AnyNode;
}

/** The `type` tag of each node (synthetic tags are not real Babel node types). */
function typesOf(nodes: Iterable<AnyNode>): string[] {
    return [...nodes].map(n => n.type as string);
}

describe('BABEL_PLUGINS', () => {
    it('enables the TypeScript and JSX syntax the instrumenter parses', () => {
        expect(BABEL_PLUGINS).toEqual(['typescript', 'jsx']);
    });
});

describe('toStrykerRange', () => {
    it('subtracts 1 from each line and leaves the columns alone', () => {
        expect(
            toStrykerRange({ start: { line: 3, column: 7 }, end: { line: 5, column: 2 } }),
        ).toEqual({ start: { line: 2, column: 7 }, end: { line: 4, column: 2 } });
    });
});

describe('isNode', () => {
    it.each([
        ['an object with a string type', { type: 'Identifier' }, true],
        ['an empty-string type', { type: '' }, true],
        ['an object with a non-string type', { type: 5 }, false],
        ['an object without a type', { start: 1, end: 2 }, false],
        ['an array', [{ type: 'Identifier' }], false],
        ['null', null, false],
        ['undefined', undefined, false],
        ['a string', 'Identifier', false],
        ['a number', 3, false],
    ])('%s', (_name, value, expected) => {
        expect(isNode(value)).toBe(expected);
    });
});

describe('childNodes', () => {
    it('yields direct child nodes and the nodes of child arrays, in key order', () => {
        const a = node('A');
        const b = node('B');
        const c = node('C');
        const parent = node('Parent', { left: a, list: [b, c], right: node('D') });
        expect(typesOf(childNodes(parent))).toEqual(['A', 'B', 'C', 'D']);
    });

    it('yields the very same child objects, not copies', () => {
        const only = node('Only');
        expect([...childNodes(node('Parent', { only }))][0]).toBe(only);
    });

    it('skips non-node values: primitives, null, plain objects and non-node array items', () => {
        const real = node('Real');
        const parent = node('Parent', {
            name: 'x',
            count: 3,
            flag: true,
            nothing: null,
            missing: undefined,
            plain: { start: 1, end: 2 },
            mixed: [null, 1, 'a', { start: 1 }, { type: 7 }, real],
        });
        expect([...childNodes(parent)]).toEqual([real]);
    });

    it('never descends into `loc` or `extra`, even when they look like nodes', () => {
        const parent = node('Parent', {
            loc: { type: 'FakeLoc' },
            extra: { type: 'FakeExtra' },
            body: node('Body'),
        });
        expect(typesOf(childNodes(parent))).toEqual(['Body']);
    });

    it('does not descend into `loc` or `extra` arrays of nodes either', () => {
        const parent = node('Parent', {
            loc: [node('FakeLoc')],
            extra: [node('FakeExtra')],
        });
        expect([...childNodes(parent)]).toEqual([]);
    });

    it('yields nothing for a leaf node', () => {
        expect([...childNodes(node('Leaf', { name: 'x' }))]).toEqual([]);
    });
});
