import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const ipc = vi.hoisted(() => ({ call: vi.fn() }));
vi.mock("@/platform/ipc", async (load) => ({
  ...(await load<typeof import("@/platform/ipc")>()),
  callDesktop: ipc.call,
  isTauri: () => true,
}));

import { TowerQuota } from "./TowerQuota";
import { refreshTowerQuota, useTowerQuota } from "./towerQuotaStore";

const quota = JSON.stringify({
  code: 0,
  data: {
    user_id: "u:793",
    start_date: "2026-12-02",
    end_date: "2026-12-02",
    total_cost_usd: 0.72,
    total_calls: 3,
    models: [{ model_id: "example-model", provider_name: "example-provider", call_count: 3, cost_usd: 0.1234 }],
  },
  quota: {
    daily_total_limit_usd: 100,
    daily_total_used_usd: 0.72,
    tiers: [
      {
        tier: "t1",
        display_name: "High",
        daily_limit_usd: 50,
        daily_used_usd: 0.27,
        window_limit_usd: 25,
        window_used_usd: 0.27,
        window_reset_in_sec: 9074,
      },
    ],
  },
});

beforeEach(() => {
  ipc.call.mockReset();
  useTowerQuota.setState({ quota: null, response: null });
});
afterEach(() => cleanup());

describe("Tower AI quota", () => {
  it("shows x and allows credentials to be entered when the query fails", async () => {
    ipc.call.mockRejectedValue(new Error("unavailable"));
    render(<TowerQuota />);
    expect(await screen.findByText("T1 3h x")).toBeInTheDocument();
    expect(screen.getByText("T1 today x")).toBeInTheDocument();
    expect(screen.getByText("Daily total x")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /T1 3h/ }));
    expect(await screen.findByRole("textbox", { name: "Tower AI cURL credentials" })).toBeInTheDocument();
  });

  it("saves credentials and reads back the quota after a refresh", async () => {
    let saved = false;
    ipc.call.mockImplementation(async (command: string) => {
      if (command === "tower_quota_save") {
        saved = true;
        return quota;
      }
      if (saved) return quota;
      throw new Error("unavailable");
    });
    render(<TowerQuota />);
    fireEvent.click(screen.getByRole("button", { name: /T1 3h/ }));
    fireEvent.change(await screen.findByRole("textbox", { name: "Tower AI cURL credentials" }), {
      target: { value: "curl example" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(ipc.call).toHaveBeenCalledWith("tower_quota_save", { input: "curl example" });
    // 刷新共享的额度数据
    await refreshTowerQuota();
    expect(screen.getByText("T1 3h $0.27/$25")).toBeInTheDocument();
    expect(screen.getByText("T1 today $0.27/$50")).toBeInTheDocument();
    expect(screen.getByText("Daily total $0.72/$100")).toBeInTheDocument();
  });

  it("keeps the dialog open and reports an invalid credential", async () => {
    ipc.call.mockRejectedValue(new Error("invalid"));
    render(<TowerQuota />);
    fireEvent.click(screen.getByRole("button", { name: /T1 3h/ }));
    fireEvent.change(await screen.findByRole("textbox", { name: "Tower AI cURL credentials" }), {
      target: { value: "invalid" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not validate or save credentials");
  });

  it("updates the complete response and switches to credential input if the query fails", async () => {
    const updated = quota.replace("example-model", "updated-model");
    ipc.call.mockResolvedValueOnce(quota).mockResolvedValueOnce(updated).mockRejectedValue(new Error("expired"));
    render(<TowerQuota />);
    fireEvent.click(await screen.findByRole("button", { name: /T1 3h \$0.27/ }));
    const dialog = await screen.findByRole("dialog", { name: "Tower AI quota details" });
    expect(screen.getByText("example-model")).toBeInTheDocument();
    expect(screen.getByText("example-provider")).toBeInTheDocument();
    expect(screen.getByText("$0.1234")).toBeInTheDocument();
    expect(screen.getByText("2026-12-02")).toBeInTheDocument();
    expect(screen.getByText(/Resets in/)).toHaveTextContent("02:31:14");
    expect(screen.getByText("u:793")).toBeInTheDocument();
    const raw = screen.getByText("Raw response").closest("details")!;
    expect(raw).not.toHaveAttribute("open");
    fireEvent.click(screen.getByText("Raw response"));
    expect(raw).toHaveAttribute("open");
    expect(raw).toHaveTextContent(quota);
    expect(screen.queryByRole("textbox", { name: "Tower AI cURL credentials" })).not.toBeInTheDocument();
    // 刷新共享的额度数据
    await act(async () => refreshTowerQuota());
    expect(dialog).toHaveTextContent("updated-model");
    expect(raw).toHaveTextContent(updated);
    // 刷新共享的额度数据
    await act(async () => refreshTowerQuota());
    expect(await screen.findByRole("textbox", { name: "Tower AI cURL credentials" })).toBeInTheDocument();
    expect(useTowerQuota.getState().response).toBeNull();
  });

  it("shows empty model data and zero tier limits without inventing a limit", async () => {
    const data = JSON.parse(quota);
    data.data.models = [];
    data.quota.tiers.push({
      tier: "t2",
      daily_limit_usd: 0,
      daily_used_usd: 1.5,
      window_limit_usd: 0,
      window_used_usd: 1,
      window_reset_in_sec: 0,
    });
    ipc.call.mockResolvedValue(JSON.stringify(data));
    render(<TowerQuota />);
    fireEvent.click(await screen.findByRole("button", { name: /T1 3h \$0.27/ }));
    expect(screen.getByText("No model usage data")).toBeInTheDocument();
    expect(screen.getByText("T2")).toBeInTheDocument();
    expect(screen.getByText("$1.50 / $0")).toBeInTheDocument();
  });

  it.each([
    ["Cannot reach Tower AI", "Cannot reach Tower AI. Check the network connection."],
    ["Tower AI rejected the credentials", "Tower AI rejected the credentials. Sign in and copy a new cURL request."],
    ["Cannot save Tower AI credentials securely", "Cannot save credentials in the system credential store."],
    ["Use a cURL request from Tower AI", "Paste a valid cURL request from Tower AI."],
  ])("shows an actionable error for %s", async (message, expected) => {
    ipc.call.mockRejectedValue(new Error(message));
    render(<TowerQuota />);
    fireEvent.click(screen.getByRole("button", { name: /T1 3h/ }));
    fireEvent.change(await screen.findByRole("textbox", { name: "Tower AI cURL credentials" }), {
      target: { value: "curl example" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(expected);
  });

  it("replaces old usage with x when credentials stop working", async () => {
    ipc.call.mockResolvedValueOnce(quota).mockRejectedValue(new Error("expired"));
    render(<TowerQuota />);
    expect(await screen.findByText("T1 3h $0.27/$25")).toBeInTheDocument();
    // 刷新共享的额度数据
    await refreshTowerQuota();
    expect(await screen.findByText("T1 3h x")).toBeInTheDocument();
    expect(screen.getByText("T1 today x")).toBeInTheDocument();
    expect(screen.getByText("Daily total x")).toBeInTheDocument();
  });
});
