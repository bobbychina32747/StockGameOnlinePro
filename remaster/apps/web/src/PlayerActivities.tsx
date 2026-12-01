import { FormEvent, useEffect, useState } from 'react';
import { Instrument, WorldEvent } from '../../../packages/domain/types';
import { translate as t } from './localization';
import { command, request, useSession } from './transport';
import { Panel } from './ui';

interface WorkStatus {
  state:'available'|'working'|'paid'|'season-blocked';
  wage:number;
  durationSeconds:number;
  readyAt:string|null;
  availableAt:string|null;
}
type Stance = 'bullish'|'neutral'|'bearish';
interface Tip { id:string; symbol:string; stance:Stance; sender:string; recipient:string; createdAt:string }
const stances:Record<Stance,string> = {bullish:'看涨',neutral:'观望',bearish:'看跌'};

// Mount one panel per role. A late response must never populate another player's inbox.
function usePlayerRead<T>(path:string) {
  const [data,setData] = useState<T>();
  const [error,setError] = useState('');
  const [revision,setRevision] = useState(0);
  const reload = () => setRevision(previous => previous + 1);
  useEffect(() => {
    const abort = new AbortController();
    setError('');
    void request<T>(path,undefined,{},abort.signal).then(value => {
      if (!abort.signal.aborted) setData(value);
    }).catch(cause => { if (!abort.signal.aborted) setError(cause.message); });
    return () => abort.abort();
  },[path,revision]);
  return {data,setData,error,setError,reload};
}

export function WorkShift() {
  const {connection} = useSession();
  const work = usePlayerRead<WorkStatus>('/work');
  const [busy,setBusy] = useState(false);
  const [now,setNow] = useState(Date.now);
  const status = work.data;
  const deadline = Date.parse(status?.readyAt ?? '');
  const nextShift = Date.parse(status?.availableAt ?? '');
  useEffect(() => {
    if (status?.state !== 'working' && status?.state !== 'paid') return;
    const timer = window.setInterval(() => setNow(Date.now()),1000);
    return () => window.clearInterval(timer);
  },[status?.state]);
  const dayChanged = status?.state === 'paid' && now >= nextShift;
  useEffect(() => { if (dayChanged) work.reload(); },[dayChanged]);
  const canCollect = status?.state === 'working' && now >= deadline;
  async function act() {
    if (busy || (!canCollect && status?.state !== 'available')) return;
    setBusy(true); work.setError('');
    try {
      const response = await command({kind:'work',action:canCollect?'collect':'start'});
      work.setData(response.data);
      setNow(Date.now());
    } catch (cause) { work.setError(cause instanceof Error ? cause.message : t('请求失败')); }
    finally { setBusy(false); }
  }
  return <Panel title={t('做工赚工资')}>
    {status && <div className="form-grid">
      <p>{t('每班报酬')} <strong>{status.wage}</strong> · {status.durationSeconds/60} {t('分钟')} · {t('每区每天一班，工资单独记账。')}</p>
      {status.state === 'available' && <button className="primary-button" disabled={busy || connection !== 'live'} onClick={act}>{t('开始工作')}</button>}
      {status.state === 'working' && <button className="primary-button" disabled={!canCollect || busy || connection !== 'live'} onClick={act}>
        {canCollect ? t('领取工资') : t('工作中')+' · '+Math.max(1,Math.ceil((deadline-now)/60000))+' '+t('分钟')}
      </button>}
      {status.state === 'paid' && <p>{t('工资已到账。下次开工时间')} {new Date(nextShift).toLocaleString()}</p>}
      {status.state === 'season-blocked' && <p>{t('参赛期间暂停开工和领薪。')}</p>}
    </div>}
    {!status && !work.error && <p role="status">{t('加载中…')}</p>}
    {work.error && <p role="alert">{t(work.error)} <button className="text-button" onClick={work.reload}>{t('重试')}</button></p>}
  </Panel>;
}

export function StockTips({stocks,initialSymbol}:{stocks:Instrument[];initialSymbol:string}) {
  const {connection} = useSession();
  const inbox = usePlayerRead<{items:Tip[]}>('/stock-tips');
  const [recipient,setRecipient] = useState('');
  const [symbol,setSymbol] = useState(initialSymbol);
  const [stance,setStance] = useState<Stance>('neutral');
  const [busy,setBusy] = useState(false);
  const [sent,setSent] = useState(false);
  const chosen = stocks.some(stock => stock.symbol === symbol) ? symbol : stocks[0]?.symbol;
  async function send(event:FormEvent) {
    event.preventDefault();
    if (busy || !recipient.trim() || !chosen) return;
    setBusy(true); setSent(false); inbox.setError('');
    try {
      await command({kind:'stock-tip',symbol:chosen,stance,recipient:recipient.trim()});
      setRecipient(''); setSent(true); inbox.reload();
    } catch (cause) { inbox.setError(cause instanceof Error ? cause.message : t('请求失败')); }
    finally { setBusy(false); }
  }
  return <Panel className="stock-tip-panel" title={t('私下交换观点')} action={<button className="text-button" onClick={inbox.reload}>{t('刷新')}</button>}>
    <form className="form-grid" onSubmit={send}>
      <label>{t('收件人游戏名')}<input autoComplete="off" value={recipient} required maxLength={50} onChange={e=>{setRecipient(e.target.value);setSent(false);}}/></label>
      <label>{t('股票')}<select value={chosen ?? ''} onChange={e=>setSymbol(e.target.value)}>{stocks.map(stock=><option value={stock.symbol} key={stock.symbol}>{stock.name} · {stock.symbol}</option>)}</select></label>
      <label>{t('我的观点')}<select value={stance} onChange={e=>setStance(e.target.value as Stance)}>{(Object.keys(stances) as Stance[]).map(value=><option key={value} value={value}>{t(stances[value])}</option>)}</select></label>
      <button className="primary-button" disabled={!chosen || !recipient.trim() || busy || connection !== 'live'}>{t('发送给对方')}</button>
    </form>
    {inbox.error && <p role="alert">{t(inbox.error)}</p>}
    {sent && <p role="status">{t('观点已发送')}</p>}
    {inbox.data?.items.map(tip=><article className="season-archive" key={tip.id}><strong>{tip.sender} → {tip.recipient}</strong>
      <p>{stocks.find(stock=>stock.symbol===tip.symbol)?.name ?? tip.symbol} · {t(stances[tip.stance])} · {new Date(tip.createdAt).toLocaleString()}</p></article>)}
    {inbox.data?.items.length===0 && <p className="muted">{t('暂无收发记录')}</p>}
  </Panel>;
}

const verdicts = {unverified:'待核实',confirmed:'已证实',denied:'已澄清'};
export function MarketStory({event,history}:{event:WorldEvent;history:WorldEvent[]}) {
  const original = event.verification && event.verification !== 'unverified'
    ? history.find(item=>item.storyId === event.storyId && item.verification === 'unverified') : undefined;
  return <article><span className="event-kind">D{event.day} / {event.verification ? t(verdicts[event.verification]) : event.kind}</span>
    <h3>{event.title}</h3><p>{event.detail}</p>
    {original && <details><summary>{t('查看原传闻')} · D{original.day}</summary><p>{original.title}</p><p>{original.detail}</p></details>}
  </article>;
}
