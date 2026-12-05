/*
 * Which directory entries Stryker's project reader never reads. The dynamic-LLM
 * pre-pass must send the model exactly the files Stryker will mutate, and Stryker
 * only matches `mutate` against files that survived this filter, so the same
 * filter has to run here first.
 *
 * Mirrors, deliberately line for line, `ProjectReader` in
 * `@stryker-mutator/core`'s `src/fs/project-reader.ts` (identical in 9.6 and 10.x):
 * the constructor builds the rule list ({@link ignoreRulePatterns}) and
 * `resolveInputFileNames` walks the tree with the per-entry test
 * ({@link isIncluded}). Core cannot be imported (it does not load under Bun, and
 * the module is not a public export), hence the copy; it is PURE, so it is
 * table-tested on path strings.
 *
 * The rules behave like a `.gitignore` list: each is a minimatch pattern, a later
 * rule overrides an earlier one, and a `!` rule re-includes what an earlier rule
 * excluded. An excluded directory is never entered, so a `!` rule can reach files
 * below one only by re-including the directory itself, which its "partial"
 * directory match does for any directory on the way to a match.
 */

import { Minimatch } from 'minimatch';

/** The names Stryker always ignores (its `ALWAYS_IGNORE`); `/stryker.log` is root-anchored. */
export const ALWAYS_IGNORE: readonly string[] = [
    'node_modules',
    '.git',
    '*.tsbuildinfo',
    '/stryker.log',
    '.next',
    '.nuxt',
    '.svelte-kit',
];

/** Stryker's `tempDirName` default (`@stryker-mutator/api` schema `stryker-core.json`). */
export const DEFAULT_TEMP_DIR_NAME = '.stryker-tmp';
/** Stryker's `incrementalFile` default. */
export const DEFAULT_INCREMENTAL_FILE = 'reports/stryker-incremental.json';
/** Stryker's `htmlReporter.fileName` default. */
export const DEFAULT_HTML_REPORTER_FILE_NAME = 'reports/mutation/mutation.html';
/** Stryker's `jsonReporter.fileName` default. */
export const DEFAULT_JSON_REPORTER_FILE_NAME = 'reports/mutation/mutation.json';

/** The Stryker config values that feed the ignore rules. Absent ones take Stryker's defaults. */
export interface IgnoreSettings {
    /** Stryker `ignorePatterns`. */
    ignorePatterns?: readonly string[];
    /** Stryker `tempDirName`. */
    tempDirName?: string;
    /** Stryker `incrementalFile`. */
    incrementalFile?: string;
    /** Stryker `htmlReporter.fileName`. */
    htmlReporterFileName?: string;
    /** Stryker `jsonReporter.fileName`. */
    jsonReporterFileName?: string;
}

/** One directory entry as the walk sees it. */
export interface IgnoreEntry {
    /** The entry's own name (`a.ts`). */
    name: string;
    /** The `/`-joined path from the project root (`src/a.ts`). */
    path: string;
    /** Whether the entry is a directory (a symlink is not: it counts as a file, as in Stryker). */
    isDirectory: boolean;
}

/**
 * The ignore rules in Stryker's order: the always-ignored names, the temp dir,
 * the incremental file, the two report files, then the config's `ignorePatterns`
 * (last, so they can override anything before them).
 */
export function ignoreRulePatterns(settings: IgnoreSettings): string[] {
    return [
        ...ALWAYS_IGNORE,
        settings.tempDirName ?? DEFAULT_TEMP_DIR_NAME,
        settings.incrementalFile ?? DEFAULT_INCREMENTAL_FILE,
        settings.htmlReporterFileName ?? DEFAULT_HTML_REPORTER_FILE_NAME,
        settings.jsonReporterFileName ?? DEFAULT_JSON_REPORTER_FILE_NAME,
        ...(settings.ignorePatterns ?? []),
    ];
}

/**
 * Compile rule patterns with Stryker's matcher options: `dot` (dotfiles match `*`),
 * `nocase` (case-insensitive), and `flipNegate` (a leading `!` sets `rule.negate`
 * and `match` reports the match of the pattern body, not its negation).
 */
export function compileIgnoreRules(patterns: readonly string[]): Minimatch[] {
    return patterns.map(
        pattern => new Minimatch(pattern, { dot: true, flipNegate: true, nocase: true }),
    );
}

/** A file is matched by its own name, its root-relative path, or that path anchored with `/`. */
function matchesFile(entry: IgnoreEntry, rule: Minimatch): boolean {
    return rule.match(entry.name) || rule.match(entry.path) || rule.match(`/${entry.path}`);
}

/**
 * A directory prefix can match a rule that has not yet reached its end (the
 * `partial` flag), so a `!src/**` rule keeps `src` itself walkable.
 */
function matchesDirectoryPartially(entry: IgnoreEntry, rule: Minimatch): boolean {
    return rule.match(`/${entry.path}`, true) || rule.match(entry.path, true);
}

/** A directory matches like a file, or with a trailing slash, or (for `!` rules) partially. */
function matchesDirectory(entry: IgnoreEntry, rule: Minimatch): boolean {
    return (
        matchesFile(entry, rule) ||
        rule.match(`/${entry.path}/`) ||
        rule.match(`${entry.path}/`) ||
        (rule.negate && matchesDirectoryPartially(entry, rule))
    );
}

/**
 * Whether the walk keeps (reads, or descends into) the entry. Every entry starts
 * included; each rule in order that matches it sets the state to its own
 * polarity, so a plain rule excludes and a `!` rule re-includes, and the last
 * matching rule wins.
 */
export function isIncluded(rules: readonly Minimatch[], entry: IgnoreEntry): boolean {
    let included = true;
    for (const rule of rules) {
        if (entry.isDirectory ? matchesDirectory(entry, rule) : matchesFile(entry, rule)) {
            included = rule.negate;
        }
    }
    return included;
}
