import { loadConfigPack } from '@xj/shared/config/pack';
import type { FactionKey } from '@xj/shared/config/types';
import { FACTIONS } from '@xj/shared/config/types';
import { loadStarMap } from '@xj/shared/world/starMap';
import { AssetService } from '../asset/assetService';
import { hashPassword } from '../auth/passwords';
import { normalizeEmail } from '../auth/authService';
import { CharacterService } from '../character/characterService';
import { dbConfigFromEnv, openDb } from '../db/db';
import { runMigrations } from '../db/migrate';
import { findAccountByEmail, insertAccount, insertInvite, updateAccount } from '../db/repos/accountRepo';
import { addBalance } from '../db/repos/walletRepo';
import { initWorld, INVITE_TTL_MS, newInviteCode } from '../world/initWorld';
import { reservedNames, spawnLocator, stationLocator } from '../world/worldInfo';

/**
 * GM 命令行（M1：网页后台以后做）。用法：npm run gm -- <命令> [参数]
 *   init-world                    迁移 + 写开服状态 + 创建 GM（GM_EMAIL / GM_INITIAL_PASSWORD）+ 打印 5 个邀请码
 *   create-gm <邮箱>              初始密码读环境变量 GM_INITIAL_PASSWORD
 *   invite [数量]                 生成邀请码
 *   activate <邮箱>               激活账号
 *   reset-password <邮箱> <新密码>
 *   grant <角色名> <typeKey> <数量>  发放物品到角色克隆基地空间站的机库
 *   isk <角色名> <金额>            发放游戏币
 *   dev-account <角色名> [势力]     建好已激活账号 + 角色，打印邮箱和密码（本地测试用）
 */
async function main(): Promise<void> {
  const [cmd, ...args] = process.argv.slice(2);
  const db = await openDb(dbConfigFromEnv());
  await runMigrations(db);
  const pack = loadConfigPack();
  const map = loadStarMap();
  const chars = new CharacterService(db, pack, spawnLocator(map), reservedNames(map, pack));
  const byName = async (name: string) => {
    const c = await chars.byName(name);
    if (!c) throw new Error(`没有角色 ${name}`);
    return c;
  };
  try {
    switch (cmd) {
      case 'init-world': {
        const r = await initWorld(db, map, { gmEmail: process.env.GM_EMAIL, gmPassword: process.env.GM_INITIAL_PASSWORD });
        console.log(`开服状态：新写入星系 ${r.systems}、星域 ${r.regions}；${r.gmCreated ? '已创建 GM 账号' : 'GM 未新建（已存在或未设置 GM_EMAIL）'}`);
        console.log(`邀请码（30 天有效）：\n  ${r.invites.join('\n  ')}`);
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
        const qty = Number(args[2] ?? 1);
        const assets = new AssetService(db, pack, stationLocator(map));
        await assets.grant(c.id, args[1], qty, c.clone_base_station_id, 'GM');
        console.log(`已发放 ${pack.names[args[1]] ?? args[1]} × ${qty} 到 ${map.stations[c.clone_base_station_id]?.name}`);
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
      default:
        console.log('命令：init-world | create-gm | invite | activate | reset-password | grant | isk | dev-account');
    }
  } finally {
    await db.close();
  }
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
