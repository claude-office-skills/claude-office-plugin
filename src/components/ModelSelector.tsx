import { useState, useRef, useEffect, useMemo, memo } from "react";
import type { ModelOption, ModelRouteInfo, ModelProvider } from "../types";
import { MODEL_OPTIONS } from "../types";
import styles from "./ModelSelector.module.css";

interface ProviderStatus {
  name: string;
  ready: boolean;
  error: string | null;
}

interface Props {
  value: string;
  onChange: (modelId: string) => void;
  disabled?: boolean;
  routeInfo?: ModelRouteInfo | null;
  mode?: string;
  providers?: ProviderStatus[];
}

const PROVIDER_LABELS: Record<ModelProvider, string> = {
  anthropic: "Anthropic",
  google: "Google",
  openrouter: "OpenRouter",
};

const TIER_LABELS: Record<string, string> = {
  lightweight: "Chat / 轻量问答",
  mainstay: "Agent / Plan / 编程",
  reasoning: "Plan / 深度分析",
  flash: "极速问答 / 批处理",
  pro: "长文档 / 复杂分析",
};

const ModelSelector = memo(function ModelSelector({
  value,
  onChange,
  disabled,
  routeInfo,
  mode,
  providers = [],
}: Props) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  const readyProviders = useMemo(
    () => new Set(providers.filter((p) => p.ready).map((p) => p.name)),
    [providers],
  );

  const availableModels = useMemo(
    () =>
      readyProviders.size > 0
        ? MODEL_OPTIONS.filter((m) => readyProviders.has(m.provider))
        : MODEL_OPTIONS.filter((m) => m.provider === "anthropic"),
    [readyProviders],
  );

  const current =
    availableModels.find((m) => m.id === value) ??
    availableModels.find((m) => m.cliModel === value) ??
    availableModels[0];

  const effectiveModel = routeInfo?.isAutoRouted
    ? (availableModels.find(
        (m) => m.id === routeInfo.model || m.cliModel === routeInfo.model,
      ) ?? current)
    : current;

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    if (open) {
      document.addEventListener("mousedown", handleClickOutside);
    }
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [open]);

  const handleSelect = (opt: ModelOption) => {
    onChange(opt.id);
    setOpen(false);
  };

  // 按 Provider 分组
  const grouped = useMemo(() => {
    const groups: Record<string, ModelOption[]> = {};
    for (const m of availableModels) {
      const key = m.provider;
      if (!groups[key]) groups[key] = [];
      groups[key].push(m);
    }
    return groups;
  }, [availableModels]);

  return (
    <div className={styles.wrapper} ref={ref}>
      <button
        className={styles.trigger}
        onClick={() => setOpen((v) => !v)}
        disabled={disabled}
        title={
          routeInfo?.isAutoRouted
            ? `自动路由: ${effectiveModel.label} (${routeInfo.reason})`
            : `当前模型: ${current.label}`
        }
      >
        {routeInfo?.isAutoRouted && (
          <span className={styles.routeBadge} title="动态路由">
            A
          </span>
        )}
        <span className={styles.modelName}>{effectiveModel.label}</span>
        <span className={styles.arrow}>{open ? "▴" : "▾"}</span>
      </button>

      {open && (
        <div className={styles.dropdown}>
          {routeInfo?.isAutoRouted && (
            <div className={styles.routeHint}>
              <span className={styles.routeHintIcon}>A</span>
              <span>{routeInfo.reason}</span>
            </div>
          )}
          {Object.entries(grouped).map(([provider, models]) => (
            <div key={provider}>
              <div className={styles.providerGroup}>
                {PROVIDER_LABELS[provider as ModelProvider] ?? provider}
              </div>
              {models.map((opt) => {
                const isActive = opt.id === value || opt.cliModel === value;
                const isRouted =
                  routeInfo?.isAutoRouted &&
                  (opt.id === routeInfo.model ||
                    opt.cliModel === routeInfo.model);
                return (
                  <button
                    key={opt.id}
                    className={`${styles.option} ${isActive ? styles.optionActive : ""}`}
                    onClick={() => handleSelect(opt)}
                  >
                    <div className={styles.optHeader}>
                      <span className={styles.optLabel}>{opt.label}</span>
                      <span className={styles.optCost}>
                        {opt.costRatio} · {opt.creditRate}cr
                      </span>
                    </div>
                    <div className={styles.optDesc}>{opt.description}</div>
                    {mode && (
                      <div className={styles.optMode}>
                        {TIER_LABELS[opt.tier] ?? opt.tier}
                      </div>
                    )}
                    {isActive && !isRouted && (
                      <span className={styles.optCheck}>✓</span>
                    )}
                    {isRouted && <span className={styles.optRouted}>AUTO</span>}
                  </button>
                );
              })}
            </div>
          ))}
        </div>
      )}
    </div>
  );
});

export default ModelSelector;
