import { useEffect, useState } from "react";
import { useTx } from "@/platform/i18n";
import { Dialog, T } from "@/ui";
import { saveTowerCredential, subscribeTowerQuota, useTowerQuota } from "./towerQuotaStore";
import styles from "./TowerQuota.module.css";

// 格式化额度用量
function amount(used: number, limit: number): string {
  return `$${used.toFixed(2)}/$${limit.toFixed(2)}`;
}

// 展示额度并配置凭据
export function TowerQuota() {
  const tx = useTx();
  const quota = useTowerQuota((state) => state.quota);
  const [open, setOpen] = useState(false);
  const [input, setInput] = useState("");
  const [error, setError] = useState(false);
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
    setError(false);
  };
  // 保存输入的凭据
  const save = async () => {
    setSaving(true);
    setError(false);
    try {
      // 保存凭据并刷新额度
      await saveTowerCredential(input);
      // 关闭凭据输入框
      close();
    } catch {
      setError(true);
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
        title={tx("Configure Tower AI credentials")}
      >
        <span>
          <T>T1 3h</T> {windowAmount}
        </span>
        <span>
          <T>T1 today</T> {dailyAmount}
        </span>
        <span>
          <T>All models today</T> {totalAmount}
        </span>
      </button>
      {open && (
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
              <T>
                Paste the quota request copied as cURL from Tower AI. Credentials are stored in your system credential
                store.
              </T>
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
                <T>Could not validate or save credentials. Check the request and connection.</T>
              </p>
            )}
          </div>
        </Dialog>
      )}
    </>
  );
}
