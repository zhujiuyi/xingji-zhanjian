import { loadConfigPack } from '@xj/shared/config/pack';
import { loadStarMap } from '@xj/shared/world/starMap';
import { dbConfigFromEnv, openDb } from './db/db';
import { GameServer } from './game';

/**
 * 服务器入口。环境变量：PORT（默认 3001）、DATABASE_URL（有则用 PostgreSQL）或 DATA_DIR（PGlite 数据目录，
 * 默认 <仓库>/data/pglite）、SIM_LATENCY_MS（人为延迟，验收用）、TICK_MS（每步真实毫秒，默认 1000）、
 * HOST（监听地址）、SECURE_COOKIE=1（HTTPS）、TRUST_PROXY=1（仅由受信代理访问时启用）。
 * SIGINT / SIGTERM 时写最后一次快照再关库（《系统流程补遗》1.3）。
 */
async function main(): Promise<void> {
  const port = Number(process.env.PORT ?? 3001);
  const latencyMs = Number(process.env.SIM_LATENCY_MS ?? 0);
  const tickMs = Number(process.env.TICK_MS ?? 1000);
  if (!Number.isFinite(tickMs) || tickMs <= 0) throw new Error('TICK_MS 必须是正数');
  const db = await openDb(dbConfigFromEnv());
  const game = new GameServer({
    port,
    host: process.env.HOST,
    pack: loadConfigPack(),
    map: loadStarMap(),
    db,
    latencyMs,
    secureCookie: process.env.SECURE_COOKIE === '1',
    trustProxy: process.env.TRUST_PROXY === '1',
    prepareWorld: true,
    tickMs,
    // 开发面板指令只在本机开发启动（npm run dev）时开放
    devCommands: process.argv.includes('--dev-commands') || process.env.XJ_DEV_COMMANDS === '1',
  });
  let stopping:Promise<void>|undefined,terminating=false;
  const stop=()=>stopping??=(async()=>{
    try{await game.shutdown();}finally{await db.close();}
  })();
  const shutdown=()=>{
    terminating=true;
    void stop().then(()=>process.exit(0),e=>{console.error(e);process.exit(1);});
  };
  game.maintenance.onDue=()=>{
    void stop().then(async()=>{
      if(terminating)return;
      process.off('SIGINT',shutdown);process.off('SIGTERM',shutdown);
      await main();
    }).catch(e=>{console.error(e);process.exit(1);});
  };
  const p = await game.start();
  console.log(`游戏服务器已启动：http://localhost:${p}（配置版本 ${game.pack.version}，星图 ${game.map.version}${latencyMs ? `，人为延迟 ${latencyMs} ms` : ''}）`);
  // 子进程测试用：就绪信号
  if (process.send) process.send({ ready: true, port: p });
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
