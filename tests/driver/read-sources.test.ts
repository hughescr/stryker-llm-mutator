/*
 * Offline unit tests for the shared `mutate`-glob source reader (used by both the
 * `stryker-llm` CLI driver and the `withLlmMutators` config wrapper).
 *
 * Writes a tiny fixture tree to a temp dir, then asserts:
 *   • a glob reads the matching files as absolute fileName + content;
 *   • multiple patterns de-duplicate overlapping matches;
 *   • an empty/undefined `patterns` falls back to DEFAULT_MUTATE_PATTERNS (src/**).
 * Uses the real filesystem (no Stryker, no network), bun-runnable.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { DEFAULT_MUTATE_PATTERNS, readMutateSources } from '../../src/driver/read-sources';

let dir = '';

beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'read-sources-'));
    await mkdir(path.join(dir, 'src'), { recursive: true });
    await writeFile(path.join(dir, 'src', 'a.ts'), 'export const a = 1;\n', 'utf8');
    await writeFile(path.join(dir, 'src', 'b.ts'), 'export const b = 2;\n', 'utf8');
    await writeFile(path.join(dir, 'other.ts'), 'export const c = 3;\n', 'utf8');
    await mkdir(path.join(dir, 'tools'), { recursive: true });
    await writeFile(path.join(dir, 'tools', 't.ts'), 'export const t = 4;\n', 'utf8');
});

/** Sorted project-relative names of what the reader returned. */
function relNames(files: readonly { fileName: string }[]): string[] {
    return files.map(f => path.relative(dir, f.fileName)).sort();
}

afterAll(async () => {
    if (dir) {
        await rm(dir, { recursive: true, force: true });
    }
});

describe('readMutateSources', () => {
    it('reads matching files as absolute fileName + content', async () => {
        const files = await readMutateSources(dir, ['src/**/*.ts']);
        const byName = new Map(files.map(f => [path.basename(f.fileName), f]));
        expect(byName.size).toBe(2);
        expect(path.isAbsolute(byName.get('a.ts')!.fileName)).toBe(true);
        expect(byName.get('a.ts')!.content).toBe('export const a = 1;\n');
        expect(byName.get('b.ts')!.content).toBe('export const b = 2;\n');
        // `other.ts` is outside `src/**`, so it is not read.
        expect(byName.has('other.ts')).toBe(false);
    });

    it('de-duplicates overlapping patterns', async () => {
        const files = await readMutateSources(dir, ['src/**/*.ts', 'src/a.ts']);
        const names = files.map(f => path.basename(f.fileName)).sort();
        expect(names).toEqual(['a.ts', 'b.ts']);
    });

    it('honours a negated pattern by dropping what it matches', async () => {
        const files = await readMutateSources(dir, ['src/**/*.ts', '!src/a.ts']);
        expect(relNames(files)).toEqual(['src/b.ts']);
    });

    it('applies patterns in order, so a later positive pattern re-adds a negated file', async () => {
        const files = await readMutateSources(dir, ['src/**/*.ts', '!src/**/*.ts', 'src/a.ts']);
        expect(relNames(files)).toEqual(['src/a.ts']);
    });

    it('a negation before any positive pattern removes nothing', async () => {
        const files = await readMutateSources(dir, ['!src/a.ts', 'src/**/*.ts']);
        expect(relNames(files)).toEqual(['src/a.ts', 'src/b.ts']);
    });

    it('reads the whole file for a Stryker mutation-range suffix', async () => {
        const files = await readMutateSources(dir, ['src/a.ts:1-1', 'src/b.ts:1:4-1:8']);
        expect(relNames(files)).toEqual(['src/a.ts', 'src/b.ts']);
        expect(files.find(f => f.fileName.endsWith('a.ts'))?.content).toBe('export const a = 1;\n');
    });

    it('a negated range pattern removes the whole file', async () => {
        const files = await readMutateSources(dir, ['src/**/*.ts', '!src/a.ts:1-1']);
        expect(relNames(files)).toEqual(['src/b.ts']);
    });

    it('keeps a colon that is not a range suffix', async () => {
        const files = await readMutateSources(dir, ['src/a.ts:x-1', 'src/a.ts:1', 'tools/*.ts']);
        expect(relNames(files)).toEqual(['tools/t.ts']);
    });

    it('falls back to DEFAULT_MUTATE_PATTERNS when patterns is empty or undefined', async () => {
        expect(DEFAULT_MUTATE_PATTERNS).toEqual(['src/**/*.ts']);
        const fromUndefined = await readMutateSources(dir, undefined);
        const fromEmpty = await readMutateSources(dir, []);
        expect(fromUndefined.map(f => path.basename(f.fileName)).sort()).toEqual(['a.ts', 'b.ts']);
        expect(fromEmpty.map(f => path.basename(f.fileName)).sort()).toEqual(['a.ts', 'b.ts']);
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

    beforeAll(async () => {
        root = await mkdtemp(path.join(tmpdir(), 'read-sources-ignored-'));
        await Promise.all(
            [
                'src/keep.ts',
                'src/nested/keep.ts',
                'src/lookalike/my_node_modules/a.ts',
                'src/lookalike/x.tsbuildinfo.ts',
                ...IGNORED_FILES,
            ].map(async rel => {
                await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
                await writeFile(path.join(root, rel), 'export const x = 1;\n', 'utf8');
            }),
        );
    });

    afterAll(async () => {
        await rm(root, { recursive: true, force: true });
    });

    const rel = (files: readonly { fileName: string }[]): string[] =>
        files.map(f => path.relative(root, f.fileName)).sort();

    it('skips them for a broad glob', async () => {
        const files = await readMutateSources(root, ['**/*.ts']);
        expect(rel(files)).toEqual([
            'src/keep.ts',
            'src/lookalike/my_node_modules/a.ts',
            'src/lookalike/x.tsbuildinfo.ts',
            'src/nested/keep.ts',
        ]);
    });

    it('skips them even when the pattern names the ignored path explicitly', async () => {
        const files = await readMutateSources(root, [
            'src/**/*.ts',
            'src/node_modules/pkg/index.ts',
            'src/.git/*.ts',
            'src/.next/*.ts',
            'src/.nuxt/*.ts',
            'src/.svelte-kit/*.ts',
            'node_modules/**/*.ts',
            'src/Node_Modules/**/*.ts',
            'src/*.tsbuildinfo',
        ]);
        expect(rel(files)).toEqual([
            'src/keep.ts',
            'src/lookalike/my_node_modules/a.ts',
            'src/lookalike/x.tsbuildinfo.ts',
            'src/nested/keep.ts',
        ]);
    });

    it('does not ignore a name that merely contains an ignored name', async () => {
        const files = await readMutateSources(root, ['src/lookalike/**/*.ts']);
        expect(rel(files)).toEqual([
            'src/lookalike/my_node_modules/a.ts',
            'src/lookalike/x.tsbuildinfo.ts',
        ]);
    });
});
