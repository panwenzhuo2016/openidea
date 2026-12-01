import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { CommonPhrases } from "./CommonPhrases";
import { PHRASES_KEY, readCommonPhrases, useCommonPhrases } from "./commonPhrasesStore";

beforeEach(() => {
  localStorage.removeItem(PHRASES_KEY);
  useCommonPhrases.setState({ phrases: [] });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("common phrases", () => {
  it("adds a phrase, reads it back, selects it and deletes it", async () => {
    const insert = vi.fn();
    render(<CommonPhrases onInsert={insert} />);
    fireEvent.click(screen.getByRole("button", { name: "Common phrases" }));
    fireEvent.click(screen.getByRole("button", { name: "Add phrase" }));
    fireEvent.change(await screen.findByRole("textbox", { name: "Phrase text" }), {
      target: { value: "Please check\nall details" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    // 读取本机保存的常用语
    expect(readCommonPhrases()).toEqual(["Please check\nall details"]);

    fireEvent.click(screen.getByRole("button", { name: "Common phrases" }));
    const list = await screen.findByRole("dialog", { name: "Common phrases" });
    fireEvent.click(within(list).getByRole("button", { name: /^Please check\s+all details$/ }));
    expect(insert).toHaveBeenCalledWith("Please check\nall details");

    fireEvent.click(screen.getByRole("button", { name: "Common phrases" }));
    fireEvent.click(screen.getByRole("button", { name: /Delete phrase:/ }));
    // 读取本机保存的常用语
    expect(readCommonPhrases()).toEqual([]);
    expect(screen.queryByRole("button", { name: /^Please check\s+all details$/ })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add phrase" })).toBeInTheDocument();
  });

  it("rejects duplicates without changing saved phrases", async () => {
    localStorage.setItem(PHRASES_KEY, JSON.stringify(["Already saved"]));
    useCommonPhrases.setState({ phrases: ["Already saved"] });
    render(<CommonPhrases onInsert={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Common phrases" }));
    fireEvent.click(screen.getByRole("button", { name: "Add phrase" }));
    fireEvent.change(await screen.findByRole("textbox", { name: "Phrase text" }), {
      target: { value: "Already saved" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("This phrase already exists.");
    // 读取本机保存的常用语
    expect(readCommonPhrases()).toEqual(["Already saved"]);
  });

  it("preserves leading and trailing whitespace for insertion", async () => {
    const insert = vi.fn();
    render(<CommonPhrases onInsert={insert} />);
    fireEvent.click(screen.getByRole("button", { name: "Common phrases" }));
    fireEvent.click(screen.getByRole("button", { name: "Add phrase" }));
    fireEvent.change(await screen.findByRole("textbox", { name: "Phrase text" }), {
      target: { value: " carefully\n" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    // 读取本机保存的常用语
    expect(readCommonPhrases()).toEqual([" carefully\n"]);
    fireEvent.click(screen.getByRole("button", { name: "Common phrases" }));
    fireEvent.click(await screen.findByRole("button", { name: /^\s*carefully\s*$/ }));
    expect(insert).toHaveBeenCalledWith(" carefully\n");
  });

  it("reports storage failures and does not show an unsaved phrase", async () => {
    render(<CommonPhrases onInsert={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Common phrases" }));
    fireEvent.click(screen.getByRole("button", { name: "Add phrase" }));
    fireEvent.change(await screen.findByRole("textbox", { name: "Phrase text" }), { target: { value: "Not saved" } });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("unavailable");
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not save common phrases.");
    // 读取本机保存的常用语
    expect(readCommonPhrases()).toEqual([]);
  });
});
