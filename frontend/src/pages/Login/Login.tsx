import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { SiteStatus } from '../../hooks/useSiteSession';
import { authApi } from '../../services/api.client';
import { siteAuthApi, siteLoginUrl } from '../../services/site-auth';
import { useAuthStore, useUIStore } from '../../store';

type View = 'login' | 'register' | 'site' | 'link';
interface LoginProps {
  site: SiteStatus;
  siteSelected: boolean;
  chooseSite: () => void;
  chooseGame: () => void;
  didLink: (name: string) => void;
}

function requestMessage(error: any): string {
  const message = error?.response?.data?.message;
  if (Array.isArray(message) && typeof message[0] === 'string') return message[0];
  if (typeof message === 'string' && message) return message;
  if (error instanceof Error && !error.name.includes('Axios')) return error.message;
  return '连接失败，请稍后重试';
}

export default function Login({ site, siteSelected, chooseSite, chooseGame, didLink }: LoginProps) {
  const [choice, setChoice] = useState<View | null>(null);
  const view = choice ?? (siteSelected ? 'site' : 'login');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [remember, setRemember] = useState(false);
  const [realm, setRealm] = useState(() => {
    const saved = localStorage.getItem('ss.mode');
    return saved === 'CN' || saved === 'HK' || saved === 'US' ? saved : '';
  });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const mounted = useRef(false);
  const submitting = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const select = (next: View) => {
    if (next === 'site' && !siteSelected) chooseSite();
    if (next === 'login' || next === 'register') chooseGame();
    setChoice(next);
    setPassword('');
    setConfirmation('');
    setError('');
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (submitting.current) return;
    setError('');
    if (view === 'site' && (!realm || (site.kind !== 'setup' && site.kind !== 'linked'))) return;
    if (view !== 'site' && username.trim().length < 2) {
      setError('游戏用户名至少需要两个字符');
      return;
    }
    if (view === 'register' && password !== confirmation) {
      setError('两次密码不一致');
      return;
    }
    const auth = useAuthStore.getState();
    const current = () => mounted.current && useAuthStore.getState() === auth;
    submitting.current = true;
    setBusy(true);
    try {
      const session = view === 'site' ? await siteAuthApi.session(site.kind === 'setup')
        : view === 'link' ? await siteAuthApi.link(username.trim(), password)
        : await authApi[view](username.trim(), password, remember);
      if (!current()) return;
      if (view === 'site' && session && 'needsAccountSetup' in session) {
        chooseSite();
        return;
      }
      if (!session || !('token' in session) || !session.token || !session.user?.id) {
        setError(session && 'error' in session && typeof session.error === 'string' ? session.error : '无法进入游戏，请重试');
        return;
      }
      if (view === 'link') {
        setChoice('site');
        setUsername('');
        didLink(session.user.username);
      } else {
        if (view === 'site') useUIStore.getState().setMarketMode(realm);
        auth.setAuth(session.token, session.user);
      }
    } catch (cause) {
      if (current()) setError(requestMessage(cause));
    } finally {
      submitting.current = false;
      if (mounted.current) {
        setBusy(false);
        setPassword('');
        setConfirmation('');
      }
    }
  };

  const linking = view === 'link';
  const registering = view === 'register';
  const hasSiteAccount = site.kind === 'linked' || site.kind === 'setup';
  return <main className="login-page"><section className="login-card" aria-labelledby="login-title">
    <h1 id="login-title">StockSim Pro</h1>
    {view === 'site' ? <>
      <h2>{hasSiteAccount ? '选择区服' : '站点账号登录'}</h2>
      {site.kind === 'checking' && <p role="status">正在检查站点账号…</p>}
      {site.kind === 'unavailable' && <>
        <p role="alert">暂时无法连接站点账号服务。</p>
        <button type="button" className="btn" onClick={chooseSite}>重新连接</button>
      </>}
      {site.kind === 'anonymous' &&
        <>
          <a className="btn btn-primary" href={siteLoginUrl()}>前往站点登录</a>
          <p className="switch"><a href="https://bobbycn.cc/register/">注册站点账号</a></p>
        </>}
      {hasSiteAccount && <>
        <p className="subtitle">{site.kind === 'linked' ? site.name : site.setup.identity.username}</p>
        <form onSubmit={submit}>
          <fieldset className="login-realm-picker" disabled={busy}><legend>区服</legend>
            {([['CN','中国区'],['HK','香港区'],['US','美国区']] as const).map(([code, label]) =>
              <label key={code}><input type="radio" name="realm" value={code} checked={realm === code} onChange={() => setRealm(code)} />{label}</label>)}
          </fieldset>
          <button className="btn btn-primary" disabled={busy || !realm}>{busy ? '正在进入…' : site.kind === 'setup' ? '创建区服角色并进入' : '进入所选区服'}</button>
        </form>
        {site.kind === 'setup' && <button type="button" className="btn" disabled={busy} onClick={() => select('link')}>绑定旧游戏账号</button>}
      </>}
      <button type="button" className="btn login-secondary" disabled={busy} onClick={() => select('login')}>游戏账号登录</button>
    </> : <>
      <h2>{linking ? '绑定旧游戏账号' : registering ? '注册游戏账号' : '游戏账号登录'}</h2>
      {linking && <p className="subtitle">绑定后保留旧账号的资金、持仓和交易记录。</p>}
      <form onSubmit={submit}>
        <div className="form-group">
          <label htmlFor="game-username">{linking ? '旧游戏用户名' : '游戏用户名'}</label>
          <input id="game-username" autoComplete="username" value={username} onChange={event => setUsername(event.target.value)} required minLength={2} maxLength={50} />
        </div>
        <div className="form-group">
          <label htmlFor="game-password">{linking ? '旧游戏密码' : '游戏密码'}</label>
          <input id="game-password" type="password" autoComplete={registering ? 'new-password' : 'current-password'} value={password} onChange={event => setPassword(event.target.value)} required minLength={registering ? 8 : 1} maxLength={registering ? 72 : undefined} />
        </div>
        {registering && <div className="form-group">
          <label htmlFor="game-confirm">确认密码</label>
          <input id="game-confirm" type="password" autoComplete="new-password" value={confirmation} onChange={event => setConfirmation(event.target.value)} required minLength={8} maxLength={72} />
        </div>}
        {!linking && <label className="login-remember"><input type="checkbox" checked={remember} onChange={event => setRemember(event.target.checked)} /> 在此设备保持登录 7 天</label>}
        <button className="btn btn-primary" disabled={busy}>{busy ? '正在提交…' : linking ? '绑定账号' : registering ? '注册并进入游戏' : '登录游戏'}</button>
      </form>
      {linking ? <button type="button" className="btn" disabled={busy} onClick={() => select('site')}>返回站点账号</button>
        : registering ? <button type="button" className="btn" disabled={busy} onClick={() => select('login')}>已有游戏账号，去登录</button>
        : <div className="login-alternatives">
          <button type="button" disabled={busy} onClick={() => select('register')}>注册游戏账号</button>
          <button type="button" disabled={busy} onClick={() => select('site')}>使用站点账号</button>
        </div>}
    </>}
    {error && <p className="error" role="alert">{error}</p>}
  </section></main>;
}
