/*
 * The `mutate`-glob SOURCE READER (functional-architecture §4 targeting) — the
 * single implementation shared by the `stryker-llm` CLI driver (`run.ts`) and the
 * `withLlmMutators(...)` config-wrapper (`with-llm-mutators.ts`). Both run the
 * dynamic-LLM pre-pass over the SAME files Stryker will mutate, so they must read
 * that file set identically; factoring it here keeps one glob implementation
 * rather than two that could drift.
 *
 * Node-only in the sense that it touches the filesystem, but it imports NEITHER
 * Stryker nor any network module — it is a thin wrapper over `node:fs/promises`
 * `glob` + `readFile`, so it is safe to import from the Node-only `stryker run`
 * process (the wrapper) and from the `stryker-llm` bin alike. Bun also implements
 * this `node:fs/promises` `glob`, so the same code runs under both runtimes.
 *
 * It yields absolute fileNames + content (the shape the pure pre-pass + map
 * builder key on — see the locKey contract in `src/pipeline/llm-map.ts`).
 */

import { glob, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import type { SourceFileInput } from '../pipeline/targeting';

/** The default `mutate` glob when the target config sets none. */
export const DEFAULT_MUTATE_PATTERNS: readonly string[] = ['src/**/*.ts'];

/** Stryker's `mutate` negation marker (a leading `!`). */
const NEGATION_PREFIX = '!';

/** Stryker's mutation-range suffix: `:10-20` or `:10:4-20:8` (see its `MUTATION_RANGE_REGEX`). */
const RANGE_SUFFIX = /:\d+(?::\d+)?-\d+(?::\d+)?$/;

/**
 * Read the source files Stryker will mutate (the `mutate` glob set), so the
 * dynamic-LLM pre-pass can target them. Resolves each match against `projectDir`
 * to the ABSOLUTE fileName the pre-pass + reporter key on.
 *
 * Uses Node 26's `glob` from `node:fs/promises` (an async iterator). It yields
 * paths RELATIVE to its `cwd` option, so each match is resolved against
 * `projectDir`. Patterns follow Stryker's own `mutate` semantics, applied in
 * order: a plain pattern adds the files it matches; a `!`-negated pattern removes
 * the files it matches from what was selected so far (a later plain pattern can
 * add them back); and a mutation-range suffix (`src/a.ts:10-20`,
 * `src/a.ts:10:4-20:8`) is stripped, so the WHOLE file is read. An absent/empty
 * `patterns` falls back to {@link DEFAULT_MUTATE_PATTERNS}.
 *
 * @param projectDir The project root the globs and absolute fileNames resolve against.
 * @param patterns The `mutate` globs (the resolved Stryker `mutate` value), or empty for the default.
 * @returns Absolute-path source files (`{ fileName, content }`), de-duplicated.
 */
export async function readMutateSources(
    projectDir: string,
    patterns: readonly string[] | undefined,
): Promise<SourceFileInput[]> {
    const root = resolve(projectDir);
    const effective =
        patterns !== undefined && patterns.length > 0 ? patterns : DEFAULT_MUTATE_PATTERNS;

    const selected = new Set<string>();
    for (const raw of effective) {
        const negated = raw.startsWith(NEGATION_PREFIX);
        const pattern = raw.slice(negated ? NEGATION_PREFIX.length : 0).replace(RANGE_SUFFIX, '');
        // oxlint-disable-next-line no-await-in-loop -- patterns apply in order (a negation removes what earlier ones added), so the scans are sequential; the volume is small.
        for await (const match of glob(pattern, { cwd: root })) {
            // Node yields cwd-relative paths; resolve to the absolute fileName.
            const absolute = resolve(root, match);
            if (negated) {
                selected.delete(absolute);
            } else {
                selected.add(absolute);
            }
        }
    }
    // Read only the survivors, concurrently.
    return await Promise.all(
        [...selected].map(async fileName => ({
            fileName,
            content: await readFile(fileName, 'utf8'),
        })),
    );
}
