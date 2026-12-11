import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { GmAction, GmActionResult, GmIdentity } from '@xj/shared/admin/types';
import { AccountPanel } from './AccountPanel';
import { ApiError, request, requestKey } from './api';
import { AuditPanel } from './AuditPanel';
import { LeaguePanel } from './LeaguePanel';
import { MapPanel } from './MapPanel';
import { SimulationPanel } from './SimulationPanel';
import { SensitiveWordsPanel } from './SensitiveWordsPanel';
import '../ui/theme.css';
import './admin.css';

export type Mutate = (action: GmAction) => Promise<GmActionResult | null>;
const TABS = { accounts: '账号与角色', audit: '经济审计', simulation: '模拟与经济', announcements: '全服公告', sensitiveWords: '敏感词', starMap: '星图编辑器', leagues: '联赛' } as const;
type Tab = keyof typeof TABS;

function AdminApp() {
  const [actor, setActor] = useState<GmIdentity | null>(null);
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState<Tab>('accounts');
  const [pending, setPending] = useState(false);
  const [status, setStatus] = useState<{ text: string; error: boolean } | null>(null);
  const retries = useRef(new Map<string, string>());
  const busy = useRef(false);
  const editable = actor?.role === 'gmAdmin';
  const reportError = (e: unknown) => {
    if (e instanceof ApiError && e.status === 401) setActor(null);
    setStatus({ text: e instanceof Error ? e.message : '请求失败', error: true });
  };

  useEffect(() => {
    void request<GmIdentity>('me').then(setActor).catch((e) => {
      if (!(e instanceof ApiError) || e.status !== 401) reportError(e);
    }).finally(() => setLoading(false));
  }, []);

  const mutate: Mutate = async (action) => {
    if (busy.current) return null;
    busy.current = true;
    setPending(true);
    setStatus(null);
    const key = JSON.stringify(action);
    const token = retries.current.get(key) ?? requestKey();
    retries.current.set(key, token);
    try {
      const result = await request<GmActionResult>('action', { action, requestKey: token });
      retries.current.delete(key);
      setStatus({ text: `已完成 · 审计记录 #${result.auditId}`, error: false });
      return result;
    } catch (error) {
      if (error instanceof ApiError && error.status < 500) retries.current.delete(key);
      reportError(error);
      return null;
    } finally {
      busy.current = false;
      setPending(false);
    }
  };

  if (loading) return <div className="gm-loading">正在验证会话…</div>;
  if (!actor) return <Login error={status?.text} onLogin={(identity) => { retries.current.clear(); setStatus(null); setActor(identity); setTab('accounts'); }} />;
  if (actor.mustChangePassword) return <ChangePassword actor={actor} onDone={setActor} onLogout={() => { void request('logout', {}).finally(() => setActor(null)); }} />;

  return (
    <main className="gm-shell">
      <header className="gm-header">
        <div><h1>星际战舰运维后台</h1><span className="gm-muted">{actor.role === 'gmAdmin' ? 'GM 管理员' : 'GM 观察员'} · {actor.username}</span></div>
        <button disabled={pending} onClick={async () => {
          try { await request('logout', {}); setStatus(null); setActor(null); } catch (error) { reportError(error); }
        }}>登出</button>
      </header>
      <div className="gm-layout">
        <nav className="gm-nav" aria-label="管理模块">
          {(Object.keys(TABS) as Tab[]).filter((key) => editable || key !== 'announcements').map((key) => (
            <button key={key} className={tab === key ? 'active' : ''} aria-current={tab === key ? 'page' : undefined}
              onClick={() => { setStatus(null); setTab(key); }}>{TABS[key]}</button>
          ))}
        </nav>
        <section className="gm-content" aria-label={TABS[tab]}>
          <div className="gm-heading"><h2>{TABS[tab]}</h2>{status && <span role={status.error ? 'alert' : 'status'} className={status.error ? 'gm-error' : 'gm-success'}>{status.text}</span>}</div>
          {tab === 'accounts' && <AccountPanel {...{ editable, pending, mutate, reportError }} />}
          {tab === 'audit' && <AuditPanel reportError={reportError} />}
          {tab === 'simulation' && <SimulationPanel reportError={reportError} />}
          {tab === 'announcements' && editable && <Announcements {...{ pending, mutate }} />}
          {tab === 'sensitiveWords' && <SensitiveWordsPanel {...{ editable, pending, mutate, reportError }} />}
          {tab === 'starMap' && <MapPanel {...{ editable, pending, mutate, reportError }} />}
          {tab === 'leagues' && <LeaguePanel {...{ editable, pending, mutate, reportError }} />}
        </section>
      </div>
    </main>
  );
}

function Login({ error, onLogin }: { error?: string; onLogin: (identity: GmIdentity) => void }) {
  const [pending, setPending] = useState(false);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [failure, setFailure] = useState('');
  return (
    <main className="gm-login">
      <form className="gm-card gm-form" onSubmit={async (e) => {
        e.preventDefault();
        if (pending) return;
        setPending(true);
        setFailure('');
        try { onLogin(await request('login', { username, password })); }
        catch (e) { setFailure((e as Error).message); }
        finally { setPassword(''); setPending(false); }
      }}>
        <h1>星际战舰运维后台</h1>
        <label>GM 用户名<input autoComplete="username" required value={username} onChange={(e) => setUsername(e.target.value)} /></label>
        <label>密码<input autoComplete="current-password" type="password" required value={password} onChange={(e) => setPassword(e.target.value)} /></label>
        {(failure || error) && <p className="gm-error" role="alert">{failure || error}</p>}
        <button type="submit" disabled={pending}>{pending ? '正在登录…' : '登录'}</button>
      </form>
    </main>
  );
}

/** 首次登录（或密码被重置后）必须修改密码，改完才能进入后台。 */
function ChangePassword({ actor, onDone, onLogout }: { actor: GmIdentity; onDone: (identity: GmIdentity) => void; onLogout: () => void }) {
  const [pending, setPending] = useState(false);
  const [oldPassword, setOldPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [repeat, setRepeat] = useState('');
  const [failure, setFailure] = useState('');
  return (
    <main className="gm-login">
      <form className="gm-card gm-form" onSubmit={async (e) => {
        e.preventDefault();
        if (pending) return;
        if (newPassword !== repeat) return setFailure('两次输入的新密码不一致');
        setPending(true);
        setFailure('');
        try { onDone(await request('password', { oldPassword, newPassword })); }
        catch (e) { setFailure((e as Error).message); }
        finally { setPending(false); }
      }}>
        <h1>修改初始密码</h1>
        <p className="gm-muted">{actor.username}：首次登录或密码被重置后，须先设置新密码（至少 10 位）。</p>
        <input type="text" autoComplete="username" value={actor.username} readOnly hidden />
        <label>当前密码<input autoComplete="current-password" type="password" required value={oldPassword} onChange={(e) => setOldPassword(e.target.value)} /></label>
        <label>新密码<input autoComplete="new-password" type="password" required minLength={10} value={newPassword} onChange={(e) => setNewPassword(e.target.value)} /></label>
        <label>再次输入新密码<input autoComplete="new-password" type="password" required minLength={10} value={repeat} onChange={(e) => setRepeat(e.target.value)} /></label>
        {failure && <p className="gm-error" role="alert">{failure}</p>}
        <button type="submit" disabled={pending}>{pending ? '正在保存…' : '保存新密码'}</button>
        <button type="button" onClick={onLogout}>登出</button>
      </form>
    </main>
  );
}

function Announcements({ pending, mutate }: { pending: boolean; mutate: Mutate }) {
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [level, setLevel] = useState<'important' | 'urgent'>('important');
  return (
    <><form className="gm-card gm-form gm-narrow" onSubmit={async (e) => {
      e.preventDefault();
      if (!title.trim() || !body.trim() || !window.confirm('发布公告给全服玩家？')) return;
      if (await mutate({ kind: 'announce', title, text: body, level })) { setTitle(''); setBody(''); }
    }}>
      <label>标题<input maxLength={100} required value={title} onChange={(e) => setTitle(e.target.value)} /></label>
      <label>级别<select value={level} onChange={(e) => setLevel(e.target.value === 'urgent' ? 'urgent' : 'important')}><option value="important">重要</option><option value="urgent">紧急</option></select></label>
      <label>公告内容<textarea maxLength={1000} required rows={8} value={body} onChange={(e) => setBody(e.target.value)} /></label>
      <div><button type="submit" disabled={pending}>发布站内公告</button></div>
      <button type="button" disabled={pending||!title.trim()||!body.trim()} onClick={async()=>{
        if(window.confirm('用以上标题和正文向全服角色发送系统邮件？')&&await mutate({kind:'systemMail',title,text:body})){setTitle('');setBody('');}
      }}>发送站内系统邮件</button>
    </form>
    <section className="gm-card gm-form gm-narrow"><h3>计划维护</h3>
      <button disabled={pending} onClick={()=>void mutate({kind:'backup'})}>创建数据库备份</button>
      <small>备份请求和归档结果可在审计记录中查看。</small>
      <p>开始后显示十分钟全服倒计时。到时保存游戏、断开连接，维护十分钟后自动开服。</p>
      <div><button disabled={pending} onClick={()=>{if(window.confirm('十分钟后暂停全服并保存世界，继续？'))void mutate({kind:'maintenance',cancel:false});}}>安排停服</button>
      <button disabled={pending} onClick={()=>void mutate({kind:'maintenance',cancel:true})}>取消倒计时</button></div>
    </section></>
  );
}

createRoot(document.getElementById('root')!).render(<AdminApp />);
