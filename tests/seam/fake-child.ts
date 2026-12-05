/*
 * A fake child process + spawner for the seam's offline tests. The seam's
 * `instrument()` worker and `runMutants()` test runs normally start real Node/Bun
 * processes (~0.3 s each); with this fake the tests drive the child's stdout,
 * stderr, `error` and `close` events by hand and assert the exact spawn call,
 * so the process-handling logic is covered without starting anything.
 */

import type { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';

/** A readable stream stand-in: emits `data` and records `setEncoding` calls. */
export class FakeStream extends EventEmitter {
    readonly encodings: string[] = [];

    setEncoding(encoding: string): this {
        this.encodings.push(encoding);
        return this;
    }
}

/** A child-process stand-in exposing exactly what the seam reads and writes. */
export class FakeChild extends EventEmitter {
    readonly stdout = new FakeStream();
    readonly stderr = new FakeStream();
    readonly stdinWrites: Array<[string, string]> = [];
    readonly kills: Array<string | number | undefined> = [];
    readonly stdin = {
        end: (data: string, encoding: string): void => {
            this.stdinWrites.push([data, encoding]);
        },
    };

    kill(signal?: string | number): boolean {
        this.kills.push(signal);
        return true;
    }
}

/** One recorded `spawn(command, args, options)` call. */
export interface SpawnCall {
    command: string;
    args: readonly string[];
    options: Record<string, unknown>;
}

/** A fake `spawn` plus the calls it recorded. */
export interface FakeSpawn {
    spawnFn: typeof spawn;
    calls: SpawnCall[];
    /**
     * Resolves with the child of the FIRST spawn. The seam awaits real file I/O
     * before it spawns, so a test cannot just spin on microtasks: it awaits this.
     */
    firstSpawn: Promise<FakeChild>;
}

/**
 * Build a `spawn` replacement that hands out `makeChild()`'s child for each call
 * and records the call. `onSpawn` runs right after the child is created (the
 * seam attaches its listeners as soon as `spawn` returns, so events must be
 * emitted on a later microtask — see {@link afterSpawn}).
 */
export function fakeSpawn(
    makeChild: () => FakeChild = () => new FakeChild(),
    onSpawn?: (child: FakeChild, call: SpawnCall) => void,
): FakeSpawn {
    const calls: SpawnCall[] = [];
    let announceFirst: (child: FakeChild) => void = () => {};
    const firstSpawn = new Promise<FakeChild>(resolve => {
        announceFirst = resolve;
    });
    const spawnFn = ((
        command: string,
        args: readonly string[],
        options: Record<string, unknown>,
    ) => {
        const call = { command, args, options };
        calls.push(call);
        const child = makeChild();
        onSpawn?.(child, call);
        announceFirst(child);
        return child;
    }) as unknown as typeof spawn;
    return { spawnFn, calls, firstSpawn };
}

/** Run `action` once the spawner's caller has attached its listeners (next microtask). */
export function afterSpawn(action: () => void): void {
    void Promise.resolve().then(action);
}
