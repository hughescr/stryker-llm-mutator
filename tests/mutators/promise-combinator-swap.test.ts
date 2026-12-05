import { describe, expect, it } from 'bun:test';
import { parseSync as parse, traverse } from '@babel/core';
import { type CallExpression, isIdentifier, isMemberExpression, type Node } from '@babel/types';
import { promiseCombinatorSwapMutator } from '../../src/mutators/promise-combinator-swap';
import type { NodePath } from '../../src/mutators/types';

function mutate(code: string): Node[] {
    const ast = parse(code, {
        sourceType: 'module',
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
    return [...promiseCombinatorSwapMutator.mutate(found)];
}
function method(n: Node) {
    const c = (n as CallExpression).callee;
    return isMemberExpression(c) && isIdentifier(c.property) ? c.property.name : '';
}
describe('promiseCombinatorSwapMutator', () => {
    it('preserves call type arguments', () => {
        const call = mutate(
            'async function f() { await Promise.all<number>(work); }',
        )[0] as CallExpression;
        expect(call.typeArguments).toMatchObject({ type: 'TSTypeParameterInstantiation' });
    });

    it('swaps unshadowed, discarded awaited global Promise calls', () =>
        expect(mutate('async function f(){ await Promise.all(xs); }').map(method).sort()).toEqual([
            'allSettled',
            'race',
        ]));
    it('keeps the small reverse table', () => {
        for (const name of ['allSettled', 'race', 'any']) {
            expect(mutate(`async function f(){ await Promise.${name}(xs); }`).map(method)).toEqual([
                'all',
            ]);
        }
    });
    it('skips consumed, chained, unawaited, computed, optional, and known equivalent calls', () => {
        for (const code of [
            'async function f(){const x=await Promise.all(xs)}',
            'async function f(){return await Promise.all(xs)}',
            'async function f(){g(await Promise.all(xs))}',
            'async function f(){await Promise.all(xs).then(g)}',
            'async function f(){Promise.all(xs)}',
            'async function f(){await Promise["all"](xs)}',
            'async function f(){await Promise?.all(xs)}',
            'async function f(){await Promise.all?.(xs)}',
            'async function f(){await Promise.all([])}',
            'async function f(){await Promise.race([x])}',
        ]) {
            expect(mutate(code)).toHaveLength(0);
        }
    });
    it('retains rejection-changing all-to-allSettled for a singleton', () =>
        expect(mutate('async function f(){await Promise.all([x])}').map(method)).toEqual([
            'allSettled',
        ]));
    it('skips parameter, local, and import bindings named Promise', () => {
        for (const code of [
            'async function f(Promise){await Promise.all(xs)}',
            'async function f(){const Promise=P;await Promise.all(xs)}',
            'import Promise from "p"; async function f(){await Promise.all(xs)}',
        ]) {
            expect(mutate(code)).toHaveLength(0);
        }
    });
    it('has observable completion-semantics behavior', async () => {
        let slowDone = false;
        const slow = new Promise<number>(resolve => {
            setTimeout(() => {
                slowDone = true;
                resolve(2);
            }, 5);
        });
        await Promise.race([Promise.resolve(1), slow]);
        expect(slowDone).toBe(false);
        await Promise.all([slow, Promise.resolve(3)]);
        expect(slowDone).toBe(true);
    });
});

describe('promiseCombinatorSwapMutator — receivers, arguments and array cardinality', () => {
    it.each([
        ['a receiver that is not Promise', 'async function f(){await Other.all(xs)}'],
        ['an inherited Promise member', 'async function f(){await Promise.constructor(xs)}'],
        ['a spread argument', 'async function f(){await Promise.all(...xs)}'],
        ['an extra argument', 'async function f(){await Promise.all(xs, extra)}'],
        ['no argument', 'async function f(){await Promise.all()}'],
    ])('skips %s', (_name, code) => {
        expect(mutate(code)).toHaveLength(0);
    });

    it.each([
        // [combinator, array literal, expected swaps in table order]
        ['all', '[a, b]', ['allSettled', 'race']],
        ['all', '[a, ...b]', ['allSettled', 'race']],
        ['all', '[...a]', ['allSettled', 'race']],
        ['all', '[a]', ['allSettled']],
        ['all', '[]', []],
        ['allSettled', '[]', ['all']],
        ['allSettled', '[a]', ['all']],
        ['allSettled', '[a, b]', ['all']],
        ['any', '[]', ['all']],
        ['any', '[a]', ['all']],
        ['any', '[a, b]', ['all']],
        ['race', '[]', ['all']],
        ['race', '[a]', []],
        ['race', '[a, b]', ['all']],
        ['race', '[...a]', ['all']],
    ])('swaps Promise.%s(%s) to exactly %j', (name, array, expected) => {
        const code = `async function f(){await Promise.${name}(${array})}`;
        expect(mutate(code).map(method)).toEqual(expected);
    });

    it('yields fresh calls that leave the original untouched', () => {
        const ast = parse('async function f(){await Promise.all(xs)}', {
            sourceType: 'module',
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
        const original = found!.node as CallExpression;
        const swaps = [...promiseCombinatorSwapMutator.mutate(found!)] as CallExpression[];
        expect(swaps).toHaveLength(2);
        expect(method(original)).toBe('all');
        expect(swaps[0]).not.toBe(swaps[1]);
        expect(swaps[0]!.callee).not.toBe(swaps[1]!.callee);
        expect(swaps[0]!.callee).not.toBe(original.callee);
        expect(swaps[0]!.arguments[0]).not.toBe(original.arguments[0]);
    });
});
