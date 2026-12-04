/*
 * The one place that turns Stryker's `MutantResult[]` + the pre-pass cost + the
 * (optional) precomputed LLM map into OUR rendered report. Shared by the
 * `stryker-llm` CLI driver (`driver/execute.ts`) and the real Stryker Reporter
 * plugin (`reporter-plugin.ts`) so the two entry paths cannot drift.
 *
 * PURE — no Stryker import, no network, no I/O.
 */

import type { MutantResult } from '@stryker-mutator/api/core';

import type { CostSnapshot } from '../llm/index';
import type { LlmMutatorMap } from '../pipeline/llm-map';
import { correlateEnrichment } from './correlate';
import { formatReport, type ReportOutput } from './reporter';

/**
 * Render the survivor view + summary + filtered artifact. When a dynamic-LLM
 * `map` exists, correlate each LLM result back to its map entry so the survivor
 * view shows the original text, the precise `llm/<tag>` and the rationale; with no
 * map (a heuristics-only run) there is no enrichment.
 *
 * @param results Stryker's full mutant results.
 * @param cost The pre-pass cost snapshot (zero on a heuristics-only run).
 * @param map The pre-pass `(file, loc) → entries` map, or `undefined`.
 */
export function renderReport(
    results: readonly MutantResult[],
    cost: CostSnapshot,
    map: LlmMutatorMap | undefined,
): ReportOutput {
    const enrichment = map === undefined ? undefined : correlateEnrichment(results, map);
    return formatReport(results, cost, { enrichment });
}
