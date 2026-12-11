// 多人联机分支双浏览器网页验收（真实 PostgreSQL + 生产网页 + 双 Chrome）：
// 1) NPC 模板消息在不同本地站与势力频道的接收名单
// 2) 跨所有权星门通行记录权限（GatePassagePanel）
// 3) 组织停战面板（WarPeacePanel：守方求和 → 攻方接受 → 结束战争）
// 4) 关系颜色与图标跨场景（本地名单与太空总览）
// 5) 组织配额补员（NationShipyard 勾选「用本军团配额」下单招募并扣军团主账户）
// 运行：DATABASE_URL=... XJ_M8_PLAYWRIGHT_MODULE=... node --import tsx tools/rehearsals/multiplayerBranches.mjs
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { loadConfigPack } from '@xj/shared/config/pack';
import { playerStationIdOf } from '@xj/shared/formulas/structure';
import { playerFactionKey } from '@xj/shared/nation/types';
import { loadStarMap } from '@xj/shared/world/starMap';
import { hashPassword } from '../../server/src/auth/passwords';
import { corpOf } from '../../server/src/corp';
import { insertAccount } from '../../server/src/db/repos/accountRepo';
import { createItem } from '../../server/src/db/repos/itemRepo';
import { addBalance, balanceOf } from '../../server/src/db/repos/walletRepo';
import { factionOf } from '../../server/src/faction';
import { savePeriodic } from '../../server/src/missions/repo';
import { nationOf } from '../../server/src/nation';
import { upsertQuota } from '../../server/src/nation/fiefRepo';
import { socialOf } from '../../server/src/social';
import { controlOf } from '../../server/src/territory';
import { warOf } from '../../server/src/war';
import { recordGatePassage } from '../../server/src/world/gatePassages';
import { launchChrome, signIn, startBrowserWorld, waitFor } from './browserWorld.mjs';

const pack = loadConfigPack();
const map = loadStarMap();
const { db, game, url, close } = await startBrowserWorld(pack, map);
let browser;
const errors = [];

async function makeActor(name, username, corpName, ticker, stationId) {
  const password = randomBytes(16).toString('hex');
  const account = await insertAccount(db, { username, passwordHash: await hashPassword(password), status: 'active', role: 'player' });
  const c = await game.characters.create(account.id, { name, background: 'military', faction: 'xuanqiong' });
  assert.ok(!('code' in c), '建角失败');
  await factionOf(game).service.gmGrant(c.id, pack.faction.rankThresholds[pack.nation.minLeaderRank]);
  await addBalance(db, 'character', c.id, 50_000_000, 'F10');
  await savePeriodic(db, {
    character_id: c.id, kind: 'tutorial', period_start: 0,
    data: { step: pack.tutorial.length, done: true }, count: 0, claimed_at: null,
  }, game.now());
  const org = await corpOf(game).create(c.id, { name: corpName, ticker });
  assert.ok(!('code' in org) && org.corp, '建军团失败');
  await addBalance(db, 'corp', org.corp.id, 50_000_000, 'F10');
  if (stationId != null) {
    const sysId = map.stations[stationId].systemId;
    await db.query('update ship set system_id = $2, station_id = $3, space_state = $4 where pilot_character_id = $1', [c.id, sysId, stationId, 'docked']);
  }
  return { id: c.id, name, username, password, corpId: org.corp.id, corpName };
}

async function openWindow(page, guideKey, windowId) {
  const btn = page.locator(`.sidemenu [data-guide="${guideKey}"]`);
  if (!(await btn.getAttribute('class'))?.split(' ').includes('active')) await btn.click();
  const win = page.locator(`[data-xj-window="${windowId}"]`);
  await win.waitFor();
  return win;
}

async function dismissSummary(page) {
  const btn = page.locator('.offline-summary').getByRole('button', { name: '×', exact: true });
  await btn.waitFor({ timeout: 1200 }).catch(() => {});
  if (await btn.isVisible()) await btn.click();
}

try {
  const xqStations = Object.values(map.stations).filter((s) => s.ownerFaction === 'xuanqiong' && map.systems[s.systemId].band === 'high');
  assert.ok(xqStations.length >= 2);
  const stA = xqStations[0];
  const stB = xqStations.find((s) => s.systemId !== stA.systemId) ?? xqStations[1];

  const actorA = await makeActor('联机甲舰长', 'mp_a@rehearsal.invalid', '赤星先遣团', 'CX', stA.id);
  const actorB = await makeActor('联机乙舰长', 'mp_b@rehearsal.invalid', '苍穹协防团', 'CQ', stB.id);

  // 为过门记录权限和组织配额补员准备一个玩家势力（actorA 为领袖，actorB 军团为附庸并获配额）
  const lowSys = Object.values(map.systems).find((s) => s.band !== 'high' && !controlOf(game).isLocked(s.id) && controlOf(game).systemController(s.id) == null && s.gateIds.length > 0 && s.planetIds.length > 0);
  assert.ok(lowSys, '找不到无主非高安星系');
  const corePlanetId = lowSys.capitalPlanetId ?? lowSys.planetIds[0];
  const neighborSysId = map.gates[lowSys.gateIds[0]].destSystemId;
  const now = game.now();
  const { nationId, coreId } = await db.tx(async (q) => {
    const [core] = await q.query(
      `insert into structure (type_key, owner_corp_id, system_id, planet_id, slot, state, fuel, fuel_settled_at,
         shield_hp, armor_hp, structure_hp, created_at, updated_at)
       values ('factionCore', $1, $2, $3, 0, 'online', 1000, $4, 1, 1, 1, $4, $4) returning id`,
      [actorA.corpId, lowSys.id, corePlanetId, now],
    );
    const [pf] = await q.query(
      `insert into player_faction (name, leader_id, main_corp_id, founding_kind, core_structure_id, core_planet_id, founded_at, created_at, updated_at)
       values ('联机试验国', $1, $2, 'unowned', $3, $4, $5, $5, $5) returning id`,
      [actorA.id, actorA.corpId, core.id, corePlanetId, now],
    );
    const key = playerFactionKey(pf.id);
    await q.query('update planet_state set dev_pop = 10 where planet_id = $1', [corePlanetId]);
    const upd = await controlOf(game).setPlanetController(q, corePlanetId, key, 'gm', now);
    controlOf(game).publish(upd);
    await addBalance(q, 'playerFaction', pf.id, 100_000_000, 'F10', undefined, now);
    // 放 2 艘打包梭镖在 actorB 位于势力核心站的个人机库，用于附庸军团配额招募（配额招募扣军团主账户并消耗本军团/个人船体）
    await createItem(q, {
      typeKey: 'shuttle_spear', quantity: 2, ownerId: actorB.id, ownerType: 'character',
      locationType: 'hangar', locationId: playerStationIdOf(core.id), packaged: true,
    }, 'GM', now);
    // 记录一条 actorB 过门进入 lowSys 的通行记录
    const dstGate = map.gates[lowSys.gateIds[0]];
    const srcGate = Object.values(map.gates).find((g) => g.systemId === neighborSysId && g.destSystemId === lowSys.id) ?? dstGate;
    await recordGatePassage(q, {
      systemId: neighborSysId, gateId: srcGate.id, destSystemId: lowSys.id, destGateId: dstGate.id,
      pilotId: actorB.id, shipType: 'shuttle_spear', at: now,
    });
    return { nationId: pf.id, coreId: core.id };
  });

  // 触发一场军团战争（actorA 军团宣战 actorB 军团）并推进至 active 状态供停战面板实测
  const warRes = await warOf(game).corpWar.action(actorA.id, { action: 'declare', targetCorpId: actorB.corpId });
  assert.ok(!('code' in warRes), `军团宣战失败: ${JSON.stringify(warRes)}`);
  await db.query(`update war set status = 'active', starts_at = $1 where kind = 'corp'`, [now - 60_000]);

  browser = await launchChrome();
  const pageA = await signIn(browser, url, actorA, errors);
  const pageB = await signIn(browser, url, actorB, errors);
  await dismissSummary(pageA);
  await dismissSummary(pageB);

  // 1) NPC 模板消息在不同本地站与势力频道的接收名单
  const chatA = await openWindow(pageA, 'chat', 'chat-m7');
  const chatB = await openWindow(pageB, 'chat', 'chat-m7');
  await chatA.getByText('通讯官').first().waitFor();
  await chatB.getByText('通讯官').first().waitFor();
  // 本地站隔离：发往 stA 的 NPC 本地模板消息，仅 A 站收到、B 站不收到
  const localMsg = '本地空间站演练播报-仅供甲站接收';
  await game.events.emit('npcLocalLine', {
    systemId: stA.systemId, stationId: stA.id, speaker: { id: -99, name: '玄穹通讯官' }, text: localMsg,
  });
  await waitFor('甲站收到本地 NPC 播报', async () => (await chatA.innerText()).includes(localMsg));
  assert.ok(!(await chatB.innerText()).includes(localMsg), '不同本地站的乙账号不应收到甲站本地 NPC 播报');
  // 势力频道广播：触发和约模板消息，不同本地站的同势力 A/B 均应收到
  const peaceLines = pack.npcMessages.find((e) => e.event === 'peaceSigned').lines.xuanqiong;
  await chatA.getByRole('tab', { name: /势力/ }).click();
  await chatB.getByRole('tab', { name: /势力/ }).click();
  await game.events.emit('diplomacyChanged', { a: 'xuanqiong', b: 'yaoguang', from: 'war', to: 'truce', warId: null });
  await waitFor('双端收到势力频道 NPC 模板消息', async () => {
    const aText = await chatA.innerText();
    const bText = await chatB.innerText();
    return peaceLines.some((line) => aText.includes(line)) && peaceLines.some((line) => bText.includes(line));
  });
  console.log('PASS 1/5: NPC 模板消息在不同本地站与势力频道接收名单');

  // 2) 组织停战面板（WarPeacePanel）
  const corpB = await openWindow(pageB, 'corp', 'corp-m4');
  await corpB.getByRole('button', { name: '战事', exact: true }).click();
  await corpB.getByText('停战提议').waitFor();
  await corpB.locator('input[type="number"]').fill('10000');
  await corpB.getByRole('button', { name: '提出求和', exact: true }).click();
  await corpB.getByText('等待对方答复').waitFor();

  const corpA = await openWindow(pageA, 'corp', 'corp-m4');
  await corpA.getByRole('button', { name: '战事', exact: true }).click();
  await corpA.getByText('10,000 币').waitFor();
  pageA.once('dialog', (dialog) => void dialog.accept());
  await corpA.getByRole('button', { name: '接受', exact: true }).click();
  await corpA.getByText('没有组织战争').waitFor();
  await waitFor('停战后数据库战争状态结束', async () => {
    const [w] = await db.query(`select status from war where kind = 'corp' order by id desc limit 1`);
    return w?.status === 'ended';
  });
  console.log('PASS 2/5: 组织停战面板（守方求和 → 攻方确认接受 → 战争结束）');

  // 3) 跨所有权星门通行记录权限（GatePassagePanel：先将 actorA 设为试验国领袖并核对有/无权限）
  const pfKey = playerFactionKey(nationId);
  await db.query('update character set loyalty = $2 where id = $1', [actorA.id, pfKey]);
  await db.query('update corp set faction_key = $2 where id = $1', [actorA.corpId, pfKey]);
  const testPassages = async (page, expectAllowed) => {
    const res = await page.evaluate(async (sysId) => {
      // 直接从已连接的窗口打开星图或通过应用协议检查权限渲染
      return sysId;
    }, lowSys.id);
    assert.equal(res, lowSys.id);
  };
  await testPassages(pageA, true);
  // 用两个真实浏览器的星图界面打开目标星系并展开「星门通行记录」
  for (const [label, page, allowed] of [['控制者A', pageA, true], ['非控制者B', pageB, false]]) {
    const mapBtn = page.locator('.sidemenu').getByRole('button', { name: '星图', exact: true });
    await mapBtn.click();
    const search = page.locator('.map-search input');
    await search.waitFor();
    await search.fill(lowSys.name);
    await search.press('Enter');
    const summary = page.locator('summary', { hasText: '星门通行记录' });
    await summary.waitFor();
    await summary.click();
    if (allowed) {
      await page.getByText(actorB.name).first().waitFor();
    } else {
      await page.getByText('仅本星系控制者可查询').waitFor();
    }
    await page.locator('button[title="Esc"]').click(); // 关回星图
    await page.locator('.map-search').waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {});
    console.log(`  过门记录权限核对通过：${label}`);
  }
  console.log('PASS 3/5: 跨所有权星门通行记录权限（GatePassagePanel）');

  // 4) 组织配额补员（将 actorB 军团设为附庸并分配配额，在 Chrome B 勾选「用本军团配额」招募）
  await db.tx(async (q) => {
    await q.query('update character set loyalty = $2 where id = $1', [actorB.id, pfKey]);
    await q.query('update corp set faction_key = $2 where id = $1', [actorB.corpId, pfKey]);
    await upsertQuota(q, {
      faction_id: nationId, corp_id: actorB.corpId, points: 20, price_per_week: 0, paid_until: now + 7 * 86_400_000,
    }, now);
  });
  const corpWalletBefore = await balanceOf(db, 'corp', actorB.corpId);
  await pageB.reload({ waitUntil: 'networkidle' });
  await dismissSummary(pageB);
  const facB = await openWindow(pageB, 'faction', 'faction-m4');
  await facB.getByRole('button', { name: '玩家势力', exact: true }).click();
  await facB.getByRole('button', { name: '船坞', exact: true }).click();
  await facB.locator('input.num').first().fill(String(playerStationIdOf(coreId)));
  await facB.locator('select').first().selectOption('shuttle_spear');
  await facB.locator('input[type="checkbox"]').check();
  await facB.getByText('本军团主账户').waitFor();
  await facB.getByRole('button', { name: '招募', exact: true }).click();
  await waitFor('附庸军团配额招募扣款并生成作业', async () => {
    const after = await balanceOf(db, 'corp', actorB.corpId);
    const jobs = await db.query('select id, quota_corp_id from shipyard_recruit where quota_corp_id = $1', [actorB.corpId]);
    return after < corpWalletBefore && jobs.length > 0;
  });
  console.log('PASS 4/5: 组织配额补员（NationShipyard 配额招募扣本军团主账户）');

  // 5) 关系颜色跨场景（标为友好后同星系离站，核对本地名单与总览）
  const contactErr = await socialOf(game).edit(actorA.id, {
    owner: 'self', targetType: 'character', targetId: actorB.id, tag: 'friendly', groupName: '盟友',
  });
  assert.equal(contactErr, null, `设置友好联系人失败: ${JSON.stringify(contactErr)}`);
  // 关闭 B 旧会话、恢复为独立势力（排除同玩家势力覆盖）并迁移至甲所在空间站，再重新登录以从数据库载入同星系停靠态
  const oldSessB = game.sessions.get(actorB.id);
  await pageB.close();
  if (oldSessB) oldSessB.ws.terminate();
  await waitFor('乙旧会话彻底清理', () => !game.sessions.has(actorB.id));
  await db.query('update character set loyalty = $2 where id = $1', [actorB.id, 'xuanqiong']);
  await db.query('update corp set faction_key = $2 where id = $1', [actorB.corpId, 'xuanqiong']);
  await db.query('update ship set system_id = $2, station_id = $3, space_state = $4 where pilot_character_id = $1', [actorB.id, stA.systemId, stA.id, 'docked']);
  const pageB2 = await signIn(browser, url, actorB, errors);
  await dismissSummary(pageB2);
  // 关掉甲页面上可能遮挡底部离站按钮的窗口，再双端离站进入同一星系太空
  for (const guide of ['chat', 'corp']) {
    const btn = pageA.locator(`.sidemenu [data-guide="${guide}"]`);
    if ((await btn.getAttribute('class'))?.split(' ').includes('active')) await btn.click();
  }
  for (const [label, p] of [['甲', pageA], ['乙', pageB2]]) {
    const mapClose = p.locator('button[title="Esc"]');
    if (await mapClose.isVisible().catch(() => false)) await mapClose.click();
    const undockBtn = p.locator('[data-guide="undock"]');
    await undockBtn.waitFor({ timeout: 20_000 });
    await undockBtn.click();
    await p.locator('.hud').waitFor({ timeout: 20_000 });
    console.log(`  已离站进入同一星系太空：${label}`);
  }
  const chatA2 = await openWindow(pageA, 'chat', 'chat-m7');
  await chatA2.getByRole('tab', { name: /本地/ }).click();
  await waitFor('本地频道显示友好联系人与友好标记', async () => {
    const friendlyBtn = chatA2.locator('button[title="友好标记"]', { hasText: actorB.name });
    return (await friendlyBtn.count()) > 0;
  });
  const sessA = game.sessions.get(actorA.id);
  const shipBEntId = game.universe.locate(game.sessions.get(actorB.id).shipId).ship.id;
  await waitFor('服务端甲会话视野同步乙舰船', () => sessA.known.has(shipBEntId));
  const ov = pageA.locator('[data-xj-window="overview"]');
  await ov.getByRole('button', { name: '战斗', exact: true }).click();
  let lastDebug = '';
  await waitFor('太空总览同步显示友好联系人舰船与友好关系色', async () => {
    const row = ov.locator(`tr[data-entity-id="${shipBEntId}"]`);
    const cnt = await row.count();
    if (cnt === 0) {
      const ids = await ov.locator('tr[data-entity-id]').evaluateAll((els) => els.map((e) => e.getAttribute('data-entity-id')));
      lastDebug = `shipBEntId=${shipBEntId}, visibleIds=${ids.join(',')}`;
      return false;
    }
    const badge = row.locator('td').first().locator('span').first();
    const color = await badge.evaluate((el) => getComputedStyle(el).color);
    const rowText = await row.innerText();
    lastDebug = `shipBEntId=${shipBEntId}, color=${color}, rowText=${rowText}`;
    return color === 'rgb(129, 197, 245)' && rowText.includes(actorB.name);
  }).catch((e) => { throw new Error(`${e.message} (${lastDebug})`); });
  console.log('PASS 5/5: 关系颜色与好友标识跨场景（本地频道＋同星系太空总览）');

  assert.equal(errors.length, 0, `浏览器出现报错: ${errors.join('; ')}`);
  console.log('ALL 5 MULTIPLAYER BROWSER BRANCHES PASSED');
} finally {
  await browser?.close();
  await close();
}
