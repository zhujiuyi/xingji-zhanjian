import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { loadConfigPack } from '@xj/shared/config/pack';
import { STRUCTURE_STATE_NAME } from '@xj/shared/structure/types';
import { loadStarMap } from '@xj/shared/world/starMap';
import { hashPassword } from '../../server/src/auth/passwords';
import { corpOf } from '../../server/src/corp';
import { insertAccount } from '../../server/src/db/repos/accountRepo';
import { createItem } from '../../server/src/db/repos/itemRepo';
import { pilotedShip } from '../../server/src/db/repos/shipRepo';
import { addBalance } from '../../server/src/db/repos/walletRepo';
import { factionOf } from '../../server/src/faction';
import { savePeriodic } from '../../server/src/missions/repo';
import { structuresOf } from '../../server/src/structure';
import { controlOf } from '../../server/src/territory';
import { gmNationFound } from '../../server/src/tools/gmWar';
import { clearGuards } from '../../server/test/warHelpers';
import { launchChrome, signIn, startBrowserWorld, waitFor } from './browserWorld.mjs';

const pack = loadConfigPack();
const map = loadStarMap();
const evidence = process.env.XJ_M8_NATION_EVIDENCE_DIR;
const { db, game, url, close } = await startBrowserWorld(pack, map);
let browser, page;
const errors = [];

async function pilot(name, username, corpName, ticker) {
  const password = randomBytes(16).toString('hex');
  const account = await insertAccount(db, { username, passwordHash: await hashPassword(password), status: 'active', role: 'player' });
  const character = await game.characters.create(account.id, { name, background: 'military', faction: 'xuanqiong' });
  assert.ok(!('code' in character), 'Fixture character could not be created');
  await factionOf(game).service.gmGrant(character.id, pack.faction.rankThresholds[pack.nation.minLeaderRank]);
  await addBalance(db, 'character', character.id, pack.corp.createFee, 'F10');
  await savePeriodic(db, { character_id: character.id, kind: 'tutorial', period_start: 0,
    data: { step: pack.tutorial.length, done: true }, count: 0, claimed_at: null }, game.now());
  const organization = await corpOf(game).create(character.id, { name: corpName, ticker });
  assert.ok(!('code' in organization) && organization.corp, 'Fixture corporation could not be created');
  return { id: character.id, name, username, password, corpId: organization.corp.id, corpName };
}

async function openAs(actor) {
  await page?.close();
  page = await signIn(browser, url, actor, errors);
  const closeSummary = page.locator('.offline-summary').getByRole('button', { name: '×', exact: true });
  await closeSummary.waitFor({ timeout: 1500 }).catch((error) => {
    if (error.name !== 'TimeoutError') throw error;
  });
  if (await closeSummary.isVisible()) await closeSummary.click();
}

async function windowFor(key, id) {
  const button = page.locator(`.sidemenu [data-guide="${key}"]`);
  if (!(await button.getAttribute('class'))?.split(' ').includes('active')) await button.click();
  const window = page.locator(`[data-xj-window="${id}"]`);
  await window.waitFor();
  return window;
}

async function nationPanel() {
  const panel = await windowFor('faction', 'faction-m4');
  await panel.getByRole('button', { name: '玩家势力', exact: true }).click();
  return panel;
}

async function snapshot(name) {
  if (!evidence) return;
  await mkdir(evidence, { recursive: true });
  await page.screenshot({ path: resolve(evidence, `${name}.png`) });
}

try {
  const founder = await pilot('白砾立旗', 'founder@rehearsal.invalid', '白砾同盟军团', 'BF');
  const vassal = await pilot('青岩入盟', 'vassal@rehearsal.invalid', '青岩边民军团', 'QR');
  const control = controlOf(game);
  const planet = Object.values(map.planets).find((candidate) => {
    const system = map.systems[candidate.systemId];
    return system.band !== 'high' && !control.isLocked(system.id) && control.planetController(candidate.id) == null;
  });
  assert.ok(planet);
  await clearGuards(game, planet.id);
  const position = structuresOf(game).slotPos(planet.id, null, 0);
  const ship = await pilotedShip(db, founder.id);
  await db.query("update ship set type_key='tieduo', station_id=null, system_id=$2, space_state='active', pos_x=$3, pos_y=$4, pos_z=$5 where id=$1",
    [ship.id, planet.systemId, position.x + 3000, position.y, position.z]);
  const coreType = pack.nation.coreStructureType;
  const kitType = pack.structureTypes[coreType].kitItem;
  const cargo = { ownerId: founder.id, locationType: 'cargo', locationId: ship.id };
  const kit = await createItem(db, { ...cargo, typeKey: kitType, quantity: 1 }, 'GM');
  const fuel = 120;
  await createItem(db, { ...cargo, typeKey: pack.structure.fuelItem, quantity: fuel }, 'GM');
  console.log('Fixture', JSON.stringify({ pack: pack.version, planet: planet.name, planetId: planet.id, fuel }));

  browser = await launchChrome();
  await openAs(founder);
  let panel = await nationPanel();
  await panel.locator('.row').filter({ hasText: '星球编号' }).getByRole('textbox').fill(String(planet.id));
  await panel.getByRole('button', { name: '预览建国' }).click();
  await panel.getByText('条件满足：在该星球设施位部署势力核心套件即可开始').waitFor();
  await snapshot('founding-preview');
  await panel.locator('.win-title').getByRole('button', { name: '×', exact: true }).click();

  const inventory = await windowFor('inventory', 'inventory-m1');
  await inventory.getByText(pack.names[kitType] ?? kitType, { exact: true }).first().click({ button: 'right' });
  await page.getByText('部署…', { exact: true }).click();
  const dialog = page.locator('.inv-dialog');
  await dialog.locator('select').selectOption(String(planet.id));
  const slot = dialog.getByText('星球设施位 1', { exact: true });
  await slot.waitFor();
  assert.equal(await slot.locator('..').getAttribute('title'), '', 'No-owner core site was blocked by structure slots');
  await slot.click();
  await dialog.getByRole('button', { name: '确认部署' }).click();
  const founding = await waitFor('deployed core receipt', async () =>
    (await db.query("select structure_id from nation_founding where corp_id=$1 and status='deploying'", [founder.corpId]))[0]);
  assert.deepEqual(await db.query('select id from item where id=$1', [kit.id]), []);
  await snapshot('core-deploying');
  await dialog.getByRole('button', { name: '打开建筑管理' }).click();
  const building = page.locator('[data-xj-window=structure-m5]');
  await building.getByRole('button', { name: '加入', exact: true }).click();
  await waitFor('fuel loaded from the browser', async () =>
    (await db.query('select fuel from structure where id=$1', [founding.structure_id]))[0]?.fuel === fuel);

  const nationId = await gmNationFound(game, founder.id);
  assert.ok(nationId);
  const key = `pf:${nationId}`;
  const [realm] = await db.query('select name,status,founding_kind,core_structure_id,core_planet_id from player_faction where id=$1', [nationId]);
  assert.deepEqual({ status: realm.status, kind: realm.founding_kind, core: realm.core_structure_id, planet: realm.core_planet_id },
    { status: 'active', kind: 'unowned', core: founding.structure_id, planet: planet.id });
  assert.equal(control.planetController(planet.id), key);
  assert.deepEqual(await db.query('select controller_key from planet_state where planet_id=$1', [planet.id]), [{ controller_key: key }]);
  const [core] = await db.query('select state,fuel from structure where id=$1', [founding.structure_id]);
  assert.deepEqual(core, { state: 'online', fuel });
  await building.getByText(STRUCTURE_STATE_NAME.online, { exact: true }).waitFor();
  await snapshot('core-online');
  console.log('Established from a browser-deployed core after the GM timer advance', JSON.stringify({ nationId, realm, core }));

  await openAs(vassal);
  panel = await nationPanel();
  await panel.locator('.row').filter({ hasText: '势力编号' }).getByRole('textbox').fill(String(nationId));
  await panel.getByRole('button', { name: '本军团申请加入' }).click();
  await waitFor('vassal application', async () => (await db.query(
    "select id from nation_application where faction_id=$1 and corp_id=$2 and status='open'", [nationId, vassal.corpId]))[0]);

  await openAs(founder);
  panel = await nationPanel();
  await panel.getByRole('button', { name: '组织', exact: true }).click();
  await panel.locator('.row').filter({ hasText: vassal.corpName }).getByRole('button', { name: '批准', exact: true }).click();
  await waitFor('vassal membership', async () => (await db.query(
    "select corp_id from nation_corp where faction_id=$1 and corp_id=$2 and role='vassal'", [nationId, vassal.corpId]))[0]);
  await panel.getByRole('row').filter({ hasText: vassal.corpName }).getByText('附庸军团', { exact: true }).waitFor();
  await snapshot('vassal-approved');

  await openAs(vassal);
  panel = await nationPanel();
  await panel.getByRole('button', { name: '组织', exact: true }).click();
  await panel.getByRole('row').filter({ hasText: vassal.corpName }).getByText('附庸军团', { exact: true }).waitFor();
  assert.deepEqual(await db.query('select loyalty from character where id=$1', [vassal.id]), [{ loyalty: key }]);
  assert.deepEqual(errors, []);
  console.log('Vassal membership persisted across browser sign-in', JSON.stringify({ nationId, corpId: vassal.corpId }));
} catch (error) {
  if (page && !page.isClosed()) await snapshot('failure');
  throw error;
} finally {
  try {
    await browser?.close();
  } finally {
    await close();
  }
}
