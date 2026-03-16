/**
 * BaseProvider — Provider 抽象基类
 *
 * 所有 LLM Provider (Anthropic, Vertex Gemini, OpenRouter, ...)
 * 必须继承此类并实现 streamChat()。
 *
 * streamChat 返回值格式统一：
 *   { ok: boolean, resultText: string, thinkingText?: string, model: string, totalMs: number, ttFirstToken: number }
 *
 * onEvent 回调格式统一：
 *   { type: 'token', text: string }
 *   { type: 'thinking', text: string }
 */

export class BaseProvider {
  constructor(config = {}) {
    this.config = config;
  }

  /**
   * 流式对话 — 核心方法，所有 Provider 必须实现
   *
   * @param {object} opts
   * @param {string}   opts.systemPrompt  - System Prompt 文本
   * @param {Array}    opts.messages       - 对话消息列表 [{ role, content }]
   * @param {string}   opts.model          - 模型短名 (如 'gemini-2.5-pro')
   * @param {number}   [opts.maxTokens]    - 最大输出 token
   * @param {Function} opts.onEvent        - 流式事件回调 ({ type, text })
   * @param {AbortSignal} [opts.signal]    - 取消信号
   * @param {boolean}  [opts.enableThinking] - 是否启用 thinking 流
   * @param {number}   [opts.thinkingBudget] - thinking token 预算
   * @returns {Promise<{ ok: boolean, resultText: string, thinkingText?: string, model: string, totalMs: number, ttFirstToken: number }>}
   */
  async streamChat(_opts) {
    throw new Error(`${this.name}.streamChat() not implemented`);
  }

  /**
   * Context Cache 管理 — 可选，目前仅 Vertex Gemini 支持
   *
   * @param {Array} contents   - 要缓存的内容列表
   * @param {number} ttlSeconds - 缓存有效期 (秒)
   * @returns {Promise<{ cacheId: string, tokenCount: number } | null>}
   */
  async createCache(_contents, _ttlSeconds) {
    return null;
  }

  /** Provider 是否可用（认证 OK + 网络连通） */
  get isReady() {
    return false;
  }

  /** Provider 标识名 */
  get name() {
    return "base";
  }

  /** Provider 不可用时的错误原因 */
  getError() {
    return "Not implemented";
  }

  /** 预热连接（可选） */
  warmup() {}

  /**
   * 格式化消息列表 — 合并相邻同角色消息，确保首条为 user
   * 子类可 override 做 Provider 特定的格式转换
   */
  normalizeMessages(messages) {
    const normalized = [];
    for (const m of messages) {
      const role = m.role === "assistant" ? "assistant" : "user";
      if (
        normalized.length > 0 &&
        normalized[normalized.length - 1].role === role
      ) {
        normalized[normalized.length - 1].content += "\n" + m.content;
      } else {
        normalized.push({ role, content: m.content });
      }
    }
    if (normalized.length > 0 && normalized[0].role !== "user") {
      normalized.shift();
    }
    return normalized;
  }
}
