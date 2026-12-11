import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { loadConfigPack } from '@xj/shared/config/pack';
import { loadStarMap } from '@xj/shared/world/starMap';
import { dist } from '@xj/shared/math/vec3';
import { hashPassword } from '../../server/src/auth/passwords';
import { insertAccount } from '../../server/src/db/repos/accountRepo';
import { createFittedShip, pilotedShip, updateShip } from '../../server/src/db/repos/shipRepo';
import { savePeriodic } from '../../server/src/missions/repo';
import { skillsOf } from '../../server/src/skills';
import { launchChrome, signIn, startBrowserWorld, waitFor } from './browserWorld.mjs';

const manual = process.argv.includes('--manual');
const exchangeOnly = process.argv.includes('--exchange-only');
const pack = loadConfigPack();
const map = loadStarMap();
const system = Object.values(map.systems).find((entry) =>
  entry.security <= 0 && map.regions[entry.regionId].zone === 'deepWild');
assert.ok(system, 'No null-security system in the star map');
const startingDistanceM = 5000;
const outputDir = process.env.XJ_M8_PVP_EVIDENCE_DIR;
const pilots = ['A', 'B'].map((seat) => {
  const fitting = pack.fittings[process.env[`XJ_M8_PVP_FIT_${seat}`] ?? 'fit_spear_std'];
  assert.ok(fitting, `Unknown pilot ${seat} fitting`);
  const hull = pack.ships[fitting.shipType];
  assert.ok(hull && !hull.npcOnly, `Pilot ${seat} needs a playable hull`);
  const password = manual ? process.env[`XJ_M8_PVP_PASSWORD_${seat}`] : randomBytes(16).toString('hex');
  assert.ok(password?.length >= 10, `Supply pilot ${seat}'s disposable password in XJ_M8_PVP_PASSWORD_${seat}`);
  const modules = [...fitting.modules, ...(fitting.rigs ?? [])].map((key) => pack.modules[key]);
  const cost = hull.basePrice + modules.reduce((sum, module) => sum + pack.items[module.key].basePrice, 0);
  return { seat, name: seat === 'A' ? '苍隼试航' : '赤隼试航', username: `pilot-${seat.toLowerCase()}@rehearsal.invalid`, password,
    fitting, hull, modules, cost, faction: hull.faction ?? 'xuanqiong' };
});
const training = {};
for (const pilot of pilots) {
  for (const item of [pilot.hull, ...pilot.modules]) {
    for (const { skill, level } of item.requiredSkills ?? []) training[skill] = Math.max(training[skill] ?? 0, level);
  }
}

async function preparePilot(db, game, pilot, index) {
  const account = await insertAccount(db, {
    username: pilot.username, passwordHash: await hashPassword(pilot.password), status: 'active', role: 'player',
  });
  const character = await game.characters.create(account.id, { name: pilot.name, faction: pilot.faction, background: 'military' });
  assert.ok(!('code' in character), 'Fixture character creation failed');
  const trained = await skillsOf(game).service.gmSetLevels(character.id, training);
  assert.equal(trained, null);
  const original = await pilotedShip(db, character.id);
  const at = Date.now();
  await savePeriodic(db, { character_id: character.id, kind: 'tutorial', period_start: 0,
    data: { step: pack.tutorial.length, done: true }, count: 0, claimed_at: null }, at);
  assert.ok(original?.station_id, 'The character must start in a station with access to their hangar');
  const ship = await createFittedShip(db, pack, {
    typeKey: pilot.hull.key, ownerId: character.id, pilotId: null, systemId: original.system_id,
    stationId: original.station_id, skin: pilot.faction, code: 'GM', at,
  });
  const slotCounts = { weapon: 0, active: 0, passive: 0, rig: 0 };
  for (const module of pilot.modules) {
    const itemId = await game.assets.grant(character.id, module.key, 1, original.station_id, 'GM');
    const kind = module.slotType;
    const result = await game.fitting.fit(character.id, ship.id, itemId, { kind, index: slotCounts[kind]++ });
    assert.equal(result, null, `${pilot.fitting.key} could not fit ${module.key}: ${JSON.stringify(result)}`);
  }
  const boarded = await game.fitting.board(character.id, ship.id);
  assert.equal(boarded, null, `${pilot.fitting.key} could not board: ${JSON.stringify(boarded)}`);
  await updateShip(db, ship.id, {
    system_id: system.id, station_id: null, space_state: 'active',
    pos_x: 10_000_000 + index * startingDistanceM, pos_y: 7_000_000, pos_z: -6_500_000,
  });
  return { ...pilot, characterId: character.id, shipId: ship.id };
}

async function fire(pilot, opponent, locate) {
  const overview = pilot.page.locator('[data-xj-window=overview]');
  await overview.getByRole('button', { name: '战斗', exact: true }).click();
  const row = overview.locator(`[data-entity-id="${opponent.shipId}"]`);
  await row.click({ modifiers: ['Control'] });
  await waitFor(`${pilot.seat} locked the other pilot`, () => {
    const place = locate(pilot);
    return place?.ship.locks.some((lock) => lock.targetId === opponent.shipId && lock.doneAt <= place.sys.time);
  });
  await row.click();
  const weapons = pilot.page.getByRole('button', { name: /基础伤害/ });
  assert.ok(await weapons.count(), `No visible weapons for seat ${pilot.seat}`);
  for (const weapon of await weapons.all()) await weapon.click();
  await waitFor(`${pilot.seat} fired from the browser controls`, () =>
    locate(pilot)?.ship.modules.some((module) => module.active && module.targetId === opponent.shipId));
}

const { db, game, url, close } = await startBrowserWorld(pack, map);
let browser;
const log = (event, detail) => console.log(JSON.stringify({ event, at: new Date().toISOString(), ...detail }));
try {
  const seats = [];
  for (const [index, pilot] of pilots.entries()) seats.push(await preparePilot(db, game, pilot, index));
  log('fixture', { mode: manual ? 'manual-fixture' : 'automated-browsers', exchangeOnly, url, pack: pack.version,
    system: { id: system.id, name: system.name }, startingDistanceM, training,
    seats: seats.map(({ seat, name, username, characterId, shipId, fitting, cost }) =>
      ({ seat, name, username, characterId, shipId, fitting: fitting.key, cost })) });
  const losses = [];
  game.events.on('shipDestroyed', ({ shipId, attackers }) => {
    if (!seats.some((seat) => seat.shipId === shipId)) return;
    const loss = { shipId, attackers, destroyedAt: new Date().toISOString() };
    losses.push(loss);
    log('loss', loss);
  });
  const locate = (seat) => game.universe.locate(seat.shipId);

  if (manual) {
    const terminal = createInterface({ input: process.stdin, output: process.stdout });
    try {
      await terminal.question('完成对抗并核对重登后按 Enter 保存结果并关闭本机演练。\n');
    } finally {
      terminal.close();
    }
  } else {
    browser = await launchChrome();
    const browserErrors = [];
    await Promise.all(seats.map(async (seat) => {
      seat.page = await signIn(browser, url, seat, browserErrors);
      await seat.page.locator('.hud').waitFor();
    }));
    const [a, b] = seats;
    const places = await waitFor('two separate browser sessions in space', () => {
      const placed = seats.map(locate);
      return placed.every(Boolean) && placed;
    });
    assert.equal(places[0].sys, places[1].sys);
    assert.equal(places[0].sys.rewardBand(), 'null');
    assert.ok(Math.abs(dist(places[0].ship.pos, places[1].ship.pos) - startingDistanceM) < 1);
    const initialHealth = places.map(({ ship }) => ship.hp.shield + ship.hp.armor + ship.hp.structure);
    await Promise.all([fire(a, b, locate), fire(b, a, locate)]);
    await waitFor('each browser dealt damage to the other ship', () => seats.every((seat, index) => {
      const hp = locate(seat)?.ship.hp;
      return hp && hp.shield + hp.armor + hp.structure < initialHealth[index];
    }));
    log('exchange', { bothBrowsersFired: true, bothShipsDamaged: true });
    if (outputDir) {
      await mkdir(outputDir, { recursive: true });
      await Promise.all(seats.map(({ seat, page }) => page.screenshot({ path: resolve(outputDir, `pilot-${seat}-exchange.png`) })));
    }
    if (!exchangeOnly) {
      await waitFor('settled pilot ship loss', () => losses.length > 0, 180_000);
      for (const seat of seats) {
        await seat.page.close();
        seat.page = await signIn(browser, url, seat, browserErrors);
        await waitFor(`${seat.seat} regained the persisted ship after sign-in`, async () => {
          const settled = await pilotedShip(db, seat.characterId);
          return settled && game.sessions.get(seat.characterId)?.shipId === settled.id;
        });
      }
    }
    assert.deepEqual(browserErrors, []);
  }

  const wrecks = await db.query('select origin, ship_type_key from wreck where origin=any($1::text[]) order by origin',
    [seats.map(({ shipId }) => `ship:${shipId}`)]);
  assert.equal(wrecks.length, losses.length);
  const seated = await Promise.all(seats.map(async ({ seat, characterId, shipId }) => {
    const ship = await pilotedShip(db, characterId);
    if (!manual && losses.some((loss) => loss.shipId === shipId)) assert.equal(ship?.type_key, pack.clones.capsule.typeKey);
    return { seat, shipId: ship?.id, type: ship?.type_key };
  }));
  log('result', { losses, wrecks, seated });
} finally {
  try {
    await browser?.close();
  } finally {
    await close();
  }
}
