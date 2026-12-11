import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { loadConfigPack } from '@xj/shared/config/pack';
import { loadStarMap } from '@xj/shared/world/starMap';
import { hashPassword } from '../../server/src/auth/passwords';
import { insertAccount } from '../../server/src/db/repos/accountRepo';
import { pilotedShip } from '../../server/src/db/repos/shipRepo';
import { addBalance, balanceOf, walletKeyOf } from '../../server/src/db/repos/walletRepo';
import { factionOf } from '../../server/src/faction';
import { savePeriodic } from '../../server/src/missions/repo';
import { launchChrome, signIn, startBrowserWorld, waitFor } from './browserWorld.mjs';

const pack = loadConfigPack();
const map = loadStarMap();
const pilot = { name: '并星演练官', username: 'fleet-pilot@rehearsal.invalid', password: randomBytes(16).toString('hex') };
const groupName = '并星协同行军';
const outputDir = process.env.XJ_M8_FLEET_EVIDENCE_DIR;
const { db, game, url, close } = await startBrowserWorld(pack, map);
const log = (event, detail) => console.log(JSON.stringify({ event, at: new Date().toISOString(), ...detail }));
let browser, page;
try {
  const account = await insertAccount(db, {
    username: pilot.username, passwordHash: await hashPassword(pilot.password), status: 'active', role: 'player',
  });
  const character = await game.characters.create(account.id, { name: pilot.name, background: 'military', faction: 'xuanqiong' });
  assert.ok(!('code' in character));
  const at = Date.now();
  const initialBalance = 1_000_000;
  const rank = 5;
  await factionOf(game).service.gmGrant(character.id, pack.faction.rankThresholds[rank]);
  await addBalance(db, 'character', character.id, initialBalance, 'F10', undefined, at);
  await savePeriodic(db, { character_id: character.id, kind: 'tutorial', period_start: 0,
    data: { step: pack.tutorial.length, done: true }, count: 0, claimed_at: null }, at);
  const ship = await pilotedShip(db, character.id);
  const home = map.systems[ship.system_id];
  const target = home.gateIds.map((gate) => map.systems[map.gates[gate].destSystemId])
    .find((system) => system.regionId === home.regionId && system.band === 'high');
  assert.ok(target, 'Expected a nearby high-security system in the starting region');
  log('fixture', { pack: pack.version, characterId: character.id, rank, initialBalance, station: map.stations[ship.station_id].name,
    target: target.name });

  const fleets = () => db.query('select id, name, commander_id, status, system_id, next_system_id, next_arrive_at, orders from fleet where owner_id=$1 and owner_type=$2 order by id',
    [character.id, 'character']);
  const membership = () => db.query('select member.fleet_id from fleet_group g join fleet_group_member member on member.group_id=g.id where g.owner_id=$1 and g.name=$2 order by member.fleet_id',
    [character.id, groupName]);
  const snapshot = async (name) => {
    if (!outputDir) return;
    await mkdir(outputDir, { recursive: true });
    await page.screenshot({ path: resolve(outputDir, `${name}.png`) });
  };
  const browserErrors = [];
  browser = await launchChrome();
  page = await signIn(browser, url, pilot, browserErrors);
  const military = () => page.locator('[data-xj-window=military-m3]');
  const openMilitary = async () => {
    const menu = page.locator('.sidemenu [data-guide=military]');
    if (!(await menu.getAttribute('class'))?.split(' ').includes('active')) await menu.click();
    await military().getByRole('button', { name: '船坞雇佣', exact: true }).waitFor();
  };
  const openStrategic = async () => {
    const menu = page.locator('.sidemenu').getByRole('button', { name: '战略', exact: true });
    if (!(await menu.getAttribute('class'))?.split(' ').includes('active')) await menu.click();
    await page.locator('.map-root').waitFor();
  };
  await openMilitary();
  await military().getByRole('button', { name: '船坞雇佣', exact: true }).click();
  await military().getByText('梭镖', { exact: true }).click();
  for (const expected of [1, 2]) {
    await military().getByRole('button', { name: '雇佣', exact: true }).click();
    await waitFor(`${expected} fleet(s) created in shipyard`, async () => (await fleets()).length === expected);
  }
  await military().getByRole('button', { name: '指挥官', exact: true }).click();
  await military().getByRole('button', { name: /^招募（付首日/ }).first().click();
  const commander = await waitFor('first paid commander', async () => {
    const [hired] = await db.query('select id, name from npc_commander where owner_id=$1', [character.id]);
    return hired;
  });
  await military().getByRole('button', { name: '舰队', exact: true }).click();
  const commanderSelect = military().locator('select').filter({ has: page.locator(`option[value="${commander.id}"]`) });
  await commanderSelect.selectOption(String(commander.id));
  const assigned = await waitFor('commander assigned to one fleet', async () => {
    const owned = await fleets();
    return owned.some((fleet) => fleet.commander_id === commander.id) && owned;
  });
  await military().getByRole('button', { name: '舰队群', exact: true }).click();
  await military().getByLabel('群名').fill(groupName);
  for (const fleet of assigned) await military().getByRole('checkbox', { name: fleet.name, exact: true }).check();
  await military().getByRole('button', { name: '保存舰队群' }).click();
  await military().getByText(`${groupName} · 2 支舰队`).waitFor();
  assert.deepEqual(await membership(), assigned.map(({ id }) => ({ fleet_id: id })));
  const bills = await db.query("select amount from wallet_ledger where wallet_key=$1 and code='S10' order by id",
    [walletKeyOf('character', character.id)]);
  const balance = await balanceOf(db, 'character', character.id);
  assert.equal(bills.length, 3);
  assert.ok(bills.every(({ amount }) => amount < 0));
  assert.equal(initialBalance - balance, -bills.reduce((sum, { amount }) => sum + amount, 0));
  await snapshot('fleet-group');
  log('recruited', { fleetIds: assigned.map(({ id }) => id), commander, bills, balance });

  await military().locator('.win-title').getByRole('button', { name: '×', exact: true }).click();
  await openStrategic();
  await page.locator('.map-root').getByLabel('舰队群').selectOption({ label: groupName });
  await page.getByText('已选 2 支舰队', { exact: true }).waitFor();
  const search = page.getByPlaceholder(/^搜索星系、星域、空间站/);
  await search.fill(target.name);
  await page.locator('.map-results').getByText(target.name, { exact: true }).click();
  await page.getByLabel('协同到达').check();
  await page.getByRole('spinbutton').fill('2');
  await page.getByRole('button', { name: '移动', exact: true }).click();
  const canvas = page.locator('canvas.map-labels');
  // 搜索命中后镜头移到星系中心，再在真实地图上点目标。
  await delay(1000);
  const canvasBounds = await canvas.boundingBox();
  assert.ok(canvasBounds);
  await canvas.click({ position: { x: canvasBounds.width / 2, y: canvasBounds.height / 2 } });
  const moving = await waitFor('both fleets marching to the selected system', async () => {
    const owned = await fleets();
    return owned.length === 2 && owned.every((fleet) => fleet.status === 'marching' && fleet.next_system_id === target.id) && owned;
  });
  assert.equal(moving[0].next_arrive_at, moving[1].next_arrive_at);
  const arrival = moving[0].next_arrive_at;
  assert.ok(Number.isFinite(arrival) && arrival > Date.now());
  await snapshot('fleet-marching');
  log('march', { arrival: new Date(arrival).toISOString(), target: target.name, fleets: moving });

  await page.close();
  page = await signIn(browser, url, pilot, browserErrors);
  await openMilitary();
  await military().getByRole('button', { name: '舰队群', exact: true }).click();
  await military().getByText(`${groupName} · 2 支舰队`).waitFor();
  await military().locator('.win-title').getByRole('button', { name: '×', exact: true }).click();
  await openStrategic();
  await page.locator('.map-root').getByLabel('舰队群').selectOption({ label: groupName });
  await page.getByText('已选 2 支舰队', { exact: true }).waitFor();
  const arrived = await waitFor('both fleets landed at the selected system on the server clock', async () => {
    const owned = await fleets();
    return owned.length === 2 && owned.every((fleet) => fleet.system_id === target.id && fleet.next_system_id == null) && owned;
  }, Math.max(30_000, arrival - Date.now() + 30_000));
  const completed = page.locator('.map-fleet.sel').filter({ hasText: target.name }).filter({ hasNotText: '行军' });
  await waitFor('the strategic UI shows both fleets arrived', async () => (await completed.count()) === 2);
  assert.deepEqual(await membership(), assigned.map(({ id }) => ({ fleet_id: id })));
  assert.deepEqual(browserErrors, []);
  await snapshot('fleet-arrived');
  log('result', { arrived, target: target.name, balance });
} catch (error) {
  if (page && !page.isClosed()) {
    console.error('Browser state', (await page.locator('body').innerText()).slice(0, 2400));
  }
  throw error;
} finally {
  try {
    await browser?.close();
  } finally {
    await close();
  }
}
