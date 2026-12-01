import { translate } from './localization';
import { useEffect, useRef, useState } from 'react';
import * as echarts from 'echarts/core';
import { CandlestickChart, LineChart, BarChart } from 'echarts/charts';
import { GridComponent, TooltipComponent, DataZoomComponent, LegendComponent } from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';
import { Candle } from '../../../packages/domain/types';
import { request, useSession, cacheCandles, cachedCandles, peekCachedCandles } from './transport';
import { useWorkspace } from './workspace';
import { useTranslate, Empty } from './ui';
echarts.use([CandlestickChart,LineChart,BarChart,GridComponent,TooltipComponent,DataZoomComponent,LegendComponent,CanvasRenderer]);
const periods=[['1m','分时'],['5m','5m'],['60m','60m'],['day','日线'],['week','周线'],['month','月线']];
function sameCandles(before:Candle[],after:Candle[]):boolean{return before.length===after.length&&before.every((bar,i)=>['time','open','high','low','close','volume'].every(key=>bar[key as keyof Candle]===after[i][key as keyof Candle]));}
export function Chart({symbol}:{symbol:string}) {
  const t=useTranslate();const {theme,upIsRed,reducedMotion,language,market,page}=useWorkspace();const session=useSession();
  const zoomKey=useRef('');const legendKey=useRef('');
  const element=useRef<HTMLDivElement>(null);const instance=useRef<echarts.ECharts|null>(null);const [period,setPeriod]=useState('day');const [indicator,setIndicator]=useState('MA');const [adjusted,setAdjusted]=useState(false);
  const cacheKey=`calendar-v2:${market}:${symbol}:${period}:${adjusted}`;
  const [history,setHistory]=useState<{key:string;bars:Candle[]}>({key:cacheKey,bars:peekCachedCandles<Candle>(cacheKey)});
  const bars=history.key===cacheKey?history.bars:peekCachedCandles<Candle>(cacheKey);
  const [error,setError]=useState('');const [historyStatus,setHistoryStatus]=useState('loading');const [replay,setReplay]=useState(false);const [playing,setPlaying]=useState(false);const [cursor,setCursor]=useState(30);const [speed,setSpeed]=useState(4);
  useEffect(()=>{
    if(page&&page!=='trade')return;
    let cancelled=false,freshLoaded=false,pending=false;
    let lastBars=peekCachedCandles<Candle>(cacheKey);
    const controller=new AbortController();
    setHistory({key:cacheKey,bars:lastBars});setError('');setHistoryStatus('loading');
    void cachedCandles<Candle>(cacheKey).then(values=>{if(!cancelled&&!freshLoaded&&values.length){lastBars=values;setHistory({key:cacheKey,bars:values});}});
    const load=()=>{
      if(cancelled||pending)return;pending=true;
      void request<Candle[]>(`/history/${encodeURIComponent(symbol)}?interval=${period}&adjusted=${adjusted}&all=${['day','week','month'].includes(period)}`,undefined,{},controller.signal).then(result=>{
        if(cancelled)return;
        freshLoaded=true;const bars=result.slice(-600);
        if(!sameCandles(lastBars,bars)){setHistory({key:cacheKey,bars});lastBars=bars;}
        setHistoryStatus('live');setError('');void cacheCandles(cacheKey,result);
      }).catch(failure=>{if(!cancelled){setError(failure.message);setHistoryStatus('stale');}}).finally(()=>{pending=false;});
    };
    load();const timer=setInterval(load,5000);
    return()=>{cancelled=true;controller.abort();clearInterval(timer);};
  },[cacheKey,session.principal?.owner,page]);
  useEffect(()=>{if(!element.current)return;const chart=echarts.init(element.current);instance.current=chart;const observer=new ResizeObserver(()=>chart.resize());observer.observe(element.current);return()=>{observer.disconnect();chart.dispose();instance.current=null;};},[]);
  useEffect(()=>{
    if(!instance.current)return;
    const source=replay?bars.slice(0,cursor):bars;
    const locale=language==='en'?'en-GB':language;
    const formatter=new Intl.DateTimeFormat(locale,{timeZone:market==='US'?'America/New_York':market==='HK'?'Asia/Hong_Kong':'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit',...(['1m','5m','60m'].includes(period)?{hour:'2-digit',minute:'2-digit'}:{})});
    const labels=source.map(bar=>formatter.format(bar.time));
    const key=`${symbol}:${period}:${adjusted}:${replay}`;const previous=(instance.current.getOption()?.dataZoom as {start?:number;end?:number}[]|undefined)?.[0];
    const zoom=zoomKey.current===key&&previous?{start:previous.start,end:previous.end}:{start:Math.max(0,100-180/Math.max(1,source.length)*100),end:100};if(source.length)zoomKey.current=key;
    const previousLegend=(instance.current.getOption()?.legend as {selected?:Record<string,boolean>}[]|undefined)?.[0]?.selected;const legendSelected=legendKey.current===key&&previousLegend?previousLegend:undefined;legendKey.current=key;
    const up=upIsRed?'#fa7670':'#58c9a0';const down=upIsRed?'#58c9a0':'#fa7670';const muted=theme==='dark'?'#718194':'#637181';const line=theme==='dark'?'#26303b':'#dce1e6';const closes=source.map(bar=>bar.close/100);
    const series:any[]=[{id:'price-candles',name:'OHLC',type:'candlestick',barMinWidth:2,barMaxWidth:14,data:source.map(bar=>[bar.open/100,bar.close/100,bar.low/100,bar.high/100]),itemStyle:{color:up,color0:down,borderColor:up,borderColor0:down,borderWidth:1}}];
    if(indicator==='MA')for(const [span,color]of [[5,'#e5af4b'],[20,'#8faee3']]as const)series.push({name:'MA'+span,type:'line',data:closes.map((_,index)=>index<span-1?null:closes.slice(index-span+1,index+1).reduce((sum,value)=>sum+value,0)/span),symbol:'none',lineStyle:{width:1,color}});
    if(indicator==='BOLL'){const mid=closes.map((_,index)=>index<19?null:closes.slice(index-19,index+1).reduce((sum,value)=>sum+value,0)/20);for(const [offset,name]of [[0,'MID'],[2,'UPPER'],[-2,'LOWER']]as const)series.push({name,type:'line',symbol:'none',data:mid.map((value,index)=>value===null?null:value+offset*Math.sqrt(closes.slice(index-19,index+1).reduce((sum,price)=>sum+(price-value)**2,0)/20)),lineStyle:{width:1,color:offset===0?'#e5af4b':'#8faee3'}});}
    const positiveVolumes = source.map(bar => bar.volume).filter(volume => volume > 0);
    const volumePanelHeight = instance.current.getHeight() * 0.13;
    const linearRange = Math.min(100, Math.max(2, volumePanelHeight / 2));
    const logVolume = indicator !== 'RSI' && positiveVolumes.length > 1
      && Math.max(...positiveVolumes) >= linearRange * Math.min(...positiveVolumes);
    const shares = new Intl.NumberFormat(locale);
    const compactShares = new Intl.NumberFormat(locale, {notation:'compact'});
    // Zero stays on the baseline. Each step above one share is a power of ten.
    const volumeHeight = (volume:number) => logVolume && volume > 0 ? 1 + Math.log10(volume) : volume;
    const volumeAtHeight = (height:number) => logVolume && height > 0 ? 10 ** (height - 1) : height;
    if(indicator==='RSI')series.push({name:'RSI14',type:'line',xAxisIndex:1,yAxisIndex:1,symbol:'none',data:closes.map((_,index)=>{if(index<14)return null;let gain=0,loss=0;for(let offset=index-13;offset<=index;offset++){const change=closes[offset]-closes[offset-1];gain+=Math.max(0,change);loss+=Math.max(0,-change);}return loss===0?100:100-100/(1+gain/loss);}),lineStyle:{color:'#e5af4b',width:1}});
    else series.push({
      id:'volume',name:'Volume',type:'bar',xAxisIndex:1,yAxisIndex:1,barMaxWidth:14,
      data:source.map(bar=>({value:volumeHeight(bar.volume),itemStyle:{color:bar.close>=bar.open?up:down,opacity:.65}})),
      tooltip:{valueFormatter:(_height:number,dataIndex:number)=>shares.format(source[dataIndex].volume)},
    });
    const secondaryAxis=indicator==='RSI'
      ? {scale:true,axisLabel:{formatter:(value:number)=>value.toFixed(0)},axisPointer:{label:{formatter:({value}:{value:number})=>value.toFixed(2)}}}
      : {min:0,minInterval:1,splitNumber:2,axisLabel:{formatter:(value:number)=>compactShares.format(volumeAtHeight(value))},
         axisPointer:{label:{formatter:({value}:{value:number})=>shares.format(Math.round(volumeAtHeight(value)))}}};
    instance.current.setOption({
      animation: false,
      backgroundColor: 'transparent',
      legend: {
        formatter: (name:string) => name === 'Volume' ? t('成交量') + (logVolume ? ' (log₁₀)' : '') : name,
        top: 6, textStyle: {color:muted,fontSize:10}, itemWidth: 12, itemHeight: 7,
        ...(legendSelected ? {selected:legendSelected} : {}),
      },
      tooltip: {
        trigger: 'axis', axisPointer: {type:'cross'},
        valueFormatter: (value:any) => typeof value === 'number' ? (Number.isFinite(value) ? value.toFixed(2) : '—') : String(value ?? '—'),
        backgroundColor: theme === 'dark' ? '#202833' : '#fff', borderColor: line,
        textStyle: {color:theme === 'dark' ? '#e5e8ed' : '#15212e'},
      },
      grid: [{left:56,right:18,top:36,height:'61%'},{left:56,right:18,top:'76%',height:'13%'}],
      xAxis: [
        {type:'category',data:labels,boundaryGap:true,axisLabel:{color:muted,fontSize:10},axisLine:{lineStyle:{color:line}},splitLine:{show:false}},
        {type:'category',data:labels,gridIndex:1,axisLabel:{show:false},axisLine:{lineStyle:{color:line}}},
      ],
      yAxis: [
        {scale:true,axisLabel:{color:muted,fontSize:10,formatter:(value:number)=>value.toFixed(2)},
          axisPointer:{label:{formatter:({value}:{value:number})=>Number(value).toFixed(2)}},splitLine:{lineStyle:{color:line,type:'dashed'}}},
        {...secondaryAxis,gridIndex:1,axisLabel:{...secondaryAxis.axisLabel,color:muted,fontSize:9},splitLine:{show:false}},
      ],
      dataZoom: [
        {type:'inside',xAxisIndex:[0,1],...zoom},
        {type:'slider',xAxisIndex:[0,1],...zoom,height:14,bottom:2,showDetail:false,borderColor:line,
          backgroundColor:'transparent',fillerColor:'rgba(229,175,75,.08)',handleStyle:{color:'#e5af4b'}},
      ],
      series,
    }, true);
  },[bars,theme,upIsRed,reducedMotion,language,symbol,period,adjusted,indicator,replay,cursor]);
  useEffect(()=>{if(!replay||!playing)return;const timer=setInterval(()=>setCursor(value=>{if(value>=bars.length){setPlaying(false);return value;}return Math.min(bars.length,value+speed);}),500);return()=>clearInterval(timer);},[replay,playing,speed,bars.length]);
  return <section className="chart-panel"><div className="chart-tools"><div className="segmented">{periods.map(([value,label])=><button key={value} className={period===value?'active':''} onClick={()=>{setPeriod(value);setReplay(false);}}>{language==='en'&&value==='day'?'D':language==='en'&&value==='week'?'W':language==='en'&&value==='month'?'M':t(label)}</button>)}</div><div className="chart-options">{bars.length>0&&historyStatus!=='live'&&<span className="muted small" role="status" title={error||undefined}>{t(historyStatus==='stale'?translate("历史行情暂未更新"):translate("更新中…"))}</span>}<select aria-label={translate("指标")} value={indicator} onChange={event=>setIndicator(event.target.value)}><option>MA</option><option>BOLL</option><option>RSI</option><option value="none">—</option></select><button className={adjusted?'text-button amber':'text-button'} onClick={()=>setAdjusted(!adjusted)}>{adjusted?translate("前复权"):translate("不复权")}</button><button className="text-button" onClick={()=>{setReplay(!replay);setCursor(30);setPlaying(false);}}>{t(translate("复盘回放"))}</button></div></div><div className="chart-canvas" ref={element} aria-label={translate("股票行情图表")}/>{bars.length===0&&<div className="chart-empty"><Empty>{error||t(translate(historyStatus==='live'?"暂无历史行情":"等待行情同步"))}</Empty></div>}{replay&&<div className="replay-controls"><button onClick={()=>setPlaying(!playing)}>{t(playing?translate("暂停"):translate("播放"))}</button><input aria-label={translate("回放进度")} type="range" min="1" max={Math.max(1,bars.length)} value={cursor} onChange={event=>setCursor(Number(event.target.value))}/><select aria-label={translate("回放速度")} value={speed} onChange={event=>setSpeed(Number(event.target.value))}>{[1,4,16].map(value=><option key={value} value={value}>{value}×</option>)}</select><span>{Math.min(cursor,bars.length)} / {bars.length}</span></div>}</section>;
}
