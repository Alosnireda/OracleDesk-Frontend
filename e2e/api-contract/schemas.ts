import { z } from "zod";
import { AuthChallengeSchema, CopyTradeInitSchema, DisputeReviewSchema, GuardianTxSchema } from "@/lib/api/schemas";

export interface Contract {
  schema: z.ZodType;
  status?: number;
  /** Tracked drift: the example must still fail, so fixing either side forces this to be removed. */
  known?: string;
}

/** Documented routes, keyed as `canonicalRouteKey` writes them. */
export const CONTRACT_SCHEMAS: Record<string, Contract> = {
  "POST /auth/challenge": { schema: AuthChallengeSchema },
  "POST /trade/copy": { schema: CopyTradeInitSchema },
  "GET /admin/disputes": {
    schema: z.array(DisputeReviewSchema),
    known: "#476 drift 1: the backend documents one dispute row, the frontend reads an array",
  },
  "POST /admin/disputes/:param/cancel-tx": { schema: GuardianTxSchema },
  "POST /admin/disputes/:param/void-tx": { schema: GuardianTxSchema },
};

/**
 * Schema-validated routes the backend documents no response example for
 * (tracked by #476). Documenting one fails the suite until it moves above.
 */
export const UNDOCUMENTED: readonly string[] = [
  "GET /admin/admins",
  "GET /admin/chain/transactions",
  "GET /admin/chain/transactions/:param",
  "GET /admin/reconciliation/runs",
  "GET /admin/reconciliation/runs/:param",
  "GET /admin/trace-audit",
  "GET /leaderboard",
  "GET /markets/on-chain/:param/provenance",
  "GET /trade/copy/quote",
  "GET /wallets/:param/stats",
  "POST /admin/chain/transactions/:param/abandon",
  "POST /admin/chain/transactions/:param/recover",
  "POST /admin/chain/transactions/:param/rerun-handler",
  "POST /admin/disputes/:param/ack",
  "POST /admin/reconciliation/run",
  "POST /admin/trace-audit/run",
];
