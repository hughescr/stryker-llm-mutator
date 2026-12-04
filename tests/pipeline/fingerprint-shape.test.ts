/*
 * Exact-serialization tests for the canonical shape (`nodeShape`) and the
 * comment-stripping edges of `stripComments` that the broader fingerprint tests
 * only cover indirectly.
 */

/* oxlint-disable no-template-curly-in-string -- the fixtures are SOURCE-TEXT, some of them template literals */

import { createHash } from 'node:crypto';

import { describe, expect, test } from 'bun:test';

import {
    expressionShape,
    functionFingerprint,
    nodeShape,
    parseExpressionTolerant,
    stripComments,
} from '../../src/pipeline/fingerprint';

describe('nodeShape: canonical serialization of plain data', () => {
    test.each([
        'loc',
        'start',
        'end',
        'range',
        'comments',
        'leadingComments',
        'trailingComments',
        'innerComments',
        'tokens',
        'errors',
        'extra',
        'raw',
    ])('drops the %s key at every depth', key => {
        expect(nodeShape({ type: 'N', [key]: 1, kept: 1 })).toBe('{kept:1,type:"N"}');
        expect(nodeShape({ type: 'N', child: { type: 'M', [key]: 1 } })).toBe(
            '{child:{type:"M"},type:"N"}',
        );
        expect(nodeShape({ type: 'N', list: [{ type: 'M', [key]: 1 }] })).toBe(
            '{list:[{type:"M"}],type:"N"}',
        );
    });

    test('sorts keys, joins members with commas, keeps array order', () => {
        expect(nodeShape({ type: 'N', b: [3, 1, 2], a: { y: 2, x: 1 } })).toBe(
            '{a:{x:1,y:2},b:[3,1,2],type:"N"}',
        );
        expect(nodeShape([])).toBe('[]');
        expect(nodeShape({})).toBe('{}');
    });

    test('encodes primitives as JSON, undefined as null', () => {
        expect(nodeShape({ type: 'N', s: 'a"b', n: 1.5, t: true, f: false, z: null })).toBe(
            '{f:false,n:1.5,s:"a\\"b",t:true,type:"N",z:null}',
        );
        expect(nodeShape({ type: 'N', u: undefined })).toBe('{type:"N",u:null}');
        expect(nodeShape(undefined)).toBe('null');
    });

    test('encodes a bigint value as decimal digits with an n suffix', () => {
        expect(nodeShape({ type: 'N', v: 255n })).toBe('{type:"N",v:255n}');
    });

    test.each([
        ['a Babel 7 hex spelling', '0x1_0', '16'],
        ['a binary spelling', '0b10000', '16'],
        ['an octal spelling', '0o20', '16'],
        ['a separated decimal spelling', '1_000', '1000'],
        ['a Babel 8 bigint', 16n, '16'],
    ])('a BigIntLiteral value is canonical decimal: %s', (_name, value, digits) => {
        expect(nodeShape({ type: 'BigIntLiteral', value })).toBe(
            `{type:"BigIntLiteral",value:${digits}}`,
        );
    });
});

describe('nodeShape: template raw text', () => {
    test('drops the raw text of an untagged template element', () => {
        expect(
            nodeShape({
                type: 'TemplateElement',
                tail: true,
                value: { raw: '\\u0041', cooked: 'A' },
            }),
        ).toBe('{tail:true,type:"TemplateElement",value:{cooked:"A"}}');
    });

    test('keeps the raw text under a tagged template, and only there', () => {
        const shape = nodeShape(parseExpressionTolerant('tag`a\\u0041${`b\\u0042`}`'));
        expect(shape).toContain('raw:"a\\\\u0041"');
        // The untagged template inside the substitution is cooked-only.
        expect(shape).not.toContain('u0042');
        expect(shape).toContain('cooked:"bB"');
    });

    test('an untagged template in TAG position keeps no raw text', () => {
        expect(expressionShape('(`a\\u0041`)`x`')).toBe(expressionShape('(`aA`)`x`'));
        expect(expressionShape('(`a\\u0041`)`x`')).not.toBe(expressionShape('(`aB`)`x`'));
    });
});

describe('functionFingerprint: which wrapper a slice is parsed under', () => {
    // The digest is the SHA-256 of the canonical shape of the wrapped text, so a
    // wrong wrapper (an object method read as a class method, say) changes it.
    function digestOf(wrapped: string): string {
        return createHash('sha256')
            .update(expressionShape(wrapped) ?? 'unparsed')
            .digest('hex');
    }

    test.each([
        ['an arrow function is a bare parenthesized expression', 'x => x + 1', '(x => x + 1\n)'],
        [
            'a function declaration is read as a function expression',
            'function f() { return 1; }',
            '(function f() { return 1; }\n)',
        ],
        [
            'an object method is read inside an object literal',
            'add(a, b) { return a + b; }',
            '({add(a, b) { return a + b; }\n})',
        ],
        [
            'a class method with modifiers is read inside a class body',
            'private static add(a: number): number { return a; }',
            '(class extends Object {private static add(a: number): number { return a; }\n})',
        ],
        [
            'a constructor calling super() is read inside a subclass body',
            'constructor() { super(); }',
            '(class extends Object {constructor() { super(); }\n})',
        ],
    ])('%s', (_name, slice, wrapped) => {
        expect(functionFingerprint(slice)).toBe(digestOf(wrapped));
    });

    test('a multi-statement slice is read as a whole program', () => {
        const slice = 'const a = 1;\nexport function f() { return a; }';
        expect(functionFingerprint(slice)).not.toBe(
            createHash('sha256').update('unparsed').digest('hex'),
        );
        expect(functionFingerprint(slice)).toBe(functionFingerprint(`${slice} // c`));
        expect(functionFingerprint(slice)).not.toBe(functionFingerprint(slice.replace('a;', 'b;')));
    });
});

describe('functionFingerprint: comment-only bodies', () => {
    test.each([
        ['an empty block', 'function f() { /* c */ }', 'function f() {}'],
        [
            'an empty object literal',
            'function f() { return { /* c */ }; }',
            'function f() { return {}; }',
        ],
        [
            'an empty array literal',
            'function f() { return [ /* c */ ]; }',
            'function f() { return []; }',
        ],
        ['an empty parameter list', 'function f(/* c */) {}', 'function f() {}'],
    ])('ignores a comment inside %s', (_name, commented, plain) => {
        expect(functionFingerprint(commented)).toBe(functionFingerprint(plain));
    });
});

describe('stripComments edges', () => {
    test('a trailing own-line comment with no line feed after it goes, keeping the line feed before it', () => {
        expect(stripComments('function f() {}\n// tail')).toBe('function f() {}\n');
        expect(stripComments('function f() {}\n  /* tail */  ')).toBe('function f() {}\n');
    });

    test('a leading comment sharing its line with code is not a whole-line comment', () => {
        expect(stripComments('/* head */ b')).toBe(' b');
        expect(stripComments('\n/* head */ b')).toBe('\n b');
    });

    test('a comment after code on its line leaves that line intact', () => {
        expect(stripComments('a + b // c\n')).toBe('a + b \n');
        expect(stripComments('a + b /* c */\n')).toBe('a + b \n');
    });

    test('a comment between code on neighbouring lines is removed with its line', () => {
        expect(stripComments('a +\n// c\nb')).toBe('a +\nb');
    });
});
