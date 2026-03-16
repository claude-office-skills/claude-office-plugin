/**
 * ProviderRegistry — Provider 统一注册表
 *
 * 职责:
 *   1. 按配置初始化所有已启用的 Provider
 *   2. 根据 provider/model 格式的模型名解析出 Provider 实例
 *   3. 提供 Provider 就绪状态查询
 *   4. 提供向后兼容的 streamChat / isReady / warmup 接口
 *
 * 模型命名规范 (参考 OpenClaw):
 *   'anthropic/sonnet'       → AnthropicProvider, model='sonnet'
 *   'google/gemini-pro'      → VertexGeminiProvider, model='gemini-pro'
 *   'openrouter/deepseek/r1' → OpenRouterProvider, model='deepseek/r1'
 *   'sonnet' (无前缀)        → 自动匹配 AnthropicProvider (向后兼容)
 */

import { loadConfig } from "../config.js";
import { AnthropicProvider } from "./anthropic.js";
import { VertexGeminiProvider } from "./vertex-gemini.js";

/** 短名 → provider 的映射 (向后兼容，无 provider/ 前缀时使用) */
const LEGACY_MODEL_MAP = {
  haiku: "anthropic",
  sonnet: "anthropic",
  opus: "anthropic",
  "gemini-flash": "google",
  "gemini-pro": "google",
  "gemini-flash-lite": "google",
};

class ProviderRegistry {
  #providers = new Map();
  #initialized = false;

  /**
   * 初始化所有已启用的 Provider
   * 幂等 — 多次调用只执行一次
   */
  init() {
    if (this.#initialized) return;
    this.#initialized = true;

    const cfg = loadConfig();
    const providersCfg = cfg.providers || {};

    // Anthropic (默认启用)
    if (providersCfg.anthropic?.enabled !== false) {
      this.#providers.set(
        "anthropic",
        new AnthropicProvider(providersCfg.anthropic || {}),
      );
    }

    // Google / Vertex AI
    if (providersCfg.google?.enabled) {
      this.#providers.set(
        "google",
        new VertexGeminiProvider(providersCfg.google),
      );
    }

    // OpenRouter (可选, 未来扩展)
    // if (providersCfg.openrouter?.enabled) { ... }

    console.log(
      `[provider-registry] Initialized: ${[...this.#providers.keys()].join(", ") || "none"}`,
    );
  }

  /** 重新初始化 (config 变更后调用) */
  reload() {
    this.#providers.clear();
    this.#initialized = false;
    this.init();
  }

  /**
   * 解析 "provider/model" 格式的模型名
   * @returns {{ provider: string, model: string, instance: BaseProvider | null }}
   */
  resolve(fullModelName) {
    this.init();

    // 格式: 'anthropic/sonnet', 'google/gemini-pro'
    const slashIdx = fullModelName.indexOf("/");
    if (slashIdx > 0) {
      const providerName = fullModelName.substring(0, slashIdx);
      const modelName = fullModelName.substring(slashIdx + 1);
      const instance = this.#providers.get(providerName) || null;
      return { provider: providerName, model: modelName, instance };
    }

    // 无前缀 → 尝试 LEGACY_MODEL_MAP
    const providerName = LEGACY_MODEL_MAP[fullModelName];
    if (providerName) {
      const instance = this.#providers.get(providerName) || null;
      return { provider: providerName, model: fullModelName, instance };
    }

    // 最终默认: anthropic
    const instance = this.#providers.get("anthropic") || null;
    return { provider: "anthropic", model: fullModelName, instance };
  }

  /**
   * 获取指定 Provider 实例
   */
  get(providerName) {
    this.init();
    return this.#providers.get(providerName) || null;
  }

  /**
   * 列出所有已注册 Provider 及状态
   */
  list() {
    this.init();
    const result = [];
    for (const [name, provider] of this.#providers) {
      result.push({
        name,
        ready: provider.isReady,
        error: provider.isReady ? null : provider.getError(),
      });
    }
    return result;
  }

  /**
   * 预热所有 Provider
   */
  warmupAll() {
    this.init();
    for (const provider of this.#providers.values()) {
      provider.warmup();
    }
  }

  // ─── 向后兼容接口 ────────────────────────────────────────────
  // proxy-server.js 中的旧代码引用 directApi.isReady() / directApi.streamChat()
  // 通过 registry 提供兼容层，逐步迁移

  /**
   * 向后兼容: 检查 Anthropic Provider 是否就绪
   */
  isAnthropicReady() {
    const anthropic = this.get("anthropic");
    return anthropic?.isReady ?? false;
  }

  /**
   * 向后兼容: 获取 Anthropic Provider 的错误信息
   */
  getAnthropicError() {
    const anthropic = this.get("anthropic");
    return anthropic?.getError() ?? "Anthropic provider not registered";
  }

  /**
   * 统一 streamChat — 根据模型名自动路由到对应 Provider
   *
   * @param {string} fullModelName - 'anthropic/sonnet', 'google/gemini-pro', 或 'sonnet'
   * @param {object} opts - streamChat 参数
   */
  async streamChat(fullModelName, opts) {
    const { provider, model, instance } = this.resolve(fullModelName);

    if (!instance) {
      throw new Error(
        `Provider '${provider}' not available. Check providers config.`,
      );
    }
    if (!instance.isReady) {
      throw new Error(
        `Provider '${provider}' not ready: ${instance.getError()}`,
      );
    }

    console.log(
      `[provider-registry] Routing ${fullModelName} → ${provider}/${model}`,
    );
    return instance.streamChat({ ...opts, model });
  }
}

// 单例导出
export const registry = new ProviderRegistry();

export { AnthropicProvider } from "./anthropic.js";
export { VertexGeminiProvider } from "./vertex-gemini.js";
export { BaseProvider } from "./base.js";
