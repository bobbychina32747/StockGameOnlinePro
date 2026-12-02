import { realmNames, translate } from './localization';
import type { MarketId } from '../../../packages/domain/types';
import { MarketStory } from './PlayerActivities';
import { Login } from './Login';
import { base } from './base';
import { Component, ReactNode, useEffect, useLayoutEffect, useState } from 'react';
import { FX } from '../../../packages/domain/money';
import { boot, request, switchRealm, useSession } from './transport';
import { changeOwner, chooseMarket, Page, preference, setWorkspace, useWorkspace } from './workspace';
import { Change, Empty, Icon, money, useTranslate } from './ui';
import { Trade } from './Trade';
import { FormalCompetition } from './FormalPanels';
import { Competition, Portfolio, Profile, Research } from './Pages';
const navigation:[Page,string,string][]=[['trade','交易大厅','chart'],['portfolio','资产账本','wallet'],['competition','赛季竞技','cup'],['research','策略研究','grid'],['profile','个人中心','user']];
export function App(){return <ErrorBoundary><Application/></ErrorBoundary>;}
function RealmSwitcher({market,onError}:{market:MarketId;onError:(message:string)=>void}) {
  const session=useSession();
  return <label className="realm-badge">
    <span>{translate('切换区服')}</span>
    <select aria-label={translate('切换区服')} value={session.switchingTo??market}
      disabled={!session.principal || session.connection==='offline' || !!session.switchingTo}
      onChange={event=>void switchRealm(event.target.value as MarketId).catch(error=>onError(translate(error.message)))}>
      {(Object.keys(realmNames) as MarketId[]).map(code=>
        <option key={code} value={code}>{code} / {translate(realmNames[code])}</option>)}
    </select>
    <span aria-live="polite">{session.switchingTo ? translate('正在切换…') : session.snapshot ? session.snapshot.instruments.length+translate(' 支股票') : ''}</span>
  </label>;
}
function Application(){
  const session=useSession();const workspace=useWorkspace();const t=useTranslate();const [notices,setNotices]=useState<{id:number;text:string;kind:string}[]>([]);const [eventsOpen,setEventsOpen]=useState(false);const [clock,setClock]=useState(Date.now());
  useEffect(()=>{void boot();const timer=setInterval(()=>setClock(Date.now()),1000);return()=>clearInterval(timer);},[]);
  useEffect(()=>{document.documentElement.dataset.theme=workspace.theme;document.documentElement.dataset.upRed=String(workspace.upIsRed);document.documentElement.dataset.motion=workspace.reducedMotion?'reduced':'normal';document.documentElement.lang=workspace.language;},[workspace.theme,workspace.upIsRed,workspace.language,workspace.reducedMotion]);
  useEffect(()=>{document.documentElement.dataset.page=workspace.page;return()=>{delete document.documentElement.dataset.page;};},[workspace.page]);
  useLayoutEffect(()=>{changeOwner(session.principal?.owner??'');setWorkspace({ticketOpen:false});setNotices([]);setEventsOpen(false);},[session.principal?.owner]);
  useEffect(()=>{const key=(event:KeyboardEvent)=>{if((event.target as HTMLElement)?.matches('input,select,textarea'))return;if(event.key==='Escape'){setWorkspace({ticketOpen:false});setEventsOpen(false);}if(event.key.toLowerCase()==='b'){setWorkspace({page:'trade',ticketOpen:true});}if(event.key.toLowerCase()==='a')setWorkspace({page:'portfolio'});};window.addEventListener('keydown',key);return()=>window.removeEventListener('keydown',key);},[]);
  const displayMarket = session.principal?.market ?? (session.phase === 'offline' ? session.snapshot?.instruments[0]?.market : undefined);
  useLayoutEffect(() => {
    if (!displayMarket) return;
    const stocks = session.snapshot?.instruments;
    if (workspace.market !== displayMarket || (stocks && !stocks.some(item => item.symbol === workspace.symbol))) {
      chooseMarket(displayMarket, stocks?.find(item => item.market === displayMarket)?.symbol ?? '');
    }
  }, [displayMarket, session.snapshot?.instruments, workspace.market, workspace.symbol]);
  const notify=(text:string,kind='success')=>setNotices(values=>values.some(notice=>notice.text===text)?values:[...values.slice(-3),{id:Date.now(),text,kind}]);
  if(session.phase==='loading')return <div className="boot-screen"><img src={base+'mark.svg'} width="48"/><p>{t(translate("同步中"))}…</p></div>;
  if (session.phase === 'unavailable') return <main className="boot-screen"><h1>{t('暂时无法恢复会话')}</h1><p>{t('请检查连接后重试。')}</p><button className="primary-button" onClick={() => void boot()}>{t('重新连接')}</button></main>;
  if (session.phase === 'login') return <Login sandbox={session.config?.sandbox === true} canRemember={session.config?.unified === true}/>;
  const snapshot=session.snapshot;const held=snapshot?.accounts[workspace.market];const combined=snapshot&&Object.values(snapshot.accounts).some(Boolean)?Object.values(snapshot.accounts).reduce((sum,account)=>sum+(account?account.equity*FX[account.market]/FX.CN:0),0):null;
  const history = snapshot?.events.filter(event=>event.market===workspace.market) ?? [];
  const latest = history.slice(0,8);const stale=session.connection!=='live'||clock-session.lastReceived>15000;
  return <div className={"app-shell page-"+workspace.page}><main className="app-main"><header className="topbar"><div className="wordmark">STOCKGAME <b>PRO <span>/ 02</span></b></div><div className="topbar-right"><span className={'connection-state '+(stale?'stale':'')}><i/>{t(stale?translate("只读模式"):translate("实时连接"))}</span><select aria-label={translate("语言")} value={workspace.language} onChange={event=>preference('language',event.target.value)}><option value="zh-CN">{translate("中文")}</option><option value="en">EN</option><option value="zh-Hant">{translate("繁中")}</option></select><button className="avatar" aria-label={translate("个人中心")} onClick={()=>setWorkspace({page:'profile'})}>{session.principal?.name.slice(0,1)??'S'}</button></div></header>{stale&&<div className="stale-banner"><Icon name="signal"/> {t(translate("只读模式"))}{translate(" · 最后同步 ")}{session.lastReceived?new Date(session.lastReceived).toLocaleTimeString():translate("未连接")}{translate("，数据可能已过期。")}<button className="text-button" onClick={()=>session.phase==='offline'?void boot():void request('/state').then(()=>location.reload()).catch(error=>notify(error.message,'error'))}>{t(translate("重新连接"))} ↗</button></div>}
    <div className="market-bar"><RealmSwitcher market={displayMarket??workspace.market} onError={message=>notify(message,'error')}/><div className="exchange-clock"><strong>{new Date(snapshot?.markets[workspace.market].clock.now ? Date.parse(snapshot.markets[workspace.market].clock.now!)+(session.lastReceived?Math.max(0,clock-session.lastReceived):0) : clock).toLocaleString(workspace.language==='en'?'en-GB':'zh-CN',{timeZone:snapshot?.markets[workspace.market].clock.timeZone??(workspace.market==='US'?'America/New_York':'Asia/Shanghai'),hour12:false})}</strong><span>{translate(({continuous:'交易中',break:'午间休市','auction-open':'集合竞价','auction-locked':'集合竞价锁定','pre-open':'开盘前','post-close':'盘后交易',closed:'休市'} as Record<string,string>)[snapshot?.markets[workspace.market].clock.status??snapshot?.markets[workspace.market].clock.phase??'closed'])} · {workspace.market==='US'?'ET':workspace.market==='HK'?'HKT':'CST'}</span></div><div className="index-strip">{snapshot?.indices.map(index=><div key={index.market}><span>{index.market} SIM INDEX</span><b>{index.value.toFixed(2)}</b><Change value={index.change}/></div>)}</div><button className="events-toggle text-button" onClick={()=>setEventsOpen(!eventsOpen)}>{t(translate("市场事件"))} ↗</button></div>
    <div className="content" key={session.principal?.owner??workspace.market}><section className="account-summary"><div className="summary-cell primary"><label>{session.config?.unified?translate("当前区服资产"):t(translate("合并资产"))} / {session.config?.unified?workspace.market:'CNY'}</label><strong>{money(session.config?.unified?held?.equity:combined)}</strong></div><div className="summary-cell"><label>{t(translate("今日盈亏"))}</label><strong className={(held?held.equity-held.lastEquity:0)>=0?'up':'down'}>{money(held?held.equity-held.lastEquity:null)}</strong><small>{translate("较上一游戏日收盘")}</small></div><div className="summary-cell"><label>{t(translate("可用资金"))} / {workspace.market}</label><strong>{money(held?.available)}</strong><small>{held?.positions.length??0}{translate(" 个持仓 · ")}{(held?.leverage??1).toFixed(1)}{translate("× 杠杆")}</small></div><div className="summary-cell"><label>{t(translate("总收益"))}</label><strong className={(held?.totalReturn??0)>=0?'up':'down'}>{held?<Change value={held.totalReturn}/>:'—'}</strong><small>{session.principal?.name??translate("离线观察员")}</small></div></section>
      <div className="trade-content" hidden={workspace.page!=='trade'}><Trade notify={notify}/></div>{workspace.page==='portfolio'&&<Portfolio notify={notify}/>} {workspace.page==='competition'&&(session.config?.unified?<FormalCompetition key={workspace.market} notify={notify}/>:<Competition key={workspace.market} notify={notify}/>)} {workspace.page==='research'&&<Research notify={notify}/>} {workspace.page==='profile'&&<Profile notify={notify}/>}
    </div></main><nav className="bottom-nav" aria-label={translate("主导航")}>{navigation.map(([page,label,icon])=><button key={page} className={workspace.page===page?'active':''} onClick={()=>setWorkspace({page,ticketOpen:false})}><Icon name={icon}/><span>{t(label)}</span></button>)}</nav>{eventsOpen&&<div className="drawer-backdrop" onClick={()=>setEventsOpen(false)}><section className="event-drawer" role="dialog" aria-modal="true" aria-label={translate("市场事件")} onClick={event=>event.stopPropagation()}><div className="panel-heading"><h2>{t(translate("市场事件"))}</h2><button className="icon-button" aria-label={translate("关闭市场事件")} onClick={()=>setEventsOpen(false)}><Icon name="close"/></button></div>{history.map(event=><MarketStory key={event.id} event={event} history={history}/>)}</section></div>}<div className="notifications" aria-live="polite">{notices.map(notice=><div key={notice.id} className={'notice '+notice.kind}><Icon name={notice.kind==='error'?'signal':'check'}/><p>{notice.text}</p><button aria-label={translate("关闭通知")} onClick={()=>setNotices(values=>values.filter(item=>item.id!==notice.id))}><Icon name="close"/></button></div>)}</div></div>;
}
class ErrorBoundary extends Component<{children:ReactNode},{error:boolean}>{state={error:false};static getDerivedStateFromError(){return {error:true};}render(){return this.state.error?<div className="boot-screen"><h1>{translate("工作台暂时无法显示")}</h1><p>{translate("请重新载入。")}</p><button className="primary-button" onClick={()=>location.reload()}>{translate("重新载入")}</button></div>:this.props.children;}}
