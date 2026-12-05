/*
 * Offline unit tests for the pure run-plan assembly `buildRunPlan`
 * (functional-architecture §6). Covers the gate→selection→injected-mutators wiring,
 * the flag→Stryker-options mapping, and the `replace → augment` downgrade when
 * there is nothing of ours to inject (never clear built-ins to empty). No Stryker
 * import, no I/O.
 */

import { describe, expect, it } from 'bun:test';

import { llmMutatorConfigSchema, type LlmMutatorConfig } from '../../src/config';
import type { RunOptions } from '../../src/driver/cli-args';
import { buildRunPlan, resolvePrePassMutate, resolvePrePassSelection } from '../../src/driver/plan';
import type { MutateSelection } from '../../src/driver/read-sources';
import { heuristicMutators } from '../../src/mutators/index';
import { LLM_CATEGORIES } from '../../src/pipeline/classify';

/** A baseline RunOptions with augment/dry-run defaults; override per test. */
function options(partial: Partial<RunOptions> = {}): RunOptions {
    return {
        projectDir: '/proj',
        mode: 'augment',
        live: false,
        mutate: [],
        ...partial,
    };
}

function config(partial: Record<string, unknown> = {}): LlmMutatorConfig {
    return llmMutatorConfigSchema.parse(partial);
}

describe('buildRunPlan — mutator wiring', () => {
    it('injects all heuristics by default and carries the gate/selection', () => {
        const plan = buildRunPlan(options(), config(), undefined);
        expect(plan.gate.runHeuristics).toBe(true);
        // The default selection is the whole heuristic barrel (full P1–P4 catalog),
        // in barrel order — assert against the barrel so this self-updates.
        expect(plan.injectedMutators.map(m => m.name)).toEqual(heuristicMutators.map(m => m.name));
        expect(plan.injectedMutators).toHaveLength(7);
        expect(plan.selection.unimplemented).toEqual([]);
        expect(plan.mode).toBe('augment');
        expect(plan.live).toBe(false);
        expect(plan.projectDir).toBe('/proj');
    });

    it('injects only the allow-listed operators', () => {
        const plan = buildRunPlan(
            options(),
            config({ heuristics: { operators: ['CallArgumentTweak'] } }),
            undefined,
        );
        expect(plan.injectedMutators.map(m => m.name)).toEqual(['CallArgumentTweak']);
    });

    it('injects nothing when heuristics are disabled', () => {
        const plan = buildRunPlan(options(), config({ heuristics: { enabled: false } }), undefined);
        expect(plan.injectedMutators).toEqual([]);
        expect(plan.gate.bothOff).toBe(true);
        expect(plan.gate.warning).toBeDefined();
    });
});

describe('buildRunPlan — injection mode downgrade', () => {
    it('keeps replace mode when there ARE mutators to inject', () => {
        const plan = buildRunPlan(options({ mode: 'replace' }), config(), undefined);
        expect(plan.mode).toBe('replace');
        expect(plan.injectedMutators.length).toBeGreaterThan(0);
    });

    it('downgrades replace → augment when there is nothing of ours to inject', () => {
        // heuristics disabled → empty selection → replace would clear built-ins to
        // empty (Stryker mutates nothing), so it must fall back to augment.
        const plan = buildRunPlan(
            options({ mode: 'replace' }),
            config({ heuristics: { enabled: false } }),
            undefined,
        );
        expect(plan.injectedMutators).toEqual([]);
        expect(plan.mode).toBe('augment');
    });

    it('KEEPS replace mode when heuristics are off but dynamicLLM is on (the deferred LLMMutator counts)', () => {
        // Regression for the 265-vs-29 bug: `--ours-only` + dynamicLLM-on +
        // heuristics-off. At plan time injectedMutators is [] (the LLMMutator is
        // appended later by run.ts), but the plan KNOWS gate.runDynamicLLM, so it
        // must NOT downgrade — otherwise the 16 built-ins are kept and the run is
        // not ours-only. The plan's injectedMutators is still empty here (run.ts
        // pushes the LLMMutator), but the MODE must stay replace.
        const plan = buildRunPlan(
            options({ mode: 'replace' }),
            config({ heuristics: { enabled: false }, dynamicLLM: { enabled: true } }),
            undefined,
        );
        expect(plan.gate.runDynamicLLM).toBe(true);
        expect(plan.injectedMutators).toEqual([]);
        expect(plan.mode).toBe('replace');
    });

    it('downgrades replace → augment when BOTH switches are off (no empty-registry clear)', () => {
        // Both off → runDynamicLLM false AND empty selection → genuinely nothing of
        // ours → downgrade so stock Stryker runs its built-ins (the gate warns).
        const plan = buildRunPlan(
            options({ mode: 'replace' }),
            config({ heuristics: { enabled: false }, dynamicLLM: { enabled: false } }),
            undefined,
        );
        expect(plan.gate.bothOff).toBe(true);
        expect(plan.injectedMutators).toEqual([]);
        expect(plan.mode).toBe('augment');
    });

    it('keeps replace when heuristics are on AND dynamicLLM is on', () => {
        const plan = buildRunPlan(
            options({ mode: 'replace' }),
            config({ dynamicLLM: { enabled: true } }),
            undefined,
        );
        expect(plan.injectedMutators.length).toBeGreaterThan(0);
        expect(plan.gate.runDynamicLLM).toBe(true);
        expect(plan.mode).toBe('replace');
    });
});

describe('buildRunPlan — Stryker options mapping', () => {
    it('omits all optional keys when flags are unset (use the target config values)', () => {
        const plan = buildRunPlan(options(), config(), undefined);
        expect(plan.strykerOptions).toStrictEqual({});
    });

    const singleFlag: [string, Partial<RunOptions>, Record<string, unknown>][] = [
        ['mutate', { mutate: ['a.ts'] }, { mutate: ['a.ts'] }],
        ['concurrency', { concurrency: 3 }, { concurrency: 3 }],
        ['reporters', { reporters: ['html'] }, { reporters: ['html'] }],
        ['incremental=false', { incremental: false }, { incremental: false }],
        ['incremental=true', { incremental: true }, { incremental: true }],
        ['tempDirName', { tempDirName: '.t' }, { tempDirName: '.t' }],
    ];
    it.each(singleFlag)(
        'sets ONLY the %s key when only that flag is given',
        (_name, partial, expected) => {
            const plan = buildRunPlan(options(partial), config(), undefined);
            expect(plan.strykerOptions).toStrictEqual(expected);
        },
    );

    it('sets ONLY configFile when only a config file was resolved', () => {
        const plan = buildRunPlan(options(), config(), '/proj/c.mjs');
        expect(plan.strykerOptions).toStrictEqual({ configFile: '/proj/c.mjs' });
    });

    it('does not treat an empty reporters list as unset (it is forwarded)', () => {
        const plan = buildRunPlan(options({ reporters: [] }), config(), undefined);
        expect(plan.strykerOptions).toStrictEqual({ reporters: [] });
    });

    it('forwards the resolved config file path', () => {
        const plan = buildRunPlan(options(), config(), '/proj/stryker.config.mjs');
        expect(plan.strykerOptions.configFile).toBe('/proj/stryker.config.mjs');
    });

    it('maps every provided flag into partial Stryker options', () => {
        const plan = buildRunPlan(
            options({
                mutate: ['src/a.ts', 'src/b.ts'],
                concurrency: 4,
                reporters: ['clear-text'],
                incremental: false,
                tempDirName: '.tmp',
            }),
            config(),
            '/proj/stryker.config.mjs',
        );
        expect(plan.strykerOptions).toEqual({
            configFile: '/proj/stryker.config.mjs',
            mutate: ['src/a.ts', 'src/b.ts'],
            concurrency: 4,
            reporters: ['clear-text'],
            incremental: false,
            tempDirName: '.tmp',
        });
    });

    it('omits mutate when the --mutate list is empty', () => {
        const plan = buildRunPlan(options({ mutate: [] }), config(), undefined);
        expect(plan.strykerOptions.mutate).toBeUndefined();
    });
});

describe('resolvePrePassMutate — the files the pre-pass reads are the files Stryker mutates', () => {
    it('the --mutate flag wins over the config mutate', () => {
        expect(resolvePrePassMutate(['src/a.ts'], ['lib/**/*.ts'])).toStrictEqual(['src/a.ts']);
    });

    it('a one-element flag still wins (length boundary)', () => {
        expect(resolvePrePassMutate(['x'], undefined)).toStrictEqual(['x']);
    });

    it('with no flag, the config mutate is used', () => {
        expect(resolvePrePassMutate([], ['lib/**/*.ts', '!lib/x.ts'])).toStrictEqual([
            'lib/**/*.ts',
            '!lib/x.ts',
        ]);
    });

    it('a one-element config mutate is used (length boundary)', () => {
        expect(resolvePrePassMutate([], ['lib/a.ts'])).toStrictEqual(['lib/a.ts']);
    });

    it('with no flag and no config mutate, it is undefined (the reader default)', () => {
        expect(resolvePrePassMutate([], undefined)).toBeUndefined();
    });

    it('an explicit empty config mutate stays empty: Stryker then mutates no files', () => {
        expect(resolvePrePassMutate([], [])).toStrictEqual([]);
    });

    it('the --mutate flag still wins over an explicit empty config mutate', () => {
        expect(resolvePrePassMutate(['src/a.ts'], [])).toStrictEqual(['src/a.ts']);
    });
});

describe('resolvePrePassSelection — flags over the config, absent stays absent', () => {
    const ALL: MutateSelection = {
        mutate: ['lib/**/*.ts'],
        ignorePatterns: ['**', '!lib/**'],
        tempDirName: 'cfg-tmp',
        incrementalFile: 'cfg/inc.json',
        htmlReporterFileName: 'cfg/r.html',
        jsonReporterFileName: 'cfg/r.json',
    };

    it('with no flags it is exactly the config settings', () => {
        expect(resolvePrePassSelection({ mutate: [] }, ALL)).toStrictEqual(ALL);
    });

    it('the --mutate flag replaces the config mutate and leaves the other settings', () => {
        expect(resolvePrePassSelection({ mutate: ['src/a.ts'] }, ALL)).toStrictEqual({
            ...ALL,
            mutate: ['src/a.ts'],
        });
    });

    it('the --temp-dir flag replaces the config tempDirName and leaves the other settings', () => {
        expect(resolvePrePassSelection({ mutate: [], tempDirName: 'flag-tmp' }, ALL)).toStrictEqual(
            { ...ALL, tempDirName: 'flag-tmp' },
        );
    });

    it('the --temp-dir flag counts even when the config sets no tempDirName', () => {
        expect(resolvePrePassSelection({ mutate: [], tempDirName: 'flag-tmp' }, {})).toStrictEqual({
            tempDirName: 'flag-tmp',
        });
    });

    it('an empty --temp-dir flag still overrides (it is a value, not absence)', () => {
        expect(resolvePrePassSelection({ mutate: [], tempDirName: '' }, ALL).tempDirName).toBe('');
    });

    it('with neither flags nor config settings the selection is empty, with no keys', () => {
        expect(resolvePrePassSelection({ mutate: [] }, {})).toStrictEqual({});
    });

    it('an explicit empty config mutate is kept (it selects no files)', () => {
        expect(resolvePrePassSelection({ mutate: [] }, { mutate: [] })).toStrictEqual({
            mutate: [],
        });
    });

    it('without config settings it is just the flags', () => {
        expect(resolvePrePassSelection({ mutate: ['a'], tempDirName: 't' })).toStrictEqual({
            mutate: ['a'],
            tempDirName: 't',
        });
        expect(resolvePrePassSelection({ mutate: [] })).toStrictEqual({});
    });

    it('does not modify the config settings it was given', () => {
        const target: MutateSelection = { mutate: ['a'], tempDirName: 't' };
        resolvePrePassSelection({ mutate: ['b'], tempDirName: 'u' }, target);
        expect(target).toStrictEqual({ mutate: ['a'], tempDirName: 't' });
    });
});

describe('buildRunPlan — prePassSelection', () => {
    /** The pre-pass only runs with dynamicLLM on, and only then is the selection planned. */
    const dynamic = (): LlmMutatorConfig => config({ dynamicLLM: { enabled: true } });
    const reading = (selection: MutateSelection) => () => selection;

    it('is the --mutate flag when given, and strykerOptions.mutate is the flag too', () => {
        const plan = buildRunPlan(
            options({ mutate: ['src/a.ts'] }),
            dynamic(),
            undefined,
            undefined,
            reading({ mutate: ['lib/**/*.ts'] }),
        );
        expect(plan.prePassSelection).toStrictEqual({ mutate: ['src/a.ts'] });
        expect(plan.strykerOptions.mutate).toStrictEqual(['src/a.ts']);
    });

    it("is the config's own settings when there are no flags, while strykerOptions omits the keys", () => {
        const selection: MutateSelection = {
            mutate: ['lib/**/*.ts'],
            ignorePatterns: ['**'],
            tempDirName: 'cfg-tmp',
        };
        const plan = buildRunPlan(options(), dynamic(), undefined, undefined, reading(selection));
        expect(plan.prePassSelection).toStrictEqual(selection);
        expect(plan.strykerOptions).toStrictEqual({});
    });

    it('--temp-dir overrides the config tempDirName in the pre-pass and is forwarded to Stryker', () => {
        const plan = buildRunPlan(
            options({ tempDirName: '.tmp' }),
            dynamic(),
            undefined,
            undefined,
            reading({ tempDirName: 'cfg-tmp', ignorePatterns: ['x'] }),
        );
        expect(plan.prePassSelection).toStrictEqual({ tempDirName: '.tmp', ignorePatterns: ['x'] });
        expect(plan.strykerOptions.tempDirName).toBe('.tmp');
    });

    it('is empty with neither a flag nor config settings', () => {
        const plan = buildRunPlan(options(), dynamic(), undefined, undefined, reading({}));
        expect(plan.prePassSelection).toStrictEqual({});
        expect(plan.strykerOptions).toStrictEqual({});
    });

    it('is just the flags when the reader has no settings to give', () => {
        const plan = buildRunPlan(options({ mutate: ['src/a.ts'] }), dynamic(), undefined);
        expect(plan.prePassSelection).toStrictEqual({ mutate: ['src/a.ts'] });
        expect(buildRunPlan(options(), dynamic(), undefined).prePassSelection).toStrictEqual({});
    });

    it('keeps an explicit empty config mutate (it selects no files), and the flag still beats it', () => {
        expect(
            buildRunPlan(options(), dynamic(), undefined, undefined, reading({ mutate: [] }))
                .prePassSelection,
        ).toStrictEqual({ mutate: [] });
        expect(
            buildRunPlan(
                options({ mutate: ['src/a.ts'] }),
                dynamic(),
                undefined,
                undefined,
                reading({ mutate: [] }),
            ).prePassSelection,
        ).toStrictEqual({ mutate: ['src/a.ts'] });
    });

    it('is not planned, and the config settings are never read, when the pre-pass will not run', () => {
        const reads: string[] = [];
        const plan = buildRunPlan(
            options({ mutate: ['src/a.ts'] }),
            config(),
            undefined,
            undefined,
            () => {
                reads.push('read');
                return { mutate: ['lib/**/*.ts'] };
            },
        );
        expect(reads).toStrictEqual([]);
        expect('prePassSelection' in plan).toBe(false);
    });

    it('reads the config settings exactly once when the pre-pass will run', () => {
        const reads: string[] = [];
        buildRunPlan(options(), dynamic(), undefined, undefined, () => {
            reads.push('read');
            return {};
        });
        expect(reads).toStrictEqual(['read']);
    });
});

describe('buildRunPlan — dynamicLLM gating surfaced in the plan', () => {
    it('marks runDynamicLLM when the switch is on (the driver then gates creds/stub)', () => {
        const plan = buildRunPlan(options(), config({ dynamicLLM: { enabled: true } }), undefined);
        expect(plan.gate.runDynamicLLM).toBe(true);
    });
});

describe('buildRunPlan — excludedMutations expansion on the CLI path (Finding 1)', () => {
    const dynamicOn = (): LlmMutatorConfig =>
        config({ provider: 'mock', dynamicLLM: { enabled: true } });

    it("expands a target list containing 'llm' to every category when dynamicLLM is on", () => {
        const plan = buildRunPlan(options(), dynamicOn(), '/proj/stryker.config.json', ['llm']);
        expect(plan.strykerOptions.excludedMutations).toEqual(['llm', ...LLM_CATEGORIES]);
        // The other options are untouched.
        expect(plan.strykerOptions.configFile).toBe('/proj/stryker.config.json');
    });

    it('never duplicates a category already listed', () => {
        const plan = buildRunPlan(options(), dynamicOn(), undefined, ['llm', 'LlmNumber']);
        const list = plan.strykerOptions.excludedMutations!;
        expect(list.filter(n => n === 'LlmNumber')).toHaveLength(1);
        expect(list).toHaveLength(1 + LLM_CATEGORIES.length);
    });

    it("omits the key when the list has no 'llm' (Stryker uses the file's own value)", () => {
        const plan = buildRunPlan(options(), dynamicOn(), undefined, ['StringLiteral']);
        expect('excludedMutations' in plan.strykerOptions).toBe(false);
    });

    it('omits the key on a heuristics-only run even when the list names llm', () => {
        const plan = buildRunPlan(options(), config(), undefined, ['llm']);
        expect('excludedMutations' in plan.strykerOptions).toBe(false);
    });

    it('omits the key when no list was read (4th argument absent)', () => {
        const plan = buildRunPlan(options(), dynamicOn(), undefined);
        expect('excludedMutations' in plan.strykerOptions).toBe(false);
    });

    it('leaves the injection-mode downgrade logic unaffected', () => {
        const plan = buildRunPlan(
            options({ mode: 'replace' }),
            config({ heuristics: { enabled: false }, dynamicLLM: { enabled: true } }),
            undefined,
            ['llm'],
        );
        expect(plan.mode).toBe('replace');
        expect(plan.strykerOptions.excludedMutations).toBeDefined();
    });
});
