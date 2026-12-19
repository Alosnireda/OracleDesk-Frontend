export type SkippableKind = "buy" | "sell" | "redeem";

const PREFIX = "oracledesk_review_pref:v2:";
const LEGACY_KEY = "oracledesk_skip_tx_review";

function scopeKey(wallet: string, passphrase: string): string {
  let tag = "";
  for (let i = 0; i < passphrase.length; i++) tag += passphrase.charCodeAt(i).toString(16);
  return `${PREFIX}${tag}:${wallet}`;
}

export function clearLegacySkip(): void {
  try {
    window.localStorage.removeItem(LEGACY_KEY);
  } catch {
    // Storage may be blocked; the legacy key is never consulted anyway.
  }
}

export function readSkippable(wallet: string, passphrase: string): Set<SkippableKind> {
  try {
    const raw = window.localStorage.getItem(scopeKey(wallet, passphrase));
    if (!raw) return new Set();
    const value = JSON.parse(raw);
    if (!Array.isArray(value)) return new Set();
    return new Set(value.filter((v): v is SkippableKind => v === "buy" || v === "sell" || v === "redeem"));
  } catch {
    return new Set();
  }
}

export function setSkippable(wallet: string, passphrase: string, kind: SkippableKind, skip: boolean): void {
  try {
    const value = readSkippable(wallet, passphrase);
    if (skip) value.add(kind);
    else value.delete(kind);
    window.localStorage.setItem(scopeKey(wallet, passphrase), JSON.stringify([...value].sort()));
  } catch {
    // Storage failures default to review.
  }
}
