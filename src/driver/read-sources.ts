/*
 * The `mutate`-glob SOURCE READER (functional-architecture §4 targeting) — the
 * single implementation shared by the `stryker-llm` CLI driver (`run.ts`) and the
 * `withLlmMutators(...)` config-wrapper (`with-llm-mutators.ts`). Both run the
 * dynamic-LLM pre-pass over the SAME files Stryker will mutate, so they must read
 * that file set identically; factoring it here keeps one implementation rather
 * than two that could drift.
 *
 * It selects files the way Stryker's `ProjectReader` does (`@stryker-mutator/core`,
 * `src/fs/project-reader.ts`): first CRAWL the project directory, skipping every
 * entry the config-derived ignore rules exclude (`project-ignore.ts`: always-ignored
 * names, temp dir, incremental file, report files, `ignorePatterns`) and never
 * entering an excluded directory, THEN match the `mutate` globs against what the
 * crawl found. The order matters: a file an ignore rule excludes can never be
 * mutated, whatever `mutate` says.
 *
 * Node-only in the sense that it touches the filesystem, but it imports NEITHER
 * Stryker nor any network module — only `node:fs/promises` and `minimatch` (the
 * matcher Stryker itself uses) — so it is safe to import from the Node-only
 * `stryker run` process (the wrapper) and from the `stryker-llm` bin alike, and it
 * runs under Bun too.
 *
 * It yields absolute fileNames + content (the shape the pure pre-pass + map
 * builder key on — see the locKey contract in `src/pipeline/llm-map.ts`), in
 * ascending fileName order so the pre-pass sees the same sequence on every run.
 */

import { readdir, readFile } from 'node:fs/promises';
import { posix, resolve } from 'node:path';

import { Minimatch } from 'minimatch';

import type { SourceFileInput } from '../pipeline/targeting';
import {
    compileIgnoreRules,
    type IgnoreSettings,
    ignoreRulePatterns,
    isIncluded,
} from './project-ignore';

/** The default `mutate` glob when the target config sets none. */
export const DEFAULT_MUTATE_PATTERNS: readonly string[] = ['src/**/*.ts'];

/**
 * The Stryker config values that decide which files the pre-pass reads. Every one
 * is optional: absent means Stryker's default. An empty `mutate` is NOT absent: as
 * in Stryker (`ProjectReader` loops over the configured patterns with no fallback),
 * an explicit `[]` selects no files at all.
 */
export interface MutateSelection extends IgnoreSettings {
    /**
     * Stryker `mutate` globs; absent selects {@link DEFAULT_MUTATE_PATTERNS}, an
     * explicit empty list selects no files.
     */
    mutate?: readonly string[];
}

/**
 * The selection without its `undefined` settings, so an absent setting is a
 * missing key rather than an explicit `undefined` (callers compare selections
 * structurally, and "absent" must look the same wherever it came from).
 */
export function definedSelection(selection: MutateSelection): MutateSelection {
    return Object.fromEntries(Object.entries(selection).filter(([, value]) => value !== undefined));
}

/** Stryker's `mutate` negation marker (a leading `!`). */
const NEGATION_PREFIX = '!';

/** Stryker's mutation-range suffix: `:10-20` or `:10:4-20:8` (its `MUTATION_RANGE_REGEX`). */
const MUTATION_RANGE = /(.*?):((\d+)(?::(\d+))?-(\d+)(?::(\d+))?)$/;

/** One compiled `mutate` glob: whether it removes files, and what it matches. */
interface MutateMatcher {
    negated: boolean;
    matcher: Minimatch;
}

/** Stryker's `normalizeFileName`: forward slashes only. */
function toForwardSlashes(fileName: string): string {
    return fileName.replaceAll('\\', '/');
}

/**
 * Compile the `mutate` globs the way Stryker's `FileMatcher` does: a leading `!`
 * negates, a range suffix is dropped (the whole file is wanted), and the glob is
 * resolved against the project root and matched against absolute file names.
 * Stryker matches without `dot` (so `*` never matches a dotfile) and with
 * `nocase` off; both are minimatch's defaults.
 */
function compileMutateGlobs(root: string, patterns: readonly string[]): MutateMatcher[] {
    return patterns.map(raw => {
        const negated = raw.startsWith(NEGATION_PREFIX);
        const glob = (negated ? raw.slice(NEGATION_PREFIX.length) : raw).replace(
            MUTATION_RANGE,
            '$1',
        );
        return { negated, matcher: new Minimatch(toForwardSlashes(resolve(root, glob))) };
    });
}

/** Stryker's rule: the last glob that matches a file decides it; a file no glob matches is not mutated. */
function isMutated(globs: readonly MutateMatcher[], fileName: string): boolean {
    const normalized = toForwardSlashes(fileName);
    return globs.reduce(
        (mutated, { negated, matcher }) => (matcher.match(normalized) ? !negated : mutated),
        false,
    );
}

/**
 * Every file under `root` that the ignore rules keep, as absolute paths, in no
 * particular order. Like Stryker, an excluded directory is not entered, and
 * directories are read concurrently.
 */
async function crawl(root: string, rules: readonly Minimatch[]): Promise<string[]> {
    const walk = async (directory: string): Promise<string[]> => {
        const entries = await readdir(resolve(root, directory), { withFileTypes: true });
        const found = await Promise.all(
            entries.flatMap(entry => {
                const path = posix.join(directory, entry.name);
                const isDirectory = entry.isDirectory();
                if (!isIncluded(rules, { name: entry.name, path, isDirectory })) {
                    return [];
                }
                return [isDirectory ? walk(path) : [resolve(root, path)]];
            }),
        );
        return found.flat();
    };
    return await walk('');
}

/**
 * Read the source files Stryker will mutate, so the dynamic-LLM pre-pass can
 * target them: the project's files minus those the config-derived ignore rules
 * exclude, matched against the `mutate` globs.
 *
 * `mutate` globs follow Stryker's semantics, applied in order: a plain glob adds
 * the files it matches; a `!`-negated glob removes them again (a later plain glob
 * can re-add them); and a mutation-range suffix (`src/a.ts:10-20`,
 * `src/a.ts:10:4-20:8`) is dropped, so the WHOLE file is read. An absent `mutate`
 * falls back to {@link DEFAULT_MUTATE_PATTERNS}; an empty one selects no files.
 *
 * @param projectDir The project root the crawl, the globs and the absolute fileNames resolve against.
 * @param selection The Stryker config values that decide the file set.
 * @returns Absolute-path source files (`{ fileName, content }`), de-duplicated, in ascending fileName order.
 */
export async function readMutateSources(
    projectDir: string,
    selection: MutateSelection,
): Promise<SourceFileInput[]> {
    const root = resolve(projectDir);
    const globs = compileMutateGlobs(root, selection.mutate ?? DEFAULT_MUTATE_PATTERNS);
    const files = await crawl(root, compileIgnoreRules(ignoreRulePatterns(selection)));
    // Read only the survivors, concurrently.
    return await Promise.all(
        files
            .filter(fileName => isMutated(globs, fileName))
            .toSorted()
            .map(async fileName => ({
                fileName,
                content: await readFile(fileName, 'utf8'),
            })),
    );
}
