import { expect, test } from 'bun:test';
import { parseChatFileLink } from './file-links';

test('file links preserve disk paths and select source lines', () => {
  expect(parseChatFileLink('<local-path>'))?.toMatchObject({ name: 'client-user-acceptance.log' });
  expect(parseChatFileLink('file:///tmp/a%20b.ts#L10C3-L20C5')).toEqual({ path: '/tmp/a b.ts', name: 'a b.ts', startLine: 10, endLine: 20 });
  expect(parseChatFileLink('src/code.ts:12:5', '/repo')).toEqual({ path: 'src/code.ts', name: 'code.ts', startLine: 12 });
  expect(parseChatFileLink('./shot.png', '/repo')).toMatchObject({ path: './shot.png' });
});

test('navigation and invalid links retain their existing behavior', () => {
  for (const url of ['/apps', '/p/mind/main', 'https://example.com/image.png', '//example/a.png', 'javascript:12', 'file://another-host/tmp/a', 'src/a.ts', '/%00a.ts']) {
    expect(parseChatFileLink(url)).toBeUndefined();
  }
});
