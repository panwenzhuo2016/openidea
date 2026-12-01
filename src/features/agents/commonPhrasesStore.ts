import { create } from "zustand";

export const PHRASES_KEY = "openidea.agents.commonPhrases.v1";

// 读取本机保存的常用语
export function readCommonPhrases(): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(PHRASES_KEY) ?? "[]");
    return Array.isArray(value)
      ? [...new Set(value.filter((item): item is string => typeof item === "string" && !!item.trim()))]
      : [];
  } catch (error) {
    console.warn("Could not read common phrases", error);
    return [];
  }
}

// 读取本机保存的常用语
export const useCommonPhrases = create<{ phrases: string[] }>(() => ({ phrases: readCommonPhrases() }));

// 保存常用语并反查结果
export function saveCommonPhrases(phrases: string[]): void {
  const value = JSON.stringify(phrases);
  localStorage.setItem(PHRASES_KEY, value);
  if (localStorage.getItem(PHRASES_KEY) !== value) throw new Error("Could not verify common phrases");
  useCommonPhrases.setState({ phrases });
}
