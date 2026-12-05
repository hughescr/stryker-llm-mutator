/*
 * Offline tests for the shared source reader (used by both the `stryker-llm` CLI
 * driver and the `withLlmMutators` config wrapper). It must select exactly the
 * files Stryker would mutate: crawl the project minus the entries Stryker's
 * project reader ignores (always-ignored names, temp dir, incremental file, report
 * files, `ignorePatterns`), then match the `mutate` globs.
 *
 * Writes small fixture trees to temp dirs (a few, each shared by a whole describe)
 * and asserts the exact selected set. The expected sets were cross-checked against
 * Stryker's own `ProjectReader` run over the same trees. Uses the real filesystem
 * (no Stryker, no network), bun-runnable.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
    DEFAULT_MUTATE_PATTERNS,
    definedSelection,
    type MutateSelection,
    readMutateSources,
} from '../../src/driver/read-sources';

/** Create `files` (root-relative paths) under a fresh temp dir; each file's content is its own path. */
async function makeTree(prefix: string, files: readonly string[]): Promise<string> {
    const root = await mkdtemp(path.join(tmpdir(), prefix));
    await Promise.all(
        files.map(async rel => {
            await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
            await writeFile(path.join(root, rel), `export const x = '${rel}';\n`, 'utf8');
        }),
    );
    return root;
}

/** The root-relative names of what the reader returned, in the order it returned them. */
function relNames(root: string, files: readonly { fileName: string }[]): string[] {
    return files.map(f => path.relative(root, f.fileName));
}

describe('readMutateSources — mutate globs', () => {
    let dir = '';

    beforeAll(async () => {
        dir = await makeTree('read-sources-', [
            'src/a.ts',
            'src/b.ts',
            'other.ts',
            'tools/t.ts',
            ':1-2',
        ]);
    });

    afterAll(async () => {
        await rm(dir, { recursive: true, force: true });
    });

    const names = async (mutate: string[] | undefined): Promise<string[]> =>
        relNames(dir, await readMutateSources(dir, { mutate }));

    it('reads matching files as absolute fileName + content', async () => {
        const files = await readMutateSources(dir, { mutate: ['src/**/*.ts'] });
        expect(files.map(f => f.fileName)).toStrictEqual([
            path.join(dir, 'src', 'a.ts'),
            path.join(dir, 'src', 'b.ts'),
        ]);
        expect(files.map(f => f.content)).toStrictEqual([
            "export const x = 'src/a.ts';\n",
            "export const x = 'src/b.ts';\n",
        ]);
        expect(path.isAbsolute(files[0]!.fileName)).toBe(true);
    });

    it('de-duplicates overlapping patterns', async () => {
        expect(await names(['src/**/*.ts', 'src/a.ts'])).toStrictEqual(['src/a.ts', 'src/b.ts']);
    });

    it('honours a negated pattern by dropping what it matches', async () => {
        expect(await names(['src/**/*.ts', '!src/a.ts'])).toStrictEqual(['src/b.ts']);
    });

    it('applies patterns in order, so a later positive pattern re-adds a negated file', async () => {
        expect(await names(['src/**/*.ts', '!src/**/*.ts', 'src/a.ts'])).toStrictEqual([
            'src/a.ts',
        ]);
    });

    it('a negation before any positive pattern removes nothing', async () => {
        expect(await names(['!src/a.ts', 'src/**/*.ts'])).toStrictEqual(['src/a.ts', 'src/b.ts']);
    });

    it('reads the whole file for a Stryker mutation-range suffix', async () => {
        const files = await readMutateSources(dir, {
            mutate: ['src/a.ts:1-1', 'src/b.ts:1:4-1:8'],
        });
        expect(relNames(dir, files)).toStrictEqual(['src/a.ts', 'src/b.ts']);
        expect(files[0]?.content).toBe("export const x = 'src/a.ts';\n");
    });

    it('strips every shape of range suffix: multi-digit lines, and columns on either end or neither', async () => {
        expect(
            await names([
                'src/a.ts:10-20',
                'src/b.ts:10:14-20:28',
                'tools/t.ts:1-1:8',
                'other.ts:1:4-1',
            ]),
        ).toStrictEqual(['other.ts', 'src/a.ts', 'src/b.ts', 'tools/t.ts']);
    });

    it('a glob that is only a range suffix is stripped to nothing, not read as a file name', async () => {
        // The suffix needs no path before it: `:1-2` becomes the project root, which
        // is no file, so the file literally named `:1-2` is NOT selected.
        expect(await names([':1-2'])).toStrictEqual([]);
    });

    it('a negated range pattern removes the whole file', async () => {
        expect(await names(['src/**/*.ts', '!src/a.ts:1-1'])).toStrictEqual(['src/b.ts']);
    });

    it('keeps a colon that is not a range suffix', async () => {
        expect(
            await names(['src/a.ts:x-1', 'src/a.ts:1', 'src/a.t:1-2s', 'tools/*.ts']),
        ).toStrictEqual(['tools/t.ts']);
    });

    it('falls back to DEFAULT_MUTATE_PATTERNS when mutate is absent', async () => {
        expect(DEFAULT_MUTATE_PATTERNS).toStrictEqual(['src/**/*.ts']);
        expect(await names(undefined)).toStrictEqual(['src/a.ts', 'src/b.ts']);
        expect(relNames(dir, await readMutateSources(dir, {}))).toStrictEqual([
            'src/a.ts',
            'src/b.ts',
        ]);
    });

    it('an explicit empty mutate selects no files, as in Stryker (it does not fall back to the default)', async () => {
        expect(await names([])).toStrictEqual([]);
    });

    it('selects nothing for a glob that matches no file', async () => {
        expect(await names(['nowhere/**/*.ts'])).toStrictEqual([]);
    });

    it('resolves an absolute glob as it is', async () => {
        expect(await names([path.join(dir, 'tools', '*.ts')])).toStrictEqual(['tools/t.ts']);
    });

    it('treats a backslash in a glob as a path separator, as Stryker does', async () => {
        expect(await names(['src\\a.ts'])).toStrictEqual(['src/a.ts']);
    });
});

describe('readMutateSources — what Stryker ignores', () => {
    let root = '';

    beforeAll(async () => {
        root = await makeTree('read-sources-sel-', [
            'src/index.ts',
            'src/a.ts',
            'src/B.ts',
            'src/Util.TS',
            'src/.hidden.ts',
            'src/.dotdir/d.ts',
            'src/nested/n.ts',
            'src/nested/n.test.ts',
            'src/node_modules/p/i.ts',
            'src/gen.tsbuildinfo',
            'tests/t.ts',
            'tools/tool.ts',
            'tools/gen/g.ts',
            'build/out.ts',
            'a/build/out.ts',
            'docs/readme.md',
            'node_modules/pkg/i.ts',
            '.git/hooks/h.ts',
            '.stryker-tmp/s/x.ts',
            'custom-tmp/c.ts',
            'reports/stryker-incremental.json',
            'reports/mutation/mutation.html',
            'reports/mutation/mutation.json',
            'reports/mutation/notes.json',
            'reports/other.json',
            'inc/state.json',
            'html/page.html',
            'json/out.json',
            'stryker.log',
            'sub/stryker.log',
        ]);
    });

    afterAll(async () => {
        await rm(root, { recursive: true, force: true });
    });

    interface Case {
        title: string;
        selection: MutateSelection;
        expected: string[];
    }

    const CASES: Case[] = [
        {
            title: 'never reads node_modules, .git or build-info, even for **/*.ts',
            selection: { mutate: ['**/*.ts'] },
            expected: [
                'a/build/out.ts',
                'build/out.ts',
                'custom-tmp/c.ts',
                'src/B.ts',
                'src/a.ts',
                'src/index.ts',
                'src/nested/n.test.ts',
                'src/nested/n.ts',
                'tests/t.ts',
                'tools/gen/g.ts',
                'tools/tool.ts',
            ],
        },
        {
            title: 'drops a file an ignorePatterns entry matches',
            selection: { mutate: ['src/**/*.ts'], ignorePatterns: ['**/*.test.ts'] },
            expected: ['src/B.ts', 'src/a.ts', 'src/index.ts', 'src/nested/n.ts'],
        },
        {
            title: 'never descends into a directory an ignorePatterns entry matches',
            selection: { mutate: ['src/**/*.ts'], ignorePatterns: ['nested'] },
            expected: ['src/B.ts', 'src/a.ts', 'src/index.ts'],
        },
        {
            title: 'a trailing-slash entry is a directory rule too',
            selection: { mutate: ['**/*.ts'], ignorePatterns: ['build/', 'tools/gen/'] },
            expected: [
                'a/build/out.ts',
                'custom-tmp/c.ts',
                'src/B.ts',
                'src/a.ts',
                'src/index.ts',
                'src/nested/n.test.ts',
                'src/nested/n.ts',
                'tests/t.ts',
                'tools/tool.ts',
            ],
        },
        {
            title: 'a ! rule after ** re-includes the directories and files it names',
            selection: {
                mutate: ['**/*.ts'],
                ignorePatterns: ['**', '!src/**/*.ts', '!tools/**/*.ts'],
            },
            expected: [
                'src/B.ts',
                'src/a.ts',
                'src/index.ts',
                'src/nested/n.test.ts',
                'src/nested/n.ts',
                'src/node_modules/p/i.ts',
                'tools/gen/g.ts',
                'tools/tool.ts',
            ],
        },
        {
            title: "the consumer's real shape: ** then !-rules, with a negated and a plain mutate glob",
            selection: {
                mutate: ['src/**/*.ts', '!src/index.ts', 'tools/**/*.ts'],
                ignorePatterns: ['**', '!src/**/*.ts', '!tests/**/*.ts', '!tools/**/*.ts'],
            },
            expected: [
                'src/B.ts',
                'src/a.ts',
                'src/nested/n.test.ts',
                'src/nested/n.ts',
                'src/node_modules/p/i.ts',
                'tools/gen/g.ts',
                'tools/tool.ts',
            ],
        },
        {
            title: 'a later ignorePatterns rule overrides an earlier ! rule',
            selection: { mutate: ['src/**/*.ts'], ignorePatterns: ['!src/a.ts', 'src/*.ts'] },
            expected: ['src/nested/n.test.ts', 'src/nested/n.ts'],
        },
        {
            title: 'a later ! rule re-includes what an earlier ignorePatterns rule dropped',
            selection: { mutate: ['src/**/*.ts'], ignorePatterns: ['src/*.ts', '!src/a.ts'] },
            expected: ['src/a.ts', 'src/nested/n.test.ts', 'src/nested/n.ts'],
        },
        {
            title: 'ignorePatterns can re-include an always-ignored directory (its rules come last)',
            selection: { mutate: ['node_modules/**/*.ts'], ignorePatterns: ['!node_modules'] },
            expected: ['node_modules/pkg/i.ts'],
        },
        {
            title: 'ignorePatterns match case-insensitively',
            selection: { mutate: ['src/*.TS'], ignorePatterns: ['UTIL.ts'] },
            expected: [],
        },
        {
            title: 'while mutate globs are case-sensitive',
            selection: { mutate: ['src/*.ts'], ignorePatterns: ['nothing'] },
            expected: ['src/B.ts', 'src/a.ts', 'src/index.ts'],
        },
        {
            title: 'ignorePatterns reach dot files',
            selection: { mutate: ['src/.hidden.ts', 'src/a.ts'], ignorePatterns: ['src/*.ts'] },
            expected: [],
        },
        {
            title: 'mutate globs without a dot-matching wildcard skip dot files and dot directories',
            selection: { mutate: ['src/**/*.ts'] },
            expected: [
                'src/B.ts',
                'src/a.ts',
                'src/index.ts',
                'src/nested/n.test.ts',
                'src/nested/n.ts',
            ],
        },
        {
            title: 'but a glob that names a dot file selects it',
            selection: { mutate: ['src/.hidden.ts', 'src/.dotdir/*.ts'] },
            expected: ['src/.dotdir/d.ts', 'src/.hidden.ts'],
        },
        {
            title: 'drops the default temp dir, keeping a custom-named one',
            selection: { mutate: ['.stryker-tmp/**/*.ts', 'custom-tmp/**/*.ts'] },
            expected: ['custom-tmp/c.ts'],
        },
        {
            title: 'drops a custom temp dir, keeping the default-named one',
            selection: {
                mutate: ['.stryker-tmp/**/*.ts', 'custom-tmp/**/*.ts'],
                tempDirName: 'custom-tmp',
            },
            expected: ['.stryker-tmp/s/x.ts'],
        },
        {
            title: 'drops the default incremental and report files, keeping the other json and html',
            selection: { mutate: ['**/*.{json,html}'] },
            expected: [
                'html/page.html',
                'inc/state.json',
                'json/out.json',
                'reports/mutation/notes.json',
                'reports/other.json',
            ],
        },
        {
            title: 'drops custom incremental and report files, restoring the default-named ones',
            selection: {
                mutate: ['**/*.{json,html}'],
                incrementalFile: 'inc/state.json',
                htmlReporterFileName: 'html/page.html',
                jsonReporterFileName: 'json/out.json',
            },
            expected: [
                'reports/mutation/mutation.html',
                'reports/mutation/mutation.json',
                'reports/mutation/notes.json',
                'reports/other.json',
                'reports/stryker-incremental.json',
            ],
        },
        {
            title: 'drops only /stryker.log at the root',
            selection: { mutate: ['**/*.log'] },
            expected: ['sub/stryker.log'],
        },
    ];

    for (const { title, selection, expected } of CASES) {
        it(title, async () => {
            expect(relNames(root, await readMutateSources(root, selection))).toStrictEqual(
                expected,
            );
        });
    }
});

describe('readMutateSources — deterministic order', () => {
    let root = '';
    const NAMES = [
        'src/z.ts',
        'src/Y2.ts',
        'src/a.ts',
        'src/B.ts',
        'src/m10.ts',
        'src/m2.ts',
        'src/sub/y.ts',
        'src/sub/c.ts',
        'src/aa/a.ts',
        'src/ab/b.ts',
        'src/b/z.ts',
        'src/_u.ts',
    ];

    beforeAll(async () => {
        root = await makeTree('read-sources-order-', NAMES);
    });

    afterAll(async () => {
        await rm(root, { recursive: true, force: true });
    });

    it('returns files in ascending code-unit order of their absolute names', async () => {
        const files = await readMutateSources(root, { mutate: ['src/**/*.ts'] });
        expect(relNames(root, files)).toStrictEqual([...NAMES].sort());
        expect(files.map(f => f.fileName)).toStrictEqual(files.map(f => f.fileName).sort());
    });
});

describe('readMutateSources — a backslash in a file name', () => {
    let root = '';

    beforeAll(async () => {
        root = await makeTree('read-sources-backslash-', ['src/ok.ts', 'src/we\\ird.ts']);
    });

    afterAll(async () => {
        await rm(root, { recursive: true, force: true });
    });

    // Stryker rewrites every backslash in an absolute file name to a slash before
    // matching (its `normalizeFileName`, a Windows convenience), so on POSIX a file
    // named `we\ird.ts` is matched as `we/ird.ts`. Mirrored so the selection agrees.
    it('is matched as a path separator, as Stryker does', async () => {
        expect(
            relNames(root, await readMutateSources(root, { mutate: ['*.ts', 'src/*.ts'] })),
        ).toStrictEqual(['src/ok.ts']);
        expect(
            relNames(root, await readMutateSources(root, { mutate: ['src/*/*.ts'] })),
        ).toStrictEqual(['src/we\\ird.ts']);
    });
});

describe('readMutateSources — an ignored directory is never entered', () => {
    let root = '';
    // Root can read a mode-000 directory, so the proof only holds for other users.
    const isRoot = process.getuid?.() === 0;

    beforeAll(async () => {
        root = await makeTree('read-sources-locked-', ['src/a.ts', 'locked/secret.ts']);
        await chmod(path.join(root, 'locked'), 0o000);
    });

    afterAll(async () => {
        await chmod(path.join(root, 'locked'), 0o755);
        await rm(root, { recursive: true, force: true });
    });

    it.skipIf(isRoot)('does not even read a directory that ignorePatterns excludes', async () => {
        const files = await readMutateSources(root, {
            mutate: ['**/*.ts'],
            ignorePatterns: ['locked'],
        });
        expect(relNames(root, files)).toStrictEqual(['src/a.ts']);
    });

    it.skipIf(isRoot)('fails on that directory when nothing excludes it', async () => {
        await expect(readMutateSources(root, { mutate: ['**/*.ts'] })).rejects.toThrow();
    });
});

describe('readMutateSources — directories Stryker never reads', () => {
    let root = '';

    // Stryker's project reader always ignores these by NAME at any depth (case-insensitive),
    // even when a `mutate` glob would otherwise match them.
    const IGNORED_FILES = [
        'node_modules/pkg/index.ts',
        'src/node_modules/pkg/index.ts',
        'src/.git/hook.ts',
        'src/.next/page.ts',
        'src/.nuxt/page.ts',
        'src/.svelte-kit/page.ts',
        'src/Node_Modules/pkg/index.ts',
        'src/gen.tsbuildinfo',
    ];

    const KEPT = [
        'src/keep.ts',
        'src/lookalike/my_node_modules/a.ts',
        'src/lookalike/x.tsbuildinfo.ts',
        'src/nested/keep.ts',
    ];

    beforeAll(async () => {
        root = await makeTree('read-sources-ignored-', [...KEPT, ...IGNORED_FILES]);
    });

    afterAll(async () => {
        await rm(root, { recursive: true, force: true });
    });

    it('skips them for a broad glob', async () => {
        const files = await readMutateSources(root, { mutate: ['**/*.ts'] });
        expect(relNames(root, files)).toStrictEqual(KEPT);
    });

    it('skips them even when the pattern names the ignored path explicitly', async () => {
        const files = await readMutateSources(root, {
            mutate: [
                'src/**/*.ts',
                'src/node_modules/pkg/index.ts',
                'src/.git/*.ts',
                'src/.next/*.ts',
                'src/.nuxt/*.ts',
                'src/.svelte-kit/*.ts',
                'node_modules/**/*.ts',
                'src/Node_Modules/**/*.ts',
                'src/*.tsbuildinfo',
            ],
        });
        expect(relNames(root, files)).toStrictEqual(KEPT);
    });

    it('does not ignore a name that merely contains an ignored name', async () => {
        const files = await readMutateSources(root, { mutate: ['src/lookalike/**/*.ts'] });
        expect(relNames(root, files)).toStrictEqual([
            'src/lookalike/my_node_modules/a.ts',
            'src/lookalike/x.tsbuildinfo.ts',
        ]);
    });
});

describe('definedSelection', () => {
    it('drops undefined settings and keeps every defined one, falsy values included', () => {
        expect(
            definedSelection({
                mutate: undefined,
                ignorePatterns: [],
                tempDirName: '',
                incrementalFile: undefined,
            }),
        ).toStrictEqual({ ignorePatterns: [], tempDirName: '' });
    });

    it('returns an empty object for an empty selection', () => {
        expect(definedSelection({})).toStrictEqual({});
    });
});
