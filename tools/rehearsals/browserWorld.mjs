import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { preview } from 'vite';
import { openDb } from '../../server/src/db/db';
import { GameServer } from '../../server/src/game';

export async function startBrowserWorld(pack, map) {
  assert.ok(process.env.DATABASE_URL, 'Set DATABASE_URL to a fresh PostgreSQL database on loopback');
  const databaseUrl = new URL(process.env.DATABASE_URL);
  assert.ok(['postgres:', 'postgresql:'].includes(databaseUrl.protocol));
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(databaseUrl.hostname));
  const db = await openDb({ kind: 'postgres', url: databaseUrl.href });
  let game, vite;
  async function close() {
    try {
      // The upstream shuts down its WebSockets before the preview drains its connections.
      await game?.shutdown();
    } finally {
      if (vite?.httpServer) await new Promise((done) => vite.httpServer.close(done));
      await db.close();
    }
  }
  try {
    const [before] = await db.query("select count(*)::int as count from information_schema.tables where table_schema='public'");
    assert.equal(before.count, 0, 'Expected a new, empty PostgreSQL database');
    game = new GameServer({ db, pack, map, port: 0, host: '127.0.0.1', prepareWorld: true, tickMs: 1000 });
    const port = await game.start();
    const base = `http://127.0.0.1:${port}`;
    const outDir = process.env.XJ_M8_CLIENT_DIST;
    vite = await preview({ root: resolve('client'), configFile: resolve('client/vite.config.ts'), logLevel: 'error',
      ...(outDir ? { build: { outDir: resolve(outDir) } } : {}),
      preview: { host: '127.0.0.1', port: 0, proxy: { '/api': base, '/status': base, '/ws': { target: base, ws: true } } } });
    return { db, game, url: `http://127.0.0.1:${vite.httpServer.address().port}`, close };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function launchChrome() {
  const modulePath = process.env.XJ_M8_PLAYWRIGHT_MODULE;
  const { chromium } = await import(modulePath ? pathToFileURL(resolve(modulePath)).href : 'playwright');
  const args = ['--enable-unsafe-webgpu'];
  if (process.platform === 'win32') args.push('--use-angle=d3d11');
  return chromium.launch({ channel: 'chrome', headless: true, args });
}

export async function signIn(browser, url, pilot, browserErrors) {
  const page = await browser.newPage({ viewport: { width: 1540, height: 1080 } });
  page.on('pageerror', (error) => browserErrors.push(error.message));
  page.setDefaultTimeout(15_000);
  await page.goto(url);
  await page.getByPlaceholder('用户名').fill(pilot.username);
  await page.locator('#pilot-pass').fill(pilot.password);
  await page.locator('#pilot-pass').press('Enter');
  await page.locator('.neocom-pilot').filter({ hasText: pilot.name }).waitFor();
  return page;
}

/** Low-frequency windows live in the system drawer, with the same guide key. */
export async function setMenuWindow(page, key, open = true) {
  const button = page.locator(`.sidemenu [data-guide="${key}"]`);
  if (!(await button.isVisible())) await page.locator('.neocom-brand').click();
  if ((await button.getAttribute('class')).split(' ').includes('active') !== open) await button.click();
  if (await page.locator('.neocom-drawer').isVisible()) await page.locator('.neocom-brand').click();
}

export async function waitFor(label, check, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await delay(200);
  }
  throw new Error(`Timed out waiting for ${label}`);
}
