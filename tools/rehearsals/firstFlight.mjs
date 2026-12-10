import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import { preview } from 'vite';
import { openDb } from '../../server/src/db/db';
import { GameServer } from '../../server/src/game';
import { anomalyOf } from '../../server/src/anomaly';
import { initWorld } from '../../server/src/world/initWorld';
import { loadConfigPack } from '@xj/shared/config/pack';
import { loadStarMap } from '@xj/shared/world/starMap';
import { dist } from '@xj/shared/math/vec3';

// Run from the repository root against a disposable PostgreSQL database.
const databaseUrl = process.env.DATABASE_URL;
assert.ok(databaseUrl, 'Set DATABASE_URL to a fresh, disposable PostgreSQL database');
const playwrightModule = process.env.XJ_M8_PLAYWRIGHT_MODULE;
const { chromium } = await import(playwrightModule ? pathToFileURL(resolve(playwrightModule)).href : 'playwright');
const map = loadStarMap();
const pack = loadConfigPack();
const gmEmail='m8-admin@rehearsal.invalid';
const gmPassword=randomBytes(20).toString('hex');
const db = await openDb({ kind: 'postgres', url: databaseUrl });
let game, browser, vite, lagProxy;
const observed=[];
const errors=[];
try{
  const [before] = await db.query("select count(*)::int as count from information_schema.tables where table_schema='public'");
  assert.equal(before.count, 0, 'Expected a fresh database');
  const seed=await initWorld(db,map,{gmEmail,gmPassword});
  assert.equal(seed.systems,Object.keys(map.systems).length);
  const repeated=await initWorld(db,map,{gmEmail,gmPassword});
  assert.equal(repeated.systems,0);
  assert.equal(repeated.regions,0);
  assert.equal(repeated.gmCreated,false);
  assert.deepEqual(await db.query('select count(*)::int as count from invite_code'),[{count:0}]);
  game=new GameServer({db,pack,map,port:0,host:'127.0.0.1',prepareWorld:true,tickMs:1000,log:line=>{
    if(/(出错|错误|失败)/.test(line))console.log('Game log',line);
  }});
  const port=await game.start();
  const [{opened}]=await db.query("select value as opened from server_state where key='server_opened_at'");
  const [{ships}]=await db.query("select count(*)::int as ships from fleet");
  const [{players}]=await db.query("select count(*)::int as players from character");
  const [{migration}]=await db.query("select max(version) as migration from schema_migrations");
  assert.equal(players,0);
  assert.ok(ships>0&&opened>0);
  console.log('Fresh PostgreSQL',JSON.stringify({systems:seed.systems,fleets:ships,migration,pack:pack.version}));
  const base='http://127.0.0.1:'+port;
  const rtt=Number(process.env.XJ_M8_RTT_MS??0);
  let wsUrl=base.replace('http','ws');
  if(rtt>0){
    lagProxy=new WebSocketServer({host:'127.0.0.1',port:0});
    await new Promise((resolve,reject)=>{lagProxy.once('listening',resolve);lagProxy.once('error',reject);});
    lagProxy.on('connection',(client,req)=>{
      const upstream=new WebSocket(wsUrl+req.url);
      const waiting=[];
      const timer=new Set();
      const delayed=(fn)=>{
        const task=setTimeout(()=>{timer.delete(task);fn();},rtt/2);
        timer.add(task);
      };
      client.on('message',(data,binary)=>delayed(()=>{
        if(upstream.readyState===WebSocket.OPEN)upstream.send(data,{binary});
        else if(upstream.readyState===WebSocket.CONNECTING)waiting.push({data,binary});
      }));
      upstream.on('open',()=>waiting.splice(0).forEach(({data,binary})=>upstream.send(data,{binary})));
      upstream.on('message',(data,binary)=>delayed(()=>{
        if(client.readyState===WebSocket.OPEN)client.send(data,{binary});
      }));
      client.on('close',()=>{for(const id of timer)clearTimeout(id);upstream.terminate();});
      upstream.on('close',()=>client.terminate());
      upstream.on('error',()=>client.terminate());
      client.on('error',()=>upstream.terminate());
    });
    console.log('WebSocket test proxy configured',rtt,'ms round trip');
  }
  const admin=await fetch(base+'/api/gm/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email:gmEmail,password:gmPassword})});
  assert.equal(admin.status,200);
  const cookie=admin.headers.get('set-cookie').split(';')[0];
  const act=async(action)=>{
    const r=await fetch(base+'/api/gm/action',{method:'POST',headers:{cookie,'Content-Type':'application/json'},body:JSON.stringify({action,requestKey:randomUUID().replaceAll('-','')})});
    const value=await r.json();
    assert.equal(r.status,200,action.kind+' returned '+r.status+' '+String(value.code??''));
    return value;
  };
  vite=await preview({root:resolve('client'),configFile:resolve('client/vite.config.ts'),logLevel:'error',
    preview:{host:'127.0.0.1',port:0,proxy:{'/api':{target:base},'/status':base,'/ws':{target:lagProxy?'ws://127.0.0.1:'+lagProxy.address().port:wsUrl,ws:true}}}});
  const url='http://127.0.0.1:'+vite.httpServer.address().port;
  const forceWebGL = process.env.XJ_M8_WEBGL === '1';
  const chromeArgs = process.platform === 'win32' ? ['--use-angle=d3d11'] : [];
  if (!forceWebGL) chromeArgs.push('--enable-unsafe-webgpu');
  browser=await chromium.launch({channel:'chrome',headless:true,args:chromeArgs});
  const pilots=[];
  for(const [index,name] of ['启星领航员','启星僚舰长'].entries()){
    const email='pilot'+index+'@rehearsal.invalid',password=randomBytes(16).toString('hex');
    const code=(await act({kind:'issueInvite'})).oneTimeValue;
    assert.ok(code);
    const page=await browser.newPage({viewport:{width:1540,height:1080}});
    if (forceWebGL) await page.addInitScript(() => Object.defineProperty(navigator, 'gpu', { value: undefined }));
    observed.push(page);
    page.setDefaultTimeout(15000);
    page.on('pageerror',err=>{errors.push(err.message);console.log('Browser exception',err.message);});
    page.on('response',r=>{
      if(r.status()>=400&&new URL(r.url()).pathname.startsWith('/api/'))console.log('Game API',new URL(r.url()).pathname,r.status());
    });
    await page.goto(url);
    await page.getByRole('button',{name:'注册',exact:true}).click();
    await page.getByPlaceholder('邮箱').fill(email);
    await page.getByPlaceholder('密码（至少 10 位）').fill(password);
    await page.getByPlaceholder('邀请码').fill(code);
    await page.getByPlaceholder('邀请码').press('Enter');
    await page.getByText('注册成功，等待管理员激活后即可登录').waitFor();
    const [account]=await db.query('select id,status from account where email=$1',[email]);
    assert.equal(account.status,'pending');
    await act({kind:'activate',accountId:account.id});
    await page.getByPlaceholder('密码',{exact:true}).press('Enter');
    await page.getByRole('heading',{name:'创建角色'}).waitFor();
    await page.locator('.login-box input[maxlength="12"]').fill(name);
    await page.getByRole('button',{name:/的身份出生/}).click();
    const menu=page.locator('.sidemenu');
    await menu.getByText(name,{exact:true}).waitFor();
    const [character]=await db.query('select id from character where name=$1',[name]);
    pilots.push({page,menu,id:character.id,name});
    console.log('Player registered, activated, created and loaded',index+1);
  }
  const [a,b]=pilots;
  const renderBackend = await a.page.locator('canvas[data-renderer]').getAttribute('data-renderer');
  assert.ok(forceWebGL ? renderBackend === 'WebGL2' : ['WebGPU', 'WebGL2'].includes(renderBackend));
  console.log('Game rendering backend', renderBackend);
  for(const p of pilots)await p.menu.getByRole('button',{name:'编队',exact:false}).click();
  await a.page.getByPlaceholder('队员角色名').fill(b.name);
  await a.page.locator('[data-xj-window="player-group"]').getByRole('button',{name:'邀请',exact:true}).click();
  await b.page.getByText(a.name+' 邀请你加入编队').waitFor();
  await b.page.locator('[data-xj-window="player-group"]').getByRole('button',{name:'接受',exact:true}).click();
  await a.page.locator('[data-xj-window="player-group"]').getByText(b.name,{exact:true}).waitFor();
  console.log('Both players enlisted through the real group window');
  for(const p of pilots){
    await p.page.getByRole('button',{name:'关闭编队'}).click();
    await p.menu.getByRole('button',{name:'任务',exact:true}).click();
    const missions=p.page.locator('[data-xj-window^="missions"]');
    await missions.getByRole('button',{name:'新手教程',exact:true}).click();
    await missions.getByRole('heading',{name:/苏醒|起航/}).waitFor();
    if(await missions.getByRole('heading',{name:/苏醒/}).count())await missions.getByRole('button',{name:'我做完了'}).click();
    await missions.getByRole('heading',{name:/起航/}).waitFor();
    await missions.locator('.win-title').getByRole('button',{name:'×'}).click();
    const notice=p.page.locator('.flight-hint').getByRole('button',{name:'知道了'});
    if(await notice.isVisible())await notice.click();
    await p.page.locator('[data-guide=undock]').click();
    await p.page.locator('.hud').waitFor();
    await p.page.waitForFunction(()=>/教程\s*3\s*\/\s*22/.test(document.body.textContent));
  }
  const session=game.sessions.get(a.id);
  const placed=game.universe.locate(session.shipId);
  console.log('Both undocked in one real system',placed.sys.layout.systemId);
  const sites=anomalyOf(game).query(placed.sys.layout.systemId).sites;
  console.log('Native anomaly tiers',sites.map(s=>s.tier));
  const index=sites.findIndex(s=>s.tier===1);
  assert.ok(index>=0,'No tier 1 anomaly in the starting system');
  const mission=sites[index];
  const overviewOf=(p)=>p.page.locator('[data-xj-window=overview]');
  await overviewOf(a).getByRole('button',{name:'航行',exact:true}).click();
  await overviewOf(a).locator('[data-entity-id="'+mission.beaconId+'"]').click();
  await a.menu.getByRole('button',{name:'编队',exact:false}).click();
  await a.page.locator('[data-xj-window="player-group"]').getByRole('button',{name:'统一跃迁'}).click();
  await a.page.getByRole('button',{name:'关闭编队'}).click();
  console.log('Group leader issued one coordinated warp to the public site');
  async function until(label,check,ms=90_000){
    const end=Date.now()+ms;
    while(Date.now()<end){
      const result=await check();
      if(result)return result;
      await new Promise(r=>setTimeout(r,200));
    }
    throw Error('Timeout '+label);
  }
  await until('both pilots reached the public anomaly',()=>pilots.every(p=>{
    const s=game.universe.locate(game.sessions.get(p.id)?.shipId);
    return s&&!s.ship.warp&&dist(s.ship.pos,mission.pos)<120_000;
  }));
  console.log('Both pilots reached the same public anomaly via their own browser controls');
  const loc=(p)=>game.universe.locate(game.sessions.get(p.id)?.shipId)?.ship;
  const foe=await until('public anomaly generated a visible hostile',()=>
    placed.sys.ships().filter(s=>s.threat&&dist(s.pos,mission.pos)<120_000)
      .sort((a,b)=>dist(a.pos,loc(pilots[0]).pos)-dist(b.pos,loc(pilots[0]).pos))[0]);
  console.log('Public hostile located',foe.name);
  await Promise.all(pilots.map(async p=>{
    const overview=overviewOf(p);
    await overview.getByRole('button',{name:'战斗',exact:true}).click();
    const row=overview.locator('[data-entity-id="'+foe.id+'"]');
    await row.click();
    const target=p.page.locator('[data-xj-window=selected]');
    await target.getByRole('button',{name:/^接近/}).click();
    const boost=p.page.getByRole('button',{name:/小型推进加力器/}).first();
    await boost.click();
    await until('lockable range',()=>dist(loc(p).pos,foe.pos)<Math.min(26000,loc(p).fitted.attrs.lockRange));
    await row.click({modifiers:['Control']});
    await until('fully locked',()=>loc(p).locks.some(l=>l.targetId===foe.id&&l.doneAt<=placed.sys.time));
    await row.click();
    await until('pilot in weapon range',()=>dist(loc(p).pos,foe.pos)<6800);
    const guns=p.page.getByRole('button',{name:/速射炮.*基础伤害/});
    const gunCount=await guns.count();
    for(let i=0;i<gunCount;i++) await guns.nth(i).click();
    await until('weapon activated on the marked enemy',()=>loc(p).modules.some(m=>m.type.family==='turret'&&m.active&&m.targetId===foe.id));
    console.log('Pilot locked and fired',p.name);
  }));
  await until('the enemy destroyed and settled for both players',async()=>{
    if(placed.sys.ship(foe.id))return false;
    const rows=await db.query("select wallet_key,sum(amount)::bigint as bounty from wallet_ledger where wallet_key=any($1::text[]) and code='F01' group by wallet_key",[pilots.map(p=>'character:'+p.id+':1')]);
    return rows.length===2&&rows.every(r=>r.bounty>0)&&rows;
  });
  console.log('Both pilots destroyed the shared hostile and received audited F01 credits');
  const activeSession=game.sessions.get(a.id);
  const activeShip=loc(a);
  activeSession.ws.terminate();
  await until('first client disconnected',()=>!game.sessions.has(a.id));
  assert.equal(game.linger.has(activeShip.id),false);
  await until('first client rejoined its seat',()=>game.sessions.get(a.id)?.shipId===activeShip.id);
  await a.page.locator('.hud').waitFor();
  assert.equal(loc(a),activeShip);
  console.log('Reconnected browser retained the existing ship with no logout linger');
  const station=map.systems[placed.sys.layout.systemId].stationIds[0];
  const stationEntity=[...placed.sys.entities.values()].find(e=>e.kind==='celestial'&&e.staticId===station);
  assert.ok(stationEntity);
  await Promise.all(pilots.map(async p=>{
    const overview=overviewOf(p);
    await overview.getByRole('button',{name:'航行',exact:true}).click();
    await overview.locator('[data-entity-id="'+stationEntity.id+'"]').click();
    const target=p.page.locator('[data-xj-window=selected]');
    await target.getByRole('button',{name:/^跃迁/}).click();
    if(p===b){
      const warping=await until('second client in warp',()=>loc(p)?.warp&&loc(p));
      game.sessions.get(p.id).ws.terminate();
      await until('second client disconnected',()=>!game.sessions.has(p.id));
      await until('second client rejoined during warp',()=>game.sessions.get(p.id)?.shipId===warping.id);
      assert.equal(loc(p),warping);
      console.log('Reconnected while returning from the anomaly');
    }
    await until('pilot returned to station',()=>!loc(p)?.warp&&loc(p)&&dist(loc(p).pos,stationEntity.pos)<50000);
    await overview.locator('[data-entity-id="'+stationEntity.id+'"]').click();
    await target.getByRole('button',{name:/^停靠/}).click();
    await p.page.locator('[data-guide=undock]').waitFor();
    assert.equal(game.sessions.get(p.id).dockedStationId,station);
  }));
  console.log('Both pilots docked after the live engagement');
  const bountyTotal=await db.query("select count(*)::int as entries,sum(amount)::int as total from wallet_ledger where code='F01'");
  assert.deepEqual(bountyTotal,[{entries:2,total:600}]);
  if(process.env.XJ_M8_BENCHMARK==='1'){
    await a.page.locator('[data-guide=undock]').click();
    await a.page.locator('.hud').waitFor();
    await b.page.close();
    const device=await a.page.evaluate(async()=>{
      const gl=document.createElement('canvas').getContext('webgl2');
      const info=gl?.getExtension('WEBGL_debug_renderer_info');
      const gpu=await navigator.gpu?.requestAdapter();
      return {renderer:info&&gl.getParameter(info.UNMASKED_RENDERER_WEBGL),webgpu:gpu?.info?.vendor};
    });
    const sample=game.universe.locate(game.sessions.get(a.id).shipId);
    await game.dev(game.sessions.get(a.id),sample.sys,sample.ship,{kind:'spawnBattle',perSide:50});
    const populated=await game.status();
    assert.ok(populated.ships>=101);
    const fps=[];
    for(let n=0;n<22;n++){
      await new Promise(r=>setTimeout(r,1100));
      const label=await a.page.getByText(/\d+ 帧\/秒 · 每帧/).first().textContent();
      fps.push(Number(label?.match(/(\d+) 帧/)?.[1]));
    }
    const after=await game.status();
    console.log('100 ship scene',JSON.stringify({renderBackend,device,minFps:Math.min(...fps.slice(2)),fps,initialShips:populated.ships,finalShips:after.ships,stepMsAvg:after.stepMsAvg,stepMsMax:after.stepMsMax,failedSteps:after.failedSteps,memoryMb:after.memoryMb}));
  }
  if(errors.length)throw Error('Browser error '+errors.join(','));
}catch(error){
  for(const page of observed) {
    if (!page.isClosed()) console.log('Browser screen at failure', (await page.locator('body').innerText()).slice(0, 580));
  }
  console.error(error.stack ?? error);
  process.exitCode=1;
}finally{
  await browser?.close();
  if(lagProxy)await new Promise(resolve=>lagProxy.close(resolve));
  if(vite?.httpServer)await new Promise(resolve=>vite.httpServer.close(resolve));
  await game?.shutdown();
  await db.close();
}
