import { expect, test } from 'bun:test';
import fc from 'fast-check';
import { parseChatFileLink } from './file-links';

test('file links preserve disk paths and select source lines', () => {
  expect(parseChatFileLink('/home/example/workspace/demo/build/debug/client-user-acceptance.log'))?.toMatchObject({ name: 'client-user-acceptance.log' });
  expect(parseChatFileLink('file:///tmp/a%20b.ts#L10C3-L20C5')).toEqual({ path: '/tmp/a b.ts', name: 'a b.ts', startLine: 10, endLine: 20 });
  expect(parseChatFileLink('src/code.ts:12:5', '/repo')).toEqual({ path: 'src/code.ts', name: 'code.ts', startLine: 12 });
  expect(parseChatFileLink('./shot.png', '/repo')).toMatchObject({ path: './shot.png' });
});

test('navigation and invalid links retain their existing behavior', () => {
  for (const url of ['/apps', '/p/mind/main', 'https://example.com/image.png', '//example/a.png', 'javascript:12', 'file://another-host/tmp/a', 'src/a.ts', '/%00a.ts']) {
    expect(parseChatFileLink(url)).toBeUndefined();
  }
});

const fileSegment = fc.stringOf(fc.constantFrom('a', 'Z', '7', '-', ' ', '#', '%', '中', 'é', '😀'), { minLength: 1, maxLength: 15 });

test('encoded local file links round-trip paths and line ranges', () => {
  fc.assert(fc.property(fileSegment, fileSegment, fc.nat(100_000), fc.nat(100), (directory, stem, offset, span) => {
    const name = `${stem}.ts`;
    const relative = `${directory}/${name}`;
    const encoded = `${encodeURIComponent(directory)}/${encodeURIComponent(name)}`;
    const startLine = offset + 1;
    const endLine = startLine + span;
    const anchor = `#L${startLine}C2-L${endLine}C3`;
    expect(parseChatFileLink(`file:///tmp/${encoded}${anchor}`)).toEqual({ path: `/tmp/${relative}`, name, startLine, endLine });
    expect(parseChatFileLink(`file:///C:/${encoded}${anchor}`)).toEqual({ path: `C:/${relative}`, name, startLine, endLine });
    expect(parseChatFileLink(`./${encoded}${anchor}`, '/repo')).toEqual({ path: `./${relative}`, name, startLine, endLine });
  }));
});

test('file links reject foreign authorities, invalid escapes and control characters', () => {
  fc.assert(fc.property(fileSegment, fc.constantFrom('%00', '%0A', '%E2%80%AE'), (stem, control) => {
    const encoded = encodeURIComponent(stem);
    for (const link of [`file://foreign-host/tmp/${encoded}.ts`, `file:///tmp/${encoded}%GG.ts`, `./${encoded}${control}.ts`]) {
      expect(parseChatFileLink(link, '/repo')).toBeUndefined();
    }
  }));
});
