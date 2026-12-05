import {
    cloneNode,
    identifier,
    isArrayExpression,
    isIdentifier,
    isMemberExpression,
} from '@babel/types';

import type { NodeMutator } from './types';

/** A `Map` so inherited keys such as `constructor` are never mistaken for methods. */
const SWAP_TABLE: ReadonlyMap<string, string> = new Map([
    ['push', 'unshift'],
    ['unshift', 'push'],
]);

/** Swap insertion end while preserving every argument and its order. */
export const arrayMethodSwapMutator: NodeMutator = {
    name: 'ArrayMethodSwap',

    *mutate(path) {
        if (!path.isCallExpression()) {
            return;
        }
        const { node } = path;
        const { callee } = node;
        if (
            node.arguments.length === 0 ||
            !isMemberExpression(callee) ||
            callee.computed ||
            !isIdentifier(callee.property) ||
            (isArrayExpression(callee.object) && callee.object.elements.length === 0)
        ) {
            return;
        }
        const swapName = SWAP_TABLE.get(callee.property.name);
        if (swapName === undefined) {
            return;
        }

        const replacement = cloneNode(node, true);
        const replacementCallee = replacement.callee;
        if (!isMemberExpression(replacementCallee)) {
            return;
        }
        replacementCallee.property = identifier(swapName);
        yield replacement;
    },
};
