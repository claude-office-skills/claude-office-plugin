/**
 * AnthropicProvider — Claude API 适配器
 *
 * 将现有 direct-api-client.js 的逻辑封装为 BaseProvider 子类。
 * 认证方式: macOS Keychain OAuth Token 或 ANTHROPIC_API_KEY。
 * 支持: SSE 流式, thinking 流, 401 自动刷新, 404 模型降级。
 */

import { execSync } from "child_process";
import { Agent } from "undici";
import { BaseProvider } from "./base.js";

const _dispatcher = new Agent({
  connect: { timeout: 5_000 },
  headersTimeout: 60_000,
  bodyTimeout: 300_000,
  keepAliveTimeout: 10_000,
});

const MODEL_MAP = {
  haiku: "claude-haiku-4-5",
  sonnet: "claude-sonnet-4-6",
  opus: "claude-opus-4-6",
};

const FALLBACK_MODEL_MAP = {
  haiku: "claude-3-haiku-20240307",
  sonnet: "claude-sonnet-4-5",
  opus: "claude-opus-4-6",
};

const API_BASE = "https://api.anthropic.com/v1/messages";
const API_VERSION = "2023-06-01";

export class AnthropicProvider extends BaseProvider {
  #cachedToken = null;
  #tokenExpiry = 0;
  #apiReachable = true;
  #lastReachCheck = 0;
  #warmupDone = false;

  get name() {
    return "anthropic";
  }

  get isReady() {
    if (!this.#getToken()) return false;
    if (!this.#apiReachable && Date.now() - this.#lastReachCheck > 60_000) {
      this.#apiReachable = true;
    }
    return this.#apiReachable;
  }

  getError() {
    if (!this.#cachedToken) return "OAuth token not found in Keychain";
    if (!this.#apiReachable) return "API unreachable (will retry in 60s)";
    return null;
  }

  // ─── Token 管理 ──────────────────────────────────────────────

  #readOAuthToken() {
    try {
      const raw = execSync(
        'security find-generic-password -s "Claude Code-credentials" -w',
        { encoding: "utf-8", timeout: 5000 },
      ).trim();
      const creds = JSON.parse(raw);
      return creds?.claudeAiOauth?.accessToken || null;
    } catch {
      return null;
    }
  }

  #getToken() {
    // 优先: 环境变量 API Key
    const envKey = process.env.ANTHROPIC_API_KEY;
    if (envKey) return envKey;

    if (this.#cachedToken && Date.now() < this.#tokenExpiry)
      return this.#cachedToken;
    this.#cachedToken = this.#readOAuthToken();
    if (this.#cachedToken) this.#tokenExpiry = Date.now() + 30 * 60 * 1000;
    return this.#cachedToken;
  }

  #refreshToken() {
    this.#cachedToken = null;
    this.#tokenExpiry = 0;
    return this.#getToken();
  }

  #buildHeaders(tok) {
    const isOAuth = tok && !tok.startsWith("sk-ant-");
    if (isOAuth) {
      return {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tok}`,
        "anthropic-version": API_VERSION,
        "anthropic-beta": "interleaved-thinking-2025-05-14",
      };
    }
    return {
      "Content-Type": "application/json",
      "x-api-key": tok,
      "anthropic-version": API_VERSION,
    };
  }

  // ─── 预热 ────────────────────────────────────────────────────

  warmup() {
    if (this.#warmupDone) return;
    this.#warmupDone = true;
    const token = this.#getToken();
    if (!token) return;

    console.log("[anthropic] Warming up connection...");
    const start = Date.now();
    const ctrl = new AbortController();
    const tm = setTimeout(() => ctrl.abort(), 15000);

    fetch(API_BASE, {
      method: "POST",
      signal: ctrl.signal,
      headers: this.#buildHeaders(token),
      body: JSON.stringify({
        model: "claude-haiku-4-5",
        max_tokens: 8,
        messages: [{ role: "user", content: "hi" }],
      }),
      dispatcher: _dispatcher,
    })
      .then(async (r) => {
        clearTimeout(tm);
        try {
          await r.text();
        } catch {}
        this.#apiReachable = true;
        this.#lastReachCheck = Date.now();
        console.log(
          `[anthropic] Warmup done: ${r.status} in ${Date.now() - start}ms`,
        );
      })
      .catch((e) => {
        clearTimeout(tm);
        this.#apiReachable = false;
        this.#lastReachCheck = Date.now();
        console.log(
          `[anthropic] Warmup failed: ${e.message} (${Date.now() - start}ms)`,
        );
      });
  }

  // ─── 模型 ID 解析 ────────────────────────────────────────────

  resolveModelId(shortName) {
    if (shortName?.startsWith("__raw:")) return shortName.slice(6);
    return MODEL_MAP[shortName] || shortName;
  }

  // ─── streamChat ──────────────────────────────────────────────

  async streamChat({
    systemPrompt,
    messages,
    model = "haiku",
    maxTokens = 4096,
    onEvent,
    signal,
    enableThinking = false,
    thinkingBudget = 10000,
  }) {
    const token = this.#getToken();
    if (!token) throw new Error("Anthropic provider not available: no token");

    const modelId = this.resolveModelId(model);
    const apiMessages = this.normalizeMessages(messages);

    const startTime = Date.now();
    let resultText = "";
    let thinkingText = "";
    let firstTokenTime = 0;

    const bodyObj = {
      model: modelId,
      max_tokens: maxTokens,
      stream: true,
      system: systemPrompt,
      messages: apiMessages,
    };
    if (enableThinking) {
      bodyObj.thinking = { type: "enabled", budget_tokens: thinkingBudget };
    }

    const reqBody = JSON.stringify(bodyObj);
    let reqHeaders = this.#buildHeaders(token);

    // 带重试的 fetch
    let resp;
    let lastFetchErr;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        resp = await fetch(API_BASE, {
          method: "POST",
          signal,
          headers: reqHeaders,
          body: reqBody,
          dispatcher: _dispatcher,
        });
        lastFetchErr = null;

        if (resp.status === 401 && attempt < 2) {
          console.log(
            `[anthropic] 401 on attempt ${attempt}, refreshing token...`,
          );
          const freshToken = this.#refreshToken();
          if (freshToken) {
            reqHeaders = this.#buildHeaders(freshToken);
            continue;
          }
        }
        break;
      } catch (fetchErr) {
        lastFetchErr = fetchErr;
        if (signal?.aborted) break;
        if (attempt === 0) {
          const freshToken = this.#refreshToken();
          if (freshToken) reqHeaders = this.#buildHeaders(freshToken);
          await new Promise((r) => setTimeout(r, 500));
        }
      }
    }

    if (lastFetchErr) {
      this.#apiReachable = false;
      this.#lastReachCheck = Date.now();
      throw lastFetchErr;
    }

    if (!resp.ok) {
      const errText = await resp.text();
      if (resp.status === 404) {
        const fallbackId = FALLBACK_MODEL_MAP[model];
        if (fallbackId && fallbackId !== modelId) {
          console.log(
            `[anthropic] Model ${modelId} not found, trying fallback ${fallbackId}`,
          );
          return this.streamChat({
            systemPrompt,
            messages,
            model: "__raw:" + fallbackId,
            maxTokens,
            onEvent,
            signal,
          });
        }
      }
      if (resp.status === 401) this.#refreshToken();
      throw new Error(
        `Anthropic API error ${resp.status}: ${errText.substring(0, 200)}`,
      );
    }

    // SSE 流解析
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";

        for (const line of lines) {
          if (!line.startsWith("data: ")) continue;
          const payload = line.slice(6).trim();
          if (payload === "[DONE]") continue;

          let event;
          try {
            event = JSON.parse(payload);
          } catch {
            continue;
          }

          if (event.type === "content_block_delta") {
            if (event.delta?.type === "text_delta" && event.delta.text) {
              if (!firstTokenTime) firstTokenTime = Date.now();
              resultText += event.delta.text;
              onEvent({ type: "token", text: event.delta.text });
            } else if (
              event.delta?.type === "thinking_delta" &&
              event.delta.thinking
            ) {
              thinkingText += event.delta.thinking;
              onEvent({ type: "thinking", text: event.delta.thinking });
            }
          }
        }
      }
    } finally {
      reader.releaseLock();
    }

    if (!resultText && thinkingText) {
      console.warn(
        `[anthropic] ⚠️ Only thinking, no text output. thinkingLen=${thinkingText.length}`,
      );
    }

    return {
      ok: true,
      resultText,
      thinkingText,
      model: modelId,
      totalMs: Date.now() - startTime,
      ttFirstToken: firstTokenTime ? firstTokenTime - startTime : -1,
    };
  }
}
