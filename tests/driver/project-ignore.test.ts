/*
 * Pure tests for the mirror of Stryker's project-reader ignore rules
 * (`src/driver/project-ignore.ts`): the rule list and the per-entry keep/skip test,
 * on path strings only (no disk). Every row pins one branch of Stryker's
 * `matchesFile` / `matchesDirectory` / partial-directory logic, or one matcher
 * option, so that removing or flipping any of them changes a row's answer.
 */

import { describe, expect, it } from 'bun:test';

import {
    ALWAYS_IGNORE,
    compileIgnoreRules,
    DEFAULT_HTML_REPORTER_FILE_NAME,
    DEFAULT_INCREMENTAL_FILE,
    DEFAULT_JSON_REPORTER_FILE_NAME,
    DEFAULT_TEMP_DIR_NAME,
    ignoreRulePatterns,
    isIncluded,
} from '../../src/driver/project-ignore';

describe('ignoreRulePatterns', () => {
    it("lists Stryker's always-ignored names, then its defaults, for an empty settings object", () => {
        expect(ignoreRulePatterns({})).toStrictEqual([
            'node_modules',
            '.git',
            '*.tsbuildinfo',
            '/stryker.log',
            '.next',
            '.nuxt',
            '.svelte-kit',
            '.stryker-tmp',
            'reports/stryker-incremental.json',
            'reports/mutation/mutation.html',
            'reports/mutation/mutation.json',
        ]);
    });

    it('exposes the same values as named constants', () => {
        expect(ALWAYS_IGNORE).toStrictEqual([
            'node_modules',
            '.git',
            '*.tsbuildinfo',
            '/stryker.log',
            '.next',
            '.nuxt',
            '.svelte-kit',
        ]);
        expect(DEFAULT_TEMP_DIR_NAME).toBe('.stryker-tmp');
        expect(DEFAULT_INCREMENTAL_FILE).toBe('reports/stryker-incremental.json');
        expect(DEFAULT_HTML_REPORTER_FILE_NAME).toBe('reports/mutation/mutation.html');
        expect(DEFAULT_JSON_REPORTER_FILE_NAME).toBe('reports/mutation/mutation.json');
    });

    it('an empty-string setting is a setting, not an absent one (it replaces the default)', () => {
        expect(
            ignoreRulePatterns({
                tempDirName: '',
                incrementalFile: '',
                htmlReporterFileName: '',
                jsonReporterFileName: '',
            }).slice(7),
        ).toStrictEqual(['', '', '', '']);
    });

    it('replaces each default with its own setting, and appends ignorePatterns last', () => {
        expect(ignoreRulePatterns({ tempDirName: 'tmp' }).slice(7)).toStrictEqual([
            'tmp',
            'reports/stryker-incremental.json',
            'reports/mutation/mutation.html',
            'reports/mutation/mutation.json',
        ]);
        expect(ignoreRulePatterns({ incrementalFile: 'inc.json' }).slice(7)).toStrictEqual([
            '.stryker-tmp',
            'inc.json',
            'reports/mutation/mutation.html',
            'reports/mutation/mutation.json',
        ]);
        expect(ignoreRulePatterns({ htmlReporterFileName: 'r.html' }).slice(7)).toStrictEqual([
            '.stryker-tmp',
            'reports/stryker-incremental.json',
            'r.html',
            'reports/mutation/mutation.json',
        ]);
        expect(ignoreRulePatterns({ jsonReporterFileName: 'r.json' }).slice(7)).toStrictEqual([
            '.stryker-tmp',
            'reports/stryker-incremental.json',
            'reports/mutation/mutation.html',
            'r.json',
        ]);
        expect(
            ignoreRulePatterns({
                tempDirName: 'tmp',
                incrementalFile: 'inc.json',
                htmlReporterFileName: 'r.html',
                jsonReporterFileName: 'r.json',
                ignorePatterns: ['**', '!src/**'],
            }).slice(7),
        ).toStrictEqual(['tmp', 'inc.json', 'r.html', 'r.json', '**', '!src/**']);
    });
});

/** One keep/skip question: do `patterns` keep the entry at `path`? */
type Row = [title: string, patterns: string[], path: string, kept: boolean];

/** Ask `isIncluded` the way the crawl does: the entry's name is the last segment of its path. */
function kept(patterns: readonly string[], path: string, isDirectory: boolean): boolean {
    const name = path.slice(path.lastIndexOf('/') + 1);
    return isIncluded(compileIgnoreRules(patterns), { name, path, isDirectory });
}

const FILE_ROWS: Row[] = [
    ['no rules keep a file', [], 'src/a.ts', true],
    ['a name rule drops a nested file', ['a.ts'], 'src/a.ts', false],
    ['a name rule is not a prefix rule', ['a.t'], 'src/a.ts', true],
    ['a path rule drops the file', ['src/a.ts'], 'src/a.ts', false],
    ['a path rule does not match the same path nested deeper', ['src/a.ts'], 'x/src/a.ts', true],
    ['a slash-anchored rule matches at the root', ['/a.ts'], 'a.ts', false],
    ['a slash-anchored rule does not match nested', ['/a.ts'], 'sub/a.ts', true],
    ['a slash-anchored path rule matches the path', ['/sub/a.ts'], 'sub/a.ts', false],
    ['a glob matches the name at any depth', ['*.log'], 'sub/deep/x.log', false],
    ['a glob does not match another extension', ['*.log'], 'sub/x.txt', true],
    ['matching is case-insensitive (nocase)', ['A.TS'], 'src/a.ts', false],
    ['a glob matches a dotfile (dot)', ['*.ts'], 'src/.hidden.ts', false],
    ['a double star matches a dot directory (dot)', ['src/**/*.ts'], 'src/.d/a.ts', false],
    ['a trailing-slash directory rule never matches a file', ['build/'], 'build', true],
    ['an anchored directory rule never matches a file', ['/build/'], 'build', true],
    ['the partial match never re-includes a file', ['**', '!src/**/*.ts'], 'src', false],
    ['a later ! rule re-includes a file', ['*.ts', '!a.ts'], 'src/a.ts', true],
    ['the ! rule leaves other files excluded (flipNegate)', ['**', '!a.ts'], 'src/b.ts', false],
    ['the ! rule re-includes only what it matches', ['**', '!src/a.ts'], 'src/a.ts', true],
    ['a ! rule alone excludes nothing', ['!a.ts'], 'src/a.ts', true],
    ['a ! rule alone leaves other files kept', ['!a.ts'], 'src/b.ts', true],
    ['a later plain rule overrides an earlier ! rule', ['!a.ts', '*.ts'], 'src/a.ts', false],
    ['the last matching rule wins over three', ['*.ts', '!a.ts', 'src/*'], 'src/a.ts', false],
    ['a double negation rule is a plain rule', ['!!a.ts'], 'src/a.ts', false],
    ['a # rule is a comment and matches nothing', ['#a.ts'], '#a.ts', true],
    ['an empty rule matches nothing', [''], 'a.ts', true],
];

const DIRECTORY_ROWS: Row[] = [
    ['no rules keep a directory', [], 'src', true],
    ['a name rule drops a directory by its name', ['build'], 'a/build', false],
    ['a path rule drops a directory by its path', ['a/build'], 'a/build', false],
    ['a slash-anchored rule drops a root directory', ['/build'], 'build', false],
    ['a slash-anchored rule keeps a nested directory', ['/build'], 'a/build', true],
    ['a trailing-slash rule drops the directory', ['build/'], 'build', false],
    ['a trailing-slash rule does not match nested', ['build/'], 'a/build', true],
    ['a trailing-slash path rule drops the nested directory', ['a/build/'], 'a/build', false],
    ['an anchored trailing-slash rule drops the directory', ['/build/'], 'build', false],
    ['an anchored trailing-slash rule keeps a nested one', ['/build/'], 'a/build', true],
    ['a rule that matches only the contents keeps the directory', ['build/*.ts'], 'build', true],
    ['a plain rule has no partial match', ['src/**/*.ts'], 'src', true],
    ['a ! rule re-includes a directory on the way to a match', ['**', '!src/**/*.ts'], 'src', true],
    ['  and the one below it', ['**', '!src/**/*.ts'], 'src/nested', true],
    ['  but not a directory off the path', ['**', '!src/**/*.ts'], 'docs', false],
    ['an anchored ! rule re-includes the directory', ['**', '!/src/**/*.ts'], 'src', true],
    ['  but an anchored one not a directory off the path', ['**', '!/src/**/*.ts'], 'docs', false],
    ['a ! rule re-includes a directory by its exact name', ['**', '!src'], 'src', true],
    ['a ! rule re-includes a directory by its slash form', ['**', '!src/'], 'src', true],
    ['an anchored slash ! rule re-includes the directory', ['**', '!/src/'], 'src', true],
    ['a ! rule for another directory leaves it dropped', ['**', '!tests/**/*.ts'], 'src', false],
    ['a later plain rule drops a re-included directory again', ['**', '!src', 'src'], 'src', false],
    ['matching a directory is case-insensitive', ['BUILD'], 'build', false],
    ['a dot directory matches a star (dot)', ['*'], '.cache', false],
    ['a plain rule after a ! rule drops the directory', ['!src', '*'], 'src', false],
];

describe('isIncluded — the keep/skip test on a file entry', () => {
    for (const [title, patterns, path, expected] of FILE_ROWS) {
        it(title, () => {
            expect(kept(patterns, path, false)).toBe(expected);
        });
    }
});

describe('isIncluded — the keep/skip test on a directory entry', () => {
    for (const [title, patterns, path, expected] of DIRECTORY_ROWS) {
        it(title, () => {
            expect(kept(patterns, path, true)).toBe(expected);
        });
    }
});

describe('isIncluded — with the default rule list', () => {
    const defaults = ignoreRulePatterns({});
    const keptByDefault = (path: string, isDirectory: boolean): boolean =>
        kept(defaults, path, isDirectory);

    it.each([
        'node_modules',
        'src/node_modules',
        'src/Node_Modules',
        '.git',
        '.next',
        '.nuxt',
        '.svelte-kit',
        '.stryker-tmp',
        'src/.stryker-tmp',
    ])('directory %s is dropped', path => {
        expect(keptByDefault(path, true)).toBe(false);
    });

    it.each(['src', 'reports', 'reports/mutation', 'my_node_modules'])(
        'directory %s is kept',
        path => {
            expect(keptByDefault(path, true)).toBe(true);
        },
    );

    it.each([
        'gen.tsbuildinfo',
        'src/gen.tsbuildinfo',
        'stryker.log',
        'reports/stryker-incremental.json',
        'reports/mutation/mutation.html',
        'reports/mutation/mutation.json',
    ])('file %s is dropped', path => {
        expect(keptByDefault(path, false)).toBe(false);
    });

    it.each([
        'sub/stryker.log',
        'reports/other.json',
        'reports/mutation/other.json',
        'src/a.ts',
        'src/my_node_modules/a.ts',
        'x.tsbuildinfo.ts',
    ])('file %s is kept', path => {
        expect(keptByDefault(path, false)).toBe(true);
    });
});
