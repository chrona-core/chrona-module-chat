import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../engine/channels';
import { windowView, type WindowRequest } from '../engine/message-window';

export function historyFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'chat-sql-'));
  const open = () => new Store(dir, join(dir, 'files'), async () => { throw Error('unexpected dispatch'); });
  let store = open();
  const { id } = store.create('pi');
  return { id, get store() { return store; }, open,
    reopen() { store.close(); store = open(); },
    page(args: WindowRequest = {}) {
      return windowView(store.history.page(id, args));
    },
    [Symbol.dispose]() { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}
