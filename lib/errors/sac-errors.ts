import type { DescribedErrorKind } from "./codes";

export interface SacErrorEntry {
  name: string;
  kind: DescribedErrorKind;
  action?: "enable-usdc";
}

/**
 * Error codes of the built-in Stellar Asset Contract (rs-soroban-env,
 * builtin_contracts/contract_error.rs). Code 1 is reserved there now; older
 * hosts emitted it as InternalError.
 */
export const SAC_ERRORS: Readonly<Record<number, SacErrorEntry>> = {
  1: { name: "InternalError", kind: "contract" },
  2: { name: "OperationNotSupportedError", kind: "contract" },
  3: { name: "AlreadyInitializedError", kind: "contract" },
  4: { name: "UnauthorizedError", kind: "contract" },
  5: { name: "AuthenticationError", kind: "bad-auth" },
  6: { name: "AccountMissingError", kind: "account-not-found" },
  7: { name: "AccountIsNotClassic", kind: "contract" },
  8: { name: "NegativeAmountError", kind: "contract" },
  9: { name: "AllowanceError", kind: "contract" },
  10: { name: "BalanceError", kind: "insufficient-balance" },
  11: { name: "BalanceDeauthorizedError", kind: "contract" },
  12: { name: "OverflowError", kind: "contract" },
  13: { name: "TrustlineMissingError", kind: "no-trustline", action: "enable-usdc" },
};
