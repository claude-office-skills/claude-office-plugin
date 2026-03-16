/**
 * Config System — 层级配置加载器
 *
 * 优先级（高→低）：
 * 1. 环境变量 CLAUDE_WPS_*
 * 2. ~/.claude-wps/config.json（用户配置）
 * 3. 内置默认值
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync } from "fs";
import { homedir } from "os";
import { join } from "path";

const CONFIG_DIR = join(homedir(), ".claude-wps");
const CONFIG_PATH = join(CONFIG_DIR, "config.json");

const DEFAULTS = {
  agent: {
    model: "claude-sonnet-4-6",
    fallback: "claude-haiku-4-5",
    thinkingLevel: "medium",
    maxOutputTokens: 32000,
  },

  // v3.1: 模型分层 — 多 Provider 成本/能力配置
  models: {
    tiers: {
      // Anthropic
      "anthropic/haiku": {
        id: "claude-haiku-4-5",
        provider: "anthropic",
        costPer1kInput: 0.0008,
        costPer1kOutput: 0.004,
        maxContext: 200000,
      },
      "anthropic/sonnet": {
        id: "claude-sonnet-4-6",
        provider: "anthropic",
        costPer1kInput: 0.003,
        costPer1kOutput: 0.015,
        maxContext: 200000,
      },
      "anthropic/opus": {
        id: "claude-opus-4-6",
        provider: "anthropic",
        costPer1kInput: 0.015,
        costPer1kOutput: 0.075,
        maxContext: 200000,
      },
      // Google Vertex AI
      "google/gemini-flash": {
        id: "gemini-2.5-flash-preview-05-20",
        provider: "google",
        costPer1kInput: 0.00015,
        costPer1kOutput: 0.0006,
        maxContext: 1000000,
      },
      "google/gemini-pro": {
        id: "gemini-2.5-pro-preview-06-05",
        provider: "google",
        costPer1kInput: 0.00125,
        costPer1kOutput: 0.01,
        maxContext: 1000000,
      },
      "google/gemini-flash-lite": {
        id: "gemini-2.0-flash-lite",
        provider: "google",
        costPer1kInput: 0.000075,
        costPer1kOutput: 0.0003,
        maxContext: 1000000,
      },
      // 向后兼容短名
      haiku: { alias: "anthropic/haiku" },
      sonnet: { alias: "anthropic/sonnet" },
      opus: { alias: "anthropic/opus" },
    },
    routing: {
      // v3.2: 五档路由 (结合 Provider 维度)
      complexityThresholds: {
        trivial: 0.15,
        simple: 0.3,
        moderate: 0.5,
        complex: 0.7,
      },
      defaultRoute: [
        { maxComplexity: 0.15, model: "google/gemini-flash" },
        { maxComplexity: 0.3, model: "anthropic/haiku" },
        { maxComplexity: 0.5, model: "google/gemini-pro" },
        { maxComplexity: 0.7, model: "anthropic/sonnet" },
        { maxComplexity: 1.0, model: "anthropic/opus" },
      ],
      weights: {
        mode: { ask: 0.1, chat: 0.2, agent: 0.4, plan: 0.6 },
        longContext: 0.2,
        codePresent: 0.15,
        planSteps: 0.3,
        toolCalls: 0.1,
      },
      contextWarnTokens: 6000,
      planStepsThreshold: 8,
    },
  },

  // v3.2: Provider 配置
  providers: {
    anthropic: {
      enabled: true,
      // 认证: Claude Code OAuth (自动) 或 ANTHROPIC_API_KEY 环境变量
    },
    google: {
      enabled: false, // 默认关闭，用户配置后启用
      mode: "vertex", // 'vertex' | 'ai-studio'
      project: "", // GCP Project ID (Vertex 必填)
      location: "us-central1",
      apiKey: "", // AI Studio 降级用 (或 GOOGLE_API_KEY 环境变量)
      contextCache: {
        enabled: true,
        ttlSeconds: 3600,
        minTokens: 4096,
      },
    },
    openrouter: {
      enabled: false,
      apiKey: "", // OPENROUTER_API_KEY 环境变量
    },
  },

  // v3.2: Credit 虚拟货币体系 (多 Provider)
  credits: {
    rates: {
      "anthropic/haiku": 1,
      "anthropic/sonnet": 10,
      "anthropic/opus": 50,
      "google/gemini-flash": 0.5,
      "google/gemini-pro": 3,
      "google/gemini-flash-lite": 0.3,
      haiku: 1,
      sonnet: 10,
      opus: 50,
    },
    plans: {
      free: {
        monthlyCredits: 200,
        maxModel: "sonnet",
        features: ["ask", "agent"],
      },
      pro: {
        monthlyCredits: 2000,
        maxModel: "opus",
        features: ["ask", "agent", "plan", "workflow", "priority"],
      },
      team: {
        monthlyCredits: 10000,
        maxModel: "opus",
        features: [
          "ask",
          "agent",
          "plan",
          "workflow",
          "priority",
          "team",
          "admin",
        ],
      },
    },
    overdraftBuffer: 50,
    settlementRetryMs: 5000,
    settlementMaxRetries: 3,
  },

  // v3.1: Context 窗口管理
  context: {
    maxTokens: 180000,
    zones: {
      safe: 0.6, // 0~60% — 正常运行
      warning: 0.8, // 60~80% — 渐进裁剪
      danger: 0.95, // 80~95% — 强制压缩
    },
    trimStrategy: "progressive",
    summaryModel: "haiku",
    summaryMaxTokens: 800,
    preserveSystemPrompt: true,
    preserveLastNMessages: 4,
  },

  soul: {
    name: "小金",
    locale: "zh-CN",
    style: "professional-warm",
  },
  memory: {
    enabled: true,
    factExtractionModel: "haiku",
    maxFacts: 500,
    maxFactsInContext: 30,
    sessionSummaryRetention: 30,
  },
  channels: {
    feishu: { enabled: false, webhookUrl: "" },
    email: { enabled: false, smtp: {}, from: "" },
    webhook: { enabled: false, url: "", events: [] },
  },
  scheduler: { enabled: false, tasks: [] },
  heartbeat: {
    interval: 30000,
    reconnectDelay: 5000,
    maxRetries: 10,
  },
  skills: {
    bundledDir: "skills/bundled",
    connectorsDir: "skills/connectors",
    maxLoad: 4,
    maxBodySize: 12000,
  },
};

let _cached = null;

function deepMerge(target, source) {
  const result = { ...target };
  for (const key of Object.keys(source)) {
    if (
      source[key] !== null &&
      typeof source[key] === "object" &&
      !Array.isArray(source[key]) &&
      typeof target[key] === "object" &&
      !Array.isArray(target[key])
    ) {
      result[key] = deepMerge(target[key] || {}, source[key]);
    } else if (source[key] !== undefined) {
      result[key] = source[key];
    }
  }
  return result;
}

export function loadConfig(forceReload = false) {
  if (_cached && !forceReload) return _cached;

  let userConfig = {};
  if (existsSync(CONFIG_PATH)) {
    try {
      userConfig = JSON.parse(readFileSync(CONFIG_PATH, "utf-8"));
    } catch {
      /* ignore malformed config */
    }
  }

  let config = deepMerge(DEFAULTS, userConfig);

  const envModel = process.env.CLAUDE_WPS_MODEL;
  if (envModel) config.agent.model = envModel;

  const envSoulName = process.env.CLAUDE_WPS_SOUL_NAME;
  if (envSoulName) config.soul.name = envSoulName;

  const envMemory = process.env.CLAUDE_WPS_MEMORY;
  if (envMemory === "false" || envMemory === "0") config.memory.enabled = false;

  _cached = config;
  return config;
}

export function saveConfig(updates) {
  let existing = {};
  if (existsSync(CONFIG_PATH)) {
    try {
      existing = JSON.parse(readFileSync(CONFIG_PATH, "utf-8"));
    } catch {
      /* ignore */
    }
  }
  const merged = deepMerge(existing, updates);
  if (!existsSync(CONFIG_DIR)) {
    mkdirSync(CONFIG_DIR, { recursive: true });
  }
  writeFileSync(CONFIG_PATH, JSON.stringify(merged, null, 2), "utf-8");
  _cached = null;
}

export function ensureConfigFile() {
  if (!existsSync(CONFIG_DIR)) {
    mkdirSync(CONFIG_DIR, { recursive: true });
  }
  if (!existsSync(CONFIG_PATH)) {
    writeFileSync(
      CONFIG_PATH,
      JSON.stringify(
        {
          agent: { model: "claude-sonnet-4-6" },
          soul: { name: "小金" },
          memory: { enabled: true },
        },
        null,
        2,
      ),
      "utf-8",
    );
  }
}

export function getConfigDir() {
  return CONFIG_DIR;
}

export { CONFIG_PATH, DEFAULTS };
