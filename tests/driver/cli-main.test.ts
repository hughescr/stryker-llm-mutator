/*
 * Offline unit tests for the bin's main (`runCli`): argv parsing, dispatch of the
 * parsed options to the runner, and the error → `error: …` line + exit code
 * mapping. The runner, the stderr writer and the exit-code setter are all injected.
 */

import { describe, expect, it } from 'bun:test';

import { USAGE, type RunOptions } from '../../src/driver/cli-args';
import { runCli } from '../../src/driver/cli-main';
import { MissingCredentialsError, NotImplementedError } from '../../src/driver/gate';

/** Run the CLI with recording fakes. */
async function invoke(
    argv: string[],
    run: (options: RunOptions) => Promise<unknown> = () => Promise.resolve(),
) {
    const errors: string[] = [];
    const codes: number[] = [];
    await runCli(
        argv,
        '/cwd',
        run,
        line => errors.push(line),
        code => codes.push(code),
    );
    return { errors, codes };
}

describe('runCli', () => {
    it('runs the parsed options and leaves the exit code alone on success', async () => {
        const seen: RunOptions[] = [];
        const { errors, codes } = await invoke(['run', '/p', '--live'], options => {
            seen.push(options);
            return Promise.resolve('ignored result');
        });
        expect(seen).toStrictEqual([{ projectDir: '/p', mode: 'augment', live: true, mutate: [] }]);
        expect(errors).toStrictEqual([]);
        expect(codes).toStrictEqual([]);
    });

    it('defaults the project dir to the given cwd', async () => {
        const seen: RunOptions[] = [];
        await invoke(['run'], options => {
            seen.push(options);
            return Promise.resolve();
        });
        expect(seen[0]?.projectDir).toBe('/cwd');
    });

    it('prints the usage error and exits 1 without running anything', async () => {
        let ran = false;
        const { errors, codes } = await invoke(['bogus'], () => {
            ran = true;
            return Promise.resolve();
        });
        expect(ran).toBe(false);
        expect(errors).toStrictEqual([`expected subcommand "run".\n${USAGE}`]);
        expect(codes).toStrictEqual([1]);
    });

    it('reports a bad flag value the same way', async () => {
        const { errors, codes } = await invoke(['run', '--concurrency', '0']);
        expect(errors).toStrictEqual(['--concurrency must be a positive integer (got "0").']);
        expect(codes).toStrictEqual([1]);
    });

    it.each([
        [
            'a MissingCredentialsError',
            new MissingCredentialsError('no token for anthropic-agent-sdk', 'anthropic-agent-sdk'),
            'error: no token for anthropic-agent-sdk',
        ],
        ['a NotImplementedError', new NotImplementedError('not yet'), 'error: not yet'],
        ['a plain Error', new Error('boom'), 'error: boom'],
        ['a TypeError', new TypeError('bad type'), 'error: bad type'],
    ])('prints %s as one `error:` line and exits 1', async (_name, thrown, line) => {
        const { errors, codes } = await invoke(['run'], () => Promise.reject(thrown));
        expect(errors).toStrictEqual([line]);
        expect(codes).toStrictEqual([1]);
    });

    it.each([
        ['a string', 'plain failure', 'error: plain failure'],
        ['a number', 42, 'error: 42'],
        ['null', null, 'error: null'],
        ['undefined', undefined, 'error: undefined'],
    ])('stringifies a non-Error rejection (%s)', async (_name, thrown, line) => {
        const { errors, codes } = await invoke(['run'], () =>
            // eslint-disable-next-line prefer-promise-reject-errors -- exercises the non-Error branch.
            Promise.reject(thrown),
        );
        expect(errors).toStrictEqual([line]);
        expect(codes).toStrictEqual([1]);
    });

    it('does not run a second time and reports a synchronous throw from the runner', async () => {
        const { errors, codes } = await invoke(['run'], () => {
            throw new Error('sync boom');
        });
        expect(errors).toStrictEqual(['error: sync boom']);
        expect(codes).toStrictEqual([1]);
    });
});
