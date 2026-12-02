import './ai-portfolio.css';
import { useEffect, useId, useRef, useState } from 'react';
import type { AiPortfolio } from '../../../packages/protocol/ai-portfolio';
import type { MarketId } from '../../../packages/domain/types';
import { request } from './transport';
import { useWorkspace } from './workspace';
import { translate } from './localization';

export interface AiSelection { kind: 'opponent' | 'bot'; id: string; name: string; market: MarketId }

export function PortfolioButton({name,onClick}:{name:string;onClick:()=>void}) {
  return <button className="text-button portfolio-link" aria-label={name + ' · ' + translate('查看持仓')} onClick={onClick}>
    {name} <span>{translate('持仓')} ›</span>
  </button>;
}

export function AiPortfolioDialog({selection,onClose}:{selection:AiSelection;onClose:()=>void}) {
  const {language} = useWorkspace();
  const [data,setData] = useState<AiPortfolio>();
  const [failed,setFailed] = useState(false);
  const [attempt,retry] = useState(0);
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  const {market,kind,id,name} = selection;
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      try {
        const portfolio = await request<AiPortfolio>('/ai-portfolio?' + new URLSearchParams({kind,id}), undefined, {}, controller.signal);
        if (!controller.signal.aborted) { setData(portfolio); setFailed(false); }
      } catch { if (!controller.signal.aborted) setFailed(true); }
      if (!controller.signal.aborted) timer = setTimeout(load, 15000);
    };
    void load();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [market,kind,id,attempt]);
  const numbers = new Intl.NumberFormat(language,{minimumFractionDigits:2,maximumFractionDigits:2});
  const weights = new Intl.NumberFormat(language,{style:'percent',maximumFractionDigits:2});
  const money = (value:number|null) => value === null ? '—' : numbers.format(value);
  const weight = (value:number|null) => value === null ? '—' : weights.format(value);
  return <dialog className="ai-portfolio-dialog" ref={dialog} aria-labelledby={title} onCancel={onClose}>
    <header><div><h2 id={title}>{name} · {translate('股票配置')}</h2><small>{market} · {{CN:'CNY',HK:'HKD',US:'USD'}[market]}</small></div>
      <button className="outline-button" autoFocus onClick={onClose}>{translate('关闭')}</button></header>
    {failed ? <p role="alert">{translate('持仓读取失败')} <button className="text-button" onClick={()=>{setFailed(false);retry(n=>n+1);}}>{translate('重试')}</button></p>
      : !data ? <p role="status">{translate('正在读取持仓…')}</p> : <>
      <dl className="allocation-totals">
        <div><dt>{translate('净资产')}</dt><dd>{money(data.equity)}</dd></div>
        <div><dt>{translate('现金')}</dt><dd>{money(data.cash)} <small>{weight(data.cashWeight)}</small></dd></div>
        {data.debt > 0 && <div><dt>{translate('融资负债')}</dt><dd>{money(data.debt)}</dd></div>}
        {data.collateral > 0 && <div><dt>{translate('冻结保证金')}</dt><dd>{money(data.collateral)}</dd></div>}
        {!!data.fundsValue && <div><dt>{translate('基金市值')}</dt><dd>{money(data.fundsValue)}</dd></div>}
      </dl>
      {data.holdings.length ? <div className="table-scroll"><table>
        <thead><tr>{['股票','股数','持仓市值','占净资产'].map(label=><th key={label}>{translate(label)}</th>)}</tr></thead>
        <tbody>{data.holdings.map(row=><tr key={row.symbol + Math.sign(row.quantity)}>
          <th scope="row">{row.name}<small>{row.code}{row.quantity < 0 && ' · '+translate('空头')}{row.estimated && ' · '+translate('按成本估值')}</small></th>
          <td>{row.quantity.toLocaleString(language)}</td><td>{money(row.marketValue)}</td><td>{weight(row.weight)}</td>
        </tr>)}</tbody>
      </table></div> : <p>{translate('当前没有股票持仓')}</p>}
      {data.equity === null && <p role="status">{translate('部分持仓缺少报价，净资产和占比暂不可用。')}</p>}
    </>}
  </dialog>;
}
