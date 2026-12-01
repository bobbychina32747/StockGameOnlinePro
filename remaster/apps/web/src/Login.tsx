import { FormEvent, ReactNode, useEffect, useRef, useState } from 'react';
import { MarketId } from '../../../packages/domain/types';
import { translate as t } from './localization';
import { ApiError, checkSiteStatus, gameCredentials, loginDemo, siteLink, siteSession } from './transport';
import { base } from './base';
import './login.css';

type Entry = 'game' | 'register' | 'site' | 'site-create' | 'role-create';
type Screen = 'game' | 'register' | 'site-check' | 'site-signin' | 'site-error' | 'setup' | 'link' | 'realm';
const markets: Record<MarketId, string> = {CN:'中国区', HK:'香港区', US:'美国区'};
const returnIntent = 'rgp.site-login-return';

function recentRealm(): MarketId | null {
  const saved = sessionStorage.getItem('rgp.realm') || localStorage.getItem('rgp.remembered-realm');
  return saved === 'CN' || saved === 'HK' || saved === 'US' ? saved : null;
}

function authError(error: unknown): string {
  if (error instanceof ApiError) return t(error.message);
  return t('连接失败，请重试。');
}

function RealmChoices({value, onChange}: {value:MarketId | null; onChange:(market:MarketId)=>void}) {
  return <fieldset className="auth-realms"><legend>{t('区服')}</legend>
    {(Object.keys(markets) as MarketId[]).map(market =>
      <label key={market} className={value === market ? 'selected' : ''}>
        <input type="radio" name="realm" value={market} checked={value === market} onChange={() => onChange(market)} required/>
        <strong>{market}</strong><span>{t(markets[market])}</span>
      </label>)}
  </fieldset>;
}

function LoginFrame({title, children}: {title:string; children:ReactNode}) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus(); }, [title]);
  return <main className="auth-page"><section className="auth-card" aria-labelledby="auth-heading">
    <header className="auth-brand"><img src={base+'mark.svg'} alt="" width="28" height="28"/>StockGame Online Pro</header>
    <h1 id="auth-heading" tabIndex={-1} ref={heading}>{t(title)}</h1>{children}
  </section></main>;
}

function SandboxLogin() {
  const [name, setName] = useState(t('沙盒交易员'));
  const [realm, setRealm] = useState<MarketId | null>(recentRealm() ?? 'CN');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function enter(event: FormEvent) {
    event.preventDefault();
    if (busy || !realm || !name.trim()) return;
    setBusy(true); setError('');
    try { await loginDemo(name.trim(), realm); }
    catch (failure) { setError(authError(failure)); }
    finally { setBusy(false); }
  }
  return <LoginFrame title="进入独立沙盒"><form onSubmit={enter}>
    <fieldset className="auth-fields" disabled={busy}>
      <label>{t('交易员名称')}<input value={name} maxLength={40} required onChange={event => setName(event.target.value)}/></label>
      <RealmChoices value={realm} onChange={setRealm}/>
      <button className="primary-button">{t(busy ? '正在进入…' : '进入交易所')}</button>
    </fieldset>
    {error && <p role="alert">{error}</p>}
  </form></LoginFrame>;
}

export function Login({sandbox, canRemember}: {sandbox:boolean; canRemember:boolean}) {
  return sandbox ? <SandboxLogin/> : <AccountLogin canRemember={canRemember}/>;
}

function AccountLogin({canRemember}: {canRemember:boolean}) {
  const [screen, setScreen] = useState<Screen>(() => sessionStorage.getItem(returnIntent) ? 'site-check' : 'game');
  const [entry, setEntry] = useState<Entry>('game');
  const [realm, setRealm] = useState<MarketId | null>(null);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [siteName, setSiteName] = useState('');
  const [mayLinkGameAccount, setMayLinkGameAccount] = useState(false);
  const [remember, setRemember] = useState(() => canRemember && (!!localStorage.getItem('rgp.remembered-realm') || sessionStorage.getItem(returnIntent) === 'remember'));
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);

  function navigate(next: Screen) {
    setError('');
    setScreen(next);
  }
  function startAccount(next: 'game' | 'register' | 'site-check') {
    sessionStorage.removeItem(returnIntent);
    setEntry('game');
    setRealm(null);
    setMayLinkGameAccount(false);
    setPassword(''); setConfirm(''); setUsername(''); setSiteName('');
    navigate(next);
  }
  function chooseRealm(flow: Entry) {
    setEntry(flow);
    setMayLinkGameAccount(false);
    if (!realm || flow !== entry) {
      setRealm(flow === 'register' || flow === 'site-create' ? null : recentRealm());
    }
    navigate('realm');
  }
  useEffect(() => {
    if (screen !== 'site-check') return;
    const controller = new AbortController();
    void checkSiteStatus(controller.signal).then(status => {
      if (controller.signal.aborted) return;
      sessionStorage.removeItem(returnIntent);
      setSiteName(status.name || '');
      if (status.needsAccountSetup) setScreen('setup');
      else chooseRealm('site');
    }).catch(failure => {
      if (controller.signal.aborted) return;
      if (failure instanceof ApiError && failure.status === 401) {
        sessionStorage.removeItem(returnIntent);
        setScreen('site-signin');
      } else {
        setError(authError(failure));
        setScreen('site-error');
      }
    });
    return () => controller.abort();
  }, [screen]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (lock.current) return;
    setError('');
    if (screen === 'game' || screen === 'register') {
      if (screen === 'register' && password !== confirm) { setError(t('两次密码不一致')); return; }
      if (screen === 'register' && new TextEncoder().encode(password).length > 72) {
        setError(t('密码最多为 72 个 UTF-8 字节。')); return;
      }
      chooseRealm(screen); return;
    }
    lock.current = true; setBusy(true);
    try {
      if (screen === 'link') {
        await siteLink(username.trim(), password);
        setUsername(''); setPassword('');
        if (entry === 'role-create') {
          setEntry('site'); setMayLinkGameAccount(false); navigate('realm');
        } else chooseRealm('site');
      } else if (screen === 'realm' && realm) {
        if (entry === 'game' || entry === 'register') {
          await gameCredentials(username.trim(), password, realm, entry === 'register', remember);
        } else {
          const result = await siteSession(entry === 'site-create', entry === 'site-create' || entry === 'role-create', realm, remember);
          if ('needsAccountSetup' in result) navigate('setup');
          if ('needsRemasterAccount' in result) {
            setEntry('role-create');
            setMayLinkGameAccount(result.mayLinkGameAccount === true);
            navigate('realm');
          }
        }
      }
    } catch (failure) {
      if (screen === 'realm' && (entry === 'game' || entry === 'register') && failure instanceof ApiError && [400,401,409].includes(failure.status)) {
        setScreen(entry);
      } else if (entry !== 'game' && entry !== 'register' && screen === 'realm' && failure instanceof ApiError && failure.status === 401) {
        setScreen('site-signin');
      }
      setError(authError(failure));
    } finally { lock.current = false; setBusy(false); }
  }

  const titles: Record<Screen,string> = {
    game:'游戏账号登录', register:'注册游戏账号', 'site-check':'站点账号登录', 'site-signin':'站点账号登录',
    'site-error':'站点账号登录', setup:'关联游戏账号', link:'绑定已有游戏账号', realm:'选择区服'
  };
  function back() {
    if (screen === 'link') { setPassword(''); navigate(entry === 'role-create' ? 'realm' : 'setup'); }
    else if (screen === 'realm' && (entry === 'game' || entry === 'register')) navigate(entry);
    else if (screen === 'realm' && entry === 'site-create') navigate('setup');
    else startAccount('game');
  }
  function openLink() {
    setUsername(''); setPassword(''); navigate('link');
  }
  const siteReturn = '/api/auth/identity/game-return?origin=' + encodeURIComponent(location.origin);
  const realmAction = {
    game:'进入所选区服', register:'注册并进入所选区服', site:'进入所选区服',
    'site-create':'注册并进入所选区服', 'role-create':'创建区服角色并进入'
  }[entry];
  const backOneStep = screen === 'link' || (screen === 'realm' && ['game','register','site-create'].includes(entry));
  return <LoginFrame title={titles[screen]}>
    {(screen === 'game' || screen === 'register' || screen === 'link') && <form onSubmit={submit}>
      <fieldset className="auth-fields" disabled={busy}>
        <label>{t('游戏用户名')}<input autoComplete="username" autoCapitalize="none" spellCheck={false} value={username} onChange={e => setUsername(e.target.value)} required minLength={2} maxLength={50}/></label>
        <label>{t('游戏密码')}<input type="password" autoComplete={screen === 'register' ? 'new-password' : 'current-password'} value={password} onChange={e => setPassword(e.target.value)} required minLength={screen === 'register' ? 8 : 1} maxLength={screen === 'register' ? 72 : 200}/></label>
        {screen === 'register' && <label>{t('确认密码')}<input type="password" autoComplete="new-password" required minLength={8} maxLength={72} value={confirm} onChange={e => setConfirm(e.target.value)}/></label>}
        <button className="primary-button">{t(busy ? '正在提交…' : screen === 'link' ? '绑定账号' : '下一步：选择区服')}</button>
      </fieldset>
    </form>}
    {screen === 'game' && <div className="auth-alternatives">
      <button className="outline-button" onClick={() => startAccount('site-check')}>{t('使用站点账号')}</button>
      <button className="text-button" onClick={() => startAccount('register')}>{t('注册游戏账号')}</button>
    </div>}
    {screen === 'site-check' && <p role="status">{t('正在检查站点登录状态…')}</p>}
    {screen === 'site-signin' && <a className="primary-button" href={'https://bobbycn.cc/login/?next=' + encodeURIComponent(siteReturn)}
      onClick={() => sessionStorage.setItem(returnIntent, remember ? 'remember' : 'continue')}>{t('前往站点登录')}</a>}
    {screen === 'site-error' && <button className="outline-button" onClick={() => navigate('site-check')}>{t('重试')}</button>}
    {screen === 'setup' && <div className="auth-alternatives">
      <p>{siteName && <strong>{siteName} · </strong>}{t('已有游戏进度？绑定原账号即可继续。')}</p>
      <button className="primary-button" onClick={openLink}>{t('绑定已有游戏账号')}</button>
      <button className="outline-button" onClick={() => chooseRealm('site-create')}>{t('创建新游戏账号')}</button>
    </div>}
    {screen === 'realm' && <form onSubmit={submit}>
      <p className="auth-identity">{entry === 'game' || entry === 'register' ? username.trim() : siteName || t('站点账号')}</p>
      <fieldset className="auth-fields" disabled={busy}>
        <RealmChoices value={realm} onChange={market => {
          if (market !== realm && entry === 'role-create') setEntry('site');
          setRealm(market);
        }}/>
        <p className="auth-hint">{t('每区一个角色，区服不可更改。')}</p>
        {canRemember && <label className="auth-remember"><input type="checkbox" checked={remember} onChange={e => setRemember(e.target.checked)}/>{t('记住我（7天）')}</label>}
        <button className="primary-button" disabled={!realm}>{t(busy ? '正在进入…' : realmAction)}</button>
        {entry === 'role-create' && mayLinkGameAccount && <button type="button" className="text-button" onClick={openLink}>{t('绑定已有游戏账号')}</button>}
      </fieldset>
    </form>}
    {error && <p className="inline-error" role="alert">{error}</p>}
    {screen !== 'game' && <button type="button" className="auth-back text-button" disabled={busy} onClick={back}>
      {t(backOneStep ? '返回上一步' : '返回游戏登录')}
    </button>}
  </LoginFrame>;
}
