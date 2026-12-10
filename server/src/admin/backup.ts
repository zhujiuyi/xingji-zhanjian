import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { REPO_ROOT } from '../db/db';
import type { GameServer } from '../game';

/** PGlite 使用运行中数据库的归档接口。PostgreSQL 请求由 pg-backup.sh 消费。 */
export function registerBackups(game: GameServer) {
  const snapshot = game.db.snapshotArchive;
  if (!snapshot) return;
  game.scheduler.every('manualBackup', 10_000, async () => {
    const [job] = await game.db.query<{ id: number }>(
      "select id from audit_gm where action='backup' and result->>'status'='queued' order by id limit 1",
    );
    if (!job) return;
    const dir = join(process.env.BACKUP_DIR ?? join(REPO_ROOT, 'backups'), 'manual');
    const file = `pglite-${job.id}.tar.gz`;
    try {
      await mkdir(dir, { recursive: true });
      const archive = await snapshot();
      await writeFile(join(dir, file + '.partial'), new Uint8Array(await archive.arrayBuffer()), { mode: 0o600 });
      await rename(join(dir, file + '.partial'), join(dir, file));
      await game.db.query('update audit_gm set result=$2::jsonb where id=$1', [job.id, JSON.stringify({ status: 'ready', file })]);
    } catch (e) {
      game.log('PGlite 手工备份失败 ' + String(e));
      await game.db.query(`update audit_gm set result='{"status":"failed"}'::jsonb where id=$1`, [job.id]);
    }
  });
}
