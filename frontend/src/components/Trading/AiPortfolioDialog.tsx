import './ai-portfolio.css';
import { useEffect, useId, useRef, useState } from 'react';
import { useI18n } from '../../i18n';
import { marketApi, type AiPortfolio } from '../../services/api.client';

export interface AiSelection { kind:'bot'|'opponent'; id:string; name:string; market:string }

export function AiPortfolioLink({name,market,onClick}:{name:string;market?:string;onClick:()=>void}) {
  const {t} = useI18n();
  return <button className="ai-portfolio-link" aria-label={[name,market,t('ai.view')].filter(Boolean).join(' · ')} onClick={onClick}>
    {name} <small>{market && market+' · '}{t('ai.holdings')} ›</small>
  </button>;
}

export function AiPortfolioDialog({selection,onClose}:{selection:AiSelection;onClose:()=>void}) {
  const {t,lang} = useI18n();
  const {market,kind,id,name} = selection;
  const [data,setData] = useState<AiPortfolio>();
  const [failed,setFailed] = useState(false);
  const [attempt,retry] = useState(0);
  const ref = useRef<HTMLDialogElement>(null);
  const heading = useId();
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      try {
        const result = await marketApi.aiPortfolio(market,kind,id,controller.signal);
        if (!controller.signal.aborted) {setData(result); setFailed(false);}
      } catch {if (!controller.signal.aborted) setFailed(true);}
      if (!controller.signal.aborted) timer = setTimeout(refresh,20000);
    };
    void refresh();
    return () => {controller.abort(); clearTimeout(timer);};
  }, [market,kind,id,attempt]);
  const numbers = new Intl.NumberFormat(lang,{minimumFractionDigits:2,maximumFractionDigits:2});
  const weights = new Intl.NumberFormat(lang,{style:'percent',maximumFractionDigits:2});
  const money = (value:number|null) => value === null ? '—' : numbers.format(value);
  const weight = (value:number|null) => value === null ? '—' : weights.format(value);
  return <dialog ref={ref} className="ai-portfolio-dialog" aria-labelledby={heading} onCancel={onClose}>
    <header><div><h2 id={heading}>{name} · {t('ai.allocation')}</h2><small>{market} · {({CN:'CNY',HK:'HKD',US:'USD'} as Record<string,string>)[market]}</small></div>
      <button className="btn btn-ghost" autoFocus onClick={onClose}>{t('ai.close')}</button></header>
    {failed ? <p role="alert">{t('ai.failed')} <button className="btn btn-ghost" onClick={()=>{setFailed(false);retry(n=>n+1);}}>{t('ai.retry')}</button></p>
      : !data ? <p role="status">{t('ai.loading')}</p> : <>
      <dl className="allocation-totals">
        <div><dt>{t('ai.equity')}</dt><dd>{money(data.equity)}</dd></div>
        <div><dt>{t('ai.cash')}</dt><dd>{money(data.cash)} <small>{weight(data.cashWeight)}</small></dd></div>
        {data.debt > 0 && <div><dt>{t('ai.debt')}</dt><dd>{money(data.debt)}</dd></div>}
        {data.collateral > 0 && <div><dt>{t('ai.collateral')}</dt><dd>{money(data.collateral)}</dd></div>}
      </dl>
      {data.holdings.length ? <div className="allocation-table"><table className="table"><thead><tr>
        <th>{t('ai.stock')}</th><th>{t('ai.shares')}</th><th>{t('ai.value')}</th><th>{t('ai.weight')}</th>
      </tr></thead><tbody>{data.holdings.map(row=><tr key={row.symbol+Math.sign(row.quantity)}>
        <th scope="row">{row.name}<small>{row.code}{row.quantity < 0 && ' · '+t('ai.short')}{row.estimated && ' · '+t('ai.estimate')}</small></th>
        <td>{row.quantity.toLocaleString(lang)}</td><td>{money(row.marketValue)}</td><td>{weight(row.weight)}</td>
      </tr>)}</tbody></table></div> : <p>{t('ai.empty')}</p>}
      {data.equity === null && <p role="status">{t('ai.unpriced')}</p>}
    </>}
  </dialog>;
}
