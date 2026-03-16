/**
 * Credit Manager v3.2 — 多 Provider 虚拟货币管理器
 *
 * 职责：
 *   1. 预扣（Pre-deduct）：请求前按估算冻结 Credit
 *   2. 结算（Settle）：请求完成后按实际 token 用量扣费，退回多冻结部分
 *   3. 降级（Fallback）：余额不足时跨 Provider 选择更低成本模型
 *   4. 余额查询 & 用量统计
 *
 * 存储策略：
 *   - 本地模式：~/.claude-wps/credits.json（开发 / 免费用户）
 *   - 云端模式：Supabase / Firebase（Pro / Team 用户，后续迁移）
 *
 * Credit 费率（每 1K tokens）：见 config.credits.rates
 *   支持 'provider/model' 和短名格式
 */

import {
  readFileSync,
  writeFileSync,
  appendFileSync,
  existsSync,
  mkdirSync,
} from "fs";
import { homedir } from "os";
import { join } from "path";
import { loadConfig } from "./config.js";

const CREDITS_DIR = join(homedir(), ".claude-wps");
const CREDITS_PATH = join(CREDITS_DIR, "credits.json");
const BILLING_LOG_PATH = join(CREDITS_DIR, "billing.jsonl");

// ─── 错误类型 ──────────────────────────────────────────────────

export class InsufficientCreditError extends Error {
  constructor(balance, required) {
    super(`Insufficient credits: balance=${balance}, required=${required}`);
    this.name = "InsufficientCreditError";
    this.balance = balance;
    this.required = required;
  }
}

export class CreditExhaustedError extends Error {
  constructor() {
    super("Credit balance exhausted — no model available");
    this.name = "CreditExhaustedError";
  }
}

// ─── 本地存储操作 ───────────────────────────────────────────────

function ensureDir() {
  if (!existsSync(CREDITS_DIR)) mkdirSync(CREDITS_DIR, { recursive: true });
}

function readStore() {
  if (!existsSync(CREDITS_PATH)) {
    return createDefaultStore();
  }
  try {
    return JSON.parse(readFileSync(CREDITS_PATH, "utf-8"));
  } catch {
    return createDefaultStore();
  }
}

function writeStore(store) {
  ensureDir();
  writeFileSync(CREDITS_PATH, JSON.stringify(store, null, 2), "utf-8");
}

function createDefaultStore() {
  const cfg = loadConfig();
  const freePlan = cfg.credits.plans.free;
  const store = {
    userId: "local",
    plan: "free",
    balance: freePlan.monthlyCredits,
    frozen: 0,
    reservations: {},
    periodStart: new Date().toISOString(),
    totalUsed: 0,
    totalRequests: 0,
  };
  writeStore(store);
  return store;
}

function appendBillingLog(record) {
  ensureDir();
  const line =
    JSON.stringify({ ...record, ts: new Date().toISOString() }) + "\n";
  try {
    appendFileSync(BILLING_LOG_PATH, line, "utf-8");
  } catch {
    // 审计日志写入失败不阻塞主流程
  }
}

// ─── Credit Manager ────────────────────────────────────────────

let _reservationCounter = 0;

function nextReservationId() {
  return `rsv_${Date.now()}_${++_reservationCounter}`;
}

/**
 * 预扣：请求前冻结估算额度
 *
 * @param {string} estimatedModel - 预估使用的模型 (haiku/sonnet/opus)
 * @param {number} estimatedTokens - 预估总 token 数 (input + output)
 * @returns {{ reservationId: string, frozenAmount: number, model: string }}
 * @throws {InsufficientCreditError}
 */
export function preDeduct(estimatedModel, estimatedTokens = 2000) {
  const rate = resolveRate(estimatedModel);
  const amount = Math.ceil((rate * estimatedTokens) / 1000);

  const store = readStore();
  const available = store.balance - store.frozen;

  if (available < amount) {
    // 尝试降级模型
    const fallback = fallbackModel(estimatedModel, available);
    if (fallback) {
      const fallbackRate = resolveRate(fallback);
      const fallbackAmount = Math.ceil((fallbackRate * estimatedTokens) / 1000);
      if (available >= fallbackAmount) {
        const reservationId = nextReservationId();
        store.frozen += fallbackAmount;
        store.reservations[reservationId] = {
          model: fallback,
          originalModel: estimatedModel,
          frozenAmount: fallbackAmount,
          estimatedTokens,
          createdAt: Date.now(),
        };
        writeStore(store);
        return {
          reservationId,
          frozenAmount: fallbackAmount,
          model: fallback,
          downgraded: true,
        };
      }
    }
    throw new InsufficientCreditError(available, amount);
  }

  const reservationId = nextReservationId();
  store.frozen += amount;
  store.reservations[reservationId] = {
    model: estimatedModel,
    originalModel: estimatedModel,
    frozenAmount: amount,
    estimatedTokens,
    createdAt: Date.now(),
  };
  writeStore(store);

  return {
    reservationId,
    frozenAmount: amount,
    model: estimatedModel,
    downgraded: false,
  };
}

/**
 * 结算：请求完成后按实际用量扣费
 *
 * @param {string} reservationId
 * @param {string} actualModel - 实际使用的模型
 * @param {number} actualInputTokens
 * @param {number} actualOutputTokens
 * @returns {{ creditUsed: number, refund: number }}
 */
export function settle(
  reservationId,
  actualModel,
  actualInputTokens = 0,
  actualOutputTokens = 0,
) {
  const store = readStore();
  const reservation = store.reservations[reservationId];

  if (!reservation) {
    console.warn(
      `[credit-manager] Reservation ${reservationId} not found, skipping settle`,
    );
    return { creditUsed: 0, refund: 0 };
  }

  const actualRate = resolveRate(actualModel);
  const actualTokens = actualInputTokens + actualOutputTokens;
  const actualCost = Math.ceil((actualRate * actualTokens) / 1000);
  const { frozenAmount } = reservation;

  // 解冻预扣金额
  store.frozen = Math.max(0, store.frozen - frozenAmount);

  // 实扣 = min(实际成本, 预扣金额) — 防止超扣
  const creditUsed = Math.min(actualCost, frozenAmount);
  const refund = frozenAmount - creditUsed;

  store.balance = Math.max(0, store.balance - creditUsed);
  store.totalUsed += creditUsed;
  store.totalRequests += 1;

  delete store.reservations[reservationId];
  writeStore(store);

  appendBillingLog({
    type: "settle",
    reservationId,
    model: actualModel,
    inputTokens: actualInputTokens,
    outputTokens: actualOutputTokens,
    creditUsed,
    refund,
    balanceAfter: store.balance,
  });

  return { creditUsed, refund };
}

/**
 * 取消预扣（请求被取消时释放冻结额度）
 */
export function cancelReservation(reservationId) {
  const store = readStore();
  const reservation = store.reservations[reservationId];
  if (!reservation) return;

  store.frozen = Math.max(0, store.frozen - reservation.frozenAmount);
  delete store.reservations[reservationId];
  writeStore(store);

  appendBillingLog({
    type: "cancel",
    reservationId,
    refund: reservation.frozenAmount,
  });
}

/**
 * 解析模型费率 — 兼容 'provider/model' 和短名格式
 */
function resolveRate(model) {
  const cfg = loadConfig();
  const rates = cfg.credits.rates;
  if (rates[model] != null) return rates[model];
  // 尝试短名: 'google/gemini-flash' → 查 'gemini-flash'
  const shortName = model.includes("/") ? model.split("/").pop() : model;
  if (rates[shortName] != null) return rates[shortName];
  return rates["anthropic/sonnet"] ?? 10; // 安全默认值
}

/**
 * Credit 不足时的降级策略 (跨 Provider)
 * @returns {string|null} 降级后的模型名，或 null（无可用模型）
 */
export function fallbackModel(requestedModel, availableCredits) {
  const cfg = loadConfig();
  const rates = cfg.credits.rates;

  // 按 Credit 成本降序排列所有 provider/model
  const allModels = Object.entries(rates)
    .filter(([k]) => k.includes("/"))
    .sort((a, b) => b[1] - a[1])
    .map(([model, rate]) => ({ model, rate }));

  const requestedRate = resolveRate(requestedModel);
  // 从 requestedModel 同档或更低成本开始找
  for (const { model, rate } of allModels) {
    if (rate > requestedRate) continue;
    if (availableCredits >= rate) return model;
  }
  return null;
}

// ─── 查询接口 ──────────────────────────────────────────────────

export function getBalance() {
  const store = readStore();
  return {
    balance: store.balance,
    frozen: store.frozen,
    available: store.balance - store.frozen,
    plan: store.plan,
    totalUsed: store.totalUsed,
    totalRequests: store.totalRequests,
    periodStart: store.periodStart,
  };
}

export function getAvailableCredits() {
  const store = readStore();
  return store.balance - store.frozen;
}

/**
 * 管理员：充值 / 月度重置
 */
export function addCredits(amount, reason = "topup") {
  const store = readStore();
  store.balance += amount;
  writeStore(store);

  appendBillingLog({
    type: "add",
    amount,
    reason,
    balanceAfter: store.balance,
  });
  return store.balance;
}

/**
 * 月度自动重置（由 scheduler 定期调用）
 */
export function monthlyReset() {
  const cfg = loadConfig();
  const store = readStore();
  const planConfig = cfg.credits.plans[store.plan] ?? cfg.credits.plans.free;

  const oldBalance = store.balance;
  store.balance = planConfig.monthlyCredits;
  store.frozen = 0;
  store.reservations = {};
  store.totalUsed = 0;
  store.totalRequests = 0;
  store.periodStart = new Date().toISOString();
  writeStore(store);

  appendBillingLog({
    type: "monthly_reset",
    plan: store.plan,
    oldBalance,
    newBalance: store.balance,
  });

  return store.balance;
}

/**
 * 清理过期的预扣（超过 10 分钟未结算的自动释放）
 */
export function cleanupStaleReservations(maxAgeMs = 10 * 60 * 1000) {
  const store = readStore();
  const now = Date.now();
  let cleaned = 0;

  for (const [id, rsv] of Object.entries(store.reservations)) {
    if (now - rsv.createdAt > maxAgeMs) {
      store.frozen = Math.max(0, store.frozen - rsv.frozenAmount);
      delete store.reservations[id];
      cleaned++;
      appendBillingLog({
        type: "stale_cleanup",
        reservationId: id,
        refund: rsv.frozenAmount,
      });
    }
  }

  if (cleaned > 0) {
    writeStore(store);
    console.log(`[credit-manager] Cleaned ${cleaned} stale reservations`);
  }
  return cleaned;
}
