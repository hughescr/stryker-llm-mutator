import { describe, expect, it } from 'bun:test';
import { parseSync as parse, traverse } from '@babel/core';
import {
    type CallExpression,
    type Identifier,
    isCallExpression,
    isIdentifier,
    type MemberExpression,
    type Node,
} from '@babel/types';
import { callArgumentTweakMutator } from '../../src/mutators/call-argument-tweak';
import type { NodePath } from '../../src/mutators/types';

function mutate(code: string): Node[] {
    const ast = parse(code, {
        configFile: false,
        babelrc: false,
        parserOpts: { plugins: ['typescript'] },
    });
    let found: NodePath | undefined;
    traverse(ast, {
        enter(path) {
            if (!found && path.isCallExpression()) {
                found = path;
                path.stop();
            }
        },
    });
    if (!found) {
        return [];
    }
    return [...callArgumentTweakMutator.mutate(found)];
}
function names(node: Node): string[] {
    expect(isCallExpression(node)).toBe(true);
    return (node as CallExpression).arguments.map(a => (isIdentifier(a) ? a.name : '?'));
}
describe('callArgumentTweakMutator', () => {
    it('swaps exactly two distinct positional slice bounds', () =>
        expect(names(mutate('x.slice(start,end)')[0]!)).toEqual(['end', 'start']));
    it('preserves call type arguments', () => {
        const call = mutate('x.slice<number>(start,end)')[0] as CallExpression;
        expect(call.typeArguments).toMatchObject({ type: 'TSTypeParameterInstantiation' });
    });
    it('skips equal, spread, wrong-arity, arbitrary, computed, optional, and direct literal calls', () => {
        for (const code of [
            'x.slice(a,a)',
            'x.slice(...a,b)',
            'x.slice(a)',
            'x.slice(a,b,c)',
            'fn(a,b)',
            'x.substring(a,b)',
            'x["slice"](a,b)',
            'x?.slice(a,b)',
            'x.slice?.(a,b)',
            '[].slice(a,b)',
            '"".slice(a,b)',
        ]) {
            expect(mutate(code)).toHaveLength(0);
        }
    });
    it('retains non-empty literal receivers and witnesses changed slice output', () => {
        expect(mutate('"abc".slice(0,2)')).toHaveLength(1);
        expect('abc'.slice(0, 2)).toBe('ab');
        expect('abc'.slice(2, 0)).toBe('');
    });
    it.each(['[1].slice(a,b)', '[a, b].slice(0,2)', '[,].slice(a,b)'])(
        'retains the non-empty array literal receiver in %s',
        code => {
            expect(mutate(code)).toHaveLength(1);
        },
    );
    it('yields a fully fresh tree: the original call and its operands are shared with nothing', () => {
        const ast = parse('o.items.slice(a.b, c.d)', {
            configFile: false,
            babelrc: false,
            parserOpts: { plugins: ['typescript'] },
        });
        let found: NodePath | undefined;
        traverse(ast, {
            enter(path) {
                if (!found && path.isCallExpression()) {
                    found = path;
                    path.stop();
                }
            },
        });
        const original = found!.node as CallExpression;
        const [first, second] = original.arguments as [MemberExpression, MemberExpression];
        const [replacement] = [...callArgumentTweakMutator.mutate(found!)] as CallExpression[];
        // The original keeps its argument order.
        expect(original.arguments).toEqual([first, second]);
        expect(replacement!.callee).not.toBe(original.callee);
        const [swappedFirst, swappedSecond] = replacement!.arguments as [
            MemberExpression,
            MemberExpression,
        ];
        // The swapped bounds are copies, down to their own children.
        expect(swappedFirst).not.toBe(second);
        expect(swappedFirst.object).not.toBe(second.object);
        expect(swappedFirst.property).not.toBe(second.property);
        expect(swappedSecond).not.toBe(first);
        expect(swappedSecond.object).not.toBe(first.object);
        expect(swappedSecond.property).not.toBe(first.property);
        // ... and they read as the other bound.
        expect((swappedFirst.object as Identifier).name).toBe('c');
        expect((swappedSecond.object as Identifier).name).toBe('a');
    });
});
