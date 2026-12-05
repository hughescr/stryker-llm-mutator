/*
 * Offline unit tests for the seam runner (`src/seam/runner.ts`): outcome scoring,
 * the exit-code / timeout / spawn-error handling of one test run, and the
 * fixture + sequencing logic of `runMutants`. A fake spawner drives the child
 * (no `bun test` is started) and fake timers drive the timeout, so each test is
 * instant; the real end-to-end behaviour is covered by `instrument-runner.test.ts`.
 */

import { afterEach, describe, expect, it, jest } from 'bun:test';
import { access, readdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';

import { runBunTest, runMutants, scoreOutcome, type TestRunOutcome } from '../../src/seam/runner';
import type { SeamMutant } from '../../src/seam/types';
import { afterSpawn, FakeChild, fakeSpawn } from './fake-child';

const ACTIVE_ENV = '__STRYKER_ACTIVE_MUTANT__';

/** Whether `target` exists (async, so the lint rule against sync fs calls stays quiet). */
async function exists(target: string): Promise<boolean> {
    return access(target).then(
        () => true,
        () => false,
    );
}

function outcome(overrides: Partial<TestRunOutcome>): TestRunOutcome {
    return { passed: false, timedOut: false, errored: false, output: '', ...overrides };
}

function mutant(id: string): SeamMutant {
    return {
        id,
        fileName: 'calc.ts',
        range: { start: { line: 0, column: 0 }, end: { line: 0, column: 1 } },
        original: 'a',
        replacement: 'b',
        mutatorName: 'm',
    };
}

describe('scoreOutcome', () => {
    it.each<[string, Partial<TestRunOutcome>, string]>([
        ['a passing run survives', { passed: true }, 'survived'],
        ['a failing run is killed', {}, 'killed'],
        ['a timed-out run is a timeout', { timedOut: true }, 'timeout'],
        ['a run that never started is an error', { errored: true }, 'error'],
        ['a timeout outranks a failure', { timedOut: true, passed: false }, 'timeout'],
        ['an error outranks a timeout', { errored: true, timedOut: true }, 'error'],
        ['an error outranks a pass', { errored: true, passed: true }, 'error'],
        ['a timeout outranks a pass', { timedOut: true, passed: true }, 'timeout'],
    ])('%s', (_name, overrides, status) => {
        expect(scoreOutcome('id-9', outcome(overrides)).status).toBe(status as never);
        expect(scoreOutcome('id-9', outcome(overrides)).id).toBe('id-9');
    });

    it('gives a survivor no detail, whatever the run printed', () => {
        expect(scoreOutcome('x', outcome({ passed: true, output: 'ran fine' }))).toEqual({
            id: 'x',
            status: 'survived',
            detail: undefined,
        });
    });

    it('carries the trimmed run output as the detail of every other status', () => {
        for (const overrides of [{}, { timedOut: true }, { errored: true }]) {
            expect(
                scoreOutcome('x', outcome({ ...overrides, output: '  \n boom \n ' })).detail,
            ).toBe('boom');
        }
    });

    it('caps the detail at 2000 characters, after trimming', () => {
        const detail = scoreOutcome('x', outcome({ output: ` ${'y'.repeat(2500)} ` })).detail;
        expect(detail).toBe('y'.repeat(2000));
    });

    it('keeps a detail of exactly 2000 characters whole', () => {
        const output = 'z'.repeat(2000);
        expect(scoreOutcome('x', outcome({ output })).detail).toBe(output);
    });
});

describe('runBunTest (fake spawner, fake timers)', () => {
    afterEach(() => {
        jest.useRealTimers();
        delete process.env[ACTIVE_ENV];
    });

    /** Run one test run whose child is driven by `drive`; resolves with the outcome. */
    function run(
        drive: (child: FakeChild) => void,
        timeoutMs = 1_000,
    ): {
        result: Promise<TestRunOutcome>;
        child: FakeChild;
        calls: ReturnType<typeof fakeSpawn>['calls'];
    } {
        const child = new FakeChild();
        const { spawnFn, calls } = fakeSpawn(() => child);
        const result = runBunTest('/fixture', '/bin/bun', 'mutant-7', timeoutMs, spawnFn);
        drive(child);
        return { result, child, calls };
    }

    it('spawns `bun test` in the fixture with the mutant activated and piped output', async () => {
        process.env[ACTIVE_ENV] = 'stale-id';
        process.env.STRYKER_LLM_TEST_MARKER = 'inherited';
        const { result, calls } = run(child => child.emit('close', 0));
        await result;
        delete process.env.STRYKER_LLM_TEST_MARKER;
        expect(calls).toHaveLength(1);
        expect(calls[0]!.command).toBe('/bin/bun');
        expect(calls[0]!.args).toEqual(['test']);
        const options = calls[0]!.options as {
            cwd: string;
            env: Record<string, string>;
            stdio: unknown;
        };
        expect(options.cwd).toBe('/fixture');
        expect(options.stdio).toEqual(['ignore', 'pipe', 'pipe']);
        expect(options.env[ACTIVE_ENV]).toBe('mutant-7');
        expect(options.env.STRYKER_LLM_TEST_MARKER).toBe('inherited');
    });

    it('decodes both streams as utf8 and collects stdout and stderr in arrival order', async () => {
        const { result, child } = run(c => {
            c.stdout.emit('data', 'one ');
            c.stderr.emit('data', 'two ');
            c.stdout.emit('data', 'three');
            c.emit('close', 0);
        });
        expect(await result).toEqual({
            passed: true,
            timedOut: false,
            errored: false,
            output: 'one two three',
        });
        expect(child.stdout.encodings).toEqual(['utf8']);
        expect(child.stderr.encodings).toEqual(['utf8']);
    });

    it.each<[number | null, boolean]>([
        [0, true],
        [1, false],
        [137, false],
        [null, false],
    ])('exit code %p → passed %p', async (code, passed) => {
        const { result } = run(child => child.emit('close', code));
        expect(await result).toEqual({ passed, timedOut: false, errored: false, output: '' });
    });

    it('kills the child with SIGKILL exactly when the timeout elapses, then reports a timeout', async () => {
        jest.useFakeTimers();
        const { result, child } = run(() => {}, 1_000);
        jest.advanceTimersByTime(999);
        expect(child.kills).toEqual([]);
        jest.advanceTimersByTime(1);
        expect(child.kills).toEqual(['SIGKILL']);
        child.emit('close', null);
        expect(await result).toEqual({ passed: false, timedOut: true, errored: false, output: '' });
    });

    it('does not report a pass for a run that was killed but still exited zero', async () => {
        jest.useFakeTimers();
        const { result, child } = run(() => {}, 50);
        jest.advanceTimersByTime(50);
        child.emit('close', 0);
        expect(await result).toEqual({ passed: false, timedOut: true, errored: false, output: '' });
    });

    it('cancels the timeout once the child closes', async () => {
        jest.useFakeTimers();
        const { result, child } = run(c => c.emit('close', 0), 100);
        await result;
        jest.advanceTimersByTime(10_000);
        expect(child.kills).toEqual([]);
    });

    it('reports a spawn error with the message appended to the output, and cancels the timeout', async () => {
        jest.useFakeTimers();
        const { result, child } = run(c => {
            c.stdout.emit('data', 'partial');
            c.emit('error', new Error('spawn bun ENOENT'));
        }, 100);
        expect(await result).toEqual({
            passed: false,
            timedOut: false,
            errored: true,
            output: 'partial\nspawn bun ENOENT',
        });
        jest.advanceTimersByTime(10_000);
        expect(child.kills).toEqual([]);
    });
});

describe('runMutants (fake spawner)', () => {
    afterEach(() => {
        jest.useRealTimers();
    });

    it('writes each file by basename into a fresh temp fixture and removes it afterwards', async () => {
        const seen: { cwd: string; files: Record<string, string> }[] = [];
        const { spawnFn } = fakeSpawn(undefined, (child, call) => {
            const cwd = (call.options as { cwd: string }).cwd;
            // Read the fixture while the run is "in progress", then let the child close.
            void (async () => {
                const names = await readdir(cwd);
                const contents = await Promise.all(
                    names.map(async name => readFile(path.join(cwd, name), 'utf8')),
                );
                seen.push({
                    cwd,
                    files: Object.fromEntries(names.map((n, i) => [n, contents[i]])),
                });
                child.emit('close', 0);
            })();
        });
        await runMutants([mutant('m1')], {
            files: [{ name: '/abs/dir/calc.ts', content: 'instrumented' }],
            extraFiles: [{ name: 'rel/calc.test.ts', content: 'the test' }],
            spawnFn,
        });
        expect(seen).toHaveLength(1);
        expect(seen[0]!.files).toEqual({ 'calc.ts': 'instrumented', 'calc.test.ts': 'the test' });
        expect(path.basename(seen[0]!.cwd)).toStartWith('stryker-llm-seam-');
        expect(await exists(seen[0]!.cwd)).toBe(false);
    });

    it('runs every mutant in order, each with only its own id active, in one shared fixture', async () => {
        const ids: string[] = [];
        const cwds: string[] = [];
        const codes = [1, 0, 1];
        const { spawnFn } = fakeSpawn(undefined, (child, call) => {
            const options = call.options as { cwd: string; env: Record<string, string> };
            ids.push(options.env[ACTIVE_ENV]!);
            cwds.push(options.cwd);
            const code = codes.shift()!;
            afterSpawn(() => {
                child.stdout.emit('data', `out ${String(ids.length)}`);
                child.emit('close', code);
            });
        });
        const results = await runMutants([mutant('a'), mutant('b'), mutant('c')], {
            files: [],
            spawnFn,
        });
        expect(ids).toEqual(['a', 'b', 'c']);
        expect(new Set(cwds).size).toBe(1);
        expect(results).toEqual([
            { id: 'a', status: 'killed', detail: 'out 1' },
            { id: 'b', status: 'survived', detail: undefined },
            { id: 'c', status: 'killed', detail: 'out 3' },
        ]);
    });

    it('does not start the next mutant until the previous run has closed', async () => {
        const order: string[] = [];
        let spawned = 0;
        const { spawnFn, firstSpawn } = fakeSpawn(undefined, (child, call) => {
            order.push(
                `spawn ${(call.options as { env: Record<string, string> }).env[ACTIVE_ENV]!}`,
            );
            spawned += 1;
            if (spawned > 1) {
                afterSpawn(() => child.emit('close', 0));
            }
        });
        const running = runMutants([mutant('a'), mutant('b')], { files: [], spawnFn });
        const first = await firstSpawn;
        // The first run is still going: the second must not have started.
        await Promise.resolve();
        await Promise.resolve();
        expect(order).toEqual(['spawn a']);
        first.emit('close', 0);
        expect((await running).map(r => r.id)).toEqual(['a', 'b']);
        expect(order).toEqual(['spawn a', 'spawn b']);
    });

    it('defaults to `bun` on the PATH and a 30 s timeout', async () => {
        jest.useFakeTimers();
        const { spawnFn, calls, firstSpawn } = fakeSpawn();
        const running = runMutants([mutant('a')], { files: [], spawnFn });
        const child = await firstSpawn;
        expect(calls[0]!.command).toBe('bun');
        jest.advanceTimersByTime(29_999);
        expect(child.kills).toEqual([]);
        jest.advanceTimersByTime(1);
        expect(child.kills).toEqual(['SIGKILL']);
        child.emit('close', null);
        expect(await running).toEqual([{ id: 'a', status: 'timeout', detail: '' }]);
    });

    it('honours a custom bun path and timeout', async () => {
        jest.useFakeTimers();
        const { spawnFn, calls, firstSpawn } = fakeSpawn();
        const running = runMutants([mutant('a')], {
            files: [],
            bunPath: '/opt/bun',
            timeoutMs: 40,
            spawnFn,
        });
        const child = await firstSpawn;
        expect(calls[0]!.command).toBe('/opt/bun');
        jest.advanceTimersByTime(40);
        expect(child.kills).toEqual(['SIGKILL']);
        child.emit('close', null);
        expect((await running)[0]!.status).toBe('timeout');
    });

    it('scores a spawn failure as an error, not a kill', async () => {
        const { spawnFn } = fakeSpawn(undefined, child =>
            afterSpawn(() => child.emit('error', new Error('spawn bun ENOENT'))),
        );
        const results = await runMutants([mutant('a')], { files: [], spawnFn });
        expect(results).toEqual([
            { id: 'a', status: 'error', detail: '\nspawn bun ENOENT'.trim() },
        ]);
    });

    it('returns no results, and spawns nothing, for no mutants', async () => {
        const { spawnFn, calls } = fakeSpawn();
        expect(await runMutants([], { files: [], spawnFn })).toEqual([]);
        expect(calls).toEqual([]);
    });

    it('removes the fixture even when a run throws', async () => {
        let cwd = '';
        const { spawnFn } = fakeSpawn(undefined, (_child, call) => {
            cwd = (call.options as { cwd: string }).cwd;
            throw new Error('spawn exploded');
        });
        await expect(runMutants([mutant('a')], { files: [], spawnFn })).rejects.toThrow(
            'spawn exploded',
        );
        expect(cwd).not.toBe('');
        expect(await exists(cwd)).toBe(false);
    });

    it('tolerates the fixture already being gone when it cleans up', async () => {
        const { spawnFn } = fakeSpawn(undefined, (child, call) => {
            void rm((call.options as { cwd: string }).cwd, { recursive: true, force: true }).then(
                () => child.emit('close', 0),
            );
        });
        expect(await runMutants([mutant('a')], { files: [], spawnFn })).toHaveLength(1);
    });
});
