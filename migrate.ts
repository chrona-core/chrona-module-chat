import { lstatSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { runMigration, storage } from 'chrona/storage';
import { migrate, MigrationError } from './internal/migrate-chat';

// CHRONA_DATA is the kernel's disposable copy. Keep V1 sidecars together and
// never let SQLite replay them against the new database.
function upgrade(dir: string) {
  const name = 'chat.sqlite';
  const files = ['', '-wal', '-shm', '-journal'].map(suffix => name + suffix).filter(file => {
    const stat = lstatSync(join(dir, file), { throwIfNoEntry: false });
    if (stat && !stat.isFile()) throw new MigrationError('Chat 数据库文件类型无效');
    return !!stat;
  });
  if (!files.length) return;
  if (!files.includes(name)) throw new MigrationError('Chat 数据库主文件缺失');
  const staging = mkdtempSync(join(dir, '.chat-upgrade-'));
  try {
    const next = join(staging, name);
    const report = migrate(join(dir, name), next);
    for (const suffix of ['-wal', '-shm', '-journal']) rmSync(join(dir, name + suffix), { force: true });
    renameSync(next, join(dir, name));
    console.log(JSON.stringify(report));
  } finally { rmSync(staging, { recursive: true, force: true }); }
}

const log = console.error;
try {
  // Receipt parsing can log private fragments. Only expose controlled diagnostics.
  console.error = () => {};
  await runMigration(1, 2, () => upgrade(storage.resource('conversations', 'tree')));
} catch (error) {
  log(error instanceof MigrationError ? error.message : 'Chat 数据迁移失败，请检查版本（仅支持 1 → 2）、副本和可用空间');
  process.exitCode = 1;
} finally { console.error = log; }
