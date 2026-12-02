import { create } from "zustand";
import { callDesktop, isTauri } from "@/platform/ipc";

export interface TowerQuota {
  daily_total_limit_usd: number;
  daily_total_used_usd: number;
  tiers: Array<{
    tier: string;
    daily_limit_usd: number;
    daily_used_usd: number;
    window_limit_usd: number;
    window_used_usd: number;
    window_reset_in_sec: number | null;
  }>;
}

const REFRESH_MS = 30_000;
let users = 0;
let timer: ReturnType<typeof setInterval> | undefined;
let generation = 0;
let refreshInFlight: Promise<void> | undefined;

// 读取并校验额度响应
function parseQuota(text: string): TowerQuota {
  const value = (JSON.parse(text) as { quota?: TowerQuota }).quota;
  const t1 = value?.tiers?.find((tier) => tier.tier.toLowerCase() === "t1");
  const numbers = [
    value?.daily_total_limit_usd,
    value?.daily_total_used_usd,
    t1?.daily_limit_usd,
    t1?.daily_used_usd,
    t1?.window_limit_usd,
    t1?.window_used_usd,
  ];
  if (!value || !t1 || numbers.some((number) => typeof number !== "number" || !Number.isFinite(number) || number < 0)) {
    throw new Error("Invalid quota");
  }
  return value;
}

export const useTowerQuota = create<{ quota: TowerQuota | null; response: string | null }>(() => ({
  quota: null,
  response: null,
}));

// 刷新共享的额度数据
export function refreshTowerQuota(): Promise<void> {
  if (!isTauri()) return Promise.resolve();
  if (refreshInFlight) return refreshInFlight;
  const current = generation;
  refreshInFlight = callDesktop<string>("tower_quota_get", {})
    .then((text) => {
      // 读取并校验额度响应
      const quota = parseQuota(text);
      if (generation === current) useTowerQuota.setState({ quota, response: text });
    })
    .catch(() => {
      if (generation === current) useTowerQuota.setState({ quota: null, response: null });
    })
    .finally(() => {
      refreshInFlight = undefined;
    });
  return refreshInFlight;
}

// 保存凭据并刷新额度
export async function saveTowerCredential(input: string): Promise<void> {
  const text = await callDesktop<string>("tower_quota_save", { input });
  // 读取并校验额度响应
  const quota = parseQuota(text);
  generation += 1;
  useTowerQuota.setState({ quota, response: text });
}

// 启用共享的定时刷新
export function subscribeTowerQuota(): () => void {
  users += 1;
  if (users === 1) {
    // 刷新共享的额度数据
    void refreshTowerQuota();
    timer = setInterval(() => {
      // 刷新共享的额度数据
      void refreshTowerQuota();
    }, REFRESH_MS);
  }
  return () => {
    users -= 1;
    if (users === 0 && timer) {
      clearInterval(timer);
      timer = undefined;
    }
  };
}
