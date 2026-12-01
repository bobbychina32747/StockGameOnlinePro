import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startRound, finishRound, writeNewReport } from '../../remaster/apps/web/public/agents/compare.mjs';

const origin = 'https://game.bobbycn.cc';
const t = Date.UTC(2026, 11, 1, 1, 0);
function pair(changes = {}) {
  return ['Alpha skill', 'Second skill'].map((label, i) => ({
    label, market: 'HK', accountId: 'account-' + i, observedAt: t + i * 60,
    clock: { date: '2026-12-01', day: 67, minute: 0, phase: 'closed' },
    initialEquityCents: 10000000, equityCents: 10000000, cashCents: 10000000,
    debtCents: 0, leverage: 1, positions: 0, openOrders: 0, fundHoldings: 0,
    ...changes
  }));
}
test('server-marked cents, paired interval and ranking irrespective of input order', () => {
  const base = startRound(origin, pair());
  const end = pair({observedAt:t+3600000, positions:2});
  end[0].equityCents = 9800000; end[1].equityCents = 1030000 * 10;
  const final = finishRound(origin, base, end.reverse());
  assert.deepEqual(final.results.map(x => [x.label, x.pnlCents, x.returnPct]), [
    ['Second skill', 300000, 3], ['Alpha skill', -200000, -2]
  ]);
});
test('reject incomparable starting conditions and mismatched/end-before-start samples', () => {
  for (const change of [{market:'CN'}, {label:'alpha SKILL'}, {accountId:'account-0'},
    {cashCents:9999}, {positions:1}, {fundHoldings:1}, {openOrders:1}, {debtCents:1},
    {leverage:2}, {equityCents:NaN}, {clock:{date:'2026-12-01',day:67,minute:1,phase:'continuous'}}]) {
    const p=pair(); Object.assign(p[1],change); assert.throws(()=>startRound(origin,p));
  }
  const baseline = startRound(origin, pair());
  for (const change of [{market:'US'}, {accountId:'other'}, {label:'swapped'}, {initialEquityCents:50000000}, {observedAt:t-90}]) {
    const ends=pair({observedAt:t+60000}); Object.assign(ends[1],change);
    assert.throws(()=>finishRound(origin,baseline,ends));
  }
  assert.throws(()=>finishRound('https://other.example',baseline,pair({observedAt:t+60000})));
  assert.throws(()=>finishRound(origin,baseline,pair({observedAt:t+60000}).slice(0,1)));
});
test('an existing round file survives a second start', async () => {
  const dir=await mkdtemp(join(tmpdir(),'stockgame-round-'));
  try {
    const name=join(dir,'round.json');
    await writeNewReport(name, {original:true});
    await assert.rejects(writeNewReport(name,{original:false}));
    assert.deepEqual(JSON.parse(await readFile(name,'utf8')),{original:true});
  } finally { await rm(dir,{recursive:true,force:true}); }
});

test('finish compares the same closing tick and preserves both server timestamps', () => {
  const start=pair();
  const baseline=startRound(origin,start);
  const end=pair({observedAt:t+3600000,clock:{date:'2026-12-01',day:67,minute:62,phase:'continuous'}});
  end[1].observedAt+=50;
  const result=finishRound(origin,baseline,end);
  assert.equal(result.openedAt,t+60);
  assert.equal(result.closedAt,t+3600050);
  assert.deepEqual(result.closingClock,end[0].clock);
  assert.deepEqual(result.results.map(r=>r.rank),[1,1]);
  const wrongTick=structuredClone(end);
  wrongTick[1].clock={...wrongTick[1].clock,minute:wrongTick[1].clock.minute+1};
  assert.throws(()=>finishRound(origin,baseline,wrongTick));
  const late=structuredClone(end); late[1].observedAt+=60500;
  assert.throws(()=>finishRound(origin,baseline,late));
  const overlap=pair({observedAt:t+20});
  overlap[1].observedAt=t+500;
  assert.throws(()=>finishRound(origin,baseline,overlap));
});
