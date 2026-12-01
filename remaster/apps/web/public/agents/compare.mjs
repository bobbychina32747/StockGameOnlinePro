/**
 * compare.mjs - judge for comparing independent game accounts over one round.
 *
 * Public API (no I/O to the game happens here):
 *   startRound(origin, entries)             -> frozen round baseline (no secrets)
 *   finishRound(origin, baseline, entries)  -> ranked fee-inclusive results
 *   writeNewReport(path, report)            -> exclusive create, never overwrites
 *
 * CLI (only when this file is executed directly):
 *   node compare.mjs start  roster.json round.json
 *   node compare.mjs finish roster.json round.json
 *
 * Credentials come only from process.env[`${env}_USERNAME`] / [`${env}_PASSWORD`],
 * the server only from STOCKGAME_ORIGIN (default https://game.bobbycn.cc), and
 * ./game-client.mjs is imported lazily from the CLI branch only.
 */

import { mkdir, open, readFile, unlink } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const DEFAULT_ORIGIN = 'https://game.bobbycn.cc';

const MARKETS = new Set(['CN', 'HK', 'US']);
const ROUND_KIND = 'stockgame-compare-round';
const FINAL_KIND = 'stockgame-compare-final';
const MAX_LABEL = 80;
const MAX_ACCOUNT_ID = 128;
const MAX_ENV = 64;
/** Every observation of one round tick must be taken inside this server window. */
const MAX_SAMPLE_SPAN_MS = 60000;
const MIN_PLAYERS = 2;
const CREDENTIAL_KEY = /^(?:username|user|login|password|passwd|pass|token|access_?token|refresh_?token|secret|authorization|cookie|credentials?)$/i;
const USAGE = 'usage: node compare.mjs <start|finish> <roster.json> <round.json>';

// ---------------------------------------------------------------------------
// generic value readers
// ---------------------------------------------------------------------------

function fail(message) {
  throw new Error(message);
}

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function readText(value, where, max) {
  if (typeof value !== 'string') fail(`${where} must be a string`);
  const text = value.trim().replace(/\s+/g, ' ');
  if (!text) fail(`${where} must not be empty`);
  if (text.length > max) fail(`${where} must be at most ${max} characters`);
  return text;
}

function readInt(value, where, min = null) {
  if (!Number.isSafeInteger(value)) fail(`${where} must be a safe integer`);
  if (min !== null && value < min) fail(`${where} must be at least ${min}`);
  return value;
}

function readMarket(value, where = 'market') {
  const market = readText(value, where, 2).toUpperCase();
  if (!MARKETS.has(market)) fail(`${where} must be one of CN, HK or US`);
  return market;
}

function readOrigin(value) {
  let url;
  if (typeof value === 'string' && value.trim()) {
    try {
      url = new URL(value.trim());
    } catch {
      url = null;
    }
  }
  if (!url) fail('origin must be an absolute http(s) URL');
  if (url.protocol !== 'http:' && url.protocol !== 'https:') fail('origin must use http or https');
  if (url.username || url.password) fail('origin must not contain credentials');
  if (url.search || url.hash) fail('origin must not contain a query or fragment');
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

function readClock(value, where = 'clock') {
  if (!isObject(value)) fail(`${where} is missing`);
  const date = typeof value.date === 'string' ? value.date.trim() : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) fail(`${where}.date must be YYYY-MM-DD`);
  const phase = typeof value.phase === 'string' ? value.phase.trim() : '';
  if (!phase) fail(`${where}.phase must be a non-empty string`);
  return {
    date,
    day: readInt(value.day, `${where}.day`, 0),
    minute: readInt(value.minute, `${where}.minute`, 0),
    phase
  };
}

const sameClock = (a, b) => a.date === b.date && a.day === b.day && a.minute === b.minute && a.phase === b.phase;
const normalizeLabel = (label) => label.trim().replace(/\s+/g, ' ').toLowerCase();
const pairKey = (label, accountId) => `${normalizeLabel(label)}\u0000${accountId}`;

/** Percentage with 4 decimals, never -0. */
function percentOf(pnlCents, principalCents) {
  const percent = Number(((pnlCents * 100) / principalCents).toFixed(4));
  return percent === 0 ? 0 : percent;
}

// ---------------------------------------------------------------------------
// shared sample-set checks
// ---------------------------------------------------------------------------

/** Labels and accounts identify players, so both must be unique in a sample set. */
function checkUnique(players, what) {
  const labels = new Set();
  const accounts = new Set();
  for (const player of players) {
    const label = normalizeLabel(player.label);
    if (labels.has(label)) fail(`duplicate ${what} label "${player.label}"`);
    labels.add(label);
    if (accounts.has(player.accountId)) fail(`duplicate ${what} account "${player.accountId}"`);
    accounts.add(player.accountId);
  }
}

/** All observations of a set must be taken at the very same server tick. */
function checkClock(players, what) {
  const clock = players[0].clock;
  for (const player of players) {
    if (!sameClock(player.clock, clock)) fail(`${what} observations must share one trading moment`);
  }
  return { ...clock };
}

/** ...and within one minute of server time, so the tick cannot drift mid-set. */
function checkWindow(players, what) {
  let min = Infinity;
  let max = -Infinity;
  for (const player of players) {
    if (player.observedAt < min) min = player.observedAt;
    if (player.observedAt > max) max = player.observedAt;
  }
  if (max - min > MAX_SAMPLE_SPAN_MS) {
    fail(`${what} observations must be within ${MAX_SAMPLE_SPAN_MS} ms of each other`);
  }
  return { min, max };
}

// ---------------------------------------------------------------------------
// players and baseline
// ---------------------------------------------------------------------------

function readPlayer(raw, where) {
  if (!isObject(raw)) fail(`${where} must be a scorecard object`);
  return {
    label: readText(raw.label, `${where} label`, MAX_LABEL),
    accountId: readText(raw.accountId, `${where} accountId`, MAX_ACCOUNT_ID),
    market: readMarket(raw.market, `${where} market`),
    observedAt: readInt(raw.observedAt, `${where} observedAt`, 0),
    clock: readClock(raw.clock, `${where} clock`),
    initialEquityCents: readInt(raw.initialEquityCents, `${where} initialEquityCents`, 1),
    equityCents: readInt(raw.equityCents, `${where} equityCents`)
  };
}

/** An opening snapshot must be flat: fully in cash, 1x, no debt/orders/funds. */
function readOpeningPlayer(raw, where) {
  const player = readPlayer(raw, where);
  const label = `"${player.label}"`;
  if (player.equityCents !== player.initialEquityCents) fail(`${label} equityCents must equal its starting principal`);
  if (readInt(raw.cashCents, `${where} cashCents`) !== player.initialEquityCents) fail(`${label} must start fully in cash`);
  if (readInt(raw.debtCents, `${where} debtCents`) !== 0) fail(`${label} must start without debt`);
  if (readInt(raw.leverage, `${where} leverage`) !== 1) fail(`${label} must start at 1x leverage`);
  for (const field of ['positions', 'openOrders', 'fundHoldings']) {
    if (readInt(raw[field], `${where} ${field}`) !== 0) fail(`${label} must start without ${field}`);
  }
  return player;
}

function readPlayers(entries, reader) {
  if (!Array.isArray(entries)) fail('entries must be an array of scorecards');
  if (entries.length < MIN_PLAYERS) fail(`a round needs at least ${MIN_PLAYERS} players`);
  return entries.map((raw, index) => reader(raw, `entry ${index + 1}`));
}

/** Validate a saved round baseline (from startRound or round.json). */
function readBaseline(value) {
  if (!isObject(value)) fail('round baseline must be an object');
  if (value.kind !== ROUND_KIND || value.version !== 1) fail('round baseline is not a compare round');
  if (!Array.isArray(value.players) || value.players.length < MIN_PLAYERS) {
    fail(`round baseline must list at least ${MIN_PLAYERS} players`);
  }
  const players = value.players.map((raw, index) => {
    const where = `round player ${index + 1}`;
    if (!isObject(raw)) fail(`${where} must be an object`);
    return {
      label: readText(raw.label, `${where} label`, MAX_LABEL),
      accountId: readText(raw.accountId, `${where} accountId`, MAX_ACCOUNT_ID),
      initialEquityCents: readInt(raw.initialEquityCents, `${where} initialEquityCents`, 1),
      observedAt: readInt(raw.observedAt, `${where} observedAt`, 0)
    };
  });
  checkUnique(players, 'round player');
  const window = checkWindow(players, 'round');
  if (new Set(players.map((player) => player.initialEquityCents)).size !== 1) {
    fail('round baseline has unequal starting principal');
  }
  return {
    origin: readOrigin(value.origin),
    market: readMarket(value.market, 'round market'),
    clock: readClock(value.clock, 'round clock'),
    openedAt: window.max,
    players
  };
}

// ---------------------------------------------------------------------------
// public API
// ---------------------------------------------------------------------------

/**
 * Freeze the opening state of a round. All players must trade the same market,
 * share one complete trading tick observed within one minute, and start with
 * the same principal.
 */
export function startRound(origin, entries) {
  const serverOrigin = readOrigin(origin);
  const players = readPlayers(entries, readOpeningPlayer);
  checkUnique(players, 'player');
  const clock = checkClock(players, 'opening');
  checkWindow(players, 'opening');
  const [first] = players;
  for (const player of players) {
    if (player.market !== first.market) fail('every player must trade the same market');
    if (player.initialEquityCents !== first.initialEquityCents) fail('every player must start with the same principal');
  }
  return {
    kind: ROUND_KIND,
    version: 1,
    origin: serverOrigin,
    market: first.market,
    clock,
    players: players.map(({ label, accountId, initialEquityCents, observedAt }) => ({
      label,
      accountId,
      initialEquityCents,
      observedAt
    }))
  };
}

/**
 * Close a round. Closing snapshots are matched to their opening snapshot by
 * label + accountId, must all belong to one later trading tick, and must start
 * after the opening window. Results are ranked by fee-inclusive net P&L.
 */
export function finishRound(origin, baseline, entries) {
  const round = readBaseline(baseline);
  if (readOrigin(origin) !== round.origin) fail('the round belongs to a different game server');
  const closing = readPlayers(entries, readPlayer);
  if (closing.length !== round.players.length) {
    fail('a finish needs one scorecard for every player in the round');
  }
  checkUnique(closing, 'player');
  const closingClock = checkClock(closing, 'closing');
  const window = checkWindow(closing, 'closing');
  if (!(window.min > round.openedAt)) fail('every player must be sampled after the round opened');

  const openings = new Map(round.players.map((player) => [pairKey(player.label, player.accountId), player]));
  const results = closing.map((sample) => {
    const key = pairKey(sample.label, sample.accountId);
    const opening = openings.get(key);
    if (!opening) fail(`no opening snapshot matches "${sample.label}"`);
    openings.delete(key);
    if (sample.market !== round.market) fail(`"${sample.label}" is not in market ${round.market}`);
    if (sample.initialEquityCents !== opening.initialEquityCents) {
      fail(`"${sample.label}" reported a different starting principal`);
    }
    const pnlCents = sample.equityCents - opening.initialEquityCents;
    return {
      label: opening.label,
      accountId: opening.accountId,
      initialEquityCents: opening.initialEquityCents,
      equityCents: sample.equityCents,
      pnlCents,
      returnPct: percentOf(pnlCents, opening.initialEquityCents)
    };
  });
  if (openings.size > 0) fail('a finish needs one scorecard for every player in the round');

  return {
    kind: FINAL_KIND,
    version: 1,
    origin: round.origin,
    market: round.market,
    openedAt: round.openedAt,
    closedAt: window.max,
    closingClock,
    results: rankResults(results)
  };
}

/** Highest net P&L first; equal P&L shares a rank (1, 1, 3). */
function rankResults(results) {
  const sorted = results.slice().sort((a, b) => {
    if (b.pnlCents !== a.pnlCents) return b.pnlCents - a.pnlCents;
    const left = normalizeLabel(a.label);
    const right = normalizeLabel(b.label);
    if (left === right) return 0;
    return left < right ? -1 : 1;
  });
  let rank = 0;
  let previousPnl = null;
  return sorted.map((result, index) => {
    if (result.pnlCents !== previousPnl) rank = index + 1;
    previousPnl = result.pnlCents;
    return { rank, ...result };
  });
}

/** Exclusive create (O_EXCL): an existing round file is never overwritten. */
export async function writeNewReport(path, report) {
  if (typeof path !== 'string' || !path.trim()) fail('report path must be a non-empty string');
  if (report === undefined) fail('report is required');
  const target = path.trim();
  const json = JSON.stringify(report, (key, value) => (CREDENTIAL_KEY.test(key) ? undefined : value), 2);
  if (typeof json !== 'string') fail('report cannot be serialised to JSON');

  const directory = dirname(target);
  if (directory && directory !== '.') await mkdir(directory, { recursive: true });
  const handle = await open(target, 'wx', 0o600);
  try {
    await handle.writeFile(`${json}\n`, 'utf8');
    await handle.sync().catch(() => {});
  } catch (error) {
    await handle.close().catch(() => {});
    await unlink(target).catch(() => {});
    throw error;
  }
  await handle.close();
}

// ---------------------------------------------------------------------------
// CLI plumbing (never runs on import, never touches the game from the module)
// ---------------------------------------------------------------------------

/** Read JSON from disk, tolerating the UTF-8 BOM Windows editors add. */
async function readJson(path, what) {
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch {
    fail(`unable to read ${what} file`);
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  try {
    return JSON.parse(text);
  } catch {
    fail(`${what} file does not contain valid JSON`);
  }
}

function readRoster(value) {
  if (!isObject(value)) fail('roster must be an object');
  const market = readMarket(value.market, 'roster market');
  if (!Array.isArray(value.players) || value.players.length < MIN_PLAYERS) {
    fail(`roster needs at least ${MIN_PLAYERS} players`);
  }
  const labels = new Set();
  const environments = new Set();
  const players = value.players.map((raw, index) => {
    const where = `roster player ${index + 1}`;
    if (!isObject(raw)) fail(`${where} must be an object`);
    const label = readText(raw.label, `${where} label`, MAX_LABEL);
    const env = readText(raw.env, `${where} env`, MAX_ENV);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(env)) fail(`${where} env must be an environment variable prefix`);
    const labelKey = normalizeLabel(label);
    if (labels.has(labelKey)) fail(`duplicate roster label "${label}"`);
    labels.add(labelKey);
    if (environments.has(env)) fail(`duplicate roster env "${env}"`);
    environments.add(env);
    return { label, env };
  });
  return { market, players };
}

function credentialsFor(player) {
  const username = process.env[`${player.env}_USERNAME`];
  const password = process.env[`${player.env}_PASSWORD`];
  if (typeof username !== 'string' || !username.trim() || typeof password !== 'string' || !password) {
    fail(`missing credentials for "${player.label}"`);
  }
  return { username, password };
}

/** Fetch every player's scorecard concurrently; failures never echo credentials. */
async function collectScorecards(roster, origin) {
  let GameClient;
  try {
    ({ GameClient } = await import('./game-client.mjs'));
  } catch {
    fail('unable to load ./game-client.mjs');
  }
  if (typeof GameClient !== 'function') fail('./game-client.mjs does not export GameClient');

  return Promise.all(roster.players.map(async (player) => {
    const { username, password } = credentialsFor(player);
    let snapshot;
    try {
      const client = new GameClient({ origin, market: roster.market, username, password });
      if (!client || typeof client.scorecard !== 'function') throw new Error('client has no scorecard()');
      snapshot = await client.scorecard();
    } catch {
      fail(`scorecard failed for "${player.label}"`);
    }
    if (!isObject(snapshot)) fail(`scorecard for "${player.label}" is not an object`);
    if (readMarket(snapshot.market, `scorecard market for "${player.label}"`) !== roster.market) {
      fail(`"${player.label}" is not in market ${roster.market}`);
    }
    return { ...snapshot, label: player.label };
  }));
}

const sameLabels = (rosterPlayers, roundPlayers) => {
  const left = rosterPlayers.map((player) => normalizeLabel(player.label)).sort();
  const right = roundPlayers.map((player) => normalizeLabel(player.label)).sort();
  return left.length === right.length && left.every((label, index) => label === right[index]);
};

async function main(argv) {
  const [command, rosterPath, roundPath] = argv;
  if (argv.length !== 3 || !command || !rosterPath || !roundPath || (command !== 'start' && command !== 'finish')) {
    fail(USAGE);
  }
  const origin = readOrigin((process.env.STOCKGAME_ORIGIN || '').trim() || DEFAULT_ORIGIN);
  const roster = readRoster(await readJson(rosterPath, 'roster'));

  if (command === 'start') {
    const round = startRound(origin, await collectScorecards(roster, origin));
    await writeNewReport(roundPath, round);
    return round;
  }

  const saved = await readJson(roundPath, 'round');
  const round = readBaseline(saved);
  if (round.origin !== origin) fail('the round was started against a different game server');
  if (round.market !== roster.market) fail('the roster market does not match the saved round');
  if (!sameLabels(roster.players, round.players)) fail('the roster does not match the players saved in the round');
  return finishRound(origin, saved, await collectScorecards(roster, origin));
}

function invokedDirectly() {
  if (!process.argv[1]) return false;
  const entry = pathToFileURL(resolve(process.argv[1])).href;
  return process.platform === 'win32' ? entry.toLowerCase() === import.meta.url.toLowerCase() : entry === import.meta.url;
}

if (invokedDirectly()) {
  main(process.argv.slice(2)).then(
    (report) => process.stdout.write(`${JSON.stringify(report, null, 2)}\n`, () => process.exit(0)),
    (error) => process.stderr.write(`compare: ${error?.message || 'unexpected error'}\n`, () => process.exit(1))
  );
}
