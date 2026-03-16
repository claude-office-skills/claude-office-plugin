/**
 * Model Router v3.1 — 智能模型选择器
 *
 * 基于复杂度评分的动态路由，替代原有的 if-else 硬编码规则。
 *
 * 路由优先级：
 *   1. 用户手动指定（前端 modelHint）→ Credit 余额校验后放行
 *   2. Onboarding 流程 → 强制 Haiku
 *   3. computeComplexity() 评分 → 自动映射到 haiku / sonnet / opus
 *   4. Credit 不足时自动降级
 *
 * 模型等级（成本从低到高）：
 *   haiku   → 轻量级，快速应答，~1 Credit/次
 *   sonnet  → 主力模型，能力均衡，~10 Credits/次
 *   opus    → 深度推理，复杂规划，~50 Credits/次
 */

import { loadConfig } from "./config.js";

// ─── Token 估算 ────────────────────────────────────────────────

function estimateTokens(text) {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

function estimateMessagesTokens(messages) {
  if (!messages?.length) return 0;
  return messages.reduce((sum, m) => sum + estimateTokens(m.content), 0);
}

// ─── 复杂度评分引擎 ────────────────────────────────────────────

/**
 * 计算请求的任务复杂度分数 (0.0 ~ 1.0)
 *
 * 各维度加权求和，最终 clamp 到 [0, 1]。
 * 权重可在 config.models.routing.weights 中调整。
 */
export function computeComplexity({
  mode = "chat",
  contextTokens = 0,
  hasCode = false,
  planSteps = 0,
  toolCallCount = 0,
  messageCount = 0,
  attachmentCount = 0,
} = {}) {
  const cfg = loadConfig();
  const weights = cfg.models.routing.weights;
  const thresholds = cfg.models.routing;

  let score = 0;

  // 维度 1: 交互模式基础分
  score += weights.mode[mode] ?? weights.mode.chat;

  // 维度 2: 上下文长度 — 超过阈值时加权
  if (contextTokens > thresholds.contextWarnTokens) {
    const overflow = Math.min(
      (contextTokens - thresholds.contextWarnTokens) /
        thresholds.contextWarnTokens,
      1,
    );
    score += weights.longContext * overflow;
  }

  // 维度 3: 代码分析
  if (hasCode) score += weights.codePresent;

  // 维度 4: Plan 步骤数 — 超过阈值时加权
  if (planSteps > thresholds.planStepsThreshold) {
    score += weights.planSteps;
  } else if (planSteps > 4) {
    score += weights.planSteps * 0.5;
  }

  // 维度 5: 工具调用密度
  if (toolCallCount > 0) {
    score += weights.toolCalls * Math.min(toolCallCount / 5, 1);
  }

  // 维度 6: 对话轮数（隐式复杂度信号）
  if (messageCount > 20) score += 0.05;

  // 维度 7: 附件（图片/文件分析需要更强模型）
  if (attachmentCount > 0) score += 0.1;

  return Math.max(0, Math.min(1, score));
}

/**
 * 将复杂度分数映射为模型 (支持多 Provider)
 *
 * 使用 config.models.routing.defaultRoute 路由表。
 * 当某 Provider 不可用时跳过该 Provider 的模型。
 *
 * @param {number} score
 * @param {Set<string>|null} availableProviders
 */
function scoreToModel(score, availableProviders = null) {
  const cfg = loadConfig();
  const routes = cfg.models.routing.defaultRoute;

  if (!routes?.length) {
    if (score < 0.3) return "anthropic/haiku";
    if (score < 0.7) return "anthropic/sonnet";
    return "anthropic/opus";
  }

  for (const route of routes) {
    if (score <= route.maxComplexity) {
      const provider = route.model.split("/")[0];
      if (!availableProviders || availableProviders.has(provider)) {
        return route.model;
      }
    }
  }

  for (let i = routes.length - 1; i >= 0; i--) {
    const provider = routes[i].model.split("/")[0];
    if (!availableProviders || availableProviders.has(provider)) {
      return routes[i].model;
    }
  }

  return "anthropic/sonnet";
}

// ─── Credit 感知 ───────────────────────────────────────────────

function getCreditFallbackOrder() {
  const cfg = loadConfig();
  const rates = cfg.credits.rates;
  return Object.entries(rates)
    .filter(([k]) => k.includes("/"))
    .sort((a, b) => b[1] - a[1])
    .map(([model]) => model);
}

/**
 * Credit 不足时逐级降级 (支持多 Provider)
 * @returns {{ model: string, downgraded: boolean }}
 */
function applyCredit(targetModel, availableCredits, availableProviders = null) {
  if (availableCredits == null) {
    return { model: targetModel, downgraded: false };
  }

  const cfg = loadConfig();
  const rates = cfg.credits.rates;
  const targetRate =
    rates[targetModel] ?? rates[targetModel.split("/").pop()] ?? 10;
  if (availableCredits >= targetRate) {
    return { model: targetModel, downgraded: false };
  }

  const fallbackOrder = getCreditFallbackOrder();
  const targetIdx = fallbackOrder.indexOf(targetModel);

  for (let i = Math.max(targetIdx, 0); i < fallbackOrder.length; i++) {
    const candidate = fallbackOrder[i];
    const provider = candidate.split("/")[0];
    if (availableProviders && !availableProviders.has(provider)) continue;
    if (availableCredits >= rates[candidate]) {
      return { model: candidate, downgraded: candidate !== targetModel };
    }
  }

  return { model: "anthropic/haiku", downgraded: true };
}

// ─── 短名映射 ──────────────────────────────────────────────────

const LEGACY_SHORT_MAP = {
  haiku: "anthropic/haiku",
  sonnet: "anthropic/sonnet",
  opus: "anthropic/opus",
  "gemini-flash": "google/gemini-flash",
  "gemini-pro": "google/gemini-pro",
  "gemini-flash-lite": "google/gemini-flash-lite",
};

// ─── 主路由函数 ─────────────────────────────────────────────────

const ALLOWED = new Set([
  "haiku",
  "sonnet",
  "opus",
  "gemini-flash",
  "gemini-pro",
  "gemini-flash-lite",
  "anthropic/haiku",
  "anthropic/sonnet",
  "anthropic/opus",
  "google/gemini-flash",
  "google/gemini-pro",
  "google/gemini-flash-lite",
]);

/**
 * 根据请求上下文选择模型
 *
 * @param {object} context
 * @param {string}   context.mode            - 交互模式: 'chat' | 'plan' | 'ask' | 'agent'
 * @param {string}   [context.modelHint]     - 前端显式指定的模型偏好
 * @param {Array}    [context.messages]      - 对话历史
 * @param {number}   [context.planSteps]     - Plan 模式步骤数
 * @param {boolean}  [context.hasCode]       - 消息是否包含代码片段
 * @param {string}   [context.defaultModel]  - 配置文件里的默认模型
 * @param {boolean}  [context.isOnboarding]  - 是否处于引导流程
 * @param {number}   [context.toolCallCount] - 本轮工具调用次数
 * @param {number}   [context.attachmentCount] - 附件数量
 * @param {number}   [context.availableCredits] - 用户可用 Credit 余额 (null = 不限)
 * @param {Set<string>|null} [context.availableProviders] - 可用 Provider 集合 (null = 全部)
 * @returns {{ model: string, reason: string, complexity: number, downgraded: boolean, provider: string }}
 */
export function selectModel(context) {
  const {
    mode = "chat",
    modelHint,
    messages = [],
    planSteps = 0,
    hasCode = false,
    defaultModel = "sonnet",
    isOnboarding = false,
    toolCallCount = 0,
    attachmentCount = 0,
    availableCredits = null,
    availableProviders = null,
  } = context;

  const getProvider = (m) => (m.includes("/") ? m.split("/")[0] : "anthropic");

  // ── 规则 0: 前端显式指定 → Credit 检查后放行 ──────────────────
  if (modelHint && ALLOWED.has(modelHint)) {
    // 补全 provider 前缀
    const fullHint = modelHint.includes("/")
      ? modelHint
      : LEGACY_SHORT_MAP[modelHint] || `anthropic/${modelHint}`;
    const { model, downgraded } = applyCredit(
      fullHint,
      availableCredits,
      availableProviders,
    );
    const reason = downgraded
      ? `hint:${fullHint} → credit_downgrade:${model}`
      : `explicit hint: ${fullHint}`;
    return {
      model,
      reason,
      complexity: -1,
      downgraded,
      provider: getProvider(model),
    };
  }

  // ── 规则 1: Onboarding → 最低成本模型 ──────────────────────────
  if (isOnboarding) {
    const onboardModel = availableProviders?.has("google")
      ? "google/gemini-flash-lite"
      : "anthropic/haiku";
    return {
      model: onboardModel,
      reason: "onboarding",
      complexity: 0,
      downgraded: false,
      provider: getProvider(onboardModel),
    };
  }

  // ── 规则 2: 复杂度评分 → 自动路由 ─────────────────────────────
  const contextTokens = estimateMessagesTokens(messages);
  const complexity = computeComplexity({
    mode,
    contextTokens,
    hasCode,
    planSteps,
    toolCallCount,
    messageCount: messages.length,
    attachmentCount,
  });

  const scoredModel = scoreToModel(complexity, availableProviders);
  const { model, downgraded } = applyCredit(
    scoredModel,
    availableCredits,
    availableProviders,
  );

  const reason = downgraded
    ? `complexity(${complexity.toFixed(2)})→${scoredModel} → credit_downgrade:${model}`
    : `complexity(${complexity.toFixed(2)})→${model}`;

  return {
    model,
    reason,
    complexity,
    downgraded,
    provider: getProvider(model),
  };
}

// ─── 模型 ID 解析 ──────────────────────────────────────────────

export function resolveModelId(model) {
  const cfg = loadConfig();
  // 支持 'provider/model' 格式
  const tierKey = model.includes("/") ? model : model;
  const tier = cfg.models.tiers[tierKey];
  if (tier?.alias) return resolveModelId(tier.alias);
  if (tier?.id) return tier.id;
  return model;
}

// ─── 成本估算（供 Credit 预扣使用） ────────────────────────────

/**
 * 预估一次请求的 Credit 消耗
 * @returns {{ estimatedCredits: number, model: string }}
 */
export function estimateCost(
  model,
  estimatedInputTokens = 1000,
  estimatedOutputTokens = 500,
) {
  const cfg = loadConfig();
  const rate = cfg.credits.rates[model] ?? cfg.credits.rates.sonnet;
  const totalTokens = estimatedInputTokens + estimatedOutputTokens;
  return {
    estimatedCredits: Math.ceil((rate * totalTokens) / 1000),
    model,
  };
}
