/*
 * Offline unit tests for the pure and process-handling parts of the seam's
 * `instrument()` facade (`src/seam/instrument.ts`): building the worker request,
 * interpreting the worker's output, joining its response back onto the requested
 * mutants, and driving the worker child through a fake spawner. No process is
 * started; the end-to-end behaviour is covered by `instrument-runner.test.ts`.
 */

import { describe, expect, it } from 'bun:test';
import { access } from 'node:fs/promises';

import {
    assembleInstrumentResult,
    buildWorkerRequest,
    interpretWorkerOutput,
    runWorker,
    type SourceFile,
    type WorkerResponse,
} from '../../src/seam/instrument';
import type { SeamMutant } from '../../src/seam/types';
import { afterSpawn, FakeChild, fakeSpawn } from './fake-child';

const MUTANT: SeamMutant = {
    id: 'id-1',
    fileName: 'calc.ts',
    range: { start: { line: 1, column: 11 }, end: { line: 1, column: 16 } },
    original: 'a + b',
    replacement: 'a * b',
    mutatorName: 'LLMArithmeticSwap',
    rationale: 'why',
};

const FILES: SourceFile[] = [{ name: 'calc.ts', content: 'export const x = 1;\n' }];

describe('buildWorkerRequest', () => {
    it('serialises the files and only the replacement fields the worker reads, in order', () => {
        const extraFile = { name: 'b.ts', content: 'b', extra: 'dropped' } as SourceFile;
        const request = buildWorkerRequest([...FILES, extraFile], [MUTANT]);
        expect(request).toBe(
            JSON.stringify({
                files: [
                    { name: 'calc.ts', content: 'export const x = 1;\n' },
                    { name: 'b.ts', content: 'b' },
                ],
                replacements: [
                    {
                        id: 'id-1',
                        fileName: 'calc.ts',
                        range: MUTANT.range,
                        replacement: 'a * b',
                        mutatorName: 'LLMArithmeticSwap',
                    },
                ],
            }),
        );
    });

    it('serialises an empty request', () => {
        expect(buildWorkerRequest([], [])).toBe('{"files":[],"replacements":[]}');
    });
});

describe('interpretWorkerOutput', () => {
    it('returns the parsed response for valid JSON and a zero exit', () => {
        expect(interpretWorkerOutput('{"files":[],"mutants":[]}', 'noise', 0)).toEqual({
            files: [],
            mutants: [],
        });
    });

    it.each<[string, string, string, number | null, string]>([
        [
            'stdout when it has text',
            'garbage',
            'stderr text',
            0,
            'emitted invalid JSON (exit 0): garbage',
        ],
        [
            'stderr when stdout is empty',
            '',
            'stderr text',
            1,
            'emitted invalid JSON (exit 1): stderr text',
        ],
        ['a missing exit code', '', 'killed', null, 'emitted invalid JSON (exit null): killed'],
    ])('rejects invalid JSON, quoting %s', (_name, stdout, stderr, code, tail) => {
        expect(() => interpretWorkerOutput(stdout, stderr, code)).toThrow(
            new Error(`Instrumentation worker ${tail}`),
        );
    });

    it.each<[string, string, number | null, string]>([
        ['null', 'null', 0, 'null'],
        ['false', 'false', 0, 'a boolean'],
        ['true', 'true', 0, 'a boolean'],
        ['zero', '0', 0, 'a number'],
        ['a string', '"s"', 0, 'a string'],
        ['an empty array', '[]', 0, 'an array'],
        ['an array holding an object', '[{"files":[]}]', 0, 'an array'],
        ['a non-object with a failing exit', '7', 3, 'a number'],
    ])('rejects JSON %s that is not an object', (_name, stdout, code, kind) => {
        expect(() => interpretWorkerOutput(stdout, 'ignored', code)).toThrow(
            new Error(
                `Instrumentation worker emitted ${kind} instead of a JSON object (exit ${String(code)}): ${stdout}`,
            ),
        );
    });

    it('accepts an empty object', () => {
        expect(interpretWorkerOutput('{}', '', 0)).toEqual({});
    });

    it('reports the worker-declared error, ahead of the exit code', () => {
        expect(() => interpretWorkerOutput('{"error":"bad span"}', 'ignored', 1)).toThrow(
            new Error('Instrumentation worker failed: bad span'),
        );
        expect(() => interpretWorkerOutput('{"error":"bad span"}', '', 0)).toThrow(
            new Error('Instrumentation worker failed: bad span'),
        );
    });

    it.each<[number | null, string]>([
        [2, 'exited with code 2: oops'],
        [null, 'exited with code null: oops'],
    ])('rejects a non-zero exit (%p) with stderr, even for valid JSON', (code, tail) => {
        expect(() => interpretWorkerOutput('{"files":[]}', 'oops', code)).toThrow(
            new Error(`Instrumentation worker ${tail}`),
        );
    });

    it('treats an empty error string as no error', () => {
        expect(interpretWorkerOutput('{"error":"","files":[]}', '', 0)).toEqual({
            error: '',
            files: [],
        });
    });
});

describe('assembleInstrumentResult', () => {
    const response: WorkerResponse = {
        files: [{ name: 'calc.ts', content: 'emitted' }],
        mutants: [
            {
                id: 'id-1',
                fileName: 'calc.ts',
                mutatorName: 'LlmArithmetic',
                replacement: 'a*b',
                location: { start: { line: 1, column: 12 }, end: { line: 1, column: 17 } },
            },
        ],
    };

    it('keeps our metadata but takes the worker’s mutator name, printed replacement and location', () => {
        const result = assembleInstrumentResult([MUTANT], response);
        expect(result.files).toEqual([{ name: 'calc.ts', content: 'emitted' }]);
        expect(result.mutants).toEqual([
            {
                id: 'id-1',
                fileName: 'calc.ts',
                original: 'a + b',
                rationale: 'why',
                mutatorName: 'LlmArithmetic',
                replacement: 'a*b',
                range: { start: { line: 1, column: 12 }, end: { line: 1, column: 17 } },
            },
        ]);
    });

    it('returns the collected mutants in the worker’s order, not the requested order', () => {
        const second: SeamMutant = { ...MUTANT, id: 'id-2' };
        const swapped: WorkerResponse = {
            ...response,
            mutants: [
                { ...response.mutants![0]!, id: 'id-2' },
                { ...response.mutants![0]!, id: 'id-1' },
            ],
        };
        expect(assembleInstrumentResult([MUTANT, second], swapped).mutants.map(m => m.id)).toEqual([
            'id-2',
            'id-1',
        ]);
    });

    it('omits a requested mutant the worker did not place', () => {
        const unplaced: SeamMutant = { ...MUTANT, id: 'id-unplaced' };
        expect(assembleInstrumentResult([MUTANT, unplaced], response).mutants).toHaveLength(1);
    });

    it('throws on a collected mutant that was never requested', () => {
        expect(() => assembleInstrumentResult([], response)).toThrow(
            new Error('Instrumentation produced unknown mutant id id-1'),
        );
    });

    it('defaults a response without files or mutants to empty lists', () => {
        expect(assembleInstrumentResult([MUTANT], {})).toEqual({ files: [], mutants: [] });
    });
});

describe('runWorker (fake spawner)', () => {
    it('spawns the Node worker with piped stdio and writes the request to its stdin', async () => {
        const child = new FakeChild();
        const { spawnFn, calls } = fakeSpawn(
            () => child,
            c => afterSpawn(() => c.emit('close', 0)),
        );
        await expect(runWorker('{"req":1}', spawnFn)).rejects.toThrow('invalid JSON');
        expect(calls).toHaveLength(1);
        expect(calls[0]!.command).toBe('node');
        expect(calls[0]!.args).toHaveLength(1);
        expect(calls[0]!.args[0]).toEndWith('/src/seam/instrument-worker.mjs');
        // Rejects (failing the test) when the worker script path does not exist.
        await access(calls[0]!.args[0]!);
        expect(calls[0]!.options).toEqual({ stdio: ['pipe', 'pipe', 'pipe'] });
        expect(child.stdinWrites).toEqual([['{"req":1}', 'utf8']]);
        expect(child.stdout.encodings).toEqual(['utf8']);
        expect(child.stderr.encodings).toEqual(['utf8']);
    });

    it('joins streamed stdout chunks and ignores stderr when the worker succeeds', async () => {
        const { spawnFn } = fakeSpawn(undefined, child =>
            afterSpawn(() => {
                child.stdout.emit('data', '{"files":[{"name":"a.ts",');
                child.stderr.emit('data', 'a warning');
                child.stdout.emit('data', '"content":"x"}]}');
                child.emit('close', 0);
            }),
        );
        await expect(runWorker('{}', spawnFn)).resolves.toEqual({
            files: [{ name: 'a.ts', content: 'x' }],
        });
    });

    it('rejects with the stderr text when the worker prints no JSON', async () => {
        const { spawnFn } = fakeSpawn(undefined, child =>
            afterSpawn(() => {
                child.stderr.emit('data', 'Error: ');
                child.stderr.emit('data', 'boom');
                child.emit('close', 1);
            }),
        );
        await expect(runWorker('{}', spawnFn)).rejects.toThrow(
            new Error('Instrumentation worker emitted invalid JSON (exit 1): Error: boom'),
        );
    });

    it('rejects with the exit code and stderr when valid JSON came with a failing exit', async () => {
        const { spawnFn } = fakeSpawn(undefined, child =>
            afterSpawn(() => {
                child.stdout.emit('data', '{}');
                child.stderr.emit('data', 'crashed');
                child.emit('close', 3);
            }),
        );
        await expect(runWorker('{}', spawnFn)).rejects.toThrow(
            new Error('Instrumentation worker exited with code 3: crashed'),
        );
    });

    it('rejects with a spawn-failure message when the child emits an error', async () => {
        const { spawnFn } = fakeSpawn(undefined, child =>
            afterSpawn(() => child.emit('error', new Error('spawn node ENOENT'))),
        );
        await expect(runWorker('{}', spawnFn)).rejects.toThrow(
            new Error('Failed to spawn instrumentation worker: spawn node ENOENT'),
        );
    });
});
