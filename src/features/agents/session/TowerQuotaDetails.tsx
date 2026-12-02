import { T } from "@/ui";
import styles from "./TowerQuota.module.css";

interface ModelUsage {
  model_id?: string;
  provider_name?: string;
  call_count?: number;
  cost_usd?: number;
}

interface TierUsage {
  tier?: string;
  display_name?: string;
  daily_used_usd?: number;
  daily_limit_usd?: number;
  window_used_usd?: number;
  window_limit_usd?: number;
  window_reset_in_sec?: number | null;
}

interface QuotaDetails {
  data?: {
    user_id?: string;
    start_date?: string;
    end_date?: string;
    total_cost_usd?: number;
    total_calls?: number;
    models?: Array<ModelUsage | null>;
  } | null;
  quota?: {
    daily_total_used_usd?: number;
    daily_total_limit_usd?: number;
    tiers?: Array<TierUsage | null>;
  } | null;
}

// 安全格式化美元金额
function dollars(value: unknown, digits = 2): string {
  return typeof value === "number" && Number.isFinite(value) ? `$${value.toFixed(digits)}` : "—";
}

// 安全格式化重置倒计时
function duration(value: unknown): string {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return "—";
  const seconds = Math.floor(value);
  return [Math.floor(seconds / 3600), Math.floor((seconds % 3600) / 60), seconds % 60]
    .map((part) => String(part).padStart(2, "0"))
    .join(":");
}

// 展示完整额度数据的可读摘要
export function TowerQuotaDetails({ response }: { response: string }) {
  const result = JSON.parse(response) as QuotaDetails;
  const data = result.data;
  const quota = result.quota;
  const models = Array.isArray(data?.models) ? data.models.filter((item): item is ModelUsage => !!item) : [];
  const tiers = Array.isArray(quota?.tiers) ? quota.tiers.filter((item): item is TierUsage => !!item) : [];
  const date = [data?.start_date, data?.end_date].filter((item): item is string => typeof item === "string");
  const period = date.length === 2 && date[0] === date[1] ? date[0] : date.join(" — ") || "—";
  // 安全格式化美元金额
  const totalCost = dollars(data?.total_cost_usd);
  // 安全格式化美元金额
  const dailyUsed = dollars(quota?.daily_total_used_usd);
  // 安全格式化美元金额
  const dailyLimit = dollars(quota?.daily_total_limit_usd, 0);

  return (
    <div className={styles.details}>
      <div className={styles.summary}>
        <div className={styles.primaryStat}>
          <span className={styles.statLabel}>
            <T>Model cost</T>
          </span>
          <strong className={styles.totalCost}>{totalCost}</strong>
          <span className={styles.muted}>{period}</span>
        </div>
        <div className={styles.summarySide}>
          <div>
            <span className={styles.statLabel}>
              <T>Total calls</T>
            </span>
            <strong>
              {typeof data?.total_calls === "number" && Number.isFinite(data.total_calls)
                ? data.total_calls.toLocaleString()
                : "—"}
            </strong>
          </div>
          <div>
            <span className={styles.statLabel}>
              <T>Daily quota</T>
            </span>
            <strong>
              {dailyUsed} <span className={styles.muted}>/ {dailyLimit}</span>
            </strong>
          </div>
        </div>
      </div>
      <div className={styles.account}>
        <T>User ID</T>
        <span>{typeof data?.user_id === "string" ? data.user_id : "—"}</span>
      </div>
      <section className={styles.section}>
        <div className={styles.sectionHeading}>
          <h3>
            <T>Model usage</T>
          </h3>
          <span>{models.length}</span>
        </div>
        {models.length ? (
          <div className={styles.tableWrap}>
            <table className={styles.modelTable}>
              <thead>
                <tr>
                  <th>
                    <T>Model</T>
                  </th>
                  <th>
                    <T>Calls</T>
                  </th>
                  <th>
                    <T>Cost</T>
                  </th>
                </tr>
              </thead>
              <tbody>
                {models.map((model) => (
                  <tr key={`${model.model_id ?? "model"}-${model.provider_name ?? ""}`}>
                    <td>
                      <strong>{typeof model.model_id === "string" ? model.model_id : "—"}</strong>
                      <span className={styles.provider}>
                        {typeof model.provider_name === "string" ? model.provider_name : "—"}
                      </span>
                    </td>
                    <td>
                      {typeof model.call_count === "number" && Number.isFinite(model.call_count)
                        ? model.call_count.toLocaleString()
                        : "—"}
                    </td>
                    {/* 安全格式化美元金额 */}
                    <td>{dollars(model.cost_usd, 4)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className={styles.empty}>
            <T>No model usage data</T>
          </p>
        )}
      </section>
      <section className={styles.section}>
        <div className={styles.sectionHeading}>
          <h3>
            <T>Tier quotas</T>
          </h3>
        </div>
        {tiers.length ? (
          <div className={styles.tiers}>
            {tiers.map((tier) => (
              <article className={styles.tier} key={tier.tier ?? "tier"}>
                <div className={styles.tierHeading}>
                  <strong>{typeof tier.tier === "string" ? tier.tier.toUpperCase() : "—"}</strong>
                  <span>{typeof tier.display_name === "string" ? tier.display_name : ""}</span>
                </div>
                <div className={styles.tierRow}>
                  <span>
                    <T>3-hour quota</T>
                  </span>
                  {/* 安全格式化美元金额 */}
                  <span>
                    {dollars(tier.window_used_usd)} / {dollars(tier.window_limit_usd, 0)}
                  </span>
                </div>
                <div className={styles.tierRow}>
                  <span>
                    <T>Daily quota</T>
                  </span>
                  {/* 安全格式化美元金额 */}
                  <span>
                    {dollars(tier.daily_used_usd)} / {dollars(tier.daily_limit_usd, 0)}
                  </span>
                </div>
                <div className={styles.reset}>
                  <T>Resets in</T> {/* 安全格式化重置倒计时 */}
                  {duration(tier.window_reset_in_sec)}
                </div>
              </article>
            ))}
          </div>
        ) : (
          <p className={styles.empty}>
            <T>No tier quota data</T>
          </p>
        )}
      </section>
      <details className={styles.raw}>
        <summary>
          <T>Raw response</T>
        </summary>
        <pre className={styles.response}>{response}</pre>
      </details>
    </div>
  );
}
