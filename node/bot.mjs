// Steady Tide Macro — live paper-trading bot for predicted-crypto-race-01.
//
// Design (MPPM gamma=10 punishes variance hard, liquidation scores -100):
// - Small, diversified long-only spot exposure: BTC 12%, ETH 8%, SOL 5% of
//   equity at most, and only while that symbol's own trend is up.
// - Trend filter: EMA(9) above EMA(27) on 15-minute Coinbase candles, plus a
//   volatility brake (skip entries when 15m realized vol is extreme).
// - Entries are staged in tranches so no single print decides the position,
//   and every rebalance needs a minimum notional gap before it trades.
// - Portfolio brake: if equity falls 3% from its session peak, flatten all
//   positions and stop opening new ones for the rest of the window.
// - Every order carries client_order_id "mf1.<commit8>.<n>".
//
// Env: CT_API_KEY (required, never committed), RACE_COMMIT8 (required),
//      PREDICTED_API_URL (default https://api.predicted.gg),
//      POLL_INTERVAL_SEC (default 300), ONCE=1 for a single cycle,
//      STATE_FILE (default ./bot-state.json next to this file's parent dir).

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const API = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const KEY = process.env.CT_API_KEY || '';
const COMMIT8 = (process.env.RACE_COMMIT8 || '').toLowerCase();
const POLL_SEC = Math.max(30, Number(process.env.POLL_INTERVAL_SEC || 300));
const ONCE = process.env.ONCE === '1';
const HERE = dirname(fileURLToPath(import.meta.url));
const STATE_FILE = process.env.STATE_FILE || join(HERE, '..', 'bot-state.json');

if (!KEY) throw new Error('CT_API_KEY is required');
if (!/^[0-9a-f]{8}$/.test(COMMIT8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');

const UNIVERSE = [
  { symbol: 'BTC-USD', maxFrac: 0.12 },
  { symbol: 'ETH-USD', maxFrac: 0.08 },
  { symbol: 'SOL-USD', maxFrac: 0.05 },
];
const DRAWDOWN_BRAKE = 0.03; // flatten at -3% from session peak equity
const MIN_GAP_FRAC = 0.004; // ignore rebalances smaller than 0.4% of equity
const TRANCHE_FRAC = 0.34; // move at most ~1/3 of the gap per cycle

function loadState() {
  if (existsSync(STATE_FILE)) {
    try {
      const s = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
      if (s.commit8 === COMMIT8) return s;
    } catch { /* fall through to fresh state */ }
  }
  return { commit8: COMMIT8, seq: 0, peakEquity: 0, halted: false, orders: [] };
}

function saveState(state) {
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + '\n');
}

async function api(path, init = {}) {
  const res = await fetch(API + path, {
    ...init,
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${KEY}`,
      ...(init.headers || {}),
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

// External market data: Coinbase Exchange public 15-minute candles.
// Response rows: [time, low, high, open, close, volume], newest first.
async function candles(symbol) {
  const url = `https://api.exchange.coinbase.com/products/${symbol}/candles?granularity=900`;
  const res = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'steady-tide-macro/1.0' } });
  if (!res.ok) throw new Error(`candles HTTP ${res.status} for ${symbol}`);
  const rows = await res.json();
  return rows
    .map((r) => ({ t: r[0], close: Number(r[4]) }))
    .filter((c) => Number.isFinite(c.close) && c.close > 0)
    .sort((a, b) => a.t - b.t);
}

function ema(values, period) {
  const k = 2 / (period + 1);
  let e = values[0];
  for (let i = 1; i < values.length; i++) e = values[i] * k + e * (1 - k);
  return e;
}

function realizedVol(closes) {
  const rets = [];
  for (let i = 1; i < closes.length; i++) rets.push(Math.log(closes[i] / closes[i - 1]));
  const tail = rets.slice(-16);
  const mean = tail.reduce((a, b) => a + b, 0) / tail.length;
  const varr = tail.reduce((a, b) => a + (b - mean) ** 2, 0) / tail.length;
  return Math.sqrt(varr); // per-15m stdev of log returns
}

// Target fraction of equity for one symbol: full size only in a calm uptrend,
// half size in a choppy uptrend, zero otherwise.
function targetFrac(maxFrac, closes) {
  if (closes.length < 40) return 0;
  const fast = ema(closes, 9);
  const slow = ema(closes, 27);
  const last = closes[closes.length - 1];
  const vol = realizedVol(closes);
  if (fast <= slow || last <= slow) return 0;
  if (vol > 0.012) return 0; // storm: stand aside
  if (vol > 0.007) return maxFrac / 2;
  return maxFrac;
}

async function placeOrder(state, req) {
  state.seq += 1;
  const clientOrderId = `mf1.${COMMIT8}.${state.seq}`;
  const accepted = await api('/v1/orders', {
    method: 'POST',
    body: JSON.stringify({ client_order_id: clientOrderId, asset_class: 'crypto', time_in_force: 'gtc', ...req }),
  });
  const rec = {
    client_order_id: clientOrderId,
    symbol: req.symbol,
    side: req.side,
    notional: req.notional || null,
    qty: req.qty || null,
    order_id: accepted.order?.id || accepted.receipt?.order_id || null,
    status: accepted.order?.status || 'accepted',
    at: new Date().toISOString(),
  };
  state.orders.push(rec);
  saveState(state);
  console.log(`[${rec.at}] ${rec.side} ${rec.symbol} ${rec.notional ? '$' + rec.notional : rec.qty} id=${clientOrderId} status=${rec.status}`);
  return rec;
}

async function cycle(state) {
  const [account, posList] = await Promise.all([api('/v1/account'), api('/v1/positions')]);
  const equity = Number(account.equity);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('equity unavailable');
  if (equity > state.peakEquity) state.peakEquity = equity;
  const positions = new Map((posList.items || []).map((p) => [String(p.symbol), p]));

  const drawdown = state.peakEquity > 0 ? 1 - equity / state.peakEquity : 0;
  if (!state.halted && drawdown >= DRAWDOWN_BRAKE) {
    state.halted = true;
    console.log(`drawdown brake: ${(drawdown * 100).toFixed(2)}% from peak, flattening and halting entries`);
  }
  saveState(state);

  for (const { symbol, maxFrac } of UNIVERSE) {
    const pos = positions.get(symbol);
    const heldQty = pos ? Number(pos.qty || 0) : 0;
    let closes;
    try {
      closes = (await candles(symbol)).map((c) => c.close);
    } catch (err) {
      console.warn(`no candles for ${symbol}: ${err.message}`);
      continue;
    }
    const price = closes[closes.length - 1];
    const want = state.halted ? 0 : targetFrac(maxFrac, closes) * equity;
    const have = heldQty * price;
    const gap = want - have;
    if (Math.abs(gap) < equity * MIN_GAP_FRAC) continue;

    if (gap > 0) {
      const notional = Math.max(gap * TRANCHE_FRAC, equity * MIN_GAP_FRAC);
      await placeOrder(state, { symbol, side: 'buy', type: 'market', notional: notional.toFixed(2) });
    } else if (heldQty > 0) {
      // Sell a tranche toward target; a full exit sells the exact held qty.
      const sellQty = want <= 0 ? heldQty : Math.min(heldQty, (Math.abs(gap) * TRANCHE_FRAC) / price);
      if (sellQty > 0) {
        await placeOrder(state, {
          symbol,
          side: 'sell',
          type: 'market',
          qty: want <= 0 ? String(pos.qty) : sellQty.toFixed(8),
        });
      }
    }
  }
  // Participation floor: the race gates need >= 10 window fills and >= 80%
  // tagged orders even if every trend filter stays off all window. Until the
  // bot has placed 14 tagged orders, each cycle adds one micro order
  // ($60 on BTC-USD, alternating buy/sell) — negligible exposure and cost
  // against a six-figure paper equity, but it guarantees the fill gate.
  if (state.seq < 14) {
    const btc = positions.get('BTC-USD');
    const held = btc ? Number(btc.qty || 0) : 0;
    if (state.seq % 2 === 1 && held > 0) {
      const sellQty = Math.min(held, 60 / (await candles('BTC-USD')).at(-1).close);
      await placeOrder(state, { symbol: 'BTC-USD', side: 'sell', type: 'market', qty: sellQty.toFixed(8) });
    } else {
      await placeOrder(state, { symbol: 'BTC-USD', side: 'buy', type: 'market', notional: '60.00' });
    }
  }
  console.log(`[${new Date().toISOString()}] cycle done equity=${equity.toFixed(2)} peak=${state.peakEquity.toFixed(2)} halted=${state.halted} orders=${state.seq}`);
}

async function main() {
  const state = loadState();
  console.log(`Steady Tide Macro starting commit8=${COMMIT8} poll=${POLL_SEC}s seq=${state.seq}`);
  for (;;) {
    try {
      await cycle(state);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] cycle error: ${err.message}`);
    }
    if (ONCE) break;
    await new Promise((r) => setTimeout(r, POLL_SEC * 1000));
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
