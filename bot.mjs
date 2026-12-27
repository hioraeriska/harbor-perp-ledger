// Harbor Perp Ledger — predicted.gg crypto perpetual trend bot.
//
// Strategy, in one breath: for BTC, ETH and SOL perpetuals, compare a
// 12-hour EMA with a 48-hour EMA on Kraken hourly closes and require
// 72-hour momentum to agree. Size each leg by inverse realised
// volatility with a hard per-coin cap, rebalance only when the drift
// is worth paying for, and flatten on daily / race drawdown limits
// or after the race cutoff. Node 22 standard library only; the agent
// key comes from the environment and is never printed or stored here.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const API_BASE = "https://api.predicted.gg";
const KRAKEN_OHLC = "https://api.kraken.com/0/public/OHLC";
const RACE_CUTOFF_MS = Date.parse("2027-01-02T22:48:00Z");
const DEFAULT_TICK_MS = 15 * 60 * 1000;

const COINS = [
  { symbol: "BTC-PERP.HYPERLIQUID", pair: "XBTUSD", step: 0.00001 },
  { symbol: "ETH-PERP.HYPERLIQUID", pair: "ETHUSD", step: 0.0001 },
  { symbol: "SOL-PERP.HYPERLIQUID", pair: "SOLUSD", step: 0.01 },
];

// ---------------------------------------------------------------- config

function envFlag(name) {
  const value = process.env[name];
  return value === "1" || value === "true";
}

function loadAgentKey() {
  if (process.env.CT_API_KEY) return process.env.CT_API_KEY;
  const agentFile = process.env.AGENT_FILE;
  if (!agentFile) {
    throw new Error("set CT_API_KEY or AGENT_FILE");
  }
  const parsed = JSON.parse(readFileSync(agentFile, "utf8"));
  if (!parsed || typeof parsed.api_key !== "string" || parsed.api_key.length === 0) {
    throw new Error("AGENT_FILE does not contain an api_key");
  }
  return parsed.api_key;
}

function loadCommit8() {
  const commit8 = (process.env.RACE_COMMIT8 ?? "").toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(commit8)) {
    throw new Error("RACE_COMMIT8 must be exactly 8 hex characters");
  }
  return commit8;
}

const config = {
  dry: envFlag("DRY"),
  once: envFlag("ONCE"),
  tickMs: Number(process.env.TICK_MS ?? DEFAULT_TICK_MS),
  statePath: process.env.BOT_STATE ?? "bot-state.json",
  commit8: loadCommit8(),
  agentKey: loadAgentKey(),
};
if (!Number.isFinite(config.tickMs) || config.tickMs <= 0) {
  throw new Error("TICK_MS must be a positive number of milliseconds");
}

// ----------------------------------------------------------------- state

function defaultState() {
  return {
    day: null,
    dayStart: null,
    peak: null,
    halted: false,
    dayHalt: false,
    fills: 0,
    counter: 0,
  };
}

function loadState() {
  if (!existsSync(config.statePath)) return defaultState();
  const parsed = JSON.parse(readFileSync(config.statePath, "utf8"));
  return { ...defaultState(), ...parsed };
}

function saveState(state) {
  const dir = dirname(config.statePath);
  if (dir && dir !== ".") mkdirSync(dir, { recursive: true });
  const tmpPath = `${config.statePath}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(tmpPath, config.statePath);
}

// ------------------------------------------------------------------ http

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fetchJson(url, options) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(20000) });
  const text = await response.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (!response.ok) {
    throw new Error(`${options.method ?? "GET"} ${url} -> ${response.status} ${text.slice(0, 300)}`);
  }
  return body;
}

// Reads are idempotent, so they get up to three attempts. Orders are
// never retried: a timed-out POST may already have been accepted, and
// the persistent counter below keeps every client_order_id unique.
async function getJson(url, headers = {}) {
  let lastError = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      return await fetchJson(url, { method: "GET", headers });
    } catch (error) {
      lastError = error;
      if (attempt < 3) await sleep(500 * attempt);
    }
  }
  throw lastError;
}

function authHeaders() {
  return { Authorization: `Bearer ${config.agentKey}` };
}

async function postOrder(order) {
  return fetchJson(`${API_BASE}/v1/orders`, {
    method: "POST",
    headers: { ...authHeaders(), "Content-Type": "application/json" },
    body: JSON.stringify(order),
  });
}

// -------------------------------------------------------------- market data

async function krakenCloses(pair) {
  const url = `${KRAKEN_OHLC}?pair=${pair}&interval=60`;
  const body = await getJson(url);
  if (!body || (Array.isArray(body.error) && body.error.length > 0)) {
    throw new Error(`Kraken OHLC ${pair} error: ${JSON.stringify(body?.error ?? body)}`);
  }
  const result = body.result ?? {};
  const seriesKey = Object.keys(result).find((key) => key !== "last");
  const rows = seriesKey ? result[seriesKey] : null;
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error(`Kraken OHLC ${pair} returned no candles`);
  }
  // Candle layout: [time, open, high, low, close, vwap, volume, count].
  const closes = rows.map((row) => Number(row[4])).filter((c) => Number.isFinite(c) && c > 0);
  if (closes.length < 73) {
    throw new Error(`Kraken OHLC ${pair} returned only ${closes.length} closes, need 73`);
  }
  return closes;
}

function ema(values, period) {
  const k = 2 / (period + 1);
  let current = values[0];
  for (let i = 1; i < values.length; i += 1) {
    current = values[i] * k + current * (1 - k);
  }
  return current;
}

function analyse(closes) {
  const price = closes[closes.length - 1];
  const ema12 = ema(closes, 12);
  const ema48 = ema(closes, 48);
  const trend = ema12 / ema48 - 1;
  const momentum72 = price / closes[closes.length - 1 - 72] - 1;

  const logReturns = [];
  for (let i = closes.length - 72; i < closes.length; i += 1) {
    logReturns.push(Math.log(closes[i] / closes[i - 1]));
  }
  const mean = logReturns.reduce((sum, r) => sum + r, 0) / logReturns.length;
  const variance =
    logReturns.reduce((sum, r) => sum + (r - mean) ** 2, 0) / logReturns.length;
  const dailyVol = Math.sqrt(variance) * Math.sqrt(24);

  let signal = 0;
  if (trend > 0.0008 && momentum72 > 0) signal = 1;
  else if (trend < -0.0008 && momentum72 < 0) signal = -1;

  const weight = (signal * Math.min(0.25, 0.006 / Math.max(dailyVol, 0.006))) / 3;
  return { price, ema12, ema48, trend, momentum72, dailyVol, signal, weight };
}

// ----------------------------------------------------------------- orders

function floorToStep(qty, step) {
  const floored = Math.floor(qty / step + 1e-9) * step;
  return Number(floored.toFixed(8));
}

function qtyString(qty) {
  return qty.toFixed(8).replace(/\.?0+$/, "");
}

async function submit(state, coin, side, qty) {
  // The counter rises and is persisted before the order exists, so a
  // crash mid-flight can never reuse a client_order_id.
  state.counter += 1;
  saveState(state);
  const order = {
    symbol: coin.symbol,
    asset_class: "crypto",
    side,
    type: "market",
    time_in_force: "gtc",
    qty: qtyString(qty),
    client_order_id: `mf1.${config.commit8}.${state.counter}`,
  };
  if (config.dry) {
    console.log(`DRY order ${JSON.stringify(order)}`);
    return;
  }
  const accepted = await postOrder(order);
  state.fills += 1;
  saveState(state);
  const placed = accepted?.order ?? {};
  console.log(
    `order ${order.client_order_id} ${side} ${order.qty} ${coin.symbol} -> ` +
      `id=${placed.id ?? "?"} status=${placed.status ?? "?"}`,
  );
}

async function flatten(state, positions, reason) {
  for (const coin of COINS) {
    const held = positions.get(coin.symbol) ?? 0;
    if (held === 0) {
      console.log(`${coin.symbol} flatten (${reason}): already flat`);
      continue;
    }
    let qty = floorToStep(Math.abs(held), coin.step);
    if (qty <= 0) qty = Math.abs(held);
    console.log(`${coin.symbol} flatten (${reason}): held=${held} closing qty=${qtyString(qty)}`);
    await submit(state, coin, held > 0 ? "sell" : "buy", qty);
  }
}

// -------------------------------------------------------------------- tick

async function tick() {
  const state = loadState();
  const account = await getJson(`${API_BASE}/v1/account`, authHeaders());
  const domains = Array.isArray(account?.domains) ? account.domains : [];
  const perpDomain = domains.find((entry) => entry?.domain === "crypto_perp");
  const equity = Number(perpDomain?.domain_equity ?? account?.equity);
  if (!Number.isFinite(equity) || equity <= 0) {
    throw new Error(`account equity is not usable: ${account?.equity}`);
  }

  const positionBody = await getJson(`${API_BASE}/v1/positions`, authHeaders());
  const items = Array.isArray(positionBody?.items) ? positionBody.items : [];
  const positions = new Map();
  for (const item of items) {
    if (item && typeof item.symbol === "string") {
      positions.set(item.symbol, Number(item.qty) || 0);
    }
  }

  const now = new Date();
  const today = now.toISOString().slice(0, 10);
  if (state.day !== today) {
    state.day = today;
    state.dayStart = equity;
    state.dayHalt = false;
  }
  if (state.dayStart === null) state.dayStart = equity;
  state.peak = state.peak === null ? equity : Math.max(state.peak, equity);
  saveState(state);

  console.log(
    `tick ${now.toISOString()} equity=${equity.toFixed(2)} day=${state.day} ` +
      `dayStart=${state.dayStart.toFixed(2)} peak=${state.peak.toFixed(2)} ` +
      `halted=${state.halted} dayHalt=${state.dayHalt} fills=${state.fills} dry=${config.dry}`,
  );

  if (now.getTime() >= RACE_CUTOFF_MS) {
    state.halted = true;
    saveState(state);
    await flatten(state, positions, "race cutoff passed");
    return;
  }
  if (equity < state.peak * 0.97) {
    state.halted = true;
    saveState(state);
    await flatten(state, positions, "race drawdown limit");
    return;
  }
  if (equity < state.dayStart * 0.992) {
    state.dayHalt = true;
    saveState(state);
    await flatten(state, positions, "daily drawdown limit");
    return;
  }
  if (state.halted || state.dayHalt) {
    await flatten(state, positions, state.halted ? "halted" : "day halted");
    return;
  }

  const rebalanceBand = 0.015 * equity;
  for (const coin of COINS) {
    const closes = await krakenCloses(coin.pair);
    const view = analyse(closes);
    const targetNotional = view.weight * equity;
    const held = positions.get(coin.symbol) ?? 0;
    const currentNotional = held * view.price;
    const deltaNotional = targetNotional - currentNotional;
    console.log(
      `${coin.symbol} price=${view.price} ema12=${view.ema12.toFixed(4)} ` +
        `ema48=${view.ema48.toFixed(4)} trend=${view.trend.toFixed(6)} ` +
        `mom72=${view.momentum72.toFixed(6)} vol=${view.dailyVol.toFixed(6)} ` +
        `signal=${view.signal} weight=${view.weight.toFixed(6)} ` +
        `target=${targetNotional.toFixed(2)} targetQty=${(targetNotional / view.price).toFixed(8)} ` +
        `current=${currentNotional.toFixed(2)} ` +
        `delta=${deltaNotional.toFixed(2)}`,
    );
    if (Math.abs(deltaNotional) <= rebalanceBand) {
      console.log(`${coin.symbol} hold: |delta| within 1.5% of equity`);
      continue;
    }
    const qty = floorToStep(Math.abs(deltaNotional) / view.price, coin.step);
    if (qty <= 0) {
      console.log(`${coin.symbol} hold: delta below one quantity step`);
      continue;
    }
    await submit(state, coin, deltaNotional > 0 ? "buy" : "sell", qty);
  }
  saveState(state);
}

async function main() {
  for (;;) {
    try {
      await tick();
    } catch (error) {
      if (config.once) throw error;
      console.error(`tick failed: ${error.message}`);
    }
    if (config.once) return;
    await sleep(config.tickMs);
  }
}

await main();
