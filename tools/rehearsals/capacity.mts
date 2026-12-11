import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { setTimeout } from 'node:timers/promises';
import WebSocket from 'ws';
import { PROTOCOL_VERSION } from '../../shared/src/index.ts';
import { MsgType } from '../../shared/src/protocol/messages.ts';
import { encodeFrame, decodeFrame } from '../../shared/src/protocol/codec.ts';

/**
 * 四服务并发与重连压测：GM 发码注册 N 个账号，并发离站、航向、停船，再逐个重连核对原舰。
 * 环境变量：XJ_STACK_URL（默认 http://127.0.0.1:8080）、XJ_COMPOSE_PROJECT（Compose 项目名，必填）、
 * XJ_ACCOUNTS（默认 24）、DOCKER（docker 可执行文件，默认 docker）、XJ_CAPACITY_OUT（结果 JSON 路径，可选）。
 */
const root = (process.env.XJ_STACK_URL ?? 'http://127.0.0.1:8080').replace(/\/$/, '');
const stem = process.env.XJ_COMPOSE_PROJECT ?? (() => { throw new Error('需要设置 XJ_COMPOSE_PROJECT'); })();
const accounts = Number(process.env.XJ_ACCOUNTS ?? 24);
const playwrightCampaign = 'capacity';
const docker = process.env.DOCKER ?? 'docker';
const configVersion = JSON.parse(readFileSync(new URL('../../shared/generated/configPack.json', import.meta.url), 'utf8')).version;
const maxStepBudget = 600;
const startedAt = new Date().toISOString();
const password = () => randomBytes(24).toString('base64url');
const admin = { email: 'combat-capacity@rehearsal.invalid', password: password() };
const clients = new Set(), measurements = [], samples = [];
const roles = [];
const hostEnvironment = { ...process.env, GM_EMAIL: admin.email, GM_INITIAL_PASSWORD: admin.password };
const out = execFileSync(docker, ['exec','-e','GM_EMAIL','-e','GM_INITIAL_PASSWORD',stem+'-game-1',
  'node','--import','tsx','server/src/tools/gm.ts','init-world'], { env: hostEnvironment, encoding:'utf8' });
assert.match(out,/已创建 GM 账号/);
function sql(query){
  return execFileSync(docker,['exec',stem+'-db-1','psql','-U','xj','-d','xj','-At','-c',query],{ encoding:'utf8' }).trim();
}
async function post(path, body, cookie){
  const res = await fetch(root+path, {method:'POST',headers:{'Content-Type':'application/json',...(cookie ? {cookie} : {})},body:JSON.stringify(body??{}),signal:AbortSignal.timeout(10000)});
  if(res.status===429) {
    console.log('Observed configured auth pacing; waiting for the next minute window');
    await setTimeout(62000);
    return post(path,body,cookie);
  }
  assert.equal(res.status,200,path);
  return { body:await res.json(),cookie:res.headers.get('set-cookie')?.split(';')[0] };
}
const gmCookie=(await post('/api/gm/login',admin)).cookie;
const gmAction = (action) => post('/api/gm/action',{action,requestKey:randomUUID().replaceAll('-','')},gmCookie).then(r=>r.body);
async function sample(){
  const v = await fetch(root+'/status',{signal:AbortSignal.timeout(6000)}).then(r=>r.json());
  assert.ok(v.ready && v.failedSteps===0, 'release status');
  samples.push({at:new Date().toISOString(),online:v.online,stepMsMax:v.stepMsMax,coreStepMsMax:v.coreStepMsMax,failedSteps:v.failedSteps});
  return v;
}
async function connect(role){
  const { body:{ ticket } }=await post('/api/ws-ticket',{},role.cookie);
  const ws=new WebSocket(root.replace(/^http/,'ws')+'/ws?ticket='+encodeURIComponent(ticket));
  clients.add(ws);
  const pending=new Map();
  const frameQueue=[];
  ws.on('message',data=>{
    const f=decodeFrame(new Uint8Array(data));
    if(f.seq&&pending.has(f.seq)) {
      pending.get(f.seq)(f);
      pending.delete(f.seq);
    } else if(f.type===MsgType.Welcome||f.type===MsgType.SystemEnter) {
      frameQueue.push(f);
    }
  });
  await new Promise((resolve,reject)=>{
    ws.once('open',resolve);ws.once('error',()=>reject(new Error('WebSocket open failed')));
  });
  let seq=1;
  const send=(type,payload)=>ws.send(encodeFrame(type,seq++,payload));
  const request=(type,payload)=>new Promise((resolve,reject)=>{
    const id=seq;
    const before=performance.now();
    const timeout=setTimeoutNative(()=>{
      pending.delete(id);
      reject(new Error('Command timed out: '+MsgType[type]));
    },10000);
    pending.set(id,f=>{
      clearTimeout(timeout);
      if(f.type!==MsgType.Ok) return reject(new Error(MsgType[type]+': '+f.payload?.code));
      measurements.push(performance.now()-before);
      resolve(f.payload);
    });
    send(type,payload);
  });
  const wait = async (type, test = () => true) => {
    for(let i=0;i<300;i++){
      const match=frameQueue.find(f=>f.type===type&&test(f.payload));
      if(match) return match.payload;
      await setTimeout(25);
    }
    throw new Error('No '+MsgType[type]+' observed');
  };
  const periodic=setInterval(()=>send(MsgType.Ping),5000);
  ws.on('close',()=>{clients.delete(ws);clearInterval(periodic);});
  send(MsgType.Hello,{protocol:PROTOCOL_VERSION,configVersion});
  const welcome=await wait(MsgType.Welcome);
  await wait(MsgType.SystemEnter);
  return {ws,welcome,send,request,wait};
}
const setTimeoutNative=globalThis.setTimeout;
try{
  for(let index=0;index<accounts;index++){
    const name='实战并发'+(index+1);
    const email=playwrightCampaign+'-pilot-'+(index+1)+'@rehearsal.invalid';
    const secret=password();
    const invite=(await gmAction({kind:'issueInvite'})).oneTimeValue;
    assert.ok(invite,'normal invitation');
    await post('/api/register',{email,password:secret,invite});
    const accountId=Number(sql("select id from account where email='"+email+"' and status='pending'"));
    assert.ok(accountId);
    await gmAction({kind:'activate',accountId});
    const cookie=(await post('/api/login',{email,password:secret})).cookie;
    assert.ok(cookie);
    await post('/api/character',{name,faction:'xuanqiong',background:'military',portrait:'male-1'},cookie);
    roles.push({name,cookie});
    console.log('Created test pilot '+(index+1));
    await setTimeout(450);
  }
  for(const role of roles) role.connection=await connect(role);
  assert.equal((await sample()).online,accounts);
  await Promise.all(roles.map(async role=>{
    const c=role.connection;
    await c.request(MsgType.Undock);
    await c.wait(MsgType.SystemEnter,p=>p.dockedStationId==null);
    for(let action=0;action<40;action++){
      if(action%2) await c.request(MsgType.Stop);
      else await c.request(MsgType.MoveDirection,{dir:{x:0,y:0,z:1}});
      await setTimeout(260);
    }
  }));
  await sample();
  for(const role of roles) {
    const original=role.connection.welcome.shipId;
    role.connection.ws.close();
    await setTimeout(150);
    role.connection=await connect(role);
    assert.equal(role.connection.welcome.shipId,original);
  }
  await sample();
  assert.equal(measurements.length,accounts*41);
  const sorted=measurements.sort((a,b)=>a-b);
  const commit=execFileSync('git',['rev-parse','--short','HEAD'],{encoding:'utf8'}).trim();
  const proof={commit,startedAt,finishedAt:new Date().toISOString(),accounts,requests:measurements.length,
    reconnects:roles.length,p95Ms:sorted[Math.floor(sorted.length*.95)],peakRequestMs:sorted.at(-1),samples};
  assert.ok(samples.every(v=>v.stepMsMax<maxStepBudget));
  if(process.env.XJ_CAPACITY_OUT) await writeFile(process.env.XJ_CAPACITY_OUT,JSON.stringify(proof,null,2));
  console.log(JSON.stringify(proof));
}finally{for(const ws of clients) ws.close();}


