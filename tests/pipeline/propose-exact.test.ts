/*
 * Offline exact-text tests for the propose stage: the precise prompt layout the
 * model is sent, the cache-identity `meta` shape, the clipped drop-reason
 * snippets and the candidate cap. A canned provider records each request; no
 * network.
 */

import { describe, expect, it } from 'bun:test';

import type { LLMProvider, ProviderRequest, ProviderResult } from '../../src/llm/types';
import { propose, proposeCacheIdentity, type ProposeTarget } from '../../src/pipeline';

function recordingProvider(payload: unknown): { provider: LLMProvider; seen: ProviderRequest[] } {
    const seen: ProviderRequest[] = [];
    const provider: LLMProvider = {
        name: 'mock',
        generate<T>(request: ProviderRequest): Promise<ProviderResult<T>> {
            seen.push(request);
            return Promise.resolve({ value: payload as T, costUsd: 0, model: 'm' });
        },
    };
    return { provider, seen };
}

const SOURCE = 'function f() {\n    return 11 + 22 + 33 + 44;\n}';

const TARGET: ProposeTarget = {
    fileName: 'src/f.ts',
    range: { start: { line: 0, column: 0 }, end: { line: 2, column: 1 } },
    spanText: SOURCE,
    fileContent: SOURCE,
    spanStartOffset: 0,
    spanEndOffset: SOURCE.length,
};

const HEADER =
    'Propose up to 8 distinct, behavior-changing mutations, each on a small sub-expression WITHIN the FUNCTION below.\n' +
    '\n' +
    'FUNCTION (mutate sub-expressions inside this; "original" must be a verbatim substring of it):\n' +
    '```\n';

function candidate(original: string): Record<string, string> {
    return { original, replacement: '0', mutatorTag: 't', rationale: 'r' };
}

describe('propose prompt layout', () => {
    it('sends exactly the function block when there is no context', async () => {
        const { provider, seen } = recordingProvider({ candidates: [] });
        await propose(provider, TARGET);
        expect(seen[0]?.prompt).toBe(`${HEADER}${SOURCE}\n\`\`\``);
    });

    it('appends the exact CONTEXT block, comment-stripped, when context differs', async () => {
        const { provider, seen } = recordingProvider({ candidates: [] });
        await propose(provider, { ...TARGET, context: 'const K = 1; // note' });
        expect(seen[0]?.prompt).toBe(
            `${HEADER}${SOURCE}\n\`\`\`\n` +
                '\n' +
                'CONTEXT (for understanding only; do NOT mutate outside the FUNCTION):\n' +
                '```\n' +
                'const K = 1; \n' +
                '```',
        );
    });

    it('omits CONTEXT for an empty context and for one identical to the function', async () => {
        const { provider, seen } = recordingProvider({ candidates: [] });
        await propose(provider, { ...TARGET, context: '' });
        await propose(provider, { ...TARGET, context: SOURCE });
        for (const request of seen) {
            expect(request.prompt).toBe(`${HEADER}${SOURCE}\n\`\`\``);
        }
    });

    it('states the requested candidate cap in the prompt', async () => {
        const { provider, seen } = recordingProvider({ candidates: [] });
        await propose(provider, TARGET, { maxCandidates: 3 });
        expect(seen[0]?.prompt.startsWith('Propose up to 3 distinct, behavior-changing')).toBe(
            true,
        );
    });
});

describe('proposeCacheIdentity meta', () => {
    it('records the file name always and the function name only when known', () => {
        const anonymous = proposeCacheIdentity(TARGET, 'haiku', 8);
        expect(anonymous.meta).toStrictEqual({
            fingerprint: anonymous.meta.fingerprint,
            fileName: 'src/f.ts',
        });
        const named = proposeCacheIdentity({ ...TARGET, functionName: 'f' }, 'haiku', 8);
        expect(named.meta).toStrictEqual({
            fingerprint: anonymous.meta.fingerprint,
            fileName: 'src/f.ts',
            functionName: 'f',
        });
    });
});

describe('propose candidate cap', () => {
    it('keeps only the first maxCandidates candidates and never reports the rest', async () => {
        const { provider } = recordingProvider({
            candidates: [candidate('11'), candidate('22'), candidate('33'), candidate('missing')],
        });
        const result = await propose(provider, TARGET, { maxCandidates: 2 });
        expect(result.replacements.map(r => r.original)).toStrictEqual(['11', '22']);
        expect(result.dropped).toStrictEqual([]);
        expect(result.dropCounts).toStrictEqual({});
    });

    it('keeps every candidate when the cap is not exceeded', async () => {
        const { provider } = recordingProvider({
            candidates: [candidate('11'), candidate('22'), candidate('33'), candidate('44')],
        });
        const result = await propose(provider, TARGET, { maxCandidates: 4 });
        expect(result.replacements.map(r => r.original)).toStrictEqual(['11', '22', '33', '44']);
    });
});

describe('propose drop-reason snippets', () => {
    async function notFoundReason(original: string): Promise<string> {
        const { provider } = recordingProvider({ candidates: [candidate(original)] });
        const { dropped } = await propose(provider, TARGET);
        expect(dropped).toHaveLength(1);
        return dropped[0]?.reason ?? '';
    }

    const reasonFor = (snippet: string): string =>
        `original \`${snippet}\` not found (verbatim or by AST shape) in the enclosing function`;

    it('collapses every whitespace run, newlines included, to one space and trims the ends', async () => {
        expect(await notFoundReason('  qq  \n\t rr   ss  ')).toBe(reasonFor('qq rr ss'));
    });

    it('collapses a double space (not just single whitespace characters)', async () => {
        expect(await notFoundReason('qq  rr')).toBe(reasonFor('qq rr'));
    });

    it.each([
        [59, 59, ''],
        [60, 60, ''],
        [61, 60, '…'],
        [80, 60, '…'],
    ])('a %i-char original is echoed as %i chars plus %j', async (length, kept, suffix) => {
        const original = 'z'.repeat(length);
        expect(await notFoundReason(original)).toBe(reasonFor(`${'z'.repeat(kept)}${suffix}`));
    });

    it('measures the cap after collapsing whitespace', async () => {
        const original = `${'z'.repeat(30)}\n\n\n\n\n\n${'y'.repeat(29)}`;
        // 30 + 1 + 29 = 60 once collapsed: exactly at the cap, so not clipped.
        expect(await notFoundReason(original)).toBe(
            reasonFor(`${'z'.repeat(30)} ${'y'.repeat(29)}`),
        );
    });
});
