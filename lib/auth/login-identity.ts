import { Account, MuxedAccount, StrKey } from "@stellar/stellar-sdk";

export type SubIdKind = "MEMO" | "MUXED";

export interface LoginIdentity {
  account: string;
  subId: string | null;
  subIdKind: SubIdKind | null;
  challengeAccount: string;
  display: string;
}

export type ParseResult =
  | { ok: true; id: LoginIdentity }
  | { ok: false; error: string };

export function parseLoginIdentity(input: string, memo?: string | null): ParseResult {
  const address = input.trim();

  if (StrKey.isValidMed25519PublicKey(address)) {
    if (memo) return { ok: false, error: "A muxed account cannot be combined with a memo." };
    try {
      const muxed = MuxedAccount.fromAddress(address, "0");
      const account = muxed.baseAccount().accountId();
      const subId = muxed.id();
      return {
        ok: true,
        id: {
          account,
          subId,
          subIdKind: "MUXED",
          challengeAccount: address,
          display: address,
        },
      };
    } catch {
      return { ok: false, error: "That Stellar account address is invalid." };
    }
  }

  if (!StrKey.isValidEd25519PublicKey(address)) {
    return { ok: false, error: "That Stellar account address is invalid." };
  }

  if (memo === undefined || memo === null || memo === "") {
    return {
      ok: true,
      id: { account: address, subId: null, subIdKind: null, challengeAccount: address, display: address },
    };
  }

  if (!/^(0|[1-9]\d{0,19})$/.test(memo)) {
    return { ok: false, error: "The memo must be an unsigned integer." };
  }
  try {
    if (BigInt(memo) > 18446744073709551615n) {
      return { ok: false, error: "The memo is larger than the supported uint64 range." };
    }
    const muxed = new MuxedAccount(new Account(address, "0"), memo);
    return {
      ok: true,
      id: {
        account: address,
        subId: memo,
        subIdKind: "MEMO",
        challengeAccount: muxed.accountId(),
        display: `${address}:${memo}`,
      },
    };
  } catch {
    return { ok: false, error: "That memo cannot be used with this Stellar account." };
  }
}
