import { describe, expect, it } from 'bun:test';
import { parseSync as parse, traverse } from '@babel/core';
import {
    type CallExpression,
    isCallExpression,
    isIdentifier,
    isMemberExpression,
    type MemberExpression,
    type Node,
} from '@babel/types';
import { arrayMethodSwapMutator } from '../../src/mutators/array-method-swap';
import type { NodePath } from '../../src/mutators/types';

function mutate(code: string): Node[] {
    const ast = parse(code, {
        configFile: false,
        babelrc: false,
        parserOpts: { plugins: ['typescript'] },
    });
    let found: NodePath | undefined;
    traverse(ast, {
        enter(p) {
            if (!found && p.isCallExpression()) {
                found = p;
                p.stop();
            }
        },
    });
    if (!found) {
        return [];
    }
    return [...arrayMethodSwapMutator.mutate(found)];
}
function method(n: Node) {
    expect(isCallExpression(n)).toBe(true);
    const c = (n as CallExpression).callee;
    if (!isMemberExpression(c)) {
        throw new Error('member expected');
    }
    return isIdentifier(c.property) ? c.property.name : '';
}
describe('arrayMethodSwapMutator', () => {
    it('swaps push and unshift while preserving repeated, multiple, and spread args', () => {
        for (const [code, want, count] of [
            ['xs.push(x,x,...ys)', 'unshift', 3],
            ['xs.unshift(a,b)', 'push', 2],
        ] as const) {
            const out = mutate(code);
            expect(out).toHaveLength(1);
            expect(method(out[0]!)).toBe(want);
            expect((out[0] as CallExpression).arguments).toHaveLength(count);
        }
    });
    it('preserves call type arguments', () => {
        const call = mutate('xs.push<string>(x)')[0] as CallExpression;
        expect(call.typeArguments).toMatchObject({ type: 'TSTypeParameterInstantiation' });
    });
    it('skips zero args, fresh empty arrays, callback methods, computed, and optional calls', () => {
        for (const code of [
            'xs.push()',
            '[].push(x)',
            'xs.map(f)',
            'xs.filter(f)',
            'xs.forEach(f)',
            'xs["push"](x)',
            'xs?.push(x)',
            'xs.push?.(x)',
        ]) {
            expect(mutate(code)).toHaveLength(0);
        }
    });
    it('has observable end-order behavior with multiple values', () => {
        const a = [0];
        a.push(1, 2);
        const b = [0];
        b.unshift(1, 2);
        expect(a).toEqual([0, 1, 2]);
        expect(b).toEqual([1, 2, 0]);
    });
});

/** The first call expression's path, so a test can inspect the ORIGINAL node too. */
function firstCall(code: string): { path: NodePath; original: CallExpression } {
    const ast = parse(code, {
        configFile: false,
        babelrc: false,
        parserOpts: { plugins: ['typescript'] },
    });
    let found: NodePath | undefined;
    traverse(ast, {
        enter(p) {
            if (!found && p.isCallExpression()) {
                found = p;
                p.stop();
            }
        },
    });
    if (!found) {
        throw new Error('no call expression');
    }
    return { path: found, original: found.node as CallExpression };
}

describe('arrayMethodSwapMutator — receivers, inherited names and node ownership', () => {
    it.each(['[1].push(x)', '[a, b].unshift(x)', '[,].push(x)', '[...xs].push(x)'])(
        'retains the non-empty array literal receiver in %s',
        code => {
            expect(mutate(code)).toHaveLength(1);
        },
    );

    it.each(['xs.constructor(x)', 'xs.toString(x)', 'xs.hasOwnProperty(x)', 'xs.__proto__(x)'])(
        'skips the inherited object member in %s',
        code => {
            expect(mutate(code)).toHaveLength(0);
        },
    );

    it('yields a fully fresh tree and leaves the original call untouched', () => {
        const { path, original } = firstCall('a.b.push(x, f(y))');
        const [replacement] = [...arrayMethodSwapMutator.mutate(path)] as CallExpression[];
        expect(replacement).toBeDefined();
        // The original still reads `push`.
        expect(method(original)).toBe('push');
        // Nothing is shared between the original and the replacement.
        expect(replacement).not.toBe(original);
        expect(replacement!.callee).not.toBe(original.callee);
        const callee = replacement!.callee as MemberExpression;
        const originalCallee = original.callee as MemberExpression;
        expect(callee.object).not.toBe(originalCallee.object);
        expect(replacement!.arguments[0]).not.toBe(original.arguments[0]);
        expect(replacement!.arguments[1]).not.toBe(original.arguments[1]);
        expect((replacement!.arguments[1] as CallExpression).arguments[0]).not.toBe(
            (original.arguments[1] as CallExpression).arguments[0],
        );
    });
});
