/*
 * Shared comparators. PURE.
 */

/**
 * A total, code-unit string order (`-1` / `0` / `1`) for `Array.prototype.sort`
 * tie-breaks — the same order the default `<` operator gives, but returning `0`
 * for equal strings so a `||` chain falls through to the next sort key.
 */
export function compareStrings(a: string, b: string): number {
    if (a < b) {
        return -1;
    }
    return a > b ? 1 : 0;
}
