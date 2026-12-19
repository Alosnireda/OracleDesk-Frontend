import { TransactionBuilder, Transaction, FeeBumpTransaction, WebAuth } from "@stellar/stellar-sdk";
import type { AuthChallenge } from "@/lib/api/auth";
import { NETWORK_PASSPHRASE } from "./config";

/**
 * Validate SEP-10 challenge transaction structure before signing.
 * Ensures the challenge is well-formed and matches expected parameters.
 */

export interface SEP10ValidationError {
  kind: "invalid_xdr" | "invalid_structure" | "wrong_network" | "expired" | "invalid_signing_key" | "identity_mismatch";
  message: string;
}

export interface SEP10ExpectedParams {
  networkPassphrase?: string;
  serverKeys?: string[];
  homeDomains?: string[];
  webAuthDomain?: string;
  expectedAccount?: string;
}

/**
 * Parse transaction XDR safely.
 */
function parseTransactionXDR(xdr: string): { transaction: Transaction | FeeBumpTransaction; isFeeBump: boolean } | null {
  try {
    const tx = TransactionBuilder.fromXDR(xdr, NETWORK_PASSPHRASE);
    const isFeeBump = tx instanceof FeeBumpTransaction;
    return { transaction: tx, isFeeBump };
  } catch {
    return null;
  }
}

/**
 * Get the inner transaction from a fee-bump or regular transaction.
 */
function getInnerTransaction(tx: Transaction | FeeBumpTransaction): Transaction {
  return tx instanceof FeeBumpTransaction ? tx.innerTransaction : tx;
}

/**
 * Validate a SEP-10 challenge transaction.
 *
 * Checks:
 * 1. XDR is valid and parseable
 * 2. Transaction is signed by the backend (at least one signature)
 * 3. Network passphrase matches expected
 * 4. Expiry time is valid (not expired)
 * 5. Challenge transaction has the expected structure (single operation)
 */
export function validateSEP10Challenge(
  challenge: AuthChallenge,
  expected: string | SEP10ExpectedParams = NETWORK_PASSPHRASE,
): SEP10ValidationError | null {
  const opts: SEP10ExpectedParams =
    typeof expected === "string" ? { networkPassphrase: expected } : expected;
  const expectedNetworkPassphrase = opts.networkPassphrase ?? NETWORK_PASSPHRASE;

  // Validate XDR format
  const parsed = parseTransactionXDR(challenge.transaction);
  if (!parsed) {
    return {
      kind: "invalid_xdr",
      message: "Invalid SEP-10 challenge: transaction XDR is malformed",
    };
  }

  if (parsed.isFeeBump) {
    return {
      kind: "invalid_structure",
      message: "Invalid SEP-10 challenge: fee-bump envelopes are not allowed",
    };
  }

  const { transaction: tx } = parsed;
  const innerTx = getInnerTransaction(tx);

  // SEP-10 requires sequence number 0 so the challenge can never be submitted on-chain.
  if (innerTx.sequence !== "0") {
    return {
      kind: "invalid_structure",
      message: "Invalid SEP-10 challenge: sequence number must be 0",
    };
  }

  // Validate network passphrase
  if (innerTx.networkPassphrase !== expectedNetworkPassphrase) {
    return {
      kind: "wrong_network",
      message: `Invalid SEP-10 challenge: expected network ${expectedNetworkPassphrase}, got ${innerTx.networkPassphrase}`,
    };
  }

  // Validate expiry from timeBounds.maxTime (with 30s clock-skew grace) or expiresAt fallback.
  const maxTimeSec = innerTx.timeBounds ? Number(innerTx.timeBounds.maxTime) : 0;
  const nowSec = Math.floor(Date.now() / 1000);
  if (maxTimeSec > 0) {
    if (nowSec > maxTimeSec + 30) {
      return {
        kind: "expired",
        message: "Invalid SEP-10 challenge: challenge has expired",
      };
    }
  } else if (Date.now() > new Date(challenge.expiresAt).getTime()) {
    return {
      kind: "expired",
      message: "Invalid SEP-10 challenge: challenge has expired",
    };
  }

  // Validate transaction has at least one signature (from backend)
  const signatures = innerTx.signatures;
  if (!signatures || signatures.length === 0) {
    return {
      kind: "invalid_signing_key",
      message: "Invalid SEP-10 challenge: transaction is not signed by the backend",
    };
  }

  // Delegate to WebAuth.readChallengeTx when pinned server keys & home domain are provided.
  if (opts.serverKeys?.length && opts.homeDomains?.length) {
    let matchedKey = false;
    let clientAccountID: string | null = null;
    for (const serverKey of opts.serverKeys) {
      try {
        const res = WebAuth.readChallengeTx(
          challenge.transaction,
          serverKey,
          expectedNetworkPassphrase,
          opts.homeDomains,
          opts.webAuthDomain,
        );
        matchedKey = true;
        clientAccountID = res.clientAccountID;
        break;
      } catch {
        // Try next pinned server key
      }
    }
    if (!matchedKey) {
      return {
        kind: "invalid_signing_key",
        message: "Invalid SEP-10 challenge: signature does not match any pinned server key",
      };
    }
    if (opts.expectedAccount && clientAccountID !== opts.expectedAccount) {
      return {
        kind: "identity_mismatch",
        message: "Invalid SEP-10 challenge: challenge account does not match requested identity",
      };
    }
    return null;
  }

  // SEP-10 challenge has 1 ManageData op (or 2 when web_auth_domain is included).
  if (innerTx.operations.length < 1 || innerTx.operations.length > 2) {
    return {
      kind: "invalid_structure",
      message: `Invalid SEP-10 challenge: expected 1 or 2 operations, got ${innerTx.operations.length}`,
    };
  }

  const operation = innerTx.operations[0];
  if (operation.type !== "manageData") {
    return {
      kind: "invalid_structure",
      message: `Invalid SEP-10 challenge: expected ManageData operation, got ${operation.type}`,
    };
  }

  return null;
}

/**
 * Extract the challenge token from a ManageData operation.
 * The token is stored in the operation's value field.
 *
 * SEP-10 challenges may contain 1 or 2 ManageData operations (the second being
 * the web_auth_domain op added by buildChallengeTx when webAuthDomain is set).
 * The auth token is in the first op, identified by its key ending in " auth"
 * or simply by being the first ManageData op whose key does not equal
 * "web_auth_domain".
 */
export function extractChallengeToken(xdr: string): string | null {
  const parsed = parseTransactionXDR(xdr);
  if (!parsed) return null;

  const { transaction: tx } = parsed;
  const innerTx = getInnerTransaction(tx);

  // Find the home-domain auth op: the first manageData op that is not the
  // server-sourced web_auth_domain op.
  const authOp = innerTx.operations.find(
    (op) => op.type === "manageData" && op.name !== "web_auth_domain",
  );
  if (!authOp || authOp.type !== "manageData") return null;

  // ManageData value is stored as a Buffer, convert to base64
  if (authOp.value) {
    return Buffer.from(authOp.value).toString("base64");
  }

  return null;
}
