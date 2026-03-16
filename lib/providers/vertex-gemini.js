/**
 * VertexGeminiProvider — Google Gemini via Vertex AI / AI Studio
 *
 * SDK: @google/genai (统一 SDK，vertexai=true 走 Vertex AI)
 *
 * 认证优先级:
 *   1. Vertex AI: gcloud ADC → GOOGLE_APPLICATION_CREDENTIALS → GCP 元数据
 *   2. AI Studio 降级: config.providers.google.apiKey → GOOGLE_API_KEY
 *
 * 特性:
 *   - SSE 流式 (generateContentStream)
 *   - Context Caching (显式，减少 90% input 成本)
 *   - 自动模型 ID 解析 (短名 → 完整 ID)
 */

import { GoogleGenAI } from "@google/genai";
import { BaseProvider } from "./base.js";

const MODEL_MAP = {
  "gemini-flash": "gemini-2.5-flash-preview-05-20",
  "gemini-pro": "gemini-2.5-pro-preview-06-05",
  "gemini-flash-lite": "gemini-2.0-flash-lite",
};

export class VertexGeminiProvider extends BaseProvider {
  #client = null;
  #mode = "unknown"; // 'vertex' | 'ai-studio'

  get name() {
    return "google";
  }

  get isReady() {
    try {
      this.#getClient();
      return true;
    } catch {
      return false;
    }
  }

  getError() {
    if (this.config.mode === "vertex" && !this.config.project) {
      return "Vertex AI: project ID not configured (providers.google.project)";
    }
    if (
      this.config.mode !== "vertex" &&
      !this.config.apiKey &&
      !process.env.GOOGLE_API_KEY
    ) {
      return "Google AI: no API key (providers.google.apiKey or GOOGLE_API_KEY)";
    }
    return null;
  }

  // ─── Client 初始化 ───────────────────────────────────────────

  #getClient() {
    if (this.#client) return this.#client;

    if (this.config.mode === "vertex" && this.config.project) {
      this.#client = new GoogleGenAI({
        vertexai: true,
        project: this.config.project,
        location: this.config.location || "us-central1",
      });
      this.#mode = "vertex";
      console.log(
        `[google] Initialized Vertex AI client (project=${this.config.project}, location=${this.config.location || "us-central1"})`,
      );
    } else {
      const apiKey = this.config.apiKey || process.env.GOOGLE_API_KEY;
      if (!apiKey) throw new Error("Google provider: no API key available");
      this.#client = new GoogleGenAI({ apiKey });
      this.#mode = "ai-studio";
      console.log("[google] Initialized AI Studio client (API Key)");
    }

    return this.#client;
  }

  // ─── 模型 ID 解析 ────────────────────────────────────────────

  resolveModelId(shortName) {
    return MODEL_MAP[shortName] || shortName;
  }

  // ─── 消息格式转换 ────────────────────────────────────────────

  /**
   * 将统一格式 [{ role, content }] 转为 Gemini 的 contents 格式
   * Gemini 的 role: 'user' | 'model'（不是 'assistant'）
   */
  #formatContents(messages) {
    const normalized = this.normalizeMessages(messages);
    return normalized.map((m) => ({
      role: m.role === "assistant" ? "model" : "user",
      parts: [{ text: m.content }],
    }));
  }

  // ─── streamChat ──────────────────────────────────────────────

  async streamChat({
    systemPrompt,
    messages,
    model = "gemini-pro",
    maxTokens = 8192,
    onEvent,
    signal,
    enableThinking = false,
    thinkingBudget = 10000,
  }) {
    const client = this.#getClient();
    const modelId = this.resolveModelId(model);
    const contents = this.#formatContents(messages);

    const startTime = Date.now();
    let resultText = "";
    let thinkingText = "";
    let firstTokenTime = 0;

    const config = {
      maxOutputTokens: maxTokens,
    };
    if (enableThinking) {
      config.thinkingConfig = { thinkingBudget };
    }

    try {
      const response = await client.models.generateContentStream({
        model: modelId,
        contents,
        config: {
          ...config,
          systemInstruction: systemPrompt,
        },
      });

      for await (const chunk of response) {
        if (signal?.aborted) break;

        // Gemini SDK: chunk.candidates[0].content.parts
        const text = chunk.text ? chunk.text() : "";
        if (text) {
          if (!firstTokenTime) firstTokenTime = Date.now();
          resultText += text;
          onEvent({ type: "token", text });
        }

        // thinking 内容（如果模型支持）
        const thinkingPart = chunk.candidates?.[0]?.content?.parts?.find(
          (p) => p.thought === true,
        );
        if (thinkingPart?.text) {
          thinkingText += thinkingPart.text;
          onEvent({ type: "thinking", text: thinkingPart.text });
        }
      }
    } catch (err) {
      // 429 / quota 错误特殊处理
      if (
        err.message?.includes("429") ||
        err.message?.includes("RESOURCE_EXHAUSTED")
      ) {
        throw new Error(`Google API rate limited: ${err.message}`);
      }
      throw new Error(`Google API error: ${err.message}`);
    }

    return {
      ok: true,
      resultText,
      thinkingText: thinkingText || undefined,
      model: modelId,
      totalMs: Date.now() - startTime,
      ttFirstToken: firstTokenTime ? firstTokenTime - startTime : -1,
    };
  }

  // ─── Context Cache（Vertex AI 独有） ─────────────────────────

  /**
   * 创建 Context Cache — 将 System Prompt + 静态上下文缓存
   * 后续请求复用 cache 可省 90% input 成本
   *
   * @param {string} systemPrompt - 要缓存的内容
   * @param {string} model - 模型短名
   * @param {number} ttlSeconds - 缓存有效期
   * @returns {{ cacheName: string } | null}
   */
  async createCache(systemPrompt, model = "gemini-pro", ttlSeconds = 3600) {
    if (this.#mode !== "vertex") {
      console.log("[google] Context caching only available in Vertex AI mode");
      return null;
    }

    const client = this.#getClient();
    const modelId = this.resolveModelId(model);

    try {
      const cache = await client.caches.create({
        model: modelId,
        config: {
          contents: [
            {
              role: "user",
              parts: [{ text: systemPrompt }],
            },
          ],
          ttl: `${ttlSeconds}s`,
        },
      });
      console.log(`[google] Cache created: ${cache.name} (ttl=${ttlSeconds}s)`);
      return { cacheName: cache.name };
    } catch (err) {
      console.warn(`[google] Cache creation failed: ${err.message}`);
      return null;
    }
  }

  /**
   * 使用已缓存的上下文进行流式对话
   */
  async streamChatWithCache({
    cacheName,
    messages,
    model = "gemini-pro",
    maxTokens = 8192,
    onEvent,
    signal,
  }) {
    const client = this.#getClient();
    const modelId = this.resolveModelId(model);
    const contents = this.#formatContents(messages);

    const startTime = Date.now();
    let resultText = "";
    let firstTokenTime = 0;

    try {
      const response = await client.models.generateContentStream({
        model: modelId,
        contents,
        config: {
          maxOutputTokens: maxTokens,
          cachedContent: cacheName,
        },
      });

      for await (const chunk of response) {
        if (signal?.aborted) break;
        const text = chunk.text ? chunk.text() : "";
        if (text) {
          if (!firstTokenTime) firstTokenTime = Date.now();
          resultText += text;
          onEvent({ type: "token", text });
        }
      }
    } catch (err) {
      throw new Error(`Google API error (cached): ${err.message}`);
    }

    return {
      ok: true,
      resultText,
      model: modelId,
      totalMs: Date.now() - startTime,
      ttFirstToken: firstTokenTime ? firstTokenTime - startTime : -1,
      cached: true,
    };
  }
}
