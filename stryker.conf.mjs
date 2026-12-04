import path from 'node:path';
import { fileURLToPath } from 'node:url';

const isCI = Boolean(process.env.GITHUB_SHA);

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
const config = {
    // Tests run under Bun via the @hughescr/stryker-bun-runner plugin (Stryker
    // has no built-in Bun test runner). See openQuestions in the scaffold notes.
    testRunner: 'bun',
    bun: { timeout: 60_000 },
    checkers: ['typescript'],
    incremental: !isCI,
    plugins: [
        '@hughescr/stryker-bun-runner',
        path.resolve(__dirname, 'dist/index.js'),
        '@stryker-mutator/typescript-checker',
    ],
    mutate: [
        'src/**/*.ts',
        // These two files cannot be loaded under Bun: they import
        // @stryker-mutator/core, whose instrumenter throws `generator is not a
        // function` (the same reason bunfig.toml exempts them from coverage), so no
        // test can reach them and every mutant in them would be NoCoverage. They are
        // thin wiring only: their logic lives in the tested files executeRun
        // (src/driver/execute.ts), runCli (src/driver/cli-main.ts), runDynamicPrePass
        // (src/driver/dynamic-prepass.ts), describePlan (src/driver/messages.ts),
        // buildRunPlan (src/driver/plan.ts) and renderReport (src/report/render.ts).
        // They stay in the sandbox copy (see ignorePatterns); they are just not mutated.
        '!src/driver/run.ts',
        '!src/cli.ts',
    ],
    ignorePatterns: [
        '**',
        '!src/**/*.ts',
        '!tests/**/*.ts',
        // The config-reader tests read .json/.mjs config fixtures at runtime; without
        // these in the sandbox the dry run fails before any mutant executes.
        '!tests/**/fixtures/**',
        // tests/scripts/** and tests/injection/** import scripts/migrate-*.ts (which only
        // import src/ and node:*); without them the dry run fails on "Cannot find module".
        '!scripts/**/*.ts',
        '!bunfig.toml',
        '!tsconfig.json',
        '!*.mjs',
    ],
    thresholds: { high: 100, low: 100, break: 100 },
    coverageAnalysis: 'perTest',
    concurrency: isCI ? 4 : 12,
    disableBail: true,
    reporters: isCI ? ['clear-text', 'progress', 'dashboard'] : ['progress', 'json', 'html'],
    tempDirName: '.stryker-tmp',
};

export default config;
