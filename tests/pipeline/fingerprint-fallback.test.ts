/*
 * Exact-text tests for the unparsed-slice fallback of `functionFingerprint`
 * (`fallbackText` → `stripCommentsTolerant` and its scanners).
 *
 * The fallback key is `sha256(fallbackText(text))`, so each row states the exact
 * text that must be hashed: comments gone, strings / regexes / templates left
 * alone, spaces and tabs collapsed, lines trimmed, newlines kept. Every text
 * starts with a stray `)` line so no parse wrapper can accept it and the
 * fallback is guaranteed (each test also checks the fallback was logged).
 */

/* oxlint-disable no-template-curly-in-string -- the table rows are SOURCE-TEXT fixtures, some of them template literals */

import { createHash } from 'node:crypto';

import { describe, expect, test } from 'bun:test';

import { functionFingerprint } from '../../src/pipeline/fingerprint';

function sha256(text: string): string {
    return createHash('sha256').update(text).digest('hex');
}

/** Fingerprint `text` and return the digest plus every fallback log line. */
function fingerprint(text: string): { digest: string; lines: string[] } {
    const lines: string[] = [];
    const digest = functionFingerprint(text, line => lines.push(line));
    return { digest, lines };
}

/** Assert `text` takes the fallback and is keyed by exactly `expected`. */
function expectKeyedBy(text: string, expected: string): void {
    const { digest, lines } = fingerprint(text);
    expect(lines).toHaveLength(1);
    expect(digest).toBe(sha256(expected));
}

/** The prefix that makes any body unparseable under every wrapper. */
const POISON = ')\n';

function expectBodyKeyedBy(body: string, expected: string): void {
    expectKeyedBy(POISON + body, POISON + expected);
}

describe('fallback text: comments', () => {
    test.each([
        ['a line comment at the end of the text', 'a // c', 'a'],
        ['a line comment keeps its line break', 'a // c\nb', 'a\nb'],
        ['a block comment between tokens becomes one space', 'a/* c */b', 'a b'],
        ['a block comment holding a newline becomes a newline', 'a/*\n*/b', 'a\nb'],
        ['a newline later in a block comment counts', 'x/* a\nb */y', 'x\ny'],
        ['only the comment body is searched for a newline', 'x/* b */y', 'x y'],
        ['a newline after a closed block comment is not in it', 'x/* b */y\nz', 'x y\nz'],
        ['an unterminated block comment runs to the end', 'a /* b', 'a'],
        ['an unterminated block comment holding a newline', 'a /* b\nc', 'a'],
        ['"/*/" does not close its own comment', 'a/*/ x */y', 'a y'],
        ['a lone slash is not a comment', 'a / b', 'a / b'],
        ['"/=" is not a comment', 'a /= b // c', 'a /= b'],
    ])('%s', (_name, body, expected) => {
        expectBodyKeyedBy(body, expected);
    });
});

describe('fallback text: strings', () => {
    test.each([
        ['a string hides //', 'x = "a//b" // c', 'x = "a//b"'],
        ['the other quote inside a string is ordinary text', `x = 'a"//b' // c`, `x = 'a"//b'`],
        ['an escaped quote does not end the string', 'x = "a\\"//b" // c', 'x = "a\\"//b"'],
        ['an escaped backslash does not escape the quote', 'x = "a\\\\" // c', 'x = "a\\\\"'],
        ['a comment may follow the closing quote directly', 'x = "a"//c', 'x = "a"'],
        ['an unterminated string ends at the line end', "x = 'abc // c\nz", "x = 'abc // c\nz"],
        ['code after an unterminated string is code again', "x = 'abc\ny // c", "x = 'abc\ny"],
    ])('%s', (_name, body, expected) => {
        expectBodyKeyedBy(body, expected);
    });
});

describe('fallback text: regex literals versus division', () => {
    test.each([
        ['a regex hides a quote', "x = /a'b/ // c", "x = /a'b/"],
        ['a regex with flags', 'x = /a/gi // c', 'x = /a/gi'],
        ['a slash inside a class does not end the regex', "x = /[/']/ // c", "x = /[/']/"],
        ['a class ends at its closing bracket', "x = /[/]'/ // c", "x = /[/]'/"],
        ['an escaped slash does not end the regex', "x = /\\/'/ // c", "x = /\\/'/"],
        ['an unterminated regex ends at the line end', 'x = /ab\n// c\ny', 'x = /ab\ny'],
        ['a slash after an identifier divides', "y = a / 'x//y' // c", "y = a / 'x//y'"],
        ['a slash after a closing paren divides', "y = (a) / 'x//y' // c", "y = (a) / 'x//y'"],
    ])('%s', (_name, body, expected) => {
        expectBodyKeyedBy(body, expected);
    });

    test.each([...'(,=:[!&|?{};+-*%<>~^'])('a slash after %p starts a regex', char => {
        expectBodyKeyedBy(`a ${char} /'/ // k`, `a ${char} /'/`);
    });

    test.each([')', ']', 'a', '1', '.'])('a slash after %p is a division', char => {
        const body = `a ${char} /'/ // k`;
        expectBodyKeyedBy(body, body);
    });

    test.each([
        'return',
        'typeof',
        'case',
        'do',
        'else',
        'in',
        'of',
        'instanceof',
        'new',
        'delete',
        'void',
        'throw',
        'yield',
        'await',
    ])('a slash after the keyword %s starts a regex', keyword => {
        expectBodyKeyedBy(`${keyword} /'/ // k`, `${keyword} /'/`);
    });

    test.each(['returns', 'xreturn', 'foo', 'inn'])(
        'a slash after the identifier %s is a division',
        word => {
            const body = `${word} /'/ // k`;
            expectBodyKeyedBy(body, body);
        },
    );

    test('a slash at the very start of the text starts a regex', () => {
        // The `)` after the regex keeps the text unparseable.
        expectKeyedBy("/'/ ) // c", "/'/ )");
    });
});

describe('fallback text: template literals', () => {
    test.each([
        ['a template hides //', 'x = `a//b` // c', 'x = `a//b`'],
        [
            'a substitution is code: comments go, strings stay',
            "x = `a${y /* c */ + '//'}b//c` // d",
            "x = `a${y + '//'}b//c`",
        ],
        [
            'braces inside a substitution do not end it',
            'x = `a${ {k: 1}.k }b//c` // d',
            'x = `a${ {k: 1}.k }b//c`',
        ],
        [
            'code after the braces inside a substitution is still code',
            'x = `a${ {k: 1}.k /* c */ + 1}b` // d',
            'x = `a${ {k: 1}.k + 1}b`',
        ],
        ['a closing brace outside a substitution is plain code', 'x = {a: 1} // c', 'x = {a: 1}'],
        ['a template inside an object literal', 'x = {a: `${b}//c`} // d', 'x = {a: `${b}//c`}'],
        ['two substitutions', 'x = `${a}//${b}//` // c', 'x = `${a}//${b}//`'],
        ['an escaped backtick does not end the template', 'x = `a\\`//b` // c', 'x = `a\\`//b`'],
        ['an escaped dollar does not open a substitution', 'x = `\\${//c}` // d', 'x = `\\${//c}`'],
        ['a lone dollar does not open a substitution', 'x = `a$b//c` // d', 'x = `a$b//c`'],
        ['a lone brace does not open a substitution', 'x = `a{b//c` // d', 'x = `a{b//c`'],
        ['an unterminated template runs to the end', 'x = `abc // c', 'x = `abc // c'],
        ['an unterminated template over lines', 'x = `abc\n// c', 'x = `abc\n// c'],
        ['an unterminated substitution is code to the end', 'x = `a${b // c', 'x = `a${b'],
        [
            'a template nested in a substitution',
            'x = `a${`b${c}//`}//d` // e',
            'x = `a${`b${c}//`}//d`',
        ],
        [
            'code after a closed template is code again',
            "x = `a${b}` + '//' // c",
            "x = `a${b}` + '//'",
        ],
    ])('%s', (_name, body, expected) => {
        expectBodyKeyedBy(body, expected);
    });
});

describe('fallback text: whitespace normalization', () => {
    test.each([
        ['runs of spaces and tabs collapse', 'a \t\t  b', 'a b'],
        ['blanks around a newline go', 'a  \n   b', 'a\nb'],
        ['a blank before a newline goes', 'a \nb', 'a\nb'],
        ['a blank after a newline goes', 'a\n b', 'a\nb'],
        ['blank lines are dropped', 'a\n\n\n b', 'a\nb'],
        ['every line terminator becomes one line feed', 'a\r\nb\rc d e', 'a\nb\nc\nd\ne'],
    ])('%s', (_name, body, expected) => {
        expectBodyKeyedBy(body, expected);
    });

    test('leading and trailing whitespace is trimmed', () => {
        expectKeyedBy('  \n a ) \n ', 'a )');
    });
});

describe('fallback log line', () => {
    const PREFIX =
        'stryker-llm: fingerprint fallback — function text did not parse under any ' +
        'wrapper; keyed by comment-stripped text instead: ';

    test('echoes the whitespace-collapsed, trimmed text in backticks', () => {
        const { lines } = fingerprint(' )\n\t a   b \n');
        expect(lines).toEqual([`${PREFIX}\`) a b\``]);
    });

    test('echoes up to 60 characters whole', () => {
        const text = `)${'a'.repeat(59)}`;
        expect(text).toHaveLength(60);
        expect(fingerprint(text).lines).toEqual([`${PREFIX}\`${text}\``]);
    });

    test('cuts past 60 characters and marks it with an ellipsis', () => {
        const text = `)${'a'.repeat(60)}`;
        expect(fingerprint(text).lines).toEqual([`${PREFIX}\`${text.slice(0, 60)}…\``]);
    });
});
