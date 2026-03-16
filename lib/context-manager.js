/**
 * Context Manager v3.1 — 上下文窗口管理器
 *
 * 三区策略：
 *   Safe    (0~60%)   → 正常运行，无干预
 *   Warning (60~80%)  → 渐进裁剪：合并旧消息、降级 System Prompt
 *   Danger  (80~95%)  → 强制压缩：用 Haiku 摘要历史对话
 *
 * 裁剪优先级（从低价值到高价值）：
 *   1. 系统消息中的示例 / 冗余段落
 *   2. 早期的 assistant 输出（保留结论，裁剪过程）
 *   3. 早期的 user 消息（合并为摘要）
 *   4. 最近 N 轮对话（保护区，不裁剪）
 *
 * 所有操作返回新数组，不修改原始 messages。
 */

import { loadConfig } from "./config.js";

// ─── Token 估算 ────────────────────────────────────────────────

function estimateTokens(text) {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

function messagesTokenCount(messages) {
  return messages.reduce((sum, m) => {
    const content =
      typeof m.content === "string" ? m.content : JSON.stringify(m.content);
    return sum + estimateTokens(content) + 4; // 每条消息的 role/structure 开销
  }, 0);
}

// ─── Zone 判断 ──────────────────────────────────────────────────

/**
 * 判断当前 messages 所在的 context zone
 * @returns {'safe' | 'warning' | 'danger' | 'overflow'}
 */
export function getZone(messages, systemPromptTokens = 0) {
  const cfg = loadConfig();
  const { maxTokens, zones } = cfg.context;
  const totalTokens = messagesTokenCount(messages) + systemPromptTokens;
  const ratio = totalTokens / maxTokens;

  if (ratio < zones.safe) return "safe";
  if (ratio < zones.warning) return "warning";
  if (ratio < zones.danger) return "danger";
  return "overflow";
}

/**
 * 获取当前 context 使用统计
 */
export function getContextStats(messages, systemPromptTokens = 0) {
  const cfg = loadConfig();
  const { maxTokens, zones } = cfg.context;
  const msgTokens = messagesTokenCount(messages);
  const totalTokens = msgTokens + systemPromptTokens;
  const ratio = totalTokens / maxTokens;

  return {
    totalTokens,
    msgTokens,
    systemPromptTokens,
    maxTokens,
    ratio: Math.round(ratio * 100) / 100,
    zone:
      ratio < zones.safe
        ? "safe"
        : ratio < zones.warning
          ? "warning"
          : ratio < zones.danger
            ? "danger"
            : "overflow",
    remaining: maxTokens - totalTokens,
  };
}

// ─── 渐进裁剪（Warning Zone） ──────────────────────────────────

/**
 * 合并早期消息对，将相邻同角色消息合并
 */
function mergeAdjacentMessages(messages) {
  if (messages.length < 2) return [...messages];

  const merged = [{ ...messages[0] }];
  for (let i = 1; i < messages.length; i++) {
    const prev = merged[merged.length - 1];
    const curr = messages[i];
    if (prev.role === curr.role) {
      prev.content = prev.content + "\n\n" + curr.content;
    } else {
      merged.push({ ...curr });
    }
  }
  return merged;
}

/**
 * 裁剪 assistant 输出中的冗余内容（保留前 N 字符 + 结论）
 */
function trimAssistantVerbosity(message, maxChars = 800) {
  if (message.role !== "assistant") return { ...message };
  const content = message.content || "";
  if (content.length <= maxChars) return { ...message };

  const headLen = Math.floor(maxChars * 0.4);
  const tailLen = Math.floor(maxChars * 0.4);
  const head = content.slice(0, headLen);
  const tail = content.slice(-tailLen);
  return {
    ...message,
    content: head + "\n\n[... 中间内容已裁剪 ...]\n\n" + tail,
    _trimmed: true,
  };
}

/**
 * Warning Zone 的渐进裁剪
 * - 合并相邻同角色消息
 * - 裁剪早期 assistant 输出的冗余
 * - 保留最近 N 轮不动
 */
export function progressiveTrim(messages) {
  const cfg = loadConfig();
  const preserveN = cfg.context.preserveLastNMessages;

  if (messages.length <= preserveN) return [...messages];

  const protectedZone = messages.slice(-preserveN);
  const trimZone = messages.slice(0, -preserveN);

  // Step 1: 合并相邻消息
  let trimmed = mergeAdjacentMessages(trimZone);

  // Step 2: 裁剪早期 assistant 冗余
  trimmed = trimmed.map((m) => trimAssistantVerbosity(m));

  return [...trimmed, ...protectedZone];
}

// ─── 强制压缩（Danger Zone） ───────────────────────────────────

/**
 * 将旧消息摘要为一条系统消息
 *
 * 实际场景中会调用 Haiku 进行摘要；此处提供同步的简化版本，
 * 异步版本由 proxy-server 在 SSE 流中调用。
 *
 * @param {Array} oldMessages - 需要被摘要的消息列表
 * @returns {string} 摘要文本（用于替换原消息）
 */
export function buildSummaryPrompt(oldMessages) {
  const condensed = oldMessages
    .map((m, i) => {
      const role = m.role === "user" ? "用户" : "AI";
      const preview = (m.content || "").slice(0, 300);
      return `[${i + 1}] ${role}: ${preview}`;
    })
    .join("\n");

  return `请将以下对话历史摘要为 3-5 句话，保留关键决策、数据和结论：\n\n${condensed}`;
}

/**
 * Danger Zone 的强制压缩
 *
 * 将消息分为"待摘要区"和"保护区"，返回结构供调用方
 * 用 Haiku 生成摘要后替换。
 *
 * @returns {{ needsSummary: boolean, toSummarize: Array, preserved: Array, summaryPrompt: string }}
 */
export function forceCompress(messages) {
  const cfg = loadConfig();
  const preserveN = cfg.context.preserveLastNMessages;

  if (messages.length <= preserveN + 2) {
    return {
      needsSummary: false,
      toSummarize: [],
      preserved: [...messages],
      summaryPrompt: "",
    };
  }

  const preserved = messages.slice(-preserveN);
  const toSummarize = messages.slice(0, -preserveN);
  const summaryPrompt = buildSummaryPrompt(toSummarize);

  return {
    needsSummary: true,
    toSummarize,
    preserved,
    summaryPrompt,
  };
}

/**
 * 应用摘要结果 — 将摘要文本注入为一条系统消息，接上保护区消息
 */
export function applySummary(summaryText, preservedMessages) {
  const summaryMessage = {
    role: "user",
    content: `[对话摘要] 以下是之前对话的要点：\n${summaryText}\n\n---\n请基于以上背景继续对话。`,
    _isSummary: true,
  };
  return [summaryMessage, ...preservedMessages];
}

// ─── System Prompt 降级 ────────────────────────────────────────

/**
 * Warning Zone 下的 System Prompt 降级策略
 * 去除示例、保留核心指令
 */
export function degradeSystemPrompt(systemPrompt, level = 1) {
  if (!systemPrompt) return systemPrompt;

  let result = systemPrompt;

  if (level >= 1) {
    // 移除 <example> 块
    result = result.replace(/<example>[\s\S]*?<\/example>/gi, "[示例已省略]");
    // 移除多余空行
    result = result.replace(/\n{3,}/g, "\n\n");
  }

  if (level >= 2) {
    // 移除 markdown 代码块中的长示例
    result = result.replace(/```[\s\S]{500,}?```/g, "[长代码示例已省略]");
  }

  return result;
}

// ─── 主入口：自动管理 Context ───────────────────────────────────

/**
 * 根据当前 zone 自动处理 messages
 *
 * @param {Array} messages - 对话消息列表
 * @param {number} systemPromptTokens - System Prompt 的 token 数
 * @returns {{
 *   messages: Array,
 *   zone: string,
 *   action: 'none' | 'trimmed' | 'needs_summary',
 *   summaryPrompt?: string,
 *   preserved?: Array,
 *   stats: object,
 * }}
 */
export function manageContext(messages, systemPromptTokens = 0) {
  const zone = getZone(messages, systemPromptTokens);
  const stats = getContextStats(messages, systemPromptTokens);

  if (zone === "safe") {
    return { messages: [...messages], zone, action: "none", stats };
  }

  if (zone === "warning") {
    const trimmed = progressiveTrim(messages);
    const newStats = getContextStats(trimmed, systemPromptTokens);
    return { messages: trimmed, zone, action: "trimmed", stats: newStats };
  }

  // danger / overflow → 强制压缩
  const { needsSummary, toSummarize, preserved, summaryPrompt } =
    forceCompress(messages);

  if (!needsSummary) {
    const trimmed = progressiveTrim(messages);
    return { messages: trimmed, zone, action: "trimmed", stats };
  }

  return {
    messages, // 调用方需异步摘要后用 applySummary 替换
    zone,
    action: "needs_summary",
    summaryPrompt,
    preserved,
    stats,
  };
}
