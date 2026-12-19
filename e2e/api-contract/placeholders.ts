/**
 * Valid stand-ins for the placeholders in the backend's documented examples.
 * Only these exact strings are replaced, so values that are already real stay
 * under test.
 */
import { Account, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { CONTRACTS } from "@/lib/stellar/config";

const ACCOUNT = "GD7NVPBGUFYAMGPS4VNIYMFKEU43P4TN3RZXYFO56NF5DI2IM4K5OBAG";
const ENVELOPE = new TransactionBuilder(new Account(ACCOUNT, "0"), { fee: "100", networkPassphrase: Networks.TESTNET })
  .addOperation(Operation.manageData({ name: "contract", value: "fixture" }))
  .setTimeout(0)
  .build()
  .toXDR();

const PLACEHOLDERS = new Map<string, string>([
  ["uuid", "00000000-0000-4000-8000-000000000000"],
  ["G…", ACCOUNT],
  ["C… (market-core)", CONTRACTS.marketCore],
  ["bafy…", "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi"],
  ["<base64 TransactionEnvelope XDR>", ENVELOPE],
  ["AAAA…", ENVELOPE],
  ["…", "fixture"],
]);

/** A trailing ellipsis (optionally annotated) or <angle brackets> marks a placeholder. */
const LOOKS_LIKE_PLACEHOLDER = /…( \([^)]*\))?$|^<.*>$/;

export function normalizeExample(value: unknown, path = "$"): unknown {
  if (typeof value === "string") {
    const fixture = PLACEHOLDERS.get(value);
    if (fixture !== undefined) return fixture;
    if (LOOKS_LIKE_PLACEHOLDER.test(value)) throw new Error(`unknown placeholder "${value}" at ${path}`);
    return value;
  }
  if (Array.isArray(value)) return value.map((item, i) => normalizeExample(item, `${path}[${i}]`));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normalizeExample(v, `${path}.${k}`)]));
  }
  return value;
}
