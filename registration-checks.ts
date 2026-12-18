import { strict as assert } from 'node:assert';
import { createRegistrationTest } from './test-support/registration-test.mjs';
export async function runRegistrationChecks() {
  const h = await createRegistrationTest(import.meta.dirname + '/index.ts');
  try {
    await h.activate();
    // The portable JS bundle loses its generic read result during TS inference.
    const page: unknown = await h.pages.get('chat','main');
    assert.ok(page && typeof page === 'object' && 'layout' in page && 'javascript' in page);
    assert.equal(page.layout,'workspace');
    assert.ok('title' in page && 'content' in page && 'transfer' in page);
    assert.equal(page.title, 'Chat');
    assert.deepEqual(page.content, { tool: 'attachment-content' });
    assert.deepEqual(page.transfer, { tool: 'file-transfer' });
    assert.equal(typeof page.javascript,'string');
    assert.ok('moduleId' in page && 'hash' in page && 'revision' in page);
    assert.ok('tools' in page && Array.isArray(page.tools));
    assert.deepEqual([...page.tools].sort(), [
      'browse-directories', 'catalog', 'create', 'delegate-stop', 'delete', 'delivery', 'detach', 'draft', 'edit',
      'execute', 'list', 'locate-question', 'mark-read', 'observation-scope', 'project', 'read', 'run-commands', 'run-template', 'transcript-page', 'upload', 'workspace', 'worktree',
    ]);
    return { page:'main', layout:'workspace' };
  } finally { await h.close(); }
}
