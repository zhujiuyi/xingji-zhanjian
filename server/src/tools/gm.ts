import { loadConfigPack } from '@xj/shared/config/pack';
import type { FactionKey } from '@xj/shared/config/types';
import { FACTIONS } from '@xj/shared/config/types';
import { loadStarMap } from '@xj/shared/world/starMap';
import { LEDGER_CODE_LABEL } from '@xj/shared/formulas/economy';
import { AssetService } from '../asset/assetService';
import { AuditService, econReport, formatEconReport, itemReport, logAudit, maintenanceDayOf, runDailyMaintenance } from '../audit/index';
import { finishJobsNow, openAlerts, ownsShipType, resolveAlertsOf } from '../audit/auditRepo';
import { STARTER_MINER, STARTER_MINER_COUNT, STARTER_MINING_SHIP } from '../character/characterService';
import { hashPassword } from '../auth/passwords';
import { normalizeEmail } from '../auth/authService';
import { CharacterService } from '../character/characterService';
import { dbConfigFromEnv, openDb } from '../db/db';
import { runMigrations } from '../db/migrate';
import { findAccountByEmail, insertAccount, insertInvite, updateAccount } from '../db/repos/accountRepo';
import { createItem } from '../db/repos/itemRepo';
import { addBalance } from '../db/repos/walletRepo';
import { isTradeFrozen, setTradeFrozen } from '../economy/frozen';
import { GameServer } from '../game';
import { industryOf } from '../industry/index';
import { simulateBattles } from '../battle/simulate';
import { DAY_MS } from '../military/fleetService';
import { fleetsOf, insertFleet, insertSquadron } from '../military/fleetRepo';
import { strategicOf } from '../strategic/index';
import { dayOf } from '../util/scheduler';
import { initWorld, INVITE_TTL_MS, newInviteCode } from '../world/initWorld';
import { reservedNames, spawnLocator, stationLocator } from '../world/worldInfo';
import { runTerritoryGm, TERRITORY_GM_USAGE } from './gmTerritory';
import { m6GmUsage, runM6Gm } from './gmM6';

/**
 * GM 命令行（M1：网页后台以后做）。用法：npm run gm -- <命令> [参数]
 *   init-world                    迁移 + 写开服状态 + 创建 GM（GM_EMAIL / GM_INITIAL_PASSWORD）+ 打印 5 个邀请码
 *   create-gm <邮箱>              初始密码读环境变量 GM_INITIAL_PASSWORD
 *   invite [数量]                 生成邀请码
 *   activate <邮箱>               激活账号
 *   reset-password <邮箱> <新密码>
 *   grant <角色名> <物品> [数量]    发放物品到角色克隆基地空间站的机库（物品写 key 或中文名，含 M2 的矿石、矿物、蓝图、采矿舰等）
 *   isk <角色名> <金额>            发放游戏币（F10）
 *   dev-account <角色名> [势力]     建好已激活账号 + 角色，打印邮箱和密码（本地测试用）
 * M2：
 *   audit                         立即审计一次（增量），打印结果和未处理的告警
 *   daily                         立即执行一次每日维护（daily 事件 → 审计 → 记录日序号），不管今天是否已做过
 *   econ-report [天数]             最近 N 天（含今天，默认 1）的钱包流水按代码汇总（玩家钱包口径）和物品流水汇总
 *   unfreeze <角色名>              解除审计冻结，并把该角色相关的告警标为已处理
 *   job-finish <角色名>            把该角色进行中的生产作业改为现在到期并立即交付
 *   starter-miner <角色名> [--force]  补发出生采矿舰（绑定掘蚁 + 2 个采矿器）；已有掘蚁时要加 --force
 * M3：
 *   fleet <角色名> <舰型> [数量]     在角色克隆基地空间站直接发一支 NPC 舰队（不收首日租金，次日起照常收租；舰型写 key 或中文名）
 *   march-finish <角色名>          让该角色行军中的舰队立即走完全程（逐跳到达，途中的遭遇照常触发）
 *   battle-sim <舰型> <数量> <舰型> <数量> [局数]  离线跑数值结算（第二方按 NPC 处理，双方死战），打印胜率、存活和时长，用于标定
 * M5（实现在 gmTerritory.ts，都在本进程里构造不开网络的 GameServer）：
 *   rank-set <角色名> <爵位>        设爵位（0～7 或爵位叫法）：累计贡献调到该级门槛（流水来源 gm），爵位记录同步
 *   pool-add <军团或角色> <点数>    军团贡献池加可用贡献（流水来源 gm）
 *   auction-finish [拍品编号]       立即结算拍品；不带编号结算全部进行中的
 *   week-roll                     推进到下一个周一维护之后（每日维护 + weekly；连续执行一次推进一周）
 *   planet-dev <星球> <方向> <等级>  直接设星球开发等级
 *   structure-finish <建筑编号>     让建筑的部署 / 拆除读条现在结束
 * M6：tools/gmM6.ts 按命令前缀分派到各模块目录的 gm.ts（跨模块命令在 gmWar.ts），用法随各任务补充
 *
 * 本地 PGlite 数据库同时只能一个进程打开：GM 命令要在服务器停着时运行。daily、job-finish 会在本进程里
 * 构造一个不启动网络的 GameServer 来调用各模块（连 PostgreSQL 时服务器可以开着，作业交付有行锁不会重复）。
 */
async function main(): Promise<void> {
  const [cmd, ...args] = process.argv.slice(2);
  const db = await openDb(dbConfigFromEnv());
  await runMigrations(db);
  const pack = loadConfigPack();
  const map = loadStarMap();
  const chars = new CharacterService(db, pack, spawnLocator(map), reservedNames(map, pack));
  const byName = async (name: string | undefined) => {
    if (!name) throw new Error('缺少角色名');
    const c = await chars.byName(name);
    if (!c) throw new Error(`没有角色 ${name}`);
    return c;
  };
  /** 物品写 key 或中文名。 */
  const typeKeyOf = (s: string): string => {
    if (pack.items[s]) return s;
    const hit = Object.keys(pack.items).filter((k) => pack.names[k] === s);
    if (hit.length === 1) return hit[0];
    const near = Object.keys(pack.items)
      .filter((k) => !!s && (k.includes(s) || (pack.names[k] ?? '').includes(s)))
      .slice(0, 10)
      .map((k) => `${k}（${pack.names[k] ?? ''}）`);
    throw new Error(`未知物品 ${s}${near.length ? `；相近的有：${near.join('、')}` : ''}`);
  };
  /** 舰型写 key 或中文名。 */
  const shipKeyOf = (s: string | undefined): string => {
    if (!s) throw new Error('缺少舰型');
    if (pack.ships[s]) return s;
    const hit = Object.keys(pack.ships).filter((k) => pack.names[k] === s);
    if (hit.length === 1) return hit[0];
    throw new Error(`未知舰型 ${s}；可用：${Object.keys(pack.ships).map((k) => `${k}（${pack.names[k] ?? ''}）`).join('、')}`);
  };
  /** 不开网络、不跑模拟的 GameServer：只为调用各模块的服务（每日维护、作业交付）。 */
  let offline: GameServer | null = null;
  const offlineGame = (): GameServer => (offline ??= new GameServer({ port: 0, pack, map, db, tickMs: 0, log: (m) => console.log(m) }));
  try {
    switch (cmd) {
      case 'init-world': {
        const r = await initWorld(db, map, { gmEmail: process.env.GM_EMAIL, gmPassword: process.env.GM_INITIAL_PASSWORD, invites: args.includes('--no-invites') ? 0 : undefined });
        console.log(`开服状态：新写入星系 ${r.systems}、星域 ${r.regions}；${r.gmCreated ? '已创建 GM 账号' : 'GM 未新建（已存在或未设置 GM_EMAIL）'}`);
        if (r.invites.length) console.log(`邀请码（30 天有效）：\n  ${r.invites.join('\n  ')}`);
        break;
      }
      case 'create-gm': {
        const pw = process.env.GM_INITIAL_PASSWORD;
        if (!args[0] || !pw || pw.length < 10) throw new Error('用法：GM_INITIAL_PASSWORD=<至少10位> npm run gm -- create-gm <邮箱>');
        const email = normalizeEmail(args[0]);
        if (await findAccountByEmail(db, email)) throw new Error('该邮箱已注册');
        await insertAccount(db, { email, passwordHash: await hashPassword(pw), status: 'active', role: 'gmAdmin' });
        console.log(`已创建 GM：${email}`);
        break;
      }
      case 'invite': {
        const n = Math.max(1, Math.min(50, Number(args[0] ?? 5)));
        for (let i = 0; i < n; i++) {
          const c = newInviteCode();
          await insertInvite(db, c, null, Date.now() + INVITE_TTL_MS);
          console.log(c);
        }
        break;
      }
      case 'activate': {
        const acc = await findAccountByEmail(db, normalizeEmail(args[0] ?? ''));
        if (!acc) throw new Error('没有这个账号');
        await updateAccount(db, acc.id, { status: 'active' });
        console.log(`已激活 ${acc.email}`);
        break;
      }
      case 'reset-password': {
        const acc = await findAccountByEmail(db, normalizeEmail(args[0] ?? ''));
        if (!acc || !args[1] || args[1].length < 10) throw new Error('用法：reset-password <邮箱> <至少10位的新密码>');
        await updateAccount(db, acc.id, { password_hash: await hashPassword(args[1]), failed_logins: 0, locked_until: null });
        console.log(`已重置 ${acc.email} 的密码`);
        break;
      }
      case 'grant': {
        const c = await byName(args[0]);
        const key = typeKeyOf(args[1] ?? '');
        const qty = Number(args[2] ?? 1);
        if (!Number.isSafeInteger(qty) || qty < 1) throw new Error('数量必须是正整数');
        const assets = new AssetService(db, pack, stationLocator(map));
        await assets.grant(c.id, key, qty, c.clone_base_station_id, 'GM');
        console.log(`已发放 ${pack.names[key] ?? key} × ${qty} 到 ${map.stations[c.clone_base_station_id]?.name}`);
        break;
      }
      case 'isk': {
        const c = await byName(args[0]);
        const bal = await db.tx((q) => addBalance(q, 'character', c.id, Number(args[1]), 'F10'));
        console.log(`余额 ${bal}`);
        break;
      }
      case 'dev-account': {
        const name = args[0];
        const faction = (args[1] ?? 'xuanqiong') as FactionKey;
        if (!name || !FACTIONS.includes(faction)) throw new Error('用法：dev-account <角色名> [xuanqiong|yaoguang|nomos|oseria]');
        const email = `${Buffer.from(name).toString('hex').slice(0, 16)}@dev.local`;
        const password = `dev-${Math.random().toString(36).slice(2, 10)}`;
        const acc = await insertAccount(db, { email, passwordHash: await hashPassword(password), status: 'active', role: 'player' });
        const c = await chars.create(acc.id, { name, faction, background: 'military' });
        if ('code' in c) throw new Error(`建角色失败：${c.code} ${JSON.stringify(c.params ?? {})}`);
        console.log(`邮箱 ${email}\n密码 ${password}\n角色 ${c.name}（出生在 ${map.stations[c.clone_base_station_id]?.name}）`);
        break;
      }
      case 'audit': {
        const r = await new AuditService(db, (m) => console.log(m)).run(Date.now());
        logAudit((m) => console.log(m), r);
        const open = await openAlerts(db, 50);
        if (open.length) {
          console.log(`未处理的告警（最近 ${open.length} 条）：`);
          for (const a of open) console.log(`  #${a.id} [${a.kind}] ${a.target} ${JSON.stringify(a.details)}`);
        }
        break;
      }
      case 'daily': {
        const day = maintenanceDayOf(Date.now());
        const r = await runDailyMaintenance(offlineGame(), day);
        console.log(`每日维护完成（日序号 ${day}）：审计${r.ok ? '通过' : `发现 ${r.alerts.length} 项异常`}`);
        break;
      }
      case 'econ-report': {
        const n = Math.max(1, Math.min(366, Math.floor(Number(args[0] ?? 1)) || 1));
        const today = dayOf(Date.now());
        const rows = await econReport(db, today - n + 1, today, { ownerType: 'character' });
        console.log(`钱包流水（玩家钱包，最近 ${n} 天）：`);
        for (const line of formatEconReport(rows, (c) => LEDGER_CODE_LABEL[c] ?? c)) console.log(line);
        if (!rows.length) console.log('  （无）');
        const byCode = new Map<string, { total: number; count: number; types: number }>();
        for (const r of await itemReport(db, today - n + 1, today)) {
          const x = byCode.get(r.code) ?? { total: 0, count: 0, types: 0 };
          x.total += r.total;
          x.count += r.count;
          x.types++;
          byCode.set(r.code, x);
        }
        console.log(`物品流水（最近 ${n} 天，按代码）：`);
        for (const [code, x] of [...byCode.entries()].sort()) {
          console.log(`  ${code.padEnd(11)} 数量合计 ${x.total.toLocaleString('en-US').padStart(14)}  笔数 ${x.count}  物品种类 ${x.types}`);
        }
        if (!byCode.size) console.log('  （无）');
        break;
      }
      case 'unfreeze': {
        const c = await byName(args[0]);
        const was = await isTradeFrozen(db, c.id);
        const resolved = await db.tx(async (q) => {
          await setTradeFrozen(q, c.id, null);
          return resolveAlertsOf(q, c.id, Date.now());
        });
        console.log(`${c.name}：${was ? '已解冻' : '本来就没有冻结'}；${resolved} 条相关告警标为已处理`);
        break;
      }
      case 'job-finish': {
        const c = await byName(args[0]);
        const now = Date.now();
        const ids = await db.tx((q) => finishJobsNow(q, c.id, now));
        const done = await industryOf(offlineGame()).jobs.completeDue(now);
        console.log(`${c.name}：${ids.length} 个作业改为现在到期（${ids.join(', ') || '无'}）；已交付到期作业 ${done} 个`);
        break;
      }
      case 'starter-miner': {
        const c = await byName(args[0]);
        if (!pack.ships[STARTER_MINING_SHIP] || !pack.items[STARTER_MINING_SHIP]) throw new Error(`配置里没有 ${STARTER_MINING_SHIP}`);
        if (!args.includes('--force') && (await ownsShipType(db, c.id, STARTER_MINING_SHIP))) {
          throw new Error(`${c.name} 已有${pack.names[STARTER_MINING_SHIP] ?? STARTER_MINING_SHIP}；确实要再发一艘请加 --force`);
        }
        const hangar = { ownerId: c.id, locationType: 'hangar' as const, locationId: c.clone_base_station_id };
        await db.tx(async (q) => {
          // 与出生礼包相同（characterService）：绑定、打包的掘蚁 + 采矿器
          await createItem(q, { ...hangar, typeKey: STARTER_MINING_SHIP, quantity: 1, packaged: true, bound: true }, 'GM');
          if (pack.modules[STARTER_MINER]) await createItem(q, { ...hangar, typeKey: STARTER_MINER, quantity: STARTER_MINER_COUNT }, 'GM');
        });
        const where = map.stations[c.clone_base_station_id]?.name;
        console.log(`已补发 ${pack.names[STARTER_MINING_SHIP] ?? STARTER_MINING_SHIP}（绑定）和 ${STARTER_MINER_COUNT} 个 ${pack.names[STARTER_MINER] ?? STARTER_MINER} 到 ${where}`);
        break;
      }
      case 'fleet': {
        const c = await byName(args[0]);
        const typeKey = shipKeyOf(args[1]);
        const count = Number(args[2] ?? 5);
        if (!Number.isInteger(count) || count < 1 || count > 200) throw new Error('数量要在 1～200 之间');
        const station = c.clone_base_station_id;
        const now = Date.now();
        const f = await db.tx(async (q) => {
          const n = (await fleetsOf(q, c.id)).length + 1;
          const fleet = await insertFleet(q, { ownerId: c.id, name: `第 ${n} 舰队`, systemId: map.stations[station].systemId, stationId: station, at: now, rentPaidUntil: now + DAY_MS });
          await insertSquadron(q, { fleetId: fleet.id, typeKey, count, at: now });
          return fleet;
        });
        console.log(`已给 ${c.name} 发放舰队 #${f.id}「${f.name}」：${pack.names[typeKey] ?? typeKey} × ${count}，停在 ${map.stations[station].name}`);
        break;
      }
      case 'march-finish': {
        const c = await byName(args[0]);
        const svc = strategicOf(offlineGame());
        let hops = 0;
        for (let i = 0; i < 200; i++) {
          const moving = await db.query<{ id: number }>(`select id from fleet where owner_id = $1 and status = 'marching'`, [c.id]);
          if (!moving.length) break;
          await db.query(`update fleet set next_arrive_at = $2 where owner_id = $1 and status = 'marching'`, [c.id, Date.now()]);
          hops += await svc.advance();
        }
        console.log(`${c.name}：行军中的舰队已走完，共到达 ${hops} 跳`);
        break;
      }
      case 'battle-sim': {
        const [ta, na, tb, nb, games] = [shipKeyOf(args[0]), Number(args[1]), shipKeyOf(args[2]), Number(args[3]), Number(args[4] ?? 20)];
        const r = simulateBattles(pack, [ta, na], [tb, nb], games);
        console.log(`${pack.names[ta] ?? ta} × ${na} 对 ${pack.names[tb] ?? tb} × ${nb}，${games} 局：第一方胜率 ${(r.winRate * 100).toFixed(0)}%，平均存活 ${r.aliveA.toFixed(1)} / ${r.aliveB.toFixed(1)}，平均 ${r.seconds.toFixed(0)} s`);
        break;
      }
      case 'rank-set':
      case 'pool-add':
      case 'auction-finish':
      case 'week-roll':
      case 'planet-dev':
      case 'structure-finish': {
        await runTerritoryGm(cmd, args, {
          db,
          makeGame: (now) => new GameServer({ port: 0, pack, map, db, tickMs: 0, log: (m) => console.log(m), now }),
          charIdOf: async (name) => (await byName(name)).id,
          out: (m) => console.log(m),
        });
        break;
      }
      default: {
        // M6：各模块的 GM 子命令按前缀分派（tools/gmM6.ts）；不是 M6 命令才打印用法
        const handled = await runM6Gm(cmd, args, {
          db,
          makeGame: (now) => new GameServer({ port: 0, pack, map, db, tickMs: 0, log: (m) => console.log(m), now }),
          charIdOf: async (name) => (await byName(name)).id,
          out: (m) => console.log(m),
        });
        if (handled) break;
        console.log(
          '命令：init-world | create-gm | invite | activate | reset-password | grant | isk | dev-account | audit | daily | econ-report | unfreeze | job-finish | starter-miner | fleet | march-finish | battle-sim' +
            ' | rank-set | pool-add | auction-finish | week-roll | planet-dev | structure-finish',
        );
        console.log(['M5：', ...TERRITORY_GM_USAGE, ...m6GmUsage()].join('\n'));
      }
    }
  } finally {
    await db.close();
  }
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
