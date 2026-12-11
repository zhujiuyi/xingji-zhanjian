import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { loadConfigPack } from '@xj/shared/config/pack';
import { loadStarMap } from '@xj/shared/world/starMap';
import { dist } from '@xj/shared/math/vec3';
import { decodeFrame } from '@xj/shared/protocol/codec';
import { MsgType } from '@xj/shared/protocol/messages';
import { hashPassword } from '../../server/src/auth/passwords';
import { insertAccount } from '../../server/src/db/repos/accountRepo';
import { createFittedShip, pilotedShip, updateShip } from '../../server/src/db/repos/shipRepo';
import { addBalance } from '../../server/src/db/repos/walletRepo';
import { savePeriodic } from '../../server/src/missions/repo';
import { skillsOf } from '../../server/src/skills';
import { launchChrome, startBrowserWorld, waitFor } from './browserWorld.mjs';

// 两账号断线回连：作战中链路中断、交易回包丢失、停靠途中断线。从仓库根目录对一次性 PostgreSQL 运行。
const pack = loadConfigPack();
const map = loadStarMap();
const nullSystem = Object.values(map.systems).find((entry) => entry.security <= 0 && map.regions[entry.regionId].zone === 'deepWild');
assert.ok(nullSystem, 'No null-security system in the star map');
const log = (event, detail = {}) => console.log(JSON.stringify({ event, at: new Date().toISOString(), ...detail }));

async function makeCharacter(db, game, name, faction = 'xuanqiong') {
  const pilot = { name, username: `${name.charCodeAt(0)}-${randomBytes(3).toString('hex')}@rehearsal.invalid`, password: randomBytes(16).toString('hex') };
  const account = await insertAccount(db, { username: pilot.username, passwordHash: await hashPassword(pilot.password), status: 'active', role: 'player' });
  const character = await game.characters.create(account.id, { name, faction, background: 'military' });
  assert.ok(!('code' in character), 'Fixture character creation failed');
  await savePeriodic(db, { character_id: character.id, kind: 'tutorial', period_start: 0,
    data: { step: pack.tutorial.length, done: true }, count: 0, claimed_at: null }, Date.now());
  return { ...pilot, id: character.id };
}

// 夹具：标准梭镖与所需技能，放到无安星系相距 5 km，与 pilotDuel 相同。
async function armInNullSec(db, game, pilot, index) {
  const fitting = pack.fittings.fit_spear_std;
  const hull = pack.ships[fitting.shipType];
  const modules = [...fitting.modules, ...(fitting.rigs ?? [])].map((key) => pack.modules[key]);
  const training = {};
  for (const item of [hull, ...modules]) for (const { skill, level } of item.requiredSkills ?? []) training[skill] = Math.max(training[skill] ?? 0, level);
  assert.equal(await skillsOf(game).service.gmSetLevels(pilot.id, training), null);
  const original = await pilotedShip(db, pilot.id);
  const ship = await createFittedShip(db, pack, { typeKey: hull.key, ownerId: pilot.id, pilotId: null, systemId: original.system_id,
    stationId: original.station_id, skin: 'xuanqiong', code: 'GM', at: Date.now() });
  const slots = { weapon: 0, active: 0, passive: 0, rig: 0 };
  for (const module of modules) {
    const itemId = await game.assets.grant(pilot.id, module.key, 1, original.station_id, 'GM');
    assert.equal(await game.fitting.fit(pilot.id, ship.id, itemId, { kind: module.slotType, index: slots[module.slotType]++ }), null);
  }
  assert.equal(await game.fitting.board(pilot.id, ship.id), null);
  await updateShip(db, ship.id, { system_id: nullSystem.id, station_id: null, space_state: 'active',
    pos_x: 10_000_000 + index * 5_000, pos_y: 7_000_000, pos_z: -6_500_000 });
  return { ...pilot, shipId: ship.id };
}

async function open(browser, url, pilot, errors, route) {
  const page = await browser.newPage({ viewport: { width: 1540, height: 1080 } });
  page.on('pageerror', (error) => errors.push(error.message));
  page.setDefaultTimeout(15_000);
  if (route) await page.routeWebSocket(/\/ws\?/, route);
  await page.goto(url);
  await page.getByPlaceholder('用户名').fill(pilot.username);
  await page.getByPlaceholder('密码', { exact: true }).fill(pilot.password);
  await page.getByPlaceholder('密码', { exact: true }).press('Enter');
  await page.locator('.sidemenu').getByText(pilot.name, { exact: true }).waitFor();
  return page;
}

const frameOf = (message) => (typeof message === 'string' ? null : decodeFrame(new Uint8Array(message)));

const { db, game, url, close } = await startBrowserWorld(pack, map);
let browser;
try {
  browser = await launchChrome();
  const errors = [];
  const locate = (shipId) => game.universe.locate(shipId);

  // —— 1. 交易回包丢失：请求到达服务器并执行，回包被丢弃且链路断开，重连后自动重发 ——
  const trader = await makeCharacter(db, game, '断线商人');
  const traderShip = await pilotedShip(db, trader.id);
  const station = traderShip.station_id;
  const regionId = map.systems[map.stations[station].systemId].regionId;
  const [offer] = await db.query(`select type_key, price from market_order where region_id=$1 and not is_buy and state='open'
    and qty_left > 0 and npc_tier is not null order by price limit 1`, [regionId]);
  assert.ok(offer, 'The starter region has no NPC sell order');
  await db.tx((q) => addBalance(q, 'character', trader.id, Math.ceil(Number(offer.price) * 3), 'F10', { type: 'rehearsal', id: 0 }, Date.now()));
  let dropTrade = false;
  const dropped = {};
  const route = (ws) => {
    const server = ws.connectToServer();
    const held = new Set();
    ws.onMessage((message) => {
      const frame = dropTrade && frameOf(message);
      if (frame?.type === MsgType.InstantTrade) { held.add(frame.seq); dropTrade = false; dropped.seq = frame.seq; }
      server.send(message);
    });
    server.onMessage((message) => {
      const frame = held.size ? frameOf(message) : null;
      if (frame && held.has(frame.seq)) {
        held.delete(frame.seq);
        dropped.reply = MsgType[frame.type];
        ws.close({ code: 1011, reason: 'rehearsal link loss' });
        server.close({ code: 1011, reason: 'rehearsal link loss' });
        return;
      }
      ws.send(message);
    });
  };
  trader.page = await open(browser, url, trader, errors, route);
  const before = Number((await db.query(`select coalesce(sum(qty),0)::int as qty from market_trade where buyer_id=$1`, [trader.id]))[0].qty);
  const name = pack.names[offer.type_key] ?? offer.type_key;
  await trader.page.locator('.sidemenu').getByRole('button', { name: '市场', exact: true }).click();
  const market = trader.page.locator('[data-xj-window^=market]');
  const hint = trader.page.getByRole('button', { name: '知道了' });
  if (await hint.first().isVisible().catch(() => false)) await hint.first().click();
  await market.getByPlaceholder(/搜索物品/).fill(name);
  await market.locator('.mkt-leaf', { hasText: name }).first().click();
  await market.getByRole('button', { name: '买入', exact: true }).click();
  const submit = trader.page.getByRole('button', { name: '立即买入' });
  await waitFor('instant buy enabled', () => submit.isEnabled());
  dropTrade = true;
  await submit.click();
  await waitFor('trade reply dropped and link closed', () => dropped.reply);
  await waitFor('trader reconnected', () => game.sessions.has(trader.id), 40_000);
  await trader.page.getByText(`买入 ${name} ×1`).first().waitFor({ timeout: 20_000 });
  const trades = await db.query(`select qty, price from market_trade where buyer_id=$1`, [trader.id]);
  const bought = trades.reduce((sum, row) => sum + Number(row.qty), 0) - before;
  assert.equal(bought, 1, `Expected exactly one unit bought, got ${bought}`);
  log('trade', { item: offer.type_key, droppedSeq: dropped.seq, droppedReply: dropped.reply, tradeRows: trades.length, unitsBought: bought });

  // —— 2. 停靠途中断线：开始停靠后链路中断，重连后已在站内 ——
  const docker = await makeCharacter(db, game, '断线泊客');
  docker.page = await open(browser, url, docker, errors);
  await docker.page.locator('[data-guide=undock]').click();
  await docker.page.locator('.hud').waitFor();
  const dockShip = await waitFor('docker in space', () => {
    const shipId = game.sessions.get(docker.id)?.shipId;
    return shipId && locate(shipId) && shipId;
  });
  const stationEntity = [...locate(dockShip).sys.entities.values()].find((entity) => entity.kind === 'celestial' && entity.celestial === 'station'
    && dist(entity.pos, locate(dockShip).ship.pos) < 30_000);
  assert.ok(stationEntity, 'No station next to the undock point');
  const overview = docker.page.locator('[data-xj-window=overview]');
  await overview.getByRole('button', { name: '航行', exact: true }).click();
  await overview.locator(`[data-entity-id="${stationEntity.id}"]`).click();
  await docker.page.locator('[data-xj-window=selected]').getByRole('button', { name: /^停靠/ }).click();
  await waitFor('docking started', () => locate(dockShip)?.ship.transit?.kind === 'dock' || game.sessions.get(docker.id)?.dockedStationId != null);
  game.sessions.get(docker.id).ws.terminate();
  await waitFor('docker disconnected', () => !game.sessions.has(docker.id) || game.sessions.get(docker.id).closed);
  await waitFor('docker reconnected', () => game.sessions.has(docker.id) && !game.sessions.get(docker.id).closed, 40_000);
  await docker.page.locator('[data-guide=undock]').waitFor({ timeout: 20_000 });
  const docked = await pilotedShip(db, docker.id);
  assert.ok(docked.station_id != null && docked.id === dockShip, 'The ship should be docked after reconnecting');
  assert.equal(game.sessions.get(docker.id).dockedStationId, docked.station_id);
  log('dock', { shipId: dockShip, stationId: docked.station_id });

  // —— 3. 作战中链路中断：断线方的船留在战场继续受战斗规则处理，重连后接回同一艘船；舰损只结算一次 ——
  const pilots = [];
  for (const [index, name] of ['断线苍隼', '断线赤隼'].entries()) pilots.push(await armInNullSec(db, game, await makeCharacter(db, game, name), index));
  const losses = [];
  game.events.on('shipDestroyed', ({ shipId }) => { if (pilots.some((pilot) => pilot.shipId === shipId)) losses.push(shipId); });
  for (const pilot of pilots) {
    pilot.page = await open(browser, url, pilot, errors);
    await pilot.page.locator('.hud').waitFor();
  }
  await waitFor('both fighters in space', () => pilots.every((pilot) => locate(pilot.shipId)));
  for (const [self, foe] of [[pilots[0], pilots[1]], [pilots[1], pilots[0]]]) {
    const view = self.page.locator('[data-xj-window=overview]');
    await view.getByRole('button', { name: '战斗', exact: true }).click();
    const row = view.locator(`[data-entity-id="${foe.shipId}"]`);
    await row.click({ modifiers: ['Control'] });
    await waitFor('lock', () => locate(self.shipId)?.ship.locks.some((lock) => lock.targetId === foe.shipId && lock.doneAt <= locate(self.shipId).sys.time));
    await row.click();
    for (const weapon of await self.page.getByRole('button', { name: /基础伤害/ }).all()) await weapon.click();
  }
  const [lost, shooter] = pilots;
  const hpOf = (shipId) => { const hp = locate(shipId)?.ship.hp; return hp ? hp.shield + hp.armor + hp.structure : 0; };
  await waitFor('exchange under way', () => hpOf(lost.shipId) < locate(lost.shipId).ship.hpMax.shield + locate(lost.shipId).ship.hpMax.armor + locate(lost.shipId).ship.hpMax.structure);
  const hpAtDrop = hpOf(lost.shipId);
  game.sessions.get(lost.id).ws.terminate();
  await waitFor('fighter disconnected', () => !game.sessions.has(lost.id));
  assert.equal(game.linger.has(lost.shipId), false, 'Link loss must not start the logoff linger');
  await waitFor('disconnected ship keeps taking fire', () => hpOf(lost.shipId) < hpAtDrop || losses.length > 0, 20_000);
  log('combatGrace', { shipId: lost.shipId, hpAtDrop, hpDuringGrace: hpOf(lost.shipId), shooter: shooter.shipId });
  await waitFor('fighter reconnected', () => game.sessions.has(lost.id), 40_000);
  const seat = game.sessions.get(lost.id).shipId;
  assert.ok(seat === lost.shipId || losses.includes(lost.shipId), 'Reconnected pilot must return to the same ship unless it was destroyed');
  await waitFor('one ship destroyed', () => losses.length > 0, 240_000);
  await new Promise((done) => setTimeout(done, 3_000));
  const destroyed = losses[0];
  const wrecks = await db.query(`select count(*)::int as n from wreck where origin=$1`, [`ship:${destroyed}`]);
  assert.equal(losses.length, 1);
  assert.equal(wrecks[0].n, 1, 'Exactly one wreck for the destroyed ship');
  log('combat', { reconnectedSeat: seat, destroyed, wrecks: wrecks[0].n });
  assert.deepEqual(errors, []);
  log('result', { ok: true });
} catch (error) {
  // 失败诊断：打印各页面的菜单按钮、已打开的窗口和可见文字开头
  for (const context of browser?.contexts() ?? []) for (const page of context.pages()) {
    if (page.isClosed()) continue;
    const menu = await page.locator('.sidemenu button').allInnerTexts().catch(() => []);
    const windows = await page.locator('[data-xj-window]').evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-xj-window'))).catch(() => []);
    console.log('Page at failure', JSON.stringify({ menu, windows, text: (await page.locator('body').innerText().catch(() => '')).slice(0, 400) }));
  }
  throw error;
} finally {
  try { await browser?.close(); } finally { await close(); }
}
