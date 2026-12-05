import {
    cloneNode,
    identifier,
    isArrayExpression,
    isExpression,
    isIdentifier,
    isMemberExpression,
    isSpreadElement,
} from '@babel/types';

import type { NodeMutator } from './types';

/** A `Map` so inherited keys such as `constructor` are never mistaken for combinators. */
const SWAP_TABLE: ReadonlyMap<string, readonly string[]> = new Map([
    ['all', ['allSettled', 'race']],
    ['allSettled', ['all']],
    ['race', ['all']],
    ['any', ['all']],
]);

/** Swap an unshadowed global Promise combinator only when its awaited value is discarded. */
export const promiseCombinatorSwapMutator: NodeMutator = {
    name: 'PromiseCombinatorSwap',

    // The explicit conditions are the safety boundary for this deliberately narrow mutator.
    // oxlint-disable-next-line eslint/complexity
    *mutate(path) {
        if (!path.isCallExpression()) {
            return;
        }
        const { node } = path;
        const { callee } = node;
        const awaitPath = path.parentPath;
        if (
            !isMemberExpression(callee) ||
            callee.computed ||
            !isIdentifier(callee.object, { name: 'Promise' }) ||
            !isIdentifier(callee.property) ||
            node.arguments.length !== 1 ||
            !isExpression(node.arguments[0]) ||
            // An await's only child is its argument, so this call IS what is awaited.
            !awaitPath?.isAwaitExpression() ||
            !awaitPath.parentPath?.isExpressionStatement() ||
            path.scope?.getBinding === undefined ||
            path.scope.getBinding('Promise') !== undefined
        ) {
            return;
        }
        const swapNames = SWAP_TABLE.get(callee.property.name);
        if (swapNames === undefined) {
            return;
        }

        const knownCardinality =
            isArrayExpression(node.arguments[0]) &&
            !node.arguments[0].elements.some(element => isSpreadElement(element))
                ? node.arguments[0].elements.length
                : undefined;
        if (knownCardinality === 0 && callee.property.name === 'all') {
            return;
        }

        for (const swapName of swapNames) {
            // With one element `all` and `race` settle alike, so swapping between
            // them (`all` → `race`, and `race` → `all`) changes nothing observable.
            if (
                knownCardinality === 1 &&
                (callee.property.name === 'race' || swapName === 'race')
            ) {
                continue;
            }
            const replacement = cloneNode(node, true);
            const replacementCallee = replacement.callee;
            if (!isMemberExpression(replacementCallee)) {
                return;
            }
            replacementCallee.property = identifier(swapName);
            yield replacement;
        }
    },
};
