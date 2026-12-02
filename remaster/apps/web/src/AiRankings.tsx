import { useEffect, useState } from 'react';
import type { MarketId } from '../../../packages/domain/types';
import { type AiSelection, PortfolioButton } from './AiPortfolio';
import { translate } from './localization';
import { request } from './transport';
import { Change, Empty, money, Panel } from './ui';

type SelectAi = (selection: AiSelection) => void;
interface BotRank { botKey?:string; username:string; rank:number; totalReturn:number }
interface SeasonRank { userId:string; username?:string; name?:string; botKey?:string; seasonReturn:number; seasonPnl:number }
interface Opponent { id:string; name:string; type:string; strategy:string; strategyName?:string; status?:string; positions:number; fills:number; pnlPct:number }

export function RealmRankings({market,rows,select}:{market:MarketId;rows:SeasonRank[];select:SelectAi}) {
  const [showBots,setShowBots] = useState(false);
  const [bots,setBots] = useState<BotRank[]>();
  const [error,setError] = useState(false);
  useEffect(() => {
    if (!showBots) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    setBots(undefined); setError(false);
    const refresh = async () => {
      try {
        const list = await request<BotRank[]>('/bot-rankings', undefined, {}, controller.signal);
        if (!controller.signal.aborted) {setBots(list); setError(false);}
      } catch {if (!controller.signal.aborted) setError(true);}
      if (!controller.signal.aborted) timer = setTimeout(refresh, 30000);
    };
    void refresh();
    return () => {controller.abort(); clearTimeout(timer);};
  }, [market,showBots]);
  const botButton = (key:string,name:string) => <PortfolioButton name={name} onClick={()=>select({kind:'bot',id:key,name,market})}/>;
  return <Panel title={translate('当前区服排名')} action={<div className="segmented">
    <button aria-pressed={!showBots} className={!showBots?'active':''} onClick={()=>setShowBots(false)}>{translate('赛季排名')}</button>
    <button aria-pressed={showBots} className={showBots?'active':''} onClick={()=>setShowBots(true)}>{translate('机器人玩家排行')}</button>
  </div>}>{showBots ? error ? <Empty>{translate('排行榜读取失败')}</Empty> : !bots ? <Empty>{translate('正在读取排行榜…')}</Empty>
    : !bots.length ? <Empty>{translate('暂无机器人玩家')}</Empty> : <div className="table-scroll"><table>
      <thead><tr>{['排名','交易员','总收益率'].map(label=><th key={label}>{translate(label)}</th>)}</tr></thead>
      <tbody>{bots.map(row=><tr key={row.botKey??row.username}><td>{row.rank}</td><td>{row.botKey?botButton(row.botKey,row.username):row.username}</td><td><Change value={row.totalReturn}/></td></tr>)}</tbody>
    </table></div> : <div className="table-scroll"><table>
      <thead><tr>{['排名','交易员','赛季收益','赛季盈亏'].map(label=><th key={label}>{translate(label)}</th>)}</tr></thead>
      <tbody>{rows.map((row,index)=><tr key={row.userId}><td>{index+1}</td>
        <td>{row.botKey ? botButton(row.botKey,row.username??row.botKey) : row.username??row.name??row.userId.slice(0,8)}</td>
        <td><Change value={Number(row.seasonReturn)/100}/></td><td>{money(Math.round(row.seasonPnl*100))}</td></tr>)}</tbody>
    </table></div>}</Panel>;
}

export function OpponentRanking({market,rows,select}:{market:MarketId;rows:Opponent[];select:SelectAi}) {
  return <Panel title={translate('AI 对手盘')}><div className="table-scroll"><table>
    <thead><tr>{['对手','类型','策略','状态','成交笔数','收益'].map(label=><th key={label}>{translate(label)}</th>)}</tr></thead>
    <tbody>{rows.map(row=><tr key={row.id}><td><PortfolioButton name={row.name} onClick={()=>select({kind:'opponent',id:row.id,name:row.name,market})}/></td>
      <td>{translate(row.type)}</td><td>{translate(row.strategyName??row.strategy)}</td><td>{translate(row.status??(row.positions?'持仓中':'等待信号'))}</td>
      <td>{Number(row.fills??0)}</td><td>{Number(row.pnlPct??0).toFixed(2)}%</td></tr>)}</tbody>
  </table></div></Panel>;
}
