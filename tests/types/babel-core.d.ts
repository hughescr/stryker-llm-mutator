/*
 * The structural Babel surface used by the offline mutator tests. Use the
 * package's own NodePath slice so the tests can also run with Babel 7, which
 * does not ship core types, and share fixtures with the Babel 7 runtime types.
 */

declare module '@babel/core' {
    export function parseSync(code: string, options?: object): unknown;
    export function traverse(
        ast: unknown,
        // oxlint-disable-next-line typescript/consistent-type-imports -- a top-level import would make this a module augmentation and break Babel 7.
        visitor: { enter(path: import('../../src/mutators/types').NodePath): void },
    ): void;
}
