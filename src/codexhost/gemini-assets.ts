import { readFileSync } from 'node:fs';

// Source/Vitest only. The Host build replaces this module with the two sources embedded as strings,
// so the package keeps its six files and the reader writes them out where Gemini and swiftc need them.
export function loadGeminiAssets(): { bridge: string; helper: string } {
  return {
    bridge: readFileSync(new URL('./gemini-bridge.mjs', import.meta.url), 'utf8'),
    helper: readFileSync(new URL('./gemini-ax.swift', import.meta.url), 'utf8'),
  };
}
