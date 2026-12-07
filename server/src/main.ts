import { loadConfigPack } from '@xj/shared/config/pack';
import { GameServer } from './game';

const port = Number(process.env.PORT ?? 3001);
const latencyMs = Number(process.env.SIM_LATENCY_MS ?? 0);

const game = new GameServer({ port, pack: loadConfigPack(), latencyMs });
game.start().then((p) => {
  console.log(`游戏服务器已启动：http://localhost:${p}（配置版本 ${game.sys.pack.version}${latencyMs ? `，人为延迟 ${latencyMs} ms` : ''}）`);
});

const shutdown = () => {
  game.stop().finally(() => process.exit(0));
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
