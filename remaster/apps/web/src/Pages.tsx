import { AiPortfolioDialog, type AiSelection, PortfolioButton } from './AiPortfolio';
import { translate } from './localization';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { MarketId } from '../../../packages/domain/types';
import { command, logout, request, useSession } from './transport';
import { cents, preference, setWorkspace, useWorkspace } from './workspace';
import { Change, Empty, Icon, money, Panel, percent, useTranslate } from './ui';
import { FormalResearch, FormalReviews, FormalCapital } from './FormalPanels';
import { StockTips, WorkShift } from './PlayerActivities';
import { Laboratory } from './Laboratory';
type Notify=(text:string,kind?:string)=>void;
export function Portfolio({notify}:{notify:Notify}) {
  const {snapshot,principal}=useSession();const {market}=useWorkspace();const t=useTranslate();const held=snapshot?.accounts[market];const [recordTab,setRecordTab]=useState('trades');const [records,setRecords]=useState<any[]>([]);const [recordError,setRecordError]=useState('');
  useEffect(()=>{let ignored=false;setRecords([]);setRecordError('');void request<any[]>(`/activity/${recordTab}?market=${market}`).then(value=>{if(!ignored)setRecords(value);}).catch(error=>{if(!ignored)setRecordError(error.message);});return()=>{ignored=true;};},[market,recordTab,snapshot?.worldVersion,principal?.owner]);
  if(!held||!snapshot)return <Empty>{t(translate("只读模式"))}{translate(" · 连接后恢复账户")}</Empty>;
  return <><PageHeading title={t(translate("资产账本"))}/><div className="portfolio-summary"><Metric label={translate("当前净值")} value={money(held.equity)} hint={<Change value={held.totalReturn}/>}/><Metric label={t(translate("可用资金"))} value={money(held.available)} hint={translate(`挂单占用 ${money(held.reserved)}`)}/><Metric label={translate("融资 / 保证金")} value={money(held.debt)+' / '+money(held.collateral)} hint={held.marginRatio?translate(`维持担保比例 ${(held.marginRatio*100).toFixed(1)}%`):translate("无融资")}/><Metric label={translate("最大回撤")} value={(held.metrics.maxDrawdown*100).toFixed(2)+'%'} hint={translate(`Sharpe ${held.metrics.sharpe.toFixed(2)} · ${held.metrics.days} 个结算日`)}/></div><Panel title={translate("净值轨迹")} action={<span className="muted small">{translate("按游戏交易日结算")}</span>}><LineGraph values={[held.initialEquity,...held.equityHistory.map(item=>item.equity)]}/></Panel><div className="capital-layout"><Panel title={translate("基金与现金管理")}><div className="fund-note">{translate("净值按游戏交易日更新，指数基金可亏损；货币基金目标年化 2.5%。")}</div>{(['money','etf']as const).map(fund=><Fund key={fund} fund={fund} notify={notify}/>)}</Panel></div>{snapshot.formal&&<><FormalCapital notify={notify}/><WorkShift key={principal?.owner}/></>}<Panel title={translate("账户流水")} action={<div className="segmented">{[['trades',translate("成交记录")],['ledger',translate("成交净额")],['orders',translate("最近订单")]].map(([value,label])=><button key={value} className={recordTab===value?'active':''} onClick={()=>setRecordTab(value)}>{t(label)}</button>)}</div>}>{snapshot.formal&&<p className="muted small">{translate("显示最近 300 笔记录；成交净额为成交额扣手续费，融资占款另记债务和保证金。")}</p>}<div className="table-scroll"><table><thead><tr><th>{translate("记录")}</th><th>{translate("标的 / 类型")}</th><th>{translate("金额 / 数量")}</th><th>{translate("价格 / 方向")}</th></tr></thead><tbody>{records.map(row=><tr key={row.id}><td className="mono small">{row.id}<small>{row.reference??''}</small></td><td>{snapshot.instruments.find(item=>item.symbol===row.symbol)?.name??row.kind??row.type}</td><td className={'mono '+(recordTab==='ledger'?(row.amount>=0?'up':'down'):'')}>{recordTab==='ledger'?money(row.amount):row.quantity}</td><td className="mono">{recordTab==='ledger'?row.currency:money(row.price??row.averagePrice)}<small>{row.side??''}</small></td></tr>)}</tbody></table></div>{!records.length&&<Empty>{recordError||t(translate("暂无记录"))}</Empty>}</Panel></>;
}
function Fund({fund,notify}:{fund:'money'|'etf';notify:Notify}){const {snapshot,connection}=useSession();const {market}=useWorkspace();const t=useTranslate();const [action,setAction]=useState<'buy'|'sell'>('buy');const [amount,setAmount]=useState('1000');const held=snapshot?.accounts[market];const nav=snapshot?.markets[market].fundNav[fund]??10000;return <div className="fund-card"><div><strong>{t(fund==='money'?translate("货币基金"):translate("指数 ETF"))}</strong><span className="mono">NAV {(nav/10000).toFixed(4)}</span></div><p className="small muted">{translate("持有 ")}{((held?.funds[fund]??0)/100).toFixed(4)}{translate(" 份 · 市值 ")}{money(Math.round((held?.funds[fund]??0)*nav/10000))}</p><form onSubmit={event=>{event.preventDefault();try{void command({kind:'fund',market,fund,action,amount:cents(amount)}).then(()=>notify(translate("基金交易完成"))).catch(error=>notify(error.message,'error'));}catch(error){notify((error as Error).message,'error');}}}><select aria-label={translate("基金方向 ")+fund} value={action} onChange={event=>setAction(event.target.value as 'buy'|'sell')}><option value="buy">{t(translate("申购"))}</option><option value="sell">{t(translate("赎回"))}</option></select><input aria-label={translate("基金金额 ")+fund} inputMode="decimal" value={amount} onChange={event=>setAmount(event.target.value)} placeholder={action==='buy'?translate("金额"):translate("份额")}/><button disabled={connection!=='live'} className="outline-button">{t(action==='buy'?translate("申购"):translate("赎回"))}</button></form></div>;}
export function Competition({notify}:{notify:Notify}) {
  const [selected,setSelected] = useState<AiSelection|null>(null);
  const {snapshot,connection}=useSession();const {market}=useWorkspace();const t=useTranslate();const [scope,setScope]=useState('market');if(!snapshot)return <Empty>{t(translate("等待行情同步"))}</Empty>;const held=snapshot.accounts[market];const rows=snapshot.rankings.filter(row=>scope==='all'||row.market===market);
  return <><PageHeading title={t(translate("赛季竞技"))}/><div className="competition-hero"><div className="competition-copy"><p>{translate("参赛期间不能重置账户。")}</p></div><div className="competition-score"><span>{translate("你的市场收益")}</span><strong className={(held?.totalReturn??0)>=0?'up':'down'}>{percent(held?.totalReturn??0)}</strong><p>{market} / {held?.name??translate("离线只读")}</p></div></div><div className="season-grid">{([['week',translate("周赛"),5],['fortnight',translate("双周赛"),10],['month',translate("月赛"),20]]as const).map(([type,label,days])=>{const season=snapshot.seasons.find(item=>item.type===type&&item.market===market&&!item.finished);const joined=held&&season?.entrants[held.id];return <Panel key={type} title={t(label)}><div className="season-days"><strong>{days}</strong><span>TRADING DAYS</span></div><p className="muted small">{season?translate(`D${season.startDay} — D${season.endDay} · ${Object.keys(season.entrants).length} 位参与者`):translate("新赛场将在报名后开启")}</p><button className="primary-button" disabled={!!joined||connection!=='live'} onClick={()=>void command({kind:'season',market,type}).then(()=>notify(translate("报名成功"))).catch(error=>notify(error.message,'error'))}>{joined?translate("已报名"):t(translate("报名参赛"))}</button></Panel>;})}</div><Panel title={translate("交易员排名")} action={<div className="segmented"><button className={scope==='market'?'active':''} onClick={()=>setScope('market')}>{translate("当前市场")}</button><button className={scope==='all'?'active':''} onClick={()=>setScope('all')}>{translate("跨市场")}</button></div>}><div className="table-scroll"><table className="ranking-table"><thead><tr><th>{t(translate("排名"))}</th><th>{translate("交易员")}</th><th>{t(translate("当前市场"))}</th><th>{translate("策略 / 类型")}</th><th>{t(translate("收益率"))}</th><th>{translate("赛季积分")}</th></tr></thead><tbody>{rows.map((row,index)=><tr key={row.id} className={row.id===held?.id?'your-row':''}><td className="rank-number">{String(index+1).padStart(2,'0')}</td><td>{row.actor==='ai'?<PortfolioButton name={row.name} onClick={()=>setSelected({kind:'opponent',id:row.id,name:row.name,market:row.market})}/>:<strong>{row.name}</strong>}{row.id===held?.id&&<span className="chip amber">YOU</span>}</td><td>{row.market}</td><td><span className="chip">{row.actor==='ai'?'AI · '+row.strategy:'PLAYER'}</span></td><td><Change value={row.return}/></td><td className="mono">{row.seasonPoints}</td></tr>)}</tbody></table></div></Panel>{selected?.market===market&&<AiPortfolioDialog key={selected.id} selection={selected} onClose={()=>setSelected(null)}/>} {snapshot.seasons.some(season=>season.finished)&&<Panel title={translate("赛季档案")}>{snapshot.seasons.filter(season=>season.finished&&season.market===market).map(season=><details key={season.id} className="season-archive"><summary>{season.type} · D{season.startDay}—D{season.endDay}</summary>{Object.entries(season.entrants).sort(([,left],[,right])=>(right.final??right.initial)/right.initial-(left.final??left.initial)/left.initial).map(([accountId,entry],index)=><div key={accountId}>{index+1}. {snapshot.rankings.find(item=>item.id===accountId)?.name??accountId}<Change value={(entry.final??entry.initial)/entry.initial-1}/></div>)}</details>)}</Panel>}</>;
}
export function Research({notify}:{notify:Notify}) {
  const {snapshot,connection,config,principal}=useSession();
  const {symbol,focusBacktest}=useWorkspace();
  const t=useTranslate();
  const [selection,setSelection]=useState(symbol);
  const [strategy,setStrategy]=useState('ma');
  const [result,setResult]=useState<any>(null);
  const [busy,setBusy]=useState(false);
  const stockField=useRef<HTMLSelectElement>(null);

  useLayoutEffect(() => {
    const field = stockField.current;
    if (!field || focusBacktest === undefined) return;
    if (focusBacktest) {
      setSelection(symbol);
      field.form?.scrollIntoView({block:'center'});
      field.focus({preventScroll:true});
    } else {
      const main = field.closest('main');
      if (main) main.scrollTop = 0;
    }
    setWorkspace({focusBacktest:undefined});
  }, [focusBacktest, symbol]);

  function runBacktest(event:React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    void request('/backtest',{symbol:selection,strategy})
      .then(setResult)
      .catch(error=>notify(error.message,'error'))
      .finally(()=>setBusy(false));
  }

  return <>
    <PageHeading title={t(translate("策略研究"))}/>
    {config?.unified && principal && snapshot && <StockTips key={principal.owner} stocks={snapshot.instruments.filter(stock=>stock.market===principal.market)} initialSymbol={symbol}/>}
    <Laboratory/>
    <div className="research-layout"><Panel title={translate("策略实验")}>
      <form className="form-grid" onSubmit={runBacktest}>
        <label>{translate("回测标的")}
          <select ref={stockField} aria-label={translate("回测标的")} value={selection} onChange={event=>setSelection(event.target.value)}>
            {snapshot?.instruments.map(item=><option key={item.symbol} value={item.symbol}>{item.market} · {item.name}</option>)}
          </select>
        </label>
        <label>{translate("策略")}
          <select aria-label={translate("回测策略")} value={strategy} onChange={event=>setStrategy(event.target.value)}>
            <option value="ma">{translate("MA 10 / 30 交叉")}</option>
            <option value="rsi">{translate("RSI 14 反转")}</option>
            <option value="momentum">{translate("20 日动量")}</option>
          </select>
        </label>
        <button className="primary-button" disabled={connection!=='live'||busy}>
          {busy?translate("计算中…"):t(translate("开始回测"))} <Icon name="arrow"/>
        </button>
      </form>
    </Panel></div>
    {result&&<><div className="portfolio-summary"><Metric label={translate("策略收益")} value={percent(result.metrics.totalReturn)} hint={translate("模拟净值")}/><Metric label={translate("买入持有基准")} value={percent(result.benchmark)} hint={translate(`${result.curve.length} 根日线`)}/><Metric label={translate("最大回撤")} value={(result.metrics.maxDrawdown*100).toFixed(2)+'%'} hint={`Sharpe ${result.metrics.sharpe.toFixed(2)}`}/><Metric label={translate("成交笔数")} value={String(result.trades.length)} hint={translate("含分档与部分成交")}/></div><Panel title={translate("回测净值")}><LineGraph values={result.curve.map((point:any)=>point.equity)}/></Panel><Panel title={translate("策略成交")}><div className="table-scroll"><table><thead><tr><th>{translate("交易日")}</th><th>{translate("方向")}</th><th>{translate("数量")}</th><th>{translate("价格")}</th></tr></thead><tbody>{result.trades.slice(-50).map((trade:any)=><tr key={trade.id}><td>D{trade.day}</td><td>{trade.buyer.startsWith('backtest')?translate("买入"):translate("卖出")}</td><td>{trade.quantity}</td><td className="mono">{money(trade.price)}</td></tr>)}</tbody></table></div></Panel></>}{config?.unified&&<FormalResearch/>}
  </>;
}
export function Profile({notify}:{notify:Notify}){const session=useSession();const workspace=useWorkspace();const t=useTranslate();const held=session.snapshot?.accounts[workspace.market];return <><PageHeading title={t(translate("个人中心"))}/><div className="two-column"><Panel title={translate("交易员档案")}><div className="profile-heading"><div className="avatar large">{session.principal?.name.slice(0,1)??'S'}</div><div><h2>{session.principal?.name??translate("离线观察员")}</h2><p className="muted">{session.principal?.mode==='sandbox'?translate("沙盒账号"):session.principal?.mode==='game'?translate("游戏账号"):translate("站点账号")}</p></div></div><p>{translate("当前段位 ")}<span className="chip amber">{(held?.totalReturn??0)>=.3?translate("市场领航者"):(held?.totalReturn??0)>=.1?translate("稳健交易员"):translate("新晋交易员")}</span></p><button className="outline-button" onClick={()=>void logout().catch(error=>notify(error.message,'error'))}>{translate("退出当前角色")}</button></Panel><Panel title={translate("工作台设置")}><div className="settings-list"><label>{translate("界面语言")}<select value={workspace.language} onChange={event=>preference('language',event.target.value)}><option value="zh-CN">{translate("简体中文")}</option><option value="en">English</option><option value="zh-Hant">{translate("繁體中文")}</option></select></label><label>{translate("主题")}<select value={workspace.theme} onChange={event=>preference('theme',event.target.value)}><option value="dark">{t(translate("深色"))}</option><option value="light">{t(translate("浅色"))}</option></select></label><label>{translate("行情配色")}<select value={String(workspace.upIsRed)} onChange={event=>preference('upIsRed',event.target.value==='true')}><option value="true">{translate("红涨绿跌")}</option><option value="false">{translate("绿涨红跌")}</option></select></label><label className="check-label"><input type="checkbox" checked={workspace.reducedMotion} onChange={event=>preference('reducedMotion',event.target.checked)}/>{translate("减少动画")}</label></div></Panel></div>{session.config?.unified&&<FormalReviews/>}{!session.config?.unified&&<Panel title={translate("成长与成就")}><div className="achievements">{[['first-trade',translate("第一笔成交"),translate("完成一次真实撮合")],['return-10',translate("越过 10%"),translate("账户净值收益达到 10%")],['diversified',translate("分散配置"),translate("同时持有五个标的")],['global-trader',translate("区服交易员"),translate("在当前区服积累交易经验")]].map(([id,title,detail])=><div key={id} className={'achievement '+(held?.achievements.includes(id)?'unlocked':'')}><Icon name={held?.achievements.includes(id)?'check':'cup'}/><strong>{title}</strong><small>{detail}</small><span className="chip">{held?.achievements.includes(id)?translate("已解锁"):translate("未解锁")}</span></div>)}</div></Panel>}</>;}
export function PageHeading({title}:{title:string}){return <div className="page-heading"><h1>{title}</h1></div>;}
function Metric({label,value,hint}:{label:string;value:string;hint:React.ReactNode}){return <div className="metric"><label>{label}</label><strong>{value}</strong><small>{hint}</small></div>;}
export function LineGraph({values}:{values:number[]}){const low=Math.min(...values);const high=Math.max(...values);const range=Math.max(1,high-low);const points=values.map((value,index)=>`${20+index/Math.max(1,values.length-1)*960},${150-(value-low)/range*120}`).join(' ');return <div className="line-graph"><svg viewBox="0 0 1000 180" role="img" aria-label={translate("净值曲线")}><defs><linearGradient id="equity-fill" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#e5af4b" stopOpacity=".2"/><stop offset="1" stopColor="#e5af4b" stopOpacity="0"/></linearGradient></defs>{[30,70,110,150].map(y=><line key={y} x1="20" y1={y} x2="980" y2={y} stroke="currentColor" opacity=".12"/>)}<polygon points={'20,160 '+points+' 980,160'} fill="url(#equity-fill)"/><polyline points={points} fill="none" stroke="#e5af4b" strokeWidth="2"/>{values.length===1&&<circle cx="20" cy="150" r="3" fill="#e5af4b"/>}</svg><div><span>{money(low)}</span><span>{values.length}{translate(" 个观测点")}</span><span>{money(high)}</span></div></div>;}
