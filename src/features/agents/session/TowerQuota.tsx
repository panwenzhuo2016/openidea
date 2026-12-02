import { useEffect, useState } from "react";
import { useTx } from "@/platform/i18n";
import { Dialog, T } from "@/ui";
import { saveTowerCredential, subscribeTowerQuota, useTowerQuota } from "./towerQuotaStore";
import { TowerQuotaDetails } from "./TowerQuotaDetails";
import styles from "./TowerQuota.module.css";

// 格式化额度用量
function amount(used: number, limit: number): string {
  return `$${used.toFixed(2)}/$${limit.toFixed(0)}`;
}

// 区分额度凭据失败原因
function credentialError(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  switch (message) {
    case "Tower AI credentials are too long":
      return "Tower AI credentials are too long.";
    case "Paste a valid Tower AI cURL command":
    case "Use a cURL request from Tower AI":
      return "Paste a valid cURL request from Tower AI.";
    case "The cURL command has no authentication credentials":
    case "Invalid Tower AI credential header":
      return "The cURL request has missing or invalid credentials.";
    case "Tower AI rejected the credentials":
      return "Tower AI rejected the credentials. Sign in and copy a new cURL request.";
    case "Cannot reach Tower AI":
      return "Cannot reach Tower AI. Check the network connection.";
    case "Tower AI quota request failed":
    case "Tower AI quota request was rejected":
      return "Tower AI rejected the quota request. Check the credentials and try again.";
    case "Cannot read Tower AI response":
    case "Invalid Tower AI response":
    case "Tower AI quota is unavailable":
      return "Tower AI returned an invalid or unavailable quota.";
    case "Cannot save Tower AI credentials securely":
    case "Tower AI credential storage is unavailable":
    case "Saved Tower AI credentials are incomplete":
      return "Cannot save credentials in the system credential store.";
    default:
      return "Could not validate or save credentials. Check the request and connection.";
  }
}

// 展示额度并配置凭据
export function TowerQuota() {
  const tx = useTx();
  const quota = useTowerQuota((state) => state.quota);
  const response = useTowerQuota((state) => state.response);
  const [open, setOpen] = useState(false);
  const [input, setInput] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  // 启用共享的定时刷新
  useEffect(() => subscribeTowerQuota(), []);
  const t1 = quota?.tiers.find((tier) => tier.tier.toLowerCase() === "t1");
  // 格式化额度用量
  const windowAmount = t1 ? amount(t1.window_used_usd, t1.window_limit_usd) : "x";
  // 格式化额度用量
  const dailyAmount = t1 ? amount(t1.daily_used_usd, t1.daily_limit_usd) : "x";
  // 格式化额度用量
  const totalAmount = quota ? amount(quota.daily_total_used_usd, quota.daily_total_limit_usd) : "x";
  // 关闭凭据输入框
  const close = () => {
    setOpen(false);
    setInput("");
    setError(null);
  };
  // 保存输入的凭据
  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      // 保存凭据并刷新额度
      await saveTowerCredential(input);
      // 关闭凭据输入框
      close();
    } catch (error) {
      // 区分额度凭据失败原因
      setError(credentialError(error));
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <button
        type="button"
        className={styles.quota}
        onClick={() => setOpen(true)}
        title={tx(response ? "Tower AI quota details" : "Configure Tower AI credentials")}
      >
        <span>
          <T>T1 3h</T> {windowAmount}
        </span>
        <span>
          <T>T1 today</T> {dailyAmount}
        </span>
        <span>
          <T>Daily total</T> {totalAmount}
        </span>
      </button>
      {open && response && (
        <Dialog
          open
          onClose={close}
          title={tx("Tower AI quota details")}
          width={720}
          buttons={[{ label: "Close", onClick: close }]}
        >
          {/* 展示完整额度数据的可读摘要 */}
          <TowerQuotaDetails response={response} />
        </Dialog>
      )}
      {open && !response && (
        <Dialog
          open
          onClose={close}
          title={tx("Tower AI credentials")}
          width={560}
          buttons={[
            { label: "Save", role: "default", disabled: !input.trim() || saving, onClick: () => void save() },
            { label: "Cancel", role: "cancel", onClick: close },
          ]}
        >
          <div className={styles.dialog}>
            <p>
              <T>Paste a cURL request copied from Tower AI. Credentials are stored in your system credential store.</T>
            </p>
            <textarea
              className={styles.input}
              value={input}
              onChange={(event) => setInput(event.target.value)}
              aria-label={tx("Tower AI cURL credentials")}
              spellCheck={false}
              autoComplete="off"
              autoFocus
            />
            {error && (
              <p className={styles.error} role="alert">
                <T>{error}</T>
              </p>
            )}
          </div>
        </Dialog>
      )}
    </>
  );
}
