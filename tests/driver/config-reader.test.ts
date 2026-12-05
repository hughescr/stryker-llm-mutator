/*
 * Offline unit tests for the target-config reader (functional-architecture §6).
 * Exercises locating + loading fixture config files: missing block → defaults,
 * a populated block, .json vs .mjs (dynamic import default export), the
 * --config-file override, a no-config-file directory, the function-export error,
 * and the supported-filename list. No Stryker import, no network.
 */

import { describe, expect, it } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
    readTargetConfig,
    resolveConfigFilePath,
    selectionFromOptions,
    SUPPORTED_CONFIG_FILE_NAMES,
} from '../../src/driver/config-reader';

const FIXTURES = path.join(import.meta.dir, 'fixtures');
const dir = (name: string): string => path.join(FIXTURES, name);

describe('SUPPORTED_CONFIG_FILE_NAMES', () => {
    it('mirrors Stryker: {prefix} x {.conf,.config} x {json,js,mjs,cjs} = 16 names', () => {
        expect(SUPPORTED_CONFIG_FILE_NAMES).toHaveLength(16);
        expect(SUPPORTED_CONFIG_FILE_NAMES).toContain('stryker.config.json');
        expect(SUPPORTED_CONFIG_FILE_NAMES).toContain('stryker.config.mjs');
        expect(SUPPORTED_CONFIG_FILE_NAMES).toContain('.stryker.conf.cjs');
    });
});

describe('resolveConfigFilePath', () => {
    it('finds a default-named config file in the project dir', async () => {
        const resolved = await resolveConfigFilePath(dir('json-config'));
        expect(resolved).toBe(path.join(dir('json-config'), 'stryker.config.json'));
    });

    it('returns undefined when no config file exists', async () => {
        expect(await resolveConfigFilePath(dir('empty-dir'))).toBeUndefined();
    });

    it('honors an explicit override (relative to projectDir)', async () => {
        const resolved = await resolveConfigFilePath(dir('override'), 'custom-stryker.json');
        expect(resolved).toBe(path.join(dir('override'), 'custom-stryker.json'));
    });

    it('honors an absolute override path', async () => {
        const abs = path.join(dir('override'), 'custom-stryker.json');
        expect(await resolveConfigFilePath(dir('override'), abs)).toBe(abs);
    });

    it('throws when an override path does not exist', async () => {
        await expect(resolveConfigFilePath(dir('override'), 'missing.json')).rejects.toThrow();
    });
});

describe('readTargetConfig — JSON config', () => {
    it('reads + parses the llmMutator block from a .json config', async () => {
        const { config, configFilePath } = await readTargetConfig(dir('json-config'));
        expect(configFilePath).toBe(path.join(dir('json-config'), 'stryker.config.json'));
        expect(config.provider).toBe('mock');
        expect(config.heuristics.operators).toEqual(['NumberLiteralValue']);
        // Defaults still filled for unspecified fields.
        expect(config.heuristics.enabled).toBe(true);
        expect(config.dynamicLLM.enabled).toBe(false);
    });
});

describe('readTargetConfig — MJS config', () => {
    it('reads + parses the llmMutator block from a .mjs default export', async () => {
        const { config, configFilePath } = await readTargetConfig(dir('mjs-config'));
        expect(configFilePath).toBe(path.join(dir('mjs-config'), 'stryker.config.mjs'));
        expect(config.dynamicLLM.enabled).toBe(true);
        expect(config.dynamicLLM.budget.maxCostUsd).toBe(3);
    });
});

describe('readTargetConfig — missing block / missing file', () => {
    it('returns all-defaults when the config has no llmMutator block', async () => {
        const { config } = await readTargetConfig(dir('no-llmmutator'));
        expect(config.heuristics.enabled).toBe(true);
        expect(config.dynamicLLM.enabled).toBe(false);
    });

    it('returns all-defaults with no configFilePath when no config file exists', async () => {
        const { config, configFilePath } = await readTargetConfig(dir('empty-dir'));
        expect(configFilePath).toBeUndefined();
        expect(config.heuristics.enabled).toBe(true);
    });
});

describe('readTargetConfig — override', () => {
    it('reads the overridden file and applies its block', async () => {
        const { config, configFilePath } = await readTargetConfig(
            dir('override'),
            'custom-stryker.json',
        );
        expect(configFilePath).toBe(path.join(dir('override'), 'custom-stryker.json'));
        expect(config.heuristics.enabled).toBe(false);
    });
});

/** Write a temp project with the given config file, run `fn`, clean up. */
async function withProject<T>(
    fileName: string,
    content: string,
    fn: (projectDir: string) => Promise<T>,
): Promise<T> {
    const projectDir = await mkdtemp(path.join(tmpdir(), 'stryker-llm-config-'));
    try {
        await writeFile(path.join(projectDir, fileName), content, 'utf8');
        return await fn(projectDir);
    } finally {
        await rm(projectDir, { recursive: true, force: true });
    }
}

/** The file-selection settings `readTargetConfig` hands out for the project (read on demand). */
async function selectionOf(projectDir: string): Promise<unknown> {
    return (await readTargetConfig(projectDir)).readSelection?.();
}

describe('readTargetConfig — selection surfaced (the pre-pass reads what Stryker mutates)', () => {
    it("returns the config's own file-selection settings verbatim from a .json config", async () => {
        await withProject(
            'stryker.config.json',
            JSON.stringify({
                mutate: ['lib/**/*.ts', '!lib/x.ts'],
                ignorePatterns: ['**', '!lib/**'],
                tempDirName: 'tmp-stryker',
                incrementalFile: 'out/inc.json',
                htmlReporter: { fileName: 'out/r.html' },
                jsonReporter: { fileName: 'out/r.json' },
            }),
            async projectDir => {
                expect(await selectionOf(projectDir)).toStrictEqual({
                    mutate: ['lib/**/*.ts', '!lib/x.ts'],
                    ignorePatterns: ['**', '!lib/**'],
                    tempDirName: 'tmp-stryker',
                    incrementalFile: 'out/inc.json',
                    htmlReporterFileName: 'out/r.html',
                    jsonReporterFileName: 'out/r.json',
                });
            },
        );
    });

    it('returns them from a .mjs default export too', async () => {
        await withProject(
            'stryker.config.mjs',
            "export default { mutate: ['app/**/*.ts'], tempDirName: 't' };\n",
            async projectDir => {
                expect(await selectionOf(projectDir)).toStrictEqual({
                    mutate: ['app/**/*.ts'],
                    tempDirName: 't',
                });
            },
        );
    });

    it('returns an explicit empty mutate array as-is (Stryker then mutates no files)', async () => {
        await withProject(
            'stryker.config.json',
            JSON.stringify({ mutate: [] }),
            async projectDir => {
                expect(await selectionOf(projectDir)).toStrictEqual({ mutate: [] });
            },
        );
    });

    it('has no keys for settings that are absent', async () => {
        await withProject('stryker.config.json', JSON.stringify({}), async projectDir => {
            expect(await selectionOf(projectDir)).toStrictEqual({});
        });
    });

    it('offers no selection reader when there is no config file (no settings: all defaults)', async () => {
        const result = await readTargetConfig(dir('empty-dir'));
        expect('readSelection' in result).toBe(false);
    });

    it('does not evaluate the selection settings until the reader is called', async () => {
        const reads = globalThis as unknown as Record<string, unknown>;
        reads.__strykerLlmSelectionReads = 0;
        try {
            await withProject(
                'stryker.config.mjs',
                'export default {\n' +
                    '  get mutate() { globalThis.__strykerLlmSelectionReads += 1; return ["a/**"]; },\n' +
                    '  get htmlReporter() { globalThis.__strykerLlmSelectionReads += 1; return { fileName: "r.html" }; },\n' +
                    '};\n',
                async projectDir => {
                    const result = await readTargetConfig(projectDir);
                    expect(reads.__strykerLlmSelectionReads).toBe(0);
                    expect(result.readSelection?.()).toStrictEqual({
                        mutate: ['a/**'],
                        htmlReporterFileName: 'r.html',
                    });
                    expect(reads.__strykerLlmSelectionReads).toBe(2);
                },
            );
        } finally {
            delete reads.__strykerLlmSelectionReads;
        }
    });
});

describe('selectionFromOptions — malformed values count as absent', () => {
    it.each([
        ['a string mutate', { mutate: 'src/**/*.ts' }],
        ['a mutate list with a non-string', { mutate: ['src/**/*.ts', 3] }],
        ['a string ignorePatterns', { ignorePatterns: '**' }],
        ['an ignorePatterns list with a non-string', { ignorePatterns: ['**', null] }],
        ['a numeric tempDirName', { tempDirName: 3 }],
        ['a list tempDirName', { tempDirName: ['t'] }],
        ['a numeric incrementalFile', { incrementalFile: 3 }],
        ['a string htmlReporter', { htmlReporter: 'r.html' }],
        ['a null htmlReporter', { htmlReporter: null }],
        ['an htmlReporter without a fileName', { htmlReporter: {} }],
        ['an htmlReporter with a numeric fileName', { htmlReporter: { fileName: 3 } }],
        ['a string jsonReporter', { jsonReporter: 'r.json' }],
        ['a null jsonReporter', { jsonReporter: null }],
        ['a jsonReporter without a fileName', { jsonReporter: {} }],
        ['a jsonReporter with a numeric fileName', { jsonReporter: { fileName: 3 } }],
    ])('%s is dropped', (_title, options) => {
        expect(selectionFromOptions(options)).toStrictEqual({});
    });

    it('keeps the well-formed settings next to a malformed one', () => {
        expect(
            selectionFromOptions({
                mutate: 5,
                ignorePatterns: ['a'],
                tempDirName: '',
                htmlReporter: { fileName: 'h.html' },
                jsonReporter: 7,
            }),
        ).toStrictEqual({
            ignorePatterns: ['a'],
            tempDirName: '',
            htmlReporterFileName: 'h.html',
        });
    });

    it('reads the incremental file and the json reporter when they are well formed', () => {
        expect(
            selectionFromOptions({
                incrementalFile: 'i.json',
                jsonReporter: { fileName: 'j.json' },
            }),
        ).toStrictEqual({ incrementalFile: 'i.json', jsonReporterFileName: 'j.json' });
    });

    it('is empty for an empty options object', () => {
        expect(selectionFromOptions({})).toStrictEqual({});
    });
});

describe('readTargetConfig — excludedMutations surfaced (Finding 1)', () => {
    it('returns the list verbatim from a PLAIN stryker.config.json (no withLlmMutators)', async () => {
        await withProject(
            'stryker.config.json',
            JSON.stringify({
                mutate: ['src/**/*.ts'],
                excludedMutations: ['llm', 'StringLiteral'],
                llmMutator: { provider: 'mock', dynamicLLM: { enabled: true } },
            }),
            async projectDir => {
                const result = await readTargetConfig(projectDir);
                expect(result.excludedMutations).toEqual(['llm', 'StringLiteral']);
                expect(result.configFilePath).toBe(path.join(projectDir, 'stryker.config.json'));
                // llmMutator parsing is unchanged.
                expect(result.config.dynamicLLM.enabled).toBe(true);
                expect(result.config.provider).toBe('mock');
            },
        );
    });

    it('returns the list from a .mjs default export too', async () => {
        await withProject(
            'stryker.config.mjs',
            "export default { mutate: ['src/**/*.ts'], excludedMutations: ['llm'] };\n",
            async projectDir => {
                const result = await readTargetConfig(projectDir);
                expect(result.excludedMutations).toEqual(['llm']);
            },
        );
    });

    it('is undefined when the key is absent or not an array of strings', async () => {
        await withProject(
            'stryker.config.json',
            JSON.stringify({ mutate: ['src/**/*.ts'] }),
            async projectDir => {
                const result = await readTargetConfig(projectDir);
                expect(result.excludedMutations).toBeUndefined();
                expect('excludedMutations' in result).toBe(false);
            },
        );
        await withProject(
            'stryker.config.json',
            JSON.stringify({ excludedMutations: 'llm' }),
            async projectDir => {
                expect((await readTargetConfig(projectDir)).excludedMutations).toBeUndefined();
            },
        );
        await withProject(
            'stryker.config.json',
            JSON.stringify({ excludedMutations: ['llm', 3] }),
            async projectDir => {
                expect((await readTargetConfig(projectDir)).excludedMutations).toBeUndefined();
            },
        );
        // No config file at all → no key either.
        expect('excludedMutations' in (await readTargetConfig(dir('empty-dir')))).toBe(false);
    });
});

describe('SUPPORTED_CONFIG_FILE_NAMES — exact list and order', () => {
    it('is the Stryker probe order: bare then dotted, .conf then .config, json/js/mjs/cjs', () => {
        expect(SUPPORTED_CONFIG_FILE_NAMES).toStrictEqual([
            'stryker.conf.json',
            'stryker.conf.js',
            'stryker.conf.mjs',
            'stryker.conf.cjs',
            'stryker.config.json',
            'stryker.config.js',
            'stryker.config.mjs',
            'stryker.config.cjs',
            '.stryker.conf.json',
            '.stryker.conf.js',
            '.stryker.conf.mjs',
            '.stryker.conf.cjs',
            '.stryker.config.json',
            '.stryker.config.js',
            '.stryker.config.mjs',
            '.stryker.config.cjs',
        ]);
    });
});

describe('resolveConfigFilePath — probing precedence (temp projects)', () => {
    async function withFiles<T>(
        names: readonly string[],
        fn: (projectDir: string) => Promise<T>,
    ): Promise<T> {
        const projectDir = await mkdtemp(path.join(tmpdir(), 'stryker-llm-probe-'));
        try {
            await Promise.all(names.map(name => writeFile(path.join(projectDir, name), '{}')));
            return await fn(projectDir);
        } finally {
            await rm(projectDir, { recursive: true, force: true });
        }
    }

    it.each([
        // Only the SECOND candidate exists: found, not mistaken for "none".
        [['stryker.conf.js'], 'stryker.conf.js'],
        [['stryker.config.json'], 'stryker.config.json'],
        [['.stryker.config.cjs'], '.stryker.config.cjs'],
        // The earliest candidate in probe order wins, whatever order they were written.
        [['stryker.config.json', 'stryker.conf.cjs'], 'stryker.conf.cjs'],
        [['.stryker.conf.json', 'stryker.config.cjs'], 'stryker.config.cjs'],
        [['stryker.conf.json', 'stryker.conf.js'], 'stryker.conf.json'],
    ])('files %j resolve to %s', async (names, winner) => {
        await withFiles(names, async projectDir => {
            expect(await resolveConfigFilePath(projectDir)).toBe(path.join(projectDir, winner));
        });
    });

    it('resolves an unrelated file name to undefined', async () => {
        await withFiles(['stryker.json', 'config.json'], async projectDir => {
            expect(await resolveConfigFilePath(projectDir)).toBeUndefined();
        });
    });

    it('names the resolved path in the missing-override error', async () => {
        await withFiles([], async projectDir => {
            await expect(resolveConfigFilePath(projectDir, 'nope.json')).rejects.toThrow(
                new Error(`Config file not found: ${path.join(projectDir, 'nope.json')}`),
            );
            const absolute = path.join(projectDir, 'also-nope.json');
            await expect(resolveConfigFilePath(projectDir, absolute)).rejects.toThrow(
                new Error(`Config file not found: ${absolute}`),
            );
        });
    });
});

describe('readTargetConfig — exact error messages (temp projects)', () => {
    async function readFrom(fileName: string, content: string): Promise<unknown> {
        const projectDir = await mkdtemp(path.join(tmpdir(), 'stryker-llm-errors-'));
        try {
            await writeFile(path.join(projectDir, fileName), content, 'utf8');
            try {
                await readTargetConfig(projectDir);
                return undefined;
            } catch (error) {
                return Object.assign(error as Error, { projectDir });
            }
        } finally {
            await rm(projectDir, { recursive: true, force: true });
        }
    }

    const messageFor = (error: unknown, tail: (file: string) => string, fileName: string): void => {
        const { projectDir, message } = error as Error & { projectDir: string };
        expect(message).toBe(tail(path.join(projectDir, fileName)));
    };

    it.each([
        ['a JSON null', 'null'],
        ['a JSON number', '42'],
        ['a JSON string', '"x"'],
    ])('rejects %s as a config file', async (_name, content) => {
        const error = await readFrom('stryker.config.json', content);
        messageFor(
            error,
            f => `Config file ${f} did not contain a JSON object.`,
            'stryker.config.json',
        );
    });

    it('accepts a JSON array as an object (it is still a JSON object value)', async () => {
        // Arrays are objects; they carry no llmMutator key so the block is all-defaults.
        expect(await readFrom('stryker.config.json', '[]')).toBeUndefined();
    });

    it('rejects a function default export with the exact message', async () => {
        const error = await readFrom('stryker.config.mjs', 'export default () => ({});\n');
        messageFor(
            error,
            f =>
                `Config file ${f} exports a function, which is not supported. ` +
                'Export an options object as the default export instead.',
            'stryker.config.mjs',
        );
    });

    it.each([
        ['a null default export', 'export default null;\n'],
        ['a string default export', "export default 'x';\n"],
        ['no default export', 'export const x = 1;\n'],
    ])('rejects %s', async (_name, content) => {
        const error = await readFrom('stryker.config.mjs', content);
        messageFor(
            error,
            f => `Config file ${f} has no default-exported options object.`,
            'stryker.config.mjs',
        );
    });
});

describe('readTargetConfig — error surfaces', () => {
    it('throws a clear error for a function-exporting config', async () => {
        await expect(readTargetConfig(dir('bad-mjs'))).rejects.toThrow(/function/);
    });

    it('throws when a .json config is not an object (e.g. a bare number)', async () => {
        await expect(readTargetConfig(dir('json-array'))).rejects.toThrow(/JSON object/);
    });

    it('throws when a .mjs config has no default-exported options object', async () => {
        await expect(readTargetConfig(dir('mjs-no-default'))).rejects.toThrow(
            /no default-exported options object/,
        );
    });
});
