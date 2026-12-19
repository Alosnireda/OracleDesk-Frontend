"use client";

import { useIntegrityMonitor } from "@/lib/stellar/integrity-monitor";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNetworkMutation as useMutation } from "@/lib/query/useNetworkMutation";
import { knownAddresses } from "@/lib/stellar/address-book";
import { classify, type Finding } from "@/lib/stellar/address-policy";
import { isWalletCreator, settlementOf, validateLpRecipient } from "@/lib/stellar/lp";
import type { Capability } from "@/lib/stellar/capability-registry";
import { integrityMonitor, INTEGRITY_MAX_AGE_LEDGERS, onMarketCoreUpgrade } from "@/lib/stellar/integrity-monitor";
import type { ViewedAddress } from "@/lib/stellar/identity";
import { useContractCapabilities, type ContractKey } from "@/lib/stellar/contract-check";
import { useViewedAddress } from "@/lib/hooks/useViewedAddress";
import { assertCanWrite } from "@/lib/stellar/write-guard";
import { CollateralMismatchError, loadCollateralUnit, type CollateralUnit } from "@/lib/stellar/collateral";
import { Keypair, scValToNative, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import type { AssembledTransaction } from "@stellar/stellar-sdk/contract";
import { useWallet } from "@/lib/contexts/WalletContext";
import { marketCore, reasoningRegistry, resolver, token, Outcomes, type OutcomeTag, type Signer } from "@/lib/stellar/clients";
import {
  previewExpire,
  previewOpenFallback,
  readDeadline,
  type ExpiryEffect,
} from "@/lib/stellar/resolution-deadline";
import { describeError, UserFacingError, type ContractName, type ErrorContract } from "@/lib/stellar/errors";
import { priceYesBps, settleValue } from "@/lib/stellar/generated/fpmm";
import type { Config, Market as OnChainMarket, Position } from "@/lib/stellar/generated/market-core";
import { readTradeSnapshot, type TradeSnapshot } from "@/lib/stellar/ledger-entries";
import {
  preflightBuy,
  preflightClosingWindow,
  preflightRedeem,
  preflightSell,
  type Preflight,
  type PreflightInput,
} from "@/lib/stellar/preflight";
import { fetchAndVerifyTrace, type TraceCheck } from "@/lib/stellar/trace";
import { feeBreakdown, fetchBaseReserve, spendableXlm, type AccountReserve, type FeeBreakdown } from "@/lib/stellar/fees";
import { accountReserve, decodeAccountEntry, readBaseReserve, type BaseReserveSource } from "@/lib/stellar/reserve";
import { planSell } from "@/lib/stellar/trade-plan";
import { assertRpcNetwork, rpcNetworkEpoch } from "@/lib/stellar/rpc-network-guard";
import { maxIn, minOut, setActiveCollateralUnit } from "@/lib/stellar/units";
import { CONTRACTS, NETWORK_LABEL, NETWORK_PASSPHRASE } from "@/lib/stellar/config";
import { DEBUG_ENABLED } from "@/lib/diagnostics/flags";
import { recordSimulation } from "@/lib/diagnostics/events";
import { rpcServer, withPinnedRpc } from "@/lib/stellar/clients";
import { getTrustlineState, enableUsdcTrustline, usdcClassicAsset, type TrustlineState } from "@/lib/stellar/trustline";
import {
  isMainnetPassphrase,
  verifyAssetIssuer,
  type IssuerVerificationResult,
} from "@/lib/stellar/issuer-verification";
import { read, simulated } from "@/lib/stellar/tx";
import { simulatedWithLedger, submit } from "@/lib/stellar/typed-call";
import { createMarketBatcher } from "@/lib/stellar/market-batch";
import { Stamped, reconcileRead } from "@/lib/stellar/optimistic";
import { assertIntentMatches, describeAssembled, type ReviewModel } from "@/lib/stellar/tx-decode";
import { decodeStateChanges, assertEffectsMatchIntent, effectsMismatch, resolveSimulatedEffect, type Effect } from "@/lib/stellar/state-changes";
import { assertSigningDeadline, deadlineFor, timeoutForTiming, type TransactionDeadline } from "@/lib/stellar/deadline";
import { loadSettings, type TimingMode } from "@/lib/settings/settings";
import { fetchLatestLedger, ledgerClock } from "@/lib/stellar/ledger-clock";
import {
  clampOnChainDeadline,
  deriveBuyLimitPriceBps,
  deriveSellLimitPriceBps,
  detectMarketCoreTradeV2,
  assertTradeWasm,
} from "@/lib/stellar/trade-v2";
import { describeSubmission } from "@/lib/stellar/errors";
import { cancelTradeReads, confirmTrade } from "@/lib/stellar/optimistic-cache";
import { getSubmitQueue, type QueueRunContext } from "@/lib/stellar/submit-queue";
import { discoverRedeemable, loadRedeemAllResume, saveRedeemAllResume, redeemAllKey, type ItemState, type RedeemAllResume, type RedeemDiscovery, type RedeemScope, type ResumeLoad } from "@/lib/stellar/redeem-all";
import type { SignedBuySummary } from "@/lib/copy-trade/outbox";
import { marketLedgerKey, positionLedgerKey } from "@/lib/stellar/ledger-entries";
import { prepareRestore } from "@/lib/stellar/ttl";
import { fetchVerifiedTrace, type VerifiedTrace } from "@/lib/stellar/verified-trace";
import { solveSellForShares, reconcileWithQuote } from "@/lib/stellar/sell-solver";
import { minCollateralForShares } from "@/lib/stellar/quote";
import {
  MULTISIG_DEFAULT_SLIPPAGE_BPS,
  MULTISIG_DEFAULT_TIMEOUT_S,
  MULTISIG_SESSIONS_KEY,
  isExpiredByLedger,
  isExpiredByWallClock,
  isMultisigAccount,
  loadMultisigSessions,
  mergeSigned,
  nonInvokerAddresses,
  readAccountAuth,
  removeMultisigSession,
  requiredThreshold,
  signatureWeight,
  upsertMultisigSession,
  type AccountAuth,
  type MultisigSession,
} from "@/lib/stellar/multisig";
import { toRecord, tradeInvalidationKeys, type TrackedKind } from "@/lib/stellar/tx-tracker-core";
import { useTxTracker } from "@/lib/stellar/tx-tracker";
import { useUpdatePending } from "@/lib/pwa/update-context";
import { useWalletAddress, useWalletNetwork, useWalletSigner } from "@/lib/stellar/WalletProvider";
import { TxLifecycle, type AwaitTracked } from "@/lib/stellar/tx-lifecycle";
import type { FootprintTransaction } from "@/lib/stellar/footprint-tx";

export { stellarKeys } from "@/lib/stellar/hooks/keys";
import { stellarKeys } from "@/lib/stellar/hooks/keys";
import { measured, simRecord } from "@/lib/stellar/hooks/telemetry";
import { addBreadcrumb, reportError } from "@/lib/observability/report";
import { bucketDuration, bucketUsdc, coerceSlippage, track } from "@/lib/observability/analytics";

import type { AnalyticsEvents, Outcome } from "@/lib/observability/analytics-events";

const toId = (id: bigint | string | number) => BigInt(id);

async function trustlineFor(address: string): Promise<TrustlineState> {
  return getTrustlineState(address, await usdcClassicAsset());
}

async function requireUsdcTrustline(address: string): Promise<TrustlineState> {
  const state = await trustlineFor(address);
  if (state.kind === "missing") {
    throw new UserFacingError({
      kind: "no-trustline",
      message: "Enable your USDC trustline before using USDC.",
      action: "enable-usdc",
    });
  }
  if (state.kind === "account-missing") {
    throw new UserFacingError({ kind: "unknown", message: "Your Stellar account is not funded yet. Fund it before continuing." });
  }
  if (state.kind === "present" && !state.authorized) {
    throw new UserFacingError({ kind: "no-trustline", message: "The issuer hasn't authorized your USDC trustline." });
  }
  return state;
}

/** Close time of the latest ledger, in seconds: the clock the contracts use for time-based rules. */
export async function fetchLedgerNow(): Promise<bigint> {
  const latest = await rpcServer().getLatestLedger();
  const response = await rpcServer().getTransactions({
    startLedger: latest.sequence,
    pagination: { limit: 1 },
  });
  return BigInt(response.latestLedgerCloseTimestamp);
}

function queueId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function assertSignerCurrent(guard: () => Signer, expectedAddress: string): Signer {
  const current = guard();
  if (current.publicKey !== expectedAddress) {
    throw new UserFacingError({ kind: "disconnected", message: "Your wallet changed before this transaction could be signed." });
  }
  return current;
}

// ─── Reads ──────────────────────────────────────────────────────────────────

export function useMarketCount() {
  return useQuery({
    queryKey: stellarKeys.marketCount,
    queryFn: async () => read(await marketCore().market_count()),
    staleTime: 30_000,
  });
}

/** Number of traces the reasoning registry has accepted. */
export function useTraceCount() {
  return useQuery({
    queryKey: stellarKeys.traceCount,
    queryFn: async () => read(await measured("trace_count", () => reasoningRegistry().trace_count(), "reasoningRegistry")),
    staleTime: 30_000,
  });
}

export function useMarketConfig() {
  return useQuery({
    queryKey: stellarKeys.config,
    queryFn: fetchMarketConfig,
    staleTime: 60_000,
  });
}

export function useLedgerNow() {
  return useQuery({
    queryKey: stellarKeys.ledgerNow,
    queryFn: fetchLedgerNow,
    staleTime: 5_000,
  });
}

export interface OnChainMarketView {
  id: string;
  market: OnChainMarket;
  /** YES price in bps, from the contract's own FPMM math. */
  yesBps: number;
  /** Ledger the read was simulated at, or null if the RPC didn't say. */
  ledger: number | null;
}

/** The simulation read. Write flows use this directly so the read is at least
 * as fresh as the transaction they are about to build. */
export async function fetchOnChainMarketBySimulation(id: bigint | string): Promise<OnChainMarketView> {
  const tx = await measured("get_market", () => marketCore().get_market({ market_id: toId(id) }));
  const market = read(tx);
  const ledger = tx.simulation?.latestLedger;
  return { id: String(id), market, yesBps: market.reserve_yes + market.reserve_no > 0n ? Number(priceYesBps(market.reserve_yes, market.reserve_no)) : 0, ledger: typeof ledger === "number" ? ledger : null };
}

export const marketBatcher = createMarketBatcher({
  server: rpcServer(),
  spec: marketCore().spec,
  fallback: fetchOnChainMarketBySimulation,
});

/** Reads one market through the shared ledger-entry batcher, falling back to
 * the binding's simulation for missing or archived entries. */
export async function fetchOnChainMarket(id: bigint | string): Promise<OnChainMarketView> {
  return (await marketBatcher.load(toId(id))).view;
}

/** Keeps the cached view when a refetch came from an endpoint on an older ledger. */
export function newerMarketView(cached: OnChainMarketView | undefined, fresh: OnChainMarketView): OnChainMarketView {
  if (cached?.ledger != null && fresh.ledger != null && fresh.ledger < cached.ledger) return cached;
  return fresh;
}

export function useOnChainMarket(id: bigint | string | null | undefined) {
  const client = useQueryClient();
  return useQuery({
    queryKey: stellarKeys.market(String(id)),
    queryFn: async () =>
      newerMarketView(client.getQueryData<OnChainMarketView>(stellarKeys.market(String(id))), await fetchOnChainMarket(id as string)),
    enabled: id !== null && id !== undefined && id !== "",
    staleTime: Infinity,
    refetchInterval: 300_000,
    refetchIntervalInBackground: false,
    // One page-level heartbeat refetches every visible market together, so
    // the batcher gets one request per refresh cycle instead of one per card.
  });
}

/**
 * Refreshes every active market read (cards and the newest-on-chain section)
 * together. All query functions run in the same tick, so market-batch coalesces
 * them into one getLedgerEntries request per 200 markets.
 */
export function useMarketsHeartbeat() {
  const client = useQueryClient();
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      void client.refetchQueries({ queryKey: ["stellar", "market"], type: "active" });
      void client.refetchQueries({ queryKey: ["stellar", "markets"], type: "active" });
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [client]);
}

/**
 * Newest first: ids count-1 … count-limit, read in batches.
 */
export function useOnChainMarkets(limit = 20) {
  const count = useMarketCount();
  const total = count.data;
  return useQuery({
    queryKey: [...stellarKeys.markets(limit), total?.toString() ?? "?"],
    enabled: total !== undefined,
    queryFn: async () => {
      const ids: bigint[] = [];
      for (let i = (total as bigint) - 1n; i >= 0n && ids.length < limit; i--) ids.push(i);
      const results = await marketBatcher.loadMany(ids);
      return ids.flatMap((id) => {
        const result = results.get(id.toString());
        return result && !(result instanceof Error) ? [result.view] : [];
      });
    },
    staleTime: 30_000,
  });
}

function positionOptions(client: ReturnType<typeof useQueryClient>, id: bigint | string | null | undefined, holder: string | null | undefined) {
  const queryKey = stellarKeys.position(String(id), holder ?? "");
  return {
    queryKey,
    enabled: id !== null && id !== undefined && id !== "" && Boolean(holder),
    queryFn: async ({ signal }: { signal: AbortSignal }): Promise<Stamped<Position>> => {
      const fresh = simulatedWithLedger(await measured("get_position", () => marketCore().get_position({ market_id: toId(id as string), holder: holder as string })));
      signal.throwIfAborted();
      return reconcileRead(client.getQueryData(queryKey), fresh, (a, b) => a.yes === b.yes && a.no === b.no, queryKey);
    },
    staleTime: Infinity,
    refetchInterval: 300_000,
    refetchIntervalInBackground: false,
  };
}
export function usePosition(id: bigint | string | null | undefined, holder: ViewedAddress | string | null | undefined) {
  const client = useQueryClient();
  return useQuery({ ...positionOptions(client, id, holder), select: (data: Stamped<Position>) => data.value });
}
export function usePositionState(id: bigint | string | null | undefined, holder: ViewedAddress | string | null | undefined) {
  return useQuery(positionOptions(useQueryClient(), id, holder));
}
function balanceOptions(client: ReturnType<typeof useQueryClient>, owner: ViewedAddress | string | null | undefined) {
  const queryKey = stellarKeys.balance(owner ?? "");
  return {
    queryKey,
    enabled: Boolean(owner),
    queryFn: async ({ signal }: { signal: AbortSignal }): Promise<Stamped<bigint>> => {
      const fresh = simulatedWithLedger(await measured("balance", () => token.balance(owner as string), "usdc"));
      signal.throwIfAborted();
      return reconcileRead(client.getQueryData(queryKey), fresh, (a, b) => a === b, queryKey);
    },
    staleTime: Infinity,
    refetchInterval: 300_000,
    refetchIntervalInBackground: false,
  };
}
export function useUsdcBalance(owner: ViewedAddress | string | null | undefined) {
  return useQuery({ ...balanceOptions(useQueryClient(), owner), select: (data: Stamped<bigint>) => data.value });
}
export function useUsdcBalanceState(owner: ViewedAddress | string | null | undefined) {
  return useQuery(balanceOptions(useQueryClient(), owner));
}

export interface AccountReserveState extends AccountReserve {
  funded: boolean;
  baseReserveSource: BaseReserveSource;
}

/**
 * Reads account entry via getLedgerEntries on the account key. Polls faster
 * while the account is unfunded, so the UI flips soon after a Friendbot top-up.
 */
export function useAccountReserve(address: string | null | undefined) {
  return useQuery({
    queryKey: stellarKeys.account(address ?? ""),
    enabled: Boolean(address),
    queryFn: async (): Promise<AccountReserveState> => {
      if (!address) {
        return {
          funded: false,
          balance: 0n,
          minBalance: 0n,
          sellingLiabilities: 0n,
          spendable: 0n,
          deficit: 0n,
          subentries: 0,
          sponsoring: 0,
          sponsored: 0,
          baseReserveSource: "default",
        };
      }
      try {
        const kp = Keypair.fromPublicKey(address);
        const key = xdr.LedgerKey.account(
          new xdr.LedgerKeyAccount({
            accountId: kp.xdrPublicKey(),
          }),
        );
        const res = await rpcServer().getLedgerEntries(key);
        if (!res.entries || res.entries.length === 0) {
          return {
            funded: false,
            balance: 0n,
            minBalance: 0n,
            sellingLiabilities: 0n,
            spendable: 0n,
            deficit: 0n,
            subentries: 0,
            sponsoring: 0,
            sponsored: 0,
            baseReserveSource: "default",
          };
        }

        const accountEntry = decodeAccountEntry(res.entries[0]);

        if (!accountEntry) {
          return {
            funded: false,
            balance: 0n,
            minBalance: 0n,
            sellingLiabilities: 0n,
            spendable: 0n,
            deficit: 0n,
            subentries: 0,
            sponsoring: 0,
            sponsored: 0,
            baseReserveSource: "default",
          };
        }

        const baseReserve = await readBaseReserve(rpcServer());
        const reserve = accountReserve(accountEntry, baseReserve.baseReserve);
        return {
          funded: true,
          ...reserve,
          baseReserveSource: baseReserve.source,
        };
      } catch (err) {
        // Fall back gracefully if account fetch fails
        throw err;
      }
    },
    staleTime: 15_000,
    refetchInterval: 30_000,
  });
}

export function useUsdcTrustline(owner: string | null | undefined) {
  const { isWrongNetwork, rpcNetwork } = useWalletNetwork();
  return useQuery({
    queryKey: stellarKeys.trustline(owner ?? ""),
    enabled: Boolean(owner) && !isWrongNetwork && rpcNetwork?.status !== "mismatch",
    queryFn: () => trustlineFor(owner as string),
    staleTime: 10_000,
    refetchInterval: 10_000,
  });
}

export function useUsdcIssuerVerification() {
  return useQuery<IssuerVerificationResult | null>({
    queryKey: ["stellar", "usdc-issuer-verification", CONTRACTS.usdc, NETWORK_PASSPHRASE],
    queryFn: async () => {
      const asset = await usdcClassicAsset();
      if (asset.isNative()) return null;
      return verifyAssetIssuer(asset.getCode(), asset.getIssuer()!);
    },
    staleTime: 60 * 60 * 1000,
  });
}

export function useCollateralUnit() {
  return useQuery<CollateralUnit>({
    queryKey: ["stellar", "collateral", NETWORK_PASSPHRASE, CONTRACTS.marketCore],
    queryFn: async () => {
      const unit = await loadCollateralUnit();
      setActiveCollateralUnit({ decimals: unit.decimals, symbol: unit.symbol });
      return unit;
    },
    staleTime: Infinity,
  });
}

export function useEnableUsdc() {
  const signer = useWriteGuard("usdc");
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async () => {
      const wallet = signer("usdc");
      const asset = await usdcClassicAsset();
      if (!asset.isNative() && isMainnetPassphrase()) {
        const verification = await verifyAssetIssuer(asset.getCode(), asset.getIssuer()!);
        if (verification.status !== "verified") {
          throw new UserFacingError({
            kind: "unknown",
            message: `Cannot enable ${asset.getCode()} on mainnet: ${verification.detail}`,
          });
        }
      }
      const current = await getTrustlineState(wallet.publicKey, asset);
      if (current.kind === "native" || (current.kind === "present" && current.authorized)) {
        return { hash: null, holder: wallet.publicKey };
      }
      if (current.kind === "present" && !current.authorized) {
        throw new UserFacingError({
          kind: "no-trustline",
          message: "The issuer hasn't authorized your USDC trustline.",
        });
      }
      const { hash } = await enableUsdcTrustline(wallet.publicKey, asset, wallet);
      const deadline = Date.now() + 60_000;
      let delay = 1_000;
      while (Date.now() < deadline) {
        const state = await getTrustlineState(wallet.publicKey, asset);
        if (state.kind === "present" && state.authorized) return { hash, holder: wallet.publicKey };
        if (state.kind === "present") {
          throw new UserFacingError({
            kind: "no-trustline",
            message: "The issuer hasn't authorized your USDC trustline.",
          });
        }
        await new Promise((resolve) => setTimeout(resolve, delay));
        delay = Math.min(delay * 2, 5_000);
      }
      throw new UserFacingError({
        kind: "network",
        message: "The trustline transaction confirmed, but the new trustline is not visible yet. Refresh and check again.",
      });
    },
    onSuccess: ({ holder }) => {
      void queryClient.invalidateQueries({ queryKey: stellarKeys.trustline(holder) });
      void queryClient.invalidateQueries({ queryKey: stellarKeys.balance(holder) });
    },
  });
}

/** Shares a buy would return right now. Debounce `collateralIn` at the call site. */
export function useQuoteBuy(id: bigint | string | null | undefined, outcome: OutcomeTag, collateralIn: bigint | null) {
  return useQuery({
    queryKey: stellarKeys.quoteBuy(String(id), outcome, collateralIn?.toString() ?? ""),
    enabled: id !== null && id !== undefined && collateralIn !== null && collateralIn > 0n,
    queryFn: async ({ queryKey }) => {
      // Issue #125: report the funnel on query-key changes only, never on
      // background refetches of the same key, or the funnel inflates.
      const key = JSON.stringify(queryKey);
      const fresh = key !== lastQuoteKey;
      if (fresh) {
        lastQuoteKey = key;
        track("quote_requested", { side: outcome, amount: bucketUsdc(collateralIn as bigint) });
      }
      try {
        return read(
          await measured("quote_buy", () =>
            marketCore().quote_buy({ market_id: toId(id as string), outcome: Outcomes[outcome], collateral_in: collateralIn as bigint }),
          ),
        );
      } catch (error) {
        if (fresh) {
          const described = describeError(error);
          track("quote_failed", { kind: described.kind, code: described.code });
        }
        throw error;
      }
    },
    staleTime: 5_000,
  });
}

/** Last quote query key reported, so refetches of the same key stay silent. */
let lastQuoteKey: string | null = null;

/**
 * Common `trade_completed` payload (issue #125): the outcome is the
 * classified error kind (or "success"), the code is a public contract error
 * name, and the duration is bucketed — never an exact timing or amount.
 */
function tradeResult(
  action: AnalyticsEvents["trade_completed"]["action"],
  error: unknown,
  startedAt: number,
): AnalyticsEvents["trade_completed"] {
  const described = error ? describeError(error) : null;
  return {
    action,
    outcome: (described ? described.kind : "success") as Outcome,
    code: described?.code,
    durationBucket: bucketDuration(startedAt ? Date.now() - startedAt : 0),
  };
}

export function useExactBuyQuote(
  id: bigint | string | null | undefined,
  outcome: OutcomeTag,
  targetShares: bigint | null,
) {
  return useQuery({
    queryKey: stellarKeys.exactBuy(String(id), outcome, targetShares?.toString() ?? ""),
    enabled: id !== null && id !== undefined && targetShares !== null && targetShares > 0n,
    queryFn: async () => {
      const view = await fetchOnChainMarket(id as string);
      const local = minCollateralForShares(view.market, outcome, targetShares as bigint);
      if (!local.ok) {
        const message =
          local.reason === "market-too-large"
            ? "This target exceeds the market's remaining size limit."
            : local.reason === "invalid-target"
              ? "Enter a share amount greater than zero."
              : "The requested share amount is too large.";
        throw new UserFacingError({ kind: "contract", message });
      }
      const quotedShares = simulated(
        await marketCore().quote_buy({
          market_id: toId(id as string),
          outcome: Outcomes[outcome],
          collateral_in: local.collateralIn,
        }),
      );
      if (quotedShares < (targetShares as bigint)) {
        throw new UserFacingError({ kind: "contract", message: "The price moved; refresh the quote and try again." });
      }
      return { ...local, quotedShares, market: view.market };
    },
    staleTime: 5_000,
  });
}

export interface PreparedBuy {
  tx: AssembledTransaction<unknown>;
  fees: FeeBreakdown;
  quote: bigint;
  minSharesOut: bigint;
  preparedAt: number;
}

/** Pre-builds and simulates a buy transaction to preview fees and min shares. */
export function usePrepareBuy(params: {
  marketId: bigint | string | null | undefined;
  outcome: OutcomeTag;
  collateralIn: bigint | null;
  slippageBps: number;
  holder: string | null | undefined;
}) {
  const { marketId, outcome, collateralIn, slippageBps, holder } = params;
  const queryClient = useQueryClient();
  useEffect(() => onMarketCoreUpgrade(() => {
    void queryClient.invalidateQueries({ queryKey: ["stellar", "prepareBuy"] });
  }), [queryClient]);
  return useQuery({
    queryKey: [
      "stellar",
      "prepareBuy",
      marketId?.toString() ?? "",
      outcome,
      collateralIn?.toString() ?? "",
      slippageBps,
      holder ?? "",
    ] as const,
    enabled: Boolean(marketId) && Boolean(holder) && collateralIn !== null && collateralIn > 0n,
    queryFn: async (): Promise<PreparedBuy> => {
      const id = toId(marketId!);
      const quote = simulated(
        await marketCore().quote_buy({
          market_id: id,
          outcome: Outcomes[outcome],
          collateral_in: collateralIn!,
        }),
      );
      const minSharesOut = minOut(quote, slippageBps);
      const dummySigner: Signer = {
        publicKey: holder!,
        signTransaction: async (xdr) => ({ signedTxXdr: xdr }),
      };
      const tx = await marketCore(dummySigner).buy({
        trader: holder!,
        market_id: id,
        outcome: Outcomes[outcome],
        collateral_in: collateralIn!,
        min_shares_out: minSharesOut,
      });
      const fees = feeBreakdown(tx);
      return {
        tx,
        fees,
        quote,
        minSharesOut,
        preparedAt: Date.now(),
      };
    },
    staleTime: 5_000,
  });
}

export interface PreparedUsdcTransfer {
  tx: AssembledTransaction<null>;
  fees: FeeBreakdown;
  amount: bigint;
  preparedAt: number;
}

/** Pre-builds and simulates a SAC transfer to preview network fees. */
export function usePrepareUsdcTransfer(params: {
  to: string | null | undefined;
  amount: bigint | null;
  holder: string | null | undefined;
}) {
  const { to, amount, holder } = params;
  return useQuery({
    queryKey: [
      "stellar",
      "prepareUsdcTransfer",
      to ?? "",
      amount?.toString() ?? "",
      holder ?? "",
    ] as const,
    enabled: Boolean(to) && Boolean(holder) && amount !== null && amount > 0n,
    queryFn: async (): Promise<PreparedUsdcTransfer> => {
      const dummySigner: Signer = {
        publicKey: holder!,
        signTransaction: async (xdr) => ({ signedTxXdr: xdr }),
      };
      const tx = await token.transfer({ from: holder!, to: to!, amount: amount! }, dummySigner);
      const fees = feeBreakdown(tx);
      return {
        tx,
        fees,
        amount: amount!,
        preparedAt: Date.now(),
      };
    },
    staleTime: 5_000,
  });
}

export type { VerifiedTrace };

/** Reads the trace from reasoning-registry, then fetches and hash-checks its content. */
export function useVerifiedTrace(onChainTraceId: bigint | string | null | undefined) {
  return useQuery({
    queryKey: stellarKeys.trace(String(onChainTraceId)),
    enabled: onChainTraceId !== null && onChainTraceId !== undefined && onChainTraceId !== "",
    queryFn: ({ signal }) => fetchVerifiedTrace(onChainTraceId as string, signal),
    staleTime: 5 * 60_000,
  });
}

// ─── Writes ─────────────────────────────────────────────────────────────────

export function useWriteGuard(target?: ContractKey | "usdc", requires?: readonly Capability[]): (explicitTarget?: ContractKey | "usdc") => Signer {
  const signer = useWalletSigner();
  const { isWrongNetwork, rpcNetwork, walletNetwork } = useWalletNetwork();
  const { viewed, isWatching } = useViewedAddress();
  const queryClient = useQueryClient();
  const updatePending = useUpdatePending();
  const collateralQuery = useCollateralUnit();
  const collateralStatus = collateralQuery.isPending
    ? "loading"
    : collateralQuery.isSuccess
      ? "ok"
      : collateralQuery.error instanceof CollateralMismatchError
        ? "mismatch"
        : "error";

  // The guard's identity is stable, so the write hooks don't get a new
  // mutation function on every wallet change.
  return useCallback((explicitTarget?: ContractKey | "usdc") => {
    const monitor = integrityMonitor.snapshot();
    const account = signer
      ? queryClient.getQueryData<AccountReserveState>(stellarKeys.account(signer.publicKey))
      : undefined;
    assertCanWrite({
      signer,
      isWrongNetwork,
      rpcNetworkStatus: rpcNetwork?.status,
      walletNetworkState: walletNetwork?.state,
      walletNetworkConfirmed: walletNetwork?.state === "unknown" && walletNetwork.confirmedByUser,
      isWatching,
      watchedAddress: viewed,
      accountFunded: account ? account.funded : undefined,
      updatePending,
      integrity: monitor.results,
      monitorStatus: monitor.status,
      requires,
      collateral: { status: collateralStatus },
      target: explicitTarget ?? target,
    });
    return signer!;
  }, [signer, isWrongNetwork, rpcNetwork, walletNetwork, isWatching, viewed, queryClient, updatePending, collateralStatus, target, requires]);
}

export function useInvalidateAfterTrade() {
  const queryClient = useQueryClient();
  return (marketId: string, holder: string) => {
    for (const key of tradeInvalidationKeys(marketId, holder)) {
      queryClient.invalidateQueries({ queryKey: key });
    }
    // Fees change the XLM balance, so the account entry is stale after a trade.
    queryClient.invalidateQueries({ queryKey: stellarKeys.account(holder) });
  };
}

export async function fetchTradePreflightInput(
  marketId: bigint,
  holder: string,
): Promise<PreflightInput & { snapshot: TradeSnapshot }> {
  const server = rpcServer();
  const [snapshot, config, latest] = await Promise.all([
    readTradeSnapshot(marketId, holder, server),
    fetchMarketConfig(),
    server.getLatestLedger(),
  ]);
  const archived = (liveUntil: number | null) => liveUntil !== null && liveUntil < snapshot.ledger;
  const base = {
    config,
    ledgerNow: Number(latest.closeTime),
    snapshot,
    position: snapshot.position,
  };
  if (snapshot.market === null) {
    try {
      await fetchOnChainMarket(marketId);
    } catch (err) {
      if (err instanceof UserFacingError && err.described.code === "MarketNotFound") {
        return { ...base, market: null, marketNotFound: true };
      }
      throw err;
    }
    return { ...base, market: null, marketIsStale: true };
  }
  return {
    ...base,
    market: snapshot.market,
    marketIsStale: archived(snapshot.marketLiveUntil),
    positionIsStale: archived(snapshot.positionLiveUntil),
  };
}

async function fetchMarketConfig(): Promise<Config> {
  return simulated(await marketCore().get_config());
}

export function throwPreflight(preflight: Preflight): void {
  if (preflight.ok !== false) return;
  const failure = preflight.failures[0];
  throw new UserFacingError({
    kind: "contract",
    code: failure.code,
    message: failure.message,
    contractErrorNumber: failure.contractErrorNumber,
  });
}

function confirmedAmount(value: xdr.ScVal | undefined): bigint {
  if (!value) throw new Error("Transaction confirmed without a return value. Refresh your balance.");
  const decoded: unknown = scValToNative(value);
  if (typeof decoded !== "bigint" || decoded < 0n) throw new Error("Invalid confirmed contract amount");
  return decoded;
}

export function useTxRunner(contract: ErrorContract) {
  const { networkEpoch, assertNetworkCurrent } = useWalletNetwork();
  const [runner] = useState(() => new TxLifecycle<unknown>({ server: () => rpcServer(), contract }));
  const phase = useSyncExternalStore(runner.subscribe, runner.getSnapshot, runner.getSnapshot);
  const supersede = useCallback(() => runner.supersedeSigning(), [runner]);
  const setRetryNotice = useCallback((reason?: QueueRunContext["retryReason"]) => runner.setRetryNotice(reason), [runner]);
  // On unmount the tracker takes over confirmation, leaving one poller.
  const { waitFor } = useTxTracker();
  const waitForRef = useRef(waitFor);
  const mounted = useRef(true);
  useEffect(() => {
    waitForRef.current = waitFor;
  }, [waitFor]);
  const handoff = useCallback(() => {
    const awaitTracked: AwaitTracked = (hash, signal) => waitForRef.current(hash, signal);
    runner.handoff(awaitTracked);
  }, [runner]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      handoff();
    };
  }, [handoff]);
  const start = useCallback(<T, R = T>(tx: AssembledTransaction<T>, parse: (v: xdr.ScVal | undefined) => R, onHash?: (hash: string) => void, onPrompt?: () => void, deadline?: TransactionDeadline) => {
    // Captured before signing: a wallet switch or contract upgrade mid-signature blocks submission.
    const rpcEpoch = rpcNetworkEpoch();
    const beforeSubmit = () => {
      assertNetworkCurrent?.(networkEpoch);
      assertRpcNetwork(rpcEpoch);
    };
    const run = runner.run(tx as AssembledTransaction<unknown>, parse, onHash, beforeSubmit, onPrompt, deadline) as Promise<{ value: R; txHash: string; ledger: number }>;
    // The component unmounted during review, before this run existed.
    if (!mounted.current) handoff();
    if (!DEBUG_ENABLED) return run;
    const method = `submit:${String((tx as { options?: { method?: string } }).options?.method ?? "tx")}`;
    return run.then(
      (r) => {
        recordSimulation({ ...simRecord(contract, method, tx as AssembledTransaction<unknown>), txHash: r.txHash });
        return r;
      },
      (err) => {
        recordSimulation({ ...simRecord(contract, method, tx as AssembledTransaction<unknown>), error: describeError(err, contract).message });
        throw err;
      },
    );
  }, [runner, contract, handoff, networkEpoch, assertNetworkCurrent]);
  return { phase, start, supersede, setRetryNotice };
}

interface SubmitTradeArgs {
  runner: ReturnType<typeof useTxRunner>;
  tracker: ReturnType<typeof useTxTracker>;
  prepared: PreparedWrite;
  kind: "buy" | "sell";
  holder: string;
  marketId: string;
  outcome: OutcomeTag;
  amounts: Record<string, bigint>;
  onSigned?: (hash: string) => void;
}

/** The single submit path for buys and sells: tracker registration, analytics and the signing deadline. */
function submitTrade({ runner, tracker, prepared, kind, holder, marketId, outcome, amounts, onSigned }: SubmitTradeArgs) {
  const onHash = (hash: string) => {
    onSigned?.(hash);
    tracker.track({ hash, kind, holder, marketId, outcome, amounts: toRecord(amounts), networkPassphrase: NETWORK_PASSPHRASE });
  };
  return runner.start(prepared.tx as AssembledTransaction<unknown>, confirmedAmount, onHash,
    () => track("trade_wallet_prompted", { action: kind }), prepared.deadline);
}

async function assertDeadlineStillOpen(deadline: TransactionDeadline | undefined): Promise<void> {
  if (!deadline) return;
  const latest = await fetchLatestLedger().catch(() => null);
  if (latest) assertSigningDeadline(deadline, latest.closeTime);
}

export interface BuyParams {
  allowLegacyFallback?: boolean;
  /** Persist the immutable hash after signing and before submission. */
  onSigned?: (hash: string, signed: SignedBuySummary) => void;
  /** User timing preference; sets the signing window (protocol limits still apply). */
  timing?: TimingMode;
  marketId: bigint | string;
  outcome: OutcomeTag;
  collateralIn: bigint;
  slippageBps: number;
  confirmBoundsChanged?: (previous: bigint, next: bigint) => Promise<boolean>;
  review?: PreparedWriteReview;
}

export interface PreparedWrite {
  tx: AssembledTransaction<unknown> | FootprintTransaction;
  kind: TrackedKind | "extend-ttl" | "restore";
  expectedSource?: string;
  effect?: ExpiryEffect;
  contract: ContractName | "usdc" | "none";
  derived: Record<string, { value: bigint; from: string }>;
  intent: Record<string, string>;
  builtAt: number;
  builtForWasm?: string;
  quote?: bigint;
  deadline?: TransactionDeadline;
  effects?: Effect[];
}

export type PreparedWriteReview = (
  prepared: PreparedWrite,
  model: ReviewModel,
  changedFrom?: ReviewModel,
  forceReview?: boolean,
  effects?: Effect[],
) => Promise<boolean>;

async function resolveTradeShape(useV2: boolean | undefined, allowLegacyFallback: boolean | undefined) {
  if (useV2 !== undefined) return { v2Enabled: useV2, builtForWasm: undefined };
  const detect = () => {
    const snapshot = integrityMonitor.snapshot();
    const ledger = ledgerClock.getLatest()?.sequence;
    const executable = snapshot.executables.marketCore;
    const hash = snapshot.status === "ok" && ledger !== undefined &&
      ledger - snapshot.verifiedAtLedger <= INTEGRITY_MAX_AGE_LEDGERS && executable.startsWith("wasm:")
      ? executable.slice(5)
      : undefined;
    return detectMarketCoreTradeV2(undefined, undefined, undefined, hash);
  };
  let capability = await detect();
  if (capability.state === "unknown") {
    const delay = Math.min(5_000, Math.max(500, capability.retryAfterMs ?? 0));
    await new Promise<void>((resolve) => setTimeout(resolve, delay));
    capability = await detect();
  }
  if (capability.state === "unknown" && !allowLegacyFallback) {
    throw new UserFacingError({
      kind: "contract",
      code: "TradeShapeUnknown",
      message: "Couldn't confirm which trade protections the contract supports. Try again.",
    });
  }
  return { v2Enabled: capability.state === "v2", builtForWasm: capability.wasmHash ?? undefined };
}

export async function prepareBuy(
  signer: Signer,
  params: Omit<BuyParams, "confirmBoundsChanged">,
  opts?: { timeoutInSeconds?: number; sourceAccount?: string; closeTime?: bigint; ledgerNow?: number; useV2?: boolean },
): Promise<PreparedWrite> {
  const id = toId(params.marketId);
  const source = opts?.sourceAccount ?? signer.publicKey;
  const quote = simulated(
    await marketCore().quote_buy({ market_id: id, outcome: Outcomes[params.outcome], collateral_in: params.collateralIn }),
  );
  const minSharesOut = minOut(quote, params.slippageBps);
  const buildSigner: Signer =
    opts?.sourceAccount && opts.sourceAccount !== signer.publicKey
      ? { publicKey: source, signTransaction: signer.signTransaction }
      : signer;

  const { v2Enabled, builtForWasm } = await resolveTradeShape(opts?.useV2, params.allowLegacyFallback);

  if (!v2Enabled) {
    const timeout = opts?.timeoutInSeconds;
    const tx = await marketCore(buildSigner, timeout !== undefined ? { timeoutInSeconds: timeout } : undefined).buy(
      {
        trader: source,
        market_id: id,
        outcome: Outcomes[params.outcome],
        collateral_in: params.collateralIn,
        min_shares_out: minSharesOut,
      },
      timeout !== undefined ? { timeoutInSeconds: timeout } : undefined,
    );
    simulated(tx);
    return {
      tx,
      kind: "buy",
      contract: "marketCore",
      derived: {
        protection: { value: 0n, from: "No on-chain deadline or price limit" },
        min_shares_out: { value: minSharesOut, from: `quote ${quote.toString()} shares, ${params.slippageBps / 100}% slippage` },
      },
      intent: {
        trader: source,
        market_id: id.toString(),
        outcome: params.outcome,
        collateral_in: params.collateralIn.toString(),
        min_shares_out: minSharesOut.toString(),
      },
      builtAt: Date.now(),
      builtForWasm,
      quote,
    };
  }

  // v2 path: ledger-time deadline capped by market close_time + exact bigint average-price limit
  const ledgerNow = opts?.ledgerNow ?? (await fetchLatestLedger()).closeTime;
  const closeTime = opts?.closeTime ?? (await fetchOnChainMarket(id)).market.close_time;
  const txDeadline = deadlineFor("buy", ledgerNow, closeTime, opts?.timeoutInSeconds);
  const limit = deriveBuyLimitPriceBps(params.collateralIn, minSharesOut);

  const tx = await marketCore(buildSigner, { timeoutInSeconds: txDeadline.timeoutInSeconds }).buy_v2(
    {
      trader: source,
      market_id: id,
      outcome: Outcomes[params.outcome],
      collateral_in: params.collateralIn,
      min_shares_out: minSharesOut,
      limit_price_bps: limit.limitPriceBps,
      deadline: clampOnChainDeadline(txDeadline.maxTime),
    },
    { timeoutInSeconds: txDeadline.timeoutInSeconds },
  );
  simulated(tx);
  const envelopeMaxTime = tx.built?.timeBounds?.maxTime;
  const effectiveDeadline = clampOnChainDeadline(txDeadline.maxTime, envelopeMaxTime);

  return {
    tx,
    kind: "buy",
    contract: "marketCore",
    derived: {
      min_shares_out: { value: minSharesOut, from: `quote ${quote.toString()} shares, ${params.slippageBps / 100}% slippage` },
      limit_price_bps: {
        value: BigInt(limit.limitPriceBps),
        from: limit.clamped
          ? `max avg price for ${params.outcome} clamped to 10000 bps (from ${limit.unclampedBps.toString()} bps)`
          : `max avg price for ${params.outcome} from collateral_in / min_shares_out (ceil)`,
      },
      deadline: { value: effectiveDeadline, from: `ledger time + ${txDeadline.timeoutInSeconds}s (capped before close)` },
    },
    intent: {
      trader: source,
      market_id: id.toString(),
      outcome: params.outcome,
      collateral_in: params.collateralIn.toString(),
      min_shares_out: minSharesOut.toString(),
      limit_price_bps: String(limit.limitPriceBps),
      deadline: effectiveDeadline.toString(),
    },
    builtAt: Date.now(),
    builtForWasm,
    quote,
    deadline: txDeadline,
  };
}

export async function prepareSell(
  signer: Signer,
  params: { marketId: bigint | string; outcome: OutcomeTag; collateralOut: bigint; maxSharesIn: bigint; allowLegacyFallback?: boolean },
  opts?: { timeoutInSeconds?: number; sourceAccount?: string; closeTime?: bigint; ledgerNow?: number; useV2?: boolean },
): Promise<PreparedWrite> {
  const id = toId(params.marketId);
  const source = opts?.sourceAccount ?? signer.publicKey;
  const buildSigner: Signer =
    opts?.sourceAccount && opts.sourceAccount !== signer.publicKey
      ? { publicKey: source, signTransaction: signer.signTransaction }
      : signer;

  const { v2Enabled, builtForWasm } = await resolveTradeShape(opts?.useV2, params.allowLegacyFallback);

  if (!v2Enabled) {
    const timeout = opts?.timeoutInSeconds;
    const tx = await marketCore(buildSigner, timeout !== undefined ? { timeoutInSeconds: timeout } : undefined).sell(
      {
        trader: source,
        market_id: id,
        outcome: Outcomes[params.outcome],
        collateral_out: params.collateralOut,
        max_shares_in: params.maxSharesIn,
      },
      timeout !== undefined ? { timeoutInSeconds: timeout } : undefined,
    );
    simulated(tx);
    return {
      tx,
      kind: "sell",
      contract: "marketCore",
      derived: {
        protection: { value: 0n, from: "No on-chain deadline or price limit" },
        max_shares_in: { value: params.maxSharesIn, from: "quote and slippage limit" },
      },
      intent: {
        trader: source,
        market_id: id.toString(),
        outcome: params.outcome,
        collateral_out: params.collateralOut.toString(),
        max_shares_in: params.maxSharesIn.toString(),
      },
      builtAt: Date.now(),
      builtForWasm,
    };
  }

  const ledgerNow = opts?.ledgerNow ?? (await fetchLatestLedger()).closeTime;
  const closeTime = opts?.closeTime ?? (await fetchOnChainMarket(id)).market.close_time;
  const txDeadline = deadlineFor("sell", ledgerNow, closeTime, opts?.timeoutInSeconds);
  const limit = deriveSellLimitPriceBps(params.collateralOut, params.maxSharesIn);

  const tx = await marketCore(buildSigner, { timeoutInSeconds: txDeadline.timeoutInSeconds }).sell_v2(
    {
      trader: source,
      market_id: id,
      outcome: Outcomes[params.outcome],
      collateral_out: params.collateralOut,
      max_shares_in: params.maxSharesIn,
      limit_price_bps: limit.limitPriceBps,
      deadline: clampOnChainDeadline(txDeadline.maxTime),
    },
    { timeoutInSeconds: txDeadline.timeoutInSeconds },
  );
  simulated(tx);
  const envelopeMaxTime = tx.built?.timeBounds?.maxTime;
  const effectiveDeadline = clampOnChainDeadline(txDeadline.maxTime, envelopeMaxTime);

  return {
    tx,
    kind: "sell",
    contract: "marketCore",
    derived: {
      max_shares_in: { value: params.maxSharesIn, from: "quote and slippage limit" },
      limit_price_bps: {
        value: BigInt(limit.limitPriceBps),
        from: limit.clamped
          ? `min avg price for ${params.outcome} clamped to 10000 bps (from ${limit.unclampedBps.toString()} bps)`
          : `min avg price for ${params.outcome} from collateral_out / max_shares_in (floor)`,
      },
      deadline: { value: effectiveDeadline, from: `ledger time + ${txDeadline.timeoutInSeconds}s (capped before close)` },
    },
    intent: {
      trader: source,
      market_id: id.toString(),
      outcome: params.outcome,
      collateral_out: params.collateralOut.toString(),
      max_shares_in: params.maxSharesIn.toString(),
      limit_price_bps: String(limit.limitPriceBps),
      deadline: effectiveDeadline.toString(),
    },
    builtAt: Date.now(),
    builtForWasm,
    deadline: txDeadline,
  };
}

export async function prepareRedeem(
  signer: Signer,
  marketId: bigint | string,
  opts?: { timeoutInSeconds?: number; sourceAccount?: string },
): Promise<PreparedWrite> {
  const id = toId(marketId);
  const source = opts?.sourceAccount ?? signer.publicKey;
  const buildSigner: Signer =
    opts?.sourceAccount && opts.sourceAccount !== signer.publicKey
      ? { publicKey: source, signTransaction: signer.signTransaction }
      : signer;
  const [{ market }, position] = await Promise.all([
    fetchOnChainMarket(id),
    marketCore().get_position({ market_id: id, holder: source }).then((tx) => simulated(tx)),
  ]);
  const settlement = settlementOf(market.status);
  if (!settlement) throw effectsMismatch("The market has no final settlement.");
  const expectedPayout = settleValue(settlement, position.yes, position.no);
  const timeout = opts?.timeoutInSeconds;
  const tx = await marketCore(buildSigner, timeout !== undefined ? { timeoutInSeconds: timeout } : undefined).redeem(
    { holder: source, market_id: id },
    timeout !== undefined ? { timeoutInSeconds: timeout } : undefined,
  );
  simulated(tx);
  return {
    tx,
    kind: "redeem",
    contract: "marketCore",
    derived: { expected_payout: { value: expectedPayout, from: "on-chain settlement and position" } },
    intent: { holder: source, market_id: id.toString() },
    builtAt: Date.now(),
  };
}

export async function redeemOnce(
  signer: Signer,
  marketId: bigint | string,
  onSubmitting?: () => void,
  review?: PreparedWriteReview,
  attempt: 0 | 1 = 0,
): Promise<{ payout: bigint; txHash: string | null; ledger: number | null; holder: string }> {
  const id = toId(marketId);
  const view = await fetchOnChainMarketBySimulation(id);
  const position = simulated(await marketCore().get_position({ market_id: id, holder: signer.publicKey }));
  throwPreflight(preflightRedeem({ market: view.market, position }));
  const initial = await prepareRedeem(signer, id);
  const reviewed = await reviewPreparedWrite(initial, review, () => prepareRedeem(signer, id), undefined, attempt === 1);
  const prepared = reviewed.prepared;
  onSubmitting?.();
  const { value, txHash, ledger } = await submitPrepared<bigint>(prepared);
  return { payout: value, txHash, ledger, holder: signer.publicKey };
}

export async function prepareUsdcTransfer(
  signer: Signer,
  params: { to: string; amount: bigint },
  opts?: { timeoutInSeconds?: number; sourceAccount?: string },
): Promise<PreparedWrite> {
  const source = opts?.sourceAccount ?? signer.publicKey;
  const buildSigner: Signer =
    opts?.sourceAccount && opts.sourceAccount !== signer.publicKey
      ? { publicKey: source, signTransaction: signer.signTransaction }
      : signer;
  const tx = await token.transfer(
    { from: source, to: params.to, amount: params.amount },
    buildSigner,
    undefined,
    opts?.timeoutInSeconds !== undefined ? { timeoutInSeconds: opts.timeoutInSeconds } : {},
  );
  simulated(tx, "usdc");
  return {
    tx,
    kind: "usdc-transfer",
    contract: "usdc",
    derived: {},
    intent: { from: source, to: params.to, amount: params.amount.toString() },
    builtAt: Date.now(),
  };
}

export async function submitPrepared<T>(
  prepared: PreparedWrite,
): Promise<{ value: T; txHash: string | null; ledger: number | null }> {
  await assertBuiltForCurrentWasm(prepared);
  const contract = prepared.contract === "none" ? "marketCore" : prepared.contract;
  return submit(prepared.tx as AssembledTransaction<unknown>, contract) as Promise<{ value: T; txHash: string | null; ledger: number | null }>;
}

async function checkSimulatedEffects(prep: PreparedWrite, model: ReviewModel): Promise<Effect[] | undefined> {
  const simulation = prep.tx.simulation;
  const changes = simulation && "stateChanges" in simulation ? simulation.stateChanges : undefined;
  if (!changes?.length) {
    if (prep.kind !== "extend-ttl" && prep.kind !== "restore") {
      throw effectsMismatch("The simulation returned no state changes, so its effects cannot be verified.");
    }
    return undefined;
  }

  const usdc = changes.some(({ key }) => key.switch().name === "trustline")
    ? await usdcClassicAsset()
    : undefined;
  const decoded = decodeStateChanges(changes, { usdc });
  const expectedPayout = prep.derived.expected_payout?.value;
  assertEffectsMatchIntent(prep.kind, prep.intent, decoded, model.source, {
    expectedPayout: typeof expectedPayout === "bigint" ? expectedPayout : undefined,
    simulatedPayout: prep.derived.payout?.value,
  });
  if (prep.kind === "resolver-expire" || prep.kind === "resolver-fallback") {
    prep.effect = resolveSimulatedEffect(prep.kind, decoded, BigInt(prep.intent.market_id));
  }
  prep.effects = decoded;
  return decoded;
}

export async function reviewPreparedWrite(
  initial: PreparedWrite,
  review: PreparedWriteReview | undefined,
  rebuild: () => Promise<PreparedWrite>,
  changedFrom?: ReviewModel,
  forceInitialReview = false,
): Promise<{ prepared: PreparedWrite; model?: ReviewModel }> {
  let current = initial;
  let previousModel = changedFrom;
  let forceReview = forceInitialReview || changedFrom !== undefined;
  while (true) {
    const spec = current.contract === "usdc" ? "sac"
      : current.contract === "resolver" ? resolver().spec
      : current.contract === "none" ? "none"
      : marketCore().spec;
    const model = describeAssembled(current.tx as AssembledTransaction<unknown>, spec, current.derived);
    assertPreparedInvocation(current, model);
    assertIntentMatches(model, current.intent, current.expectedSource);
    const effects = await checkSimulatedEffects(current, model);
    if (!review) {
      await assertBuiltForCurrentWasm(current);
      return { prepared: current, model };
    }
    if (!(await review(current, model, previousModel, forceReview, effects))) {
      throw new UserFacingError({ kind: "rejected", message: "You cancelled the transaction review." });
    }
    if (Date.now() - current.builtAt <= 20_000) {
      try {
        await assertBuiltForCurrentWasm(current);
        return { prepared: current, model };
      } catch (error) {
        if (!(error instanceof UserFacingError) || error.described.code !== "TradeContractChanged") throw error;
      }
    }

    current = await rebuild();
    previousModel = model;
    forceReview = true;
  }
}

async function assertBuiltForCurrentWasm(prepared: PreparedWrite): Promise<void> {
  if (!prepared.builtForWasm) return;
  const snapshot = await integrityMonitor.ensureFresh();
  assertTradeWasm(snapshot.executables.marketCore, prepared.builtForWasm);
}

function assertPreparedInvocation(prepared: PreparedWrite, model: ReviewModel): void {
  if (prepared.kind === "restore" || prepared.kind === "extend-ttl") {
    const method = prepared.kind === "restore" ? "restoreFootprint" : "extendFootprintTtl";
    if (model.fn !== method) throw new Error("The prepared transaction has a different footprint action.");
    return;
  }
  const expectedContract = prepared.contract === "none" ? undefined
    : prepared.contract === "usdc" ? CONTRACTS.usdc : CONTRACTS[prepared.contract];
  const expectedFunction = {
    buy: prepared.intent.deadline === undefined ? "buy" : "buy_v2",
    sell: prepared.intent.deadline === undefined ? "sell" : "sell_v2",
    redeem: "redeem",
    "usdc-transfer": "transfer",
    "lp-claim-fees": "claim_lp_fees",
    "lp-transfer": "transfer_lp",
    "pool-claim": "claim_pool_remainder",
    "resolver-expire": "expire_market",
    "resolver-fallback": "open_fallback",
  }[prepared.kind];
  if (model.contractId !== expectedContract || model.fn !== expectedFunction) {
    throw new Error("The assembled transaction does not match the requested contract action.");
  }
  const lp = prepared.kind === "pool-claim" || prepared.kind.startsWith("lp-");
  if (!lp && prepared.contract !== "resolver") return;
  const op = (prepared.tx as AssembledTransaction<unknown>).built?.operations[0];
  if (op?.type !== "invokeHostFunction") throw effectsMismatch("Expected a contract invocation.");
  if (op.source && op.source !== model.source) throw effectsMismatch("Unexpected operation source.");
  const auth = op.auth ?? [];
  if (!lp) {
    if (auth.length) throw effectsMismatch("Permissionless resolver actions must not request authorization.");
    return;
  }
  const [entry] = auth;
  if (auth.length !== 1 || entry.credentials().switch().name !== "sorobanCredentialsSourceAccount") {
    throw effectsMismatch("Expected authorization from the LP account only.");
  }
  const root = entry.rootInvocation();
  if (root.subInvocations().length || root.function().switch().name !== "sorobanAuthorizedFunctionTypeContractFn" ||
      !root.function().contractFn().toXDR().equals(op.func.invokeContract().toXDR())) {
    throw effectsMismatch("LP authorization must cover only the reviewed action.");
  }
}

export function dedupeValue(...values: (string | number | bigint)[]): string {
  return values.map(String).join(":");
}

export function runQueuedWrite<T>(
  signer: Signer,
  label: string,
  dedupeKey: string,
  guard: () => Signer,
  run: (context: Pick<QueueRunContext, "attempt" | "retryReason">) => Promise<T>,
): Promise<T> {
  return getSubmitQueue().enqueue({
    id: queueId(),
    address: signer.publicKey,
    label,
    dedupeKey,
    run: async ({ attempt, retryReason, signal }) => {
      if (signal.aborted) throw new DOMException("The queued transaction was cancelled.", "AbortError");
      assertSignerCurrent(guard, signer.publicKey);
      // One endpoint for re-quote, simulate, submit and polling.
      return withPinnedRpc(() => run({ attempt, retryReason }));
    },
  });
}

/**
 * Re-quotes right before building the transaction and sets
 * min_shares_out = minOut(quote, slippageBps), so slippage is enforced
 * on-chain (SlippageExceeded otherwise).
 *
 * Unmount safety: once submitted, the runner stops polling on unmount and the mutation
 * settles from the transaction tracker, so there is one poller and onSuccess still runs.
 * `value` amounts are then undefined; don't rely on them after unmount. A run that has
 * not submitted yet rejects with MONITORING_DETACHED. Polling always ends by ledger-time
 * expiry or TX_POLL_MAX_MS (CONFIRMATION_UNKNOWN).
 */
export function useBuy() {
  const guard = useWriteGuard("marketCore");
  const queryClient = useQueryClient();
  const invalidate = useInvalidateAfterTrade();
  const runner = useTxRunner("marketCore");
  const tracker = useTxTracker();
  const submittedAt = useRef(0);

  const mutation = useMutation({
    onMutate: async (v: BuyParams & { prepared?: PreparedBuy }) => {
      addBreadcrumb("mutation", "buy started");
      submittedAt.current = 0;
      return cancelTradeReads(queryClient, String(v.marketId), guard("marketCore").publicKey);
    },
    onError: (error, v, context) => {
      const kind = describeError(error).kind;
      // A cancelled signature is a user choice, not an error: breadcrumb only.
      if (kind === "rejected") addBreadcrumb("wallet", "buy signature rejected");
      else reportError(error, { feature: "buy", contract: "marketCore" });
      if (context && ["network", "unknown", "expired", "submission"].includes(kind)) invalidate(String(v.marketId), context.holder);
    },
    mutationFn: async (params: BuyParams & { prepared?: PreparedBuy }) => {
      submittedAt.current = Date.now();
      track("trade_submitted", {
        action: "buy",
        side: params.outcome,
        amount: bucketUsdc(params.collateralIn),
        slippageBps: coerceSlippage(params.slippageBps),
      });
      const signer = guard("marketCore");
      const { marketId, outcome, collateralIn } = params;
      return runQueuedWrite(signer, `Buy ${outcome} on #${marketId}`, dedupeValue("buy", marketId, outcome, collateralIn), guard, async ({ attempt, retryReason }) => {
        runner.setRetryNotice(retryReason);
        await requireUsdcTrustline(signer.publicKey);
        const input = await fetchTradePreflightInput(toId(marketId), signer.publicKey);
        throwPreflight(preflightBuy(input, collateralIn));
        throwPreflight(preflightClosingWindow(input, 30));
        // Prepared transactions are fee previews signed by a dummy signer. Always
        // rebuild with the actual wallet and fresh bounds before asking for approval.
        const buyOpts = { timeoutInSeconds: timeoutForTiming(params.timing ?? loadSettings(signer.publicKey).timing.mode) };
        const initial = await prepareBuy(signer, params, buyOpts);
        const { prepared } = await reviewPreparedWrite(initial, params.review, () => prepareBuy(signer, params, buyOpts), undefined, attempt === 1);
        await assertDeadlineStillOpen(prepared.deadline);
        const quote = prepared.quote!;
        const minSharesOut = BigInt(prepared.intent.min_shares_out);
        const signedSummary: SignedBuySummary = prepared.intent.limit_price_bps !== undefined
          ? {
              entrypoint: "buy_v2",
              minSharesOutRaw: prepared.intent.min_shares_out,
              limitPriceBps: Number(prepared.intent.limit_price_bps),
              deadline: prepared.intent.deadline,
            }
          : { entrypoint: "buy", minSharesOutRaw: prepared.intent.min_shares_out };
        const { value, txHash, ledger } = await submitTrade({
          runner, tracker, prepared, kind: "buy", holder: signer.publicKey, marketId: String(marketId), outcome,
          amounts: { collateralIn, minSharesOut },
          onSigned: (hash) => params.onSigned?.(hash, signedSummary),
        });
        return { sharesOut: value, quotedShares: quote, minSharesOut, txHash, ledger, collateralIn, holder: signer.publicKey };
      });
    },
    onSettled: (_data, error) => {
      track("trade_completed", tradeResult("buy", error, submittedAt.current));
      submittedAt.current = 0;
    },
    onSuccess: async (d, v) => {
      // Cancel again: a focus/refetch may have started while the wallet was signing.
      addBreadcrumb("mutation", "buy confirmed");
      await cancelTradeReads(queryClient, String(v.marketId), d.holder);
      confirmTrade(queryClient, { ...v, ...d, kind: "buy", marketId: String(v.marketId) });
      for (const key of [stellarKeys.market(String(v.marketId)), ["stellar", "markets"], stellarKeys.account(d.holder)]) {
        void queryClient.invalidateQueries({ queryKey: key });
      }
    },
  });

  return {
    ...mutation,
    phase: runner.phase,
    /** "Need more time": invalidates the pending signature so a rebuilt one can be signed. */
    cancelSigning: runner.supersede,
  };
}

export type SellParams = {
  allowLegacyFallback?: boolean;
  /** User timing preference; sets the signing window (protocol limits still apply). */
  timing?: TimingMode;
  marketId: bigint | string;
  outcome: OutcomeTag;
  shares: bigint;
  mode?: "all" | "shares";
  slippageBps: number;
  review?: PreparedWriteReview;
}

/**
 * Sells run on TxLifecycle like buys: the hash is registered with the pending
 * tracker (so it survives a reload) and a pending signature can be superseded.
 */
export function useSell() {
  const guard = useWriteGuard("marketCore");
  const queryClient = useQueryClient();
  const invalidate = useInvalidateAfterTrade();
  const runner = useTxRunner("marketCore");
  const tracker = useTxTracker();
  const submittedAt = useRef(0);

  const mutation = useMutation({
    onMutate: async (v: SellParams) => {
      addBreadcrumb("mutation", "sell started");
      submittedAt.current = 0;
      return cancelTradeReads(queryClient, String(v.marketId), guard("marketCore").publicKey);
    },
    onError: (error, v, context) => {
      const kind = describeError(error).kind;
      if (kind === "rejected") addBreadcrumb("wallet", "sell signature rejected");
      else reportError(error, { feature: "sell", contract: "marketCore" });
      if (context && ["network", "unknown", "expired", "submission"].includes(kind)) invalidate(String(v.marketId), context.holder);
    },
    mutationFn: async (params: SellParams) => {
      const { marketId, outcome, shares, slippageBps } = params;
      submittedAt.current = Date.now();
      track("trade_submitted", { action: "sell", side: outcome, amount: bucketUsdc(shares), slippageBps: coerceSlippage(slippageBps) });
      const signer = guard("marketCore");
      return runQueuedWrite(signer, `Sell ${outcome} on #${marketId}`, dedupeValue("sell", marketId, outcome, shares), guard, async ({ attempt, retryReason }) => {
        runner.setRetryNotice(retryReason);
        await requireUsdcTrustline(signer.publicKey);
        const id = toId(marketId);
        const input = await fetchTradePreflightInput(id, signer.publicKey);
        const market = input.market ?? (await fetchOnChainMarket(id)).market;
        const intendedShares = params.mode === "all" ? (outcome === "Yes" ? input.position.yes : input.position.no) : shares;
        let plan: { collateralOut: bigint; maxSharesIn: bigint };
        try {
          plan = planSell(
            { reserveYes: market.reserve_yes, reserveNo: market.reserve_no, feeBps: BigInt(market.fee_bps) },
            outcome,
            intendedShares,
            slippageBps,
          );
        } catch {
          throw new UserFacingError({ kind: "contract", message: "There isn't enough liquidity to sell that many shares." });
        }
        throwPreflight(preflightSell(input, outcome, plan.collateralOut, intendedShares));
        throwPreflight(preflightClosingWindow(input, 30));
        const sellParams = { marketId: id, outcome, ...plan, allowLegacyFallback: params.allowLegacyFallback };
        const sellOpts = {
          closeTime: market.close_time,
          timeoutInSeconds: timeoutForTiming(params.timing ?? loadSettings(signer.publicKey).timing.mode),
        };
        const build = () => prepareSell(signer, sellParams, sellOpts);
        const { prepared } = await reviewPreparedWrite(await build(), params.review, build, undefined, attempt === 1);
        await assertDeadlineStillOpen(prepared.deadline);
        const { value, txHash, ledger } = await submitTrade({
          runner, tracker, prepared, kind: "sell", holder: signer.publicKey, marketId: String(marketId), outcome,
          amounts: { maxSharesIn: plan.maxSharesIn, collateralOut: plan.collateralOut },
        });
        return { sharesSold: value, collateralOut: plan.collateralOut, maxSharesIn: plan.maxSharesIn, txHash, ledger, holder: signer.publicKey };
      });
    },
    onSuccess: async (d, v) => {
      // Cancel again: a focus/refetch may have started while the wallet was signing.
      await cancelTradeReads(queryClient, String(v.marketId), d.holder);
      confirmTrade(queryClient, {
        kind: "sell",
        marketId: String(v.marketId),
        holder: d.holder,
        ledger: d.ledger ?? null,
        txHash: d.txHash,
        outcome: v.outcome,
        sharesSold: d.sharesSold,
        collateralOut: d.collateralOut,
      });
      for (const key of [stellarKeys.market(String(v.marketId)), ["stellar", "markets"], stellarKeys.account(d.holder)]) {
        void queryClient.invalidateQueries({ queryKey: key });
      }
    },
    onSettled: (_data, error) => {
      track("trade_completed", tradeResult("sell", error, submittedAt.current));
      submittedAt.current = 0;
    },
  });

  return {
    ...mutation,
    phase: runner.phase,
    /** "Need more time": invalidates the pending signature so a rebuilt one can be signed. */
    cancelSigning: runner.supersede,
  };
}

export function useRedeem() {
  const guard = useWriteGuard("marketCore");
  const queryClient = useQueryClient();
  const invalidate = useInvalidateAfterTrade();
  const runner = useTxRunner("marketCore");
  const tracker = useTxTracker();
  const submittedAt = useRef(0);

  const mutation = useMutation({
    onMutate: async (v: { marketId: bigint | string; review?: PreparedWriteReview }) => {
      submittedAt.current = 0;
      return cancelTradeReads(queryClient, String(v.marketId), guard("marketCore").publicKey);
    },
    onError: (error, v, context) => {
      const kind = describeError(error).kind;
      if (kind === "rejected") addBreadcrumb("wallet", "redeem signature rejected");
      else reportError(error, { feature: "redeem", contract: "marketCore" });
      if (context && ["network", "unknown", "expired", "submission"].includes(kind)) invalidate(String(v.marketId), context.holder);
    },
    mutationFn: async ({ marketId, review }: { marketId: bigint | string; review?: PreparedWriteReview }) => {
      submittedAt.current = Date.now();
      track("trade_submitted", { action: "redeem" });
      const signer = guard("marketCore");
      return runQueuedWrite(signer, `Redeem #${marketId}`, dedupeValue("redeem", marketId), guard, async ({ attempt, retryReason }) => {
      runner.setRetryNotice(retryReason);
      await requireUsdcTrustline(signer.publicKey);
      throwPreflight(preflightRedeem(await fetchTradePreflightInput(toId(marketId), signer.publicKey)));
      const initial = await prepareRedeem(signer, marketId);
      const { prepared } = await reviewPreparedWrite(initial, review, () => prepareRedeem(signer, marketId), undefined, attempt === 1);
      const tx = prepared.tx as AssembledTransaction<unknown>;

      const onHash = (hash: string) => {
        tracker.track({
          hash,
          kind: "redeem",
          holder: signer.publicKey,
          marketId: String(marketId),
          amounts: {},
          networkPassphrase: NETWORK_PASSPHRASE,
        });
      };

      const { value, txHash, ledger } = await runner.start(tx, confirmedAmount, onHash, () =>
        track("trade_wallet_prompted", { action: "redeem" }));
      return { payout: value, txHash, ledger, holder: signer.publicKey };
      });
    },
    onSuccess: async (d, v) => {
      // Cancel again: a focus/refetch may have started while the wallet was signing.
      await cancelTradeReads(queryClient, String(v.marketId), d.holder);
      confirmTrade(queryClient, { ...v, ...d, kind: "redeem", marketId: String(v.marketId) });
      for (const key of [stellarKeys.market(String(v.marketId)), ["stellar", "markets"], stellarKeys.account(d.holder)]) {
        void queryClient.invalidateQueries({ queryKey: key });
      }
    },
    onSettled: (_data, error) => {
      track("trade_completed", tradeResult("redeem", error, submittedAt.current));
      submittedAt.current = 0;
    },
  });

  return {
    ...mutation,
    phase: runner.phase,
  };
}

/** The creator's LP pool is separate from their ordinary YES/NO position. */
const LP_CAPABILITIES = ["marketCore.lp"] as const;
const LIVENESS_CAPABILITIES = ["resolver.liveness"] as const;

type LpFeeCalls = {
  claim_lp_fees(args: { market_id: bigint }): Promise<AssembledTransaction<bigint>>;
  transfer_lp(args: { market_id: bigint; new_creator: string }): Promise<AssembledTransaction<unknown>>;
};

/** Reads FeeTerms(marketId) and LpFees(marketId) for the creator panel (#491). */
export function useLpFees(marketId: bigint | string | null | undefined) {
  const capabilities = useContractCapabilities();
  return useQuery({
    queryKey: ["chain", "lp-fees", NETWORK_PASSPHRASE, marketId ? String(marketId) : null],
    enabled: marketId !== null && marketId !== undefined && capabilities.state === "ready" && capabilities.has("marketCore.lp"),
    staleTime: 15_000,
    queryFn: async () => {
      const { readLpFees } = await import("@/lib/stellar/lp-fees");
      return readLpFees(toId(marketId as bigint | string), {
        server: rpcServer(),
        spec: marketCore().spec,
      });
    },
  });
}

export async function prepareClaimLpFees(signer: Signer, marketId: bigint): Promise<PreparedWrite> {
  const tx = await (marketCore(signer) as unknown as LpFeeCalls).claim_lp_fees({ market_id: marketId });
  return {
    tx, kind: "lp-claim-fees", contract: "marketCore", expectedSource: signer.publicKey,
    intent: { market_id: String(marketId) }, builtAt: Date.now(),
    derived: { payout: { value: simulated(tx), from: "simulated LP fees" } },
  };
}

export async function prepareTransferLp(signer: Signer, marketId: bigint, newCreator: string): Promise<PreparedWrite> {
  const tx = await (marketCore(signer) as unknown as LpFeeCalls).transfer_lp({ market_id: marketId, new_creator: newCreator });
  simulated(tx);
  return {
    tx, kind: "lp-transfer", contract: "marketCore", expectedSource: signer.publicKey,
    intent: { market_id: String(marketId), new_creator: newCreator }, builtAt: Date.now(), derived: {},
  };
}

export async function prepareClaimPoolRemainder(signer: Signer, marketId: bigint): Promise<PreparedWrite> {
  const tx = await marketCore(signer).claim_pool_remainder({ market_id: marketId });
  return {
    tx, kind: "pool-claim", contract: "marketCore", expectedSource: signer.publicKey,
    intent: { market_id: String(marketId) }, builtAt: Date.now(),
    derived: { payout: { value: simulated(tx), from: "simulated pool remainder" } },
  };
}

function trackReviewedWrite(tracker: ReturnType<typeof useTxTracker>, prepared: PreparedWrite) {
  return (hash: string) => {
    const { kind } = prepared;
    if (kind === "extend-ttl" || kind === "restore" || !prepared.expectedSource) return;
    tracker.track({
      hash, kind, holder: prepared.expectedSource, marketId: prepared.intent.market_id,
      amounts: prepared.derived.payout ? { payout: String(prepared.derived.payout.value) } : {},
      networkPassphrase: NETWORK_PASSPHRASE,
    });
  };
}

export function useClaimLpFees() {
  const guard = useWriteGuard("marketCore", LP_CAPABILITIES);
  const invalidate = useInvalidateAfterTrade();
  const tracker = useTxTracker();
  const runner = useTxRunner("marketCore");
  const mutation = useMutation({
    mutationFn: async ({ marketId, review }: { marketId: bigint | string; review?: PreparedWriteReview }) => {
      const signer = guard("marketCore");
      return runQueuedWrite(signer, `Claim LP fees #${marketId}`, dedupeValue("claim-lp-fees", marketId), guard, async ({ retryReason }) => {
        runner.setRetryNotice(retryReason);
        const build = () => prepareClaimLpFees(signer, toId(marketId));
        const { prepared } = await reviewPreparedWrite(await build(), review, build, undefined, true);
        const { value, txHash } = await runner.start(prepared.tx as AssembledTransaction<unknown>, confirmedAmount, trackReviewedWrite(tracker, prepared));
        return { amount: value, txHash, holder: signer.publicKey };
      });
    },
    onSuccess: (data, variables) => invalidate(String(variables.marketId), data.holder),
  });
  return { ...mutation, phase: runner.phase };
}

export function useTransferLp() {
  const guard = useWriteGuard("marketCore", LP_CAPABILITIES);
  const invalidate = useInvalidateAfterTrade();
  const tracker = useTxTracker();
  const runner = useTxRunner("marketCore");
  const mutation = useMutation({
    mutationFn: async ({ marketId, newCreator, review, confirmLookalike }: {
      marketId: bigint | string;
      newCreator: string;
      review?: PreparedWriteReview;
      confirmLookalike?: (findings: Extract<Finding, { kind: "lookalike" }>[]) => boolean | Promise<boolean>;
    }) => {
      const signer = guard("marketCore");
      return runQueuedWrite(signer, `Transfer LP #${marketId}`, dedupeValue("transfer-lp", marketId, newCreator), guard, async ({ retryReason }) => {
        runner.setRetryNotice(retryReason);
        const { market } = await fetchOnChainMarketBySimulation(marketId);
        if (!isWalletCreator(market, signer.publicKey)) throw new UserFacingError({ kind: "contract", message: "Only this market's LP can transfer the role." });
        if (market.lp_claimed) throw new UserFacingError({ kind: "contract", code: "AlreadyClaimed", message: "The pool is already claimed, so the LP role can't move." });
        const problem = validateLpRecipient(newCreator, signer.publicKey);
        if (problem) throw new UserFacingError({ kind: "contract", message: problem });
        const recipient = newCreator.trim();
        const lookalikes = classify(recipient, knownAddresses(signer.publicKey), { expect: "account" })
          .filter((finding) => finding.kind === "lookalike");
        if (lookalikes.length && !(await confirmLookalike?.(lookalikes))) {
          throw new UserFacingError({ kind: "rejected", code: "RecipientLookalike", message: "Confirm the look-alike LP address before transferring the role." });
        }
        const build = () => prepareTransferLp(signer, toId(marketId), recipient);
        const { prepared } = await reviewPreparedWrite(await build(), review, build, undefined, true);
        await runner.start(prepared.tx as AssembledTransaction<unknown>, () => true, trackReviewedWrite(tracker, prepared));
        return { holder: signer.publicKey, newCreator: newCreator.trim() };
      });
    },
    onSuccess: (data, variables) => invalidate(String(variables.marketId), data.holder),
  });
  return { ...mutation, phase: runner.phase };
}

export function useClaimPoolRemainder() {
  const guard = useWriteGuard("marketCore");
  const invalidate = useInvalidateAfterTrade();
  const tracker = useTxTracker();
  const runner = useTxRunner("marketCore");
  const mutation = useMutation({
    mutationFn: async ({ marketId, review }: { marketId: bigint | string; review?: PreparedWriteReview }) => {
      const signer = guard("marketCore");
      return runQueuedWrite(signer, `Claim pool #${marketId}`, dedupeValue("claim-pool", marketId), guard, async ({ retryReason }) => {
        runner.setRetryNotice(retryReason);
        const { market } = await fetchOnChainMarketBySimulation(marketId);
        if (!isWalletCreator(market, signer.publicKey)) throw new UserFacingError({ kind: "contract", message: "Only this market's creator can claim its pool." });
        if (market.lp_claimed) throw new UserFacingError({ kind: "contract", code: "AlreadyClaimed", message: "This pool has already been claimed." });
        if (settlementOf(market.status) === null) throw new UserFacingError({ kind: "contract", code: "NotFinal", message: "Available after the market resolves or is voided." });
        const build = () => prepareClaimPoolRemainder(signer, toId(marketId));
        const { prepared } = await reviewPreparedWrite(await build(), review, build, undefined, true);
        const { value, txHash } = await runner.start(prepared.tx as AssembledTransaction<unknown>, confirmedAmount, trackReviewedWrite(tracker, prepared));
        return { payout: value, txHash, holder: signer.publicKey };
      });
    },
    onSuccess: (data, variables) => invalidate(String(variables.marketId), data.holder),
  });
  return { ...mutation, phase: runner.phase };
}

export function useResolutionDeadline(marketId: bigint | string | null | undefined) {
  const capabilities = useContractCapabilities();
  const id = marketId !== null && marketId !== undefined ? String(marketId) : "";
  return useQuery({
    queryKey: ["stellar", "resolver", "deadline", id] as const,
    enabled: Boolean(id) && capabilities.state === "ready" && capabilities.has("resolver.liveness"),
    queryFn: () => readDeadline(toId(id)),
    staleTime: 15_000,
  });
}

export function useExpiryPreview(
  marketId: bigint | string | null | undefined,
  mode: "expire" | "fallback",
  enabled: boolean,
) {
  const capabilities = useContractCapabilities();
  const { address } = useWallet();
  const ledger = useLedgerNow();
  const id = marketId !== null && marketId !== undefined ? String(marketId) : "";
  const ledgerBucket = ledger.data === undefined ? 0 : Math.floor(Number(ledger.data) / 60);
  return useQuery({
    queryKey: ["stellar", "resolver", "expiryPreview", id, mode, ledgerBucket] as const,
    enabled: Boolean(id) && Boolean(address) && enabled && capabilities.state === "ready" && capabilities.has("resolver.liveness"),
    queryFn: () =>
      mode === "expire"
        ? previewExpire(toId(id), address!)
        : previewOpenFallback(toId(id), address!),
    staleTime: 15_000,
  });
}

function effectsEqual(a: ExpiryEffect, b: ExpiryEffect): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "resolve" && b.kind === "resolve") return a.outcome === b.outcome;
  return true;
}

export async function prepareExpireMarket(signer: Signer, marketId: bigint): Promise<PreparedWrite> {
  const tx = await resolver(signer).expire_market({ market_id: marketId });
  simulated(tx, "resolver");
  return {
    tx, kind: "resolver-expire", contract: "resolver", expectedSource: signer.publicKey,
    intent: { market_id: String(marketId) }, builtAt: Date.now(), derived: {},
  };
}

export async function prepareOpenFallback(signer: Signer, marketId: bigint): Promise<PreparedWrite> {
  const tx = await resolver(signer).open_fallback({ market_id: marketId });
  simulated(tx, "resolver");
  return {
    tx, kind: "resolver-fallback", contract: "resolver", expectedSource: signer.publicKey,
    intent: { market_id: String(marketId) }, builtAt: Date.now(), derived: {},
  };
}

export function useExpireMarket() {
  const guard = useWriteGuard("resolver", LIVENESS_CAPABILITIES);
  const queryClient = useQueryClient();
  const tracker = useTxTracker();
  const runner = useTxRunner("resolver");
  const mutation = useMutation({
    mutationFn: async ({
      marketId,
      expectedEffect,
      review,
    }: {
      marketId: bigint | string;
      expectedEffect: ExpiryEffect;
      review?: PreparedWriteReview;
    }) => {
      const signer = guard("resolver");
      const id = toId(marketId);
      return runQueuedWrite(
        signer,
        `Expire market #${marketId}`,
        dedupeValue("expire", marketId),
        guard,
        async ({ retryReason }) => {
          runner.setRetryNotice(retryReason);
          const build = () => prepareExpireMarket(signer, id);
          const confirm: PreparedWriteReview = (prepared, ...args) => {
            if (!prepared.effect || !effectsEqual(prepared.effect, expectedEffect)) {
              throw effectsMismatch("The simulated resolution changed. Review the updated preview and try again.");
            }
            return review ? review(prepared, ...args) : Promise.resolve(true);
          };
          const { prepared } = await reviewPreparedWrite(await build(), confirm, build, undefined, true);
          const { txHash } = await runner.start(prepared.tx as AssembledTransaction<unknown>, () => undefined, trackReviewedWrite(tracker, prepared));
          return { txHash, effect: prepared.effect!, holder: signer.publicKey };
        },
      );
    },
    onSuccess: (_data, variables) => {
      const id = String(variables.marketId);
      void queryClient.invalidateQueries({ queryKey: stellarKeys.market(id) });
      void queryClient.invalidateQueries({ queryKey: ["stellar", "position", id] });
      void queryClient.invalidateQueries({ queryKey: ["stellar", "resolver"] });
      void queryClient.invalidateQueries({ queryKey: ["stellar", "myPositions"] });
    },
  });
  return { ...mutation, phase: runner.phase };
}

export function useOpenFallback() {
  const guard = useWriteGuard("resolver", LIVENESS_CAPABILITIES);
  const queryClient = useQueryClient();
  const tracker = useTxTracker();
  const runner = useTxRunner("resolver");
  const mutation = useMutation({
    mutationFn: async ({
      marketId,
      expectedEffect,
      review,
    }: {
      marketId: bigint | string;
      expectedEffect: ExpiryEffect;
      review?: PreparedWriteReview;
    }) => {
      const signer = guard("resolver");
      const id = toId(marketId);
      return runQueuedWrite(
        signer,
        `Open fallback #${marketId}`,
        dedupeValue("open-fallback", marketId),
        guard,
        async ({ retryReason }) => {
          runner.setRetryNotice(retryReason);
          const build = () => prepareOpenFallback(signer, id);
          const confirm: PreparedWriteReview = (prepared, ...args) => {
            if (!prepared.effect || !effectsEqual(prepared.effect, expectedEffect)) {
              throw effectsMismatch("The simulated resolution changed. Review the updated preview and try again.");
            }
            return review ? review(prepared, ...args) : Promise.resolve(true);
          };
          const { prepared } = await reviewPreparedWrite(await build(), confirm, build, undefined, true);
          const { txHash } = await runner.start(prepared.tx as AssembledTransaction<unknown>, () => undefined, trackReviewedWrite(tracker, prepared));
          return { txHash, effect: prepared.effect!, holder: signer.publicKey };
        },
      );
    },
    onSuccess: (_data, variables) => {
      const id = String(variables.marketId);
      void queryClient.invalidateQueries({ queryKey: stellarKeys.market(id) });
      void queryClient.invalidateQueries({ queryKey: ["stellar", "position", id] });
      void queryClient.invalidateQueries({ queryKey: ["stellar", "resolver"] });
      void queryClient.invalidateQueries({ queryKey: ["stellar", "myPositions"] });
    },
  });
  return { ...mutation, phase: runner.phase };
}

export interface UsdcTransferParams {
  to: string;
  amount: bigint;
  followUp?: { type: "unlock-daily-pass"; traceId: string; amountRaw: string };
  prepared?: PreparedUsdcTransfer;
}

export interface RedeemAllController {
  discovery: RedeemDiscovery | null;
  states: Record<string, ItemState>;
  scanning: boolean;
  running: boolean;
  restoring: boolean;
  error: string | null;
  notices: Array<{ id: string; hash?: string; error: string }>;
  scan: () => Promise<void>;
  redeemAll: (review?: PreparedWriteReview) => Promise<void>;
  restoreArchived: (review?: PreparedWriteReview) => Promise<void>;
  retryFailed: (review?: PreparedWriteReview) => Promise<void>;
  skip: (marketId: string) => void;
  cancel: () => void;
}

export function useRedeemAll(): RedeemAllController {
  const { address } = useWalletAddress();
  const guard = useWriteGuard("marketCore");
  const queryClient = useQueryClient();
  const [discoveryState, setDiscovery] = useState<RedeemDiscovery | null>(null);
  const [discoveryHolder, setDiscoveryHolder] = useState<string | null>(address);
  const [states, setStates] = useState<Record<string, ItemState>>({});
  const [statesHolder, setStatesHolder] = useState<string | null>(address);
  const [scanning, setScanning] = useState(false);
  const [running, setRunning] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notices, setNotices] = useState<Array<{ id: string; hash?: string; error: string }>>([]);
  const statesRef = useRef(states);
  const holderRef = useRef<string | null>(address);
  const runningRef = useRef(false);
  const cancelRef = useRef(false);
  const discovery = discoveryHolder === address ? discoveryState : null;
  const visibleStates = statesHolder === address ? states : {};

  useEffect(() => {
    holderRef.current = address;
    runningRef.current = false;
    cancelRef.current = true;
    let restored: Record<string, ItemState> = {};
    let restoreError: string | null = null;
    let legacyNotices: Array<{ id: string; hash?: string; error: string }> = [];
    try {
      if (address) {
        const scope: RedeemScope = {
          networkPassphrase: NETWORK_PASSPHRASE,
          marketCore: CONTRACTS.marketCore,
          holder: address,
        };
        const load = loadRedeemAllResume(scope);
        if (load.status === "ok") {
          restored = Object.fromEntries(
            Object.entries(load.resume.states).map(([id, state]) => [
              id,
              state.s === "signing"
                ? { s: "queued" as const }
                : state.s === "submitting"
                  ? {
                      s: "failed" as const,
                      error: state.hash
                        ? `Transaction ${state.hash} was submitted before this tab closed. Verify it on Stellar before retrying.`
                        : "The tab closed while the transaction was submitting. Verify the ledger before retrying.",
                    }
                  : state,
            ]),
          );
        } else if (load.status === "legacy") {
          legacyNotices = load.notices;
        } else if (load.status === "mismatch") {
          sessionStorage.removeItem(redeemAllKey(scope));
        }
      }
    } catch (cause) {
      restoreError = describeError(cause).message;
    }
    statesRef.current = restored;
    const reset = window.setTimeout(() => {
      setDiscovery(null);
      setDiscoveryHolder(address);
      setError(restoreError);
      setRunning(false);
      setScanning(false);
      setStates(restored);
      setStatesHolder(address);
      setNotices(legacyNotices);
    }, 0);
    return () => window.clearTimeout(reset);
  }, [address, NETWORK_PASSPHRASE, CONTRACTS.marketCore]);

  const commitStates = (holder: string, next: Record<string, ItemState>) => {
    if (holderRef.current !== holder) return;
    statesRef.current = next;
    setStates(next);
    setStatesHolder(holder);
    const resume: RedeemAllResume = {
      v: 2,
      networkPassphrase: NETWORK_PASSPHRASE,
      marketCore: CONTRACTS.marketCore,
      holder,
      ids: Object.keys(next),
      states: next,
    };
    try {
      saveRedeemAllResume(resume);
    } catch (cause) {
      setError(describeError(cause).message);
    }
  };

  const scan = async () => {
    setScanning(true);
    setError(null);
    try {
      const signer = guard("marketCore");
      const holder = signer.publicKey;
      const count = simulated(await marketCore().market_count());
      const result = await discoverRedeemable(holder, count);
      if (holderRef.current !== holder) return;
      const next = { ...statesRef.current };
      for (const item of result.redeemables) {
        const id = item.marketId.toString();
        const prev = next[id];
        // If discovery still reports a position as redeemable, it was not
        // redeemed in this contract — re-queue even a restored `redeemed` id.
        if (!prev || prev.s === "failed" || prev.s === "redeemed") next[id] = { s: "queued" };
      }
      setDiscovery(result);
      setDiscoveryHolder(holder);
      commitStates(holder, next);
    } catch (cause) {
      setError(describeError(cause).message);
    } finally {
      setScanning(false);
    }
  };

  const processItems = async (ids: string[], review?: PreparedWriteReview) => {
    if (runningRef.current) return;
    let signer: Signer;
    try {
      signer = guard("marketCore");
      if (holderRef.current !== signer.publicKey) {
        throw new UserFacingError({ kind: "disconnected", message: "Wait for the connected wallet to finish switching before redeeming." });
      }
    } catch (cause) {
      setError(describeError(cause).message);
      return;
    }
    const holder = signer.publicKey;
    runningRef.current = true;
    cancelRef.current = false;
    setRunning(true);
    setError(null);
    const redeemedIds: string[] = [];
    try {
      for (const id of ids) {
        if (cancelRef.current || holderRef.current !== holder) break;
        const previous = statesRef.current[id];
        if (previous?.s === "redeemed" || previous?.s === "skipped") continue;
        const marketId = BigInt(id);
        try {
          const result = await runQueuedWrite(
            signer,
            `Redeem market #${id}`,
            dedupeValue("redeem", id),
            guard,
            async ({ attempt }) =>
              redeemOnce(
                signer,
                marketId,
                () => commitStates(holder, { ...statesRef.current, [id]: { s: "signing" } }),
                review,
                attempt,
              ),
          );
          commitStates(holder, { ...statesRef.current, [id]: { s: "submitting", hash: result.txHash ?? undefined } });
          commitStates(holder, {
            ...statesRef.current,
            [id]: { s: "redeemed", payout: result.payout, hash: result.txHash },
          });
          redeemedIds.push(id);
        } catch (cause) {
          if (cancelRef.current && cause instanceof DOMException && cause.name === "AbortError") break;
          const failure = cause instanceof UserFacingError ? cause.described : describeError(cause);
          if (failure.kind === "rejected") {
            commitStates(holder, { ...statesRef.current, [id]: { s: "queued" } });
            setError(failure.message);
            cancelRef.current = true;
            break;
          }
          commitStates(holder, { ...statesRef.current, [id]: { s: "failed", error: failure.message } });
        }
      }
      if (holderRef.current === holder && redeemedIds.length) {
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: ["stellar", "markets"] }),
          queryClient.invalidateQueries({ queryKey: stellarKeys.balance(holder) }),
          ...redeemedIds.flatMap((id) => [
            queryClient.invalidateQueries({ queryKey: stellarKeys.market(id) }),
            queryClient.invalidateQueries({ queryKey: stellarKeys.position(id, holder) }),
          ]),
        ]);
      }
    } catch (cause) {
      setError(describeError(cause).message);
    } finally {
      runningRef.current = false;
      if (holderRef.current === holder) setRunning(false);
    }
  };

  const restoreArchived = async (review?: PreparedWriteReview) => {
    if (!discoveryState || runningRef.current || restoring) return;
    const archivedItems = discoveryState.redeemables.filter((r) => r.archived);
    if (archivedItems.length === 0) return;

    let signer: Signer;
    try {
      signer = guard("marketCore");
    } catch (cause) {
      setError(describeError(cause).message);
      return;
    }
    const holder = signer.publicKey;
    setRestoring(true);
    setError(null);
    try {
      const keys: xdr.LedgerKey[] = [];
      for (const item of archivedItems) {
        if (item.ttl?.position?.key) {
          keys.push(item.ttl.position.key);
        } else {
          keys.push(positionLedgerKey(item.marketId, holder));
        }
        if (item.ttl?.market?.key) {
          keys.push(item.ttl.market.key);
        } else {
          keys.push(marketLedgerKey(item.marketId));
        }
      }
      const initial = await prepareRestore(signer, keys);
      const reviewed = await reviewPreparedWrite(
        initial,
        review,
        () => prepareRestore(signer, keys),
      );
      await submitPrepared(reviewed.prepared);
      await scan();
    } catch (cause) {
      setError(describeError(cause).message);
    } finally {
      setRestoring(false);
    }
  };

  const redeemAll = async (review?: PreparedWriteReview) => {
    if (discovery?.redeemables.some((item) => item.archived)) {
      await restoreArchived(review);
    }
    const ids = (discovery?.redeemables ?? []).map((item) => item.marketId.toString());
    await processItems(ids, review);
  };

  const retryFailed = async (review?: PreparedWriteReview) => {
    const ids = Object.entries(statesRef.current)
      .filter(([, item]) => item.s === "failed")
      .map(([id]) => id);
    await processItems(ids, review);
  };

  const skip = (marketId: string) => {
    const holder = address;
    if (!holder || holderRef.current !== holder || runningRef.current) return;
    commitStates(holder, { ...statesRef.current, [marketId]: { s: "skipped" } });
  };

  const cancel = () => {
    cancelRef.current = true;
  };

  return { discovery, states: visibleStates, scanning, running, restoring, error, notices, scan, redeemAll, restoreArchived, retryFailed, skip, cancel };
}

/** SEP-41 transfer on the USDC SAC, signed by the connected wallet. */
export interface UsdcTransferParams {
  to: string;
  amount: bigint;
  review?: PreparedWriteReview;
}

export function useUsdcTransfer() {
  const guard = useWriteGuard("usdc");
  const queryClient = useQueryClient();
  const runner = useTxRunner("usdc");
  const tracker = useTxTracker();

  const mutation = useMutation({
    mutationFn: ({ to, amount, followUp, review }: UsdcTransferParams) => withPinnedRpc(async () => {
      const signer = guard("usdc");
      if (amount <= 0n) throw new UserFacingError({ kind: "contract", message: "Enter an amount greater than zero." });

      await requireUsdcTrustline(signer.publicKey);
      const initial = await prepareUsdcTransfer(signer, { to, amount });
      const { prepared } = await reviewPreparedWrite(initial, review, () => prepareUsdcTransfer(signer, { to, amount }));
      const tx = prepared.tx;

      const onHash = (hash: string) => {
        tracker.track({
          hash,
          kind: "usdc-transfer",
          holder: signer.publicKey,
          amounts: { amount: amount.toString() },
          networkPassphrase: NETWORK_PASSPHRASE,
          followUp,
        });
      };

      const parse = () => null;

      const { txHash } = await runner.start(tx as AssembledTransaction<unknown>, parse, onHash);
      if (!txHash) throw new UserFacingError({ kind: "unknown", message: "The payment was sent but no transaction hash came back." });
      return { txHash, holder: signer.publicKey };
    }),
    onSuccess: (d) => {
      queryClient.invalidateQueries({ queryKey: stellarKeys.balance(d.holder) });
    },
    onError: (error) => {
      const kind = describeError(error, "usdc").kind;
      if (kind === "rejected") addBreadcrumb("wallet", "transfer signature rejected");
      else reportError(error, { feature: "premium" });
    },
  });

  return {
    ...mutation,
    phase: runner.phase,
  };
}

// ─── Multisig (export/import XDR) ───────────────────────────────────────────

function multisigDummySigner(sourceAccount: string): Signer {
  return {
    publicKey: sourceAccount,
    signTransaction: async () => {
      throw new Error("Multisig prepare never signs. Export the XDR and collect signatures out of band.");
    },
  };
}

function newSessionId(): string {
  try {
    if (typeof crypto !== "undefined" && "randomUUID" in crypto) return crypto.randomUUID();
  } catch {
    // fall through
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function txMeta(tx: AssembledTransaction<unknown>): {
  xdr: string;
  hash: string;
  maxTime: number;
  sourceAccount: string;
  sequence: string;
  fee: string;
  quoteLedger?: number;
} {
  const built = tx.built;
  if (!built) throw new Error("The transaction must be simulated before it can be exported.");
  const bounds = built.timeBounds;
  const maxTime = bounds?.maxTime ? Number(bounds.maxTime) : 0;
  if (!maxTime) throw new Error("The prepared transaction has no expiry. Rebuild it with a validity window.");
  return {
    xdr: tx.toXDR(),
    hash: Buffer.from(built.hash()).toString("hex").toLowerCase(),
    maxTime,
    sourceAccount: built.source,
    sequence: built.sequence,
    fee: built.fee,
    quoteLedger: tx.simulation?.latestLedger,
  };
}

async function cappedTimeout(
  requested: number | undefined,
  closeTime: bigint | undefined,
  ledgerNow: number | null,
): Promise<number> {
  const want = requested ?? MULTISIG_DEFAULT_TIMEOUT_S;
  if (closeTime === undefined || ledgerNow === null) return want;
  const remaining = Number(closeTime) - Math.floor(ledgerNow) - 10;
  if (remaining < 15) {
    throw new UserFacingError({
      kind: "contract",
      code: "MarketClosed",
      message: "This market closes too soon to prepare a multisig transaction.",
    });
  }
  return Math.min(want, remaining);
}

export type MultisigPrepareInput =
  | {
      kind: "buy";
      marketId: bigint | string;
      outcome: OutcomeTag;
      collateralIn: bigint;
      slippageBps?: number;
      sourceAccount?: string;
      timeoutInSeconds?: number;
    }
  | {
      kind: "sell";
      marketId: bigint | string;
      outcome: OutcomeTag;
      shares: bigint;
      mode?: "all" | "shares";
      slippageBps?: number;
      sourceAccount?: string;
      timeoutInSeconds?: number;
    }
  | {
      kind: "redeem";
      marketId: bigint | string;
      sourceAccount?: string;
      timeoutInSeconds?: number;
    }
  | {
      kind: "transfer";
      to: string;
      amount: bigint;
      sourceAccount?: string;
      timeoutInSeconds?: number;
    };

async function resolveSellBoundsForMultisig(
  marketId: bigint,
  outcome: OutcomeTag,
  sharesInput: bigint,
  mode: "all" | "shares" | undefined,
  slippageBps: number,
  holder: string,
): Promise<{ collateralOut: bigint; maxSharesIn: bigint; shares: bigint }> {
  const view = await fetchOnChainMarketBySimulation(marketId);
  const position = simulated(await marketCore().get_position({ market_id: marketId, holder }));
  const heldShares = outcome === "Yes" ? position.yes : position.no;
  const shares = mode === "all" ? heldShares : sharesInput;
  if (shares <= 0n) {
    throw new UserFacingError({ kind: "contract", code: "InvalidAmount", message: "Enter a share amount greater than zero." });
  }
  if (shares > heldShares) {
    throw new UserFacingError({ kind: "contract", code: "InsufficientShares", message: "You don't have enough shares for this sale." });
  }
  const [rSold, rOther] = outcome === "Yes" ? [view.market.reserve_yes, view.market.reserve_no] : [view.market.reserve_no, view.market.reserve_yes];
  const feeBps = BigInt(view.market.fee_bps);
  const local = solveSellForShares(rSold, rOther, shares, feeBps);
  if ("error" in local) {
    throw new UserFacingError({
      kind: "contract",
      code: local.error === "too-small" ? "InvalidAmount" : "InsufficientLiquidity",
      message:
        local.error === "too-small"
          ? "That's too few shares to sell after fees."
          : "There isn't enough liquidity to sell that many shares.",
    });
  }
  const quoteAt = async (collateralOut: bigint) =>
    simulated(await marketCore().quote_sell({ market_id: marketId, outcome: Outcomes[outcome], collateral_out: collateralOut }));
  const confirmed = await reconcileWithQuote(local, quoteAt);
  if (confirmed.sharesIn > shares) {
    throw new UserFacingError({ kind: "contract", code: "InsufficientShares", message: "You don't have enough shares for this sale." });
  }
  const maxSharesIn = [maxIn(confirmed.sharesIn, slippageBps), heldShares].reduce((a, b) => (a < b ? a : b));
  return { collateralOut: confirmed.collateralOut, maxSharesIn, shares };
}

/** Reads on-ledger multisig config for an address (signers, thresholds, sequence). */
export function useAccountAuth(address: string | null | undefined) {
  return useQuery({
    queryKey: ["stellar", "accountAuth", address ?? ""],
    enabled: Boolean(address),
    staleTime: 15_000,
    queryFn: async (): Promise<AccountAuth> => readAccountAuth(address as string, rpcServer()),
  });
}

/** Reactive view of persisted multisig sessions (sessionStorage, public data only). */
export function useMultisigSessions() {
  const [sessions, setSessions] = useState<MultisigSession[]>(() => loadMultisigSessions());
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === null || e.key === MULTISIG_SESSIONS_KEY) setSessions(loadMultisigSessions());
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);
  const refresh = useCallback(() => setSessions(loadMultisigSessions()), []);
  const remove = useCallback(
    (id: string) => setSessions(removeMultisigSession(id)),
    [],
  );
  return { sessions, refresh, remove };
}

/**
 * Builds a long-lived, never-submitted transaction and exports its XDR.
 * Uses a 1h default window and 3% default slippage: the quote is from ledger N
 * and the trade fails with SlippageExceeded (error 12) if the price moves further.
 */
export function usePrepareMultisig() {
  const guard = useWriteGuard("marketCore");
  return useMutation({
    mutationFn: async (input: MultisigPrepareInput): Promise<MultisigSession> => {
      const coordinator = guard("marketCore");
      const sourceAccount =
        ("sourceAccount" in input && input.sourceAccount) || coordinator.publicKey;
      const requestedTimeout =
        ("timeoutInSeconds" in input && input.timeoutInSeconds) || MULTISIG_DEFAULT_TIMEOUT_S;
      const dummy = multisigDummySigner(sourceAccount);
      // A never-called signer proves the prepare path cannot submit: any
      // accidental signAndSend throws instead of touching the network.
      void dummy;

      let tx: AssembledTransaction<unknown>;
      let kind: MultisigSession["kind"];
      let contractId: string;
      let fn: string;
      let args: Record<string, string> = {};
      let closeTime: number | undefined;
      let quoteLedger: number | undefined;

      if (input.kind === "buy") {
        const slippage = input.slippageBps ?? MULTISIG_DEFAULT_SLIPPAGE_BPS;
        const id = toId(input.marketId);
        const [view, ledgerNow] = await Promise.all([fetchOnChainMarketBySimulation(id), fetchLedgerNow().catch(() => null)]);
        closeTime = Number(view.market.close_time);
        const timeout = await cappedTimeout(requestedTimeout, view.market.close_time, ledgerNow === null ? null : Number(ledgerNow));
        const quote = simulated(await marketCore().quote_buy({ market_id: id, outcome: Outcomes[input.outcome], collateral_in: input.collateralIn }));
        const minSharesOut = minOut(quote, slippage);
        tx = (await marketCore({ publicKey: sourceAccount, signTransaction: async () => { throw new Error("Multisig prepare never signs."); } }, { timeoutInSeconds: timeout }).buy(
          { trader: sourceAccount, market_id: id, outcome: Outcomes[input.outcome], collateral_in: input.collateralIn, min_shares_out: minSharesOut },
          { timeoutInSeconds: timeout },
        )) as unknown as AssembledTransaction<unknown>;
        simulated(tx);
        kind = "buy";
        contractId = CONTRACTS.marketCore;
        fn = "buy";
        args = {
          trader: sourceAccount,
          market_id: id.toString(),
          outcome: input.outcome,
          collateral_in: input.collateralIn.toString(),
          min_shares_out: minSharesOut.toString(),
        };
        quoteLedger = tx.simulation?.latestLedger;
      } else if (input.kind === "sell") {
        const slippage = input.slippageBps ?? MULTISIG_DEFAULT_SLIPPAGE_BPS;
        const id = toId(input.marketId);
        const [view, ledgerNow] = await Promise.all([fetchOnChainMarketBySimulation(id), fetchLedgerNow().catch(() => null)]);
        closeTime = Number(view.market.close_time);
        const timeout = await cappedTimeout(requestedTimeout, view.market.close_time, ledgerNow === null ? null : Number(ledgerNow));
        const { collateralOut, maxSharesIn } = await resolveSellBoundsForMultisig(
          id,
          input.outcome,
          input.shares,
          input.mode,
          slippage,
          sourceAccount,
        );
        tx = (await marketCore({ publicKey: sourceAccount, signTransaction: async () => { throw new Error("Multisig prepare never signs."); } }, { timeoutInSeconds: timeout }).sell(
          { trader: sourceAccount, market_id: id, outcome: Outcomes[input.outcome], collateral_out: collateralOut, max_shares_in: maxSharesIn },
          { timeoutInSeconds: timeout },
        )) as unknown as AssembledTransaction<unknown>;
        simulated(tx);
        kind = "sell";
        contractId = CONTRACTS.marketCore;
        fn = "sell";
        args = {
          trader: sourceAccount,
          market_id: id.toString(),
          outcome: input.outcome,
          collateral_out: collateralOut.toString(),
          max_shares_in: maxSharesIn.toString(),
        };
        quoteLedger = tx.simulation?.latestLedger;
      } else if (input.kind === "redeem") {
        const id = toId(input.marketId);
        const timeout = await cappedTimeout(requestedTimeout, undefined, null);
        tx = (await marketCore({ publicKey: sourceAccount, signTransaction: async () => { throw new Error("Multisig prepare never signs."); } }, { timeoutInSeconds: timeout }).redeem(
          { holder: sourceAccount, market_id: id },
          { timeoutInSeconds: timeout },
        )) as unknown as AssembledTransaction<unknown>;
        simulated(tx);
        kind = "redeem";
        contractId = CONTRACTS.marketCore;
        fn = "redeem";
        args = { holder: sourceAccount, market_id: id.toString() };
        quoteLedger = tx.simulation?.latestLedger;
      } else {
        if (input.amount <= 0n) throw new UserFacingError({ kind: "contract", message: "Enter an amount greater than zero." });
        const timeout = await cappedTimeout(requestedTimeout, undefined, null);
        tx = (await token.transfer(
          { from: sourceAccount, to: input.to, amount: input.amount },
          { publicKey: sourceAccount, signTransaction: async () => { throw new Error("Multisig prepare never signs."); } },
          undefined,
          { timeoutInSeconds: timeout },
        )) as unknown as AssembledTransaction<unknown>;
        simulated(tx, "marketCore");
        kind = "transfer";
        contractId = CONTRACTS.usdc;
        fn = "transfer";
        args = { from: sourceAccount, to: input.to, amount: input.amount.toString() };
        quoteLedger = tx.simulation?.latestLedger;
      }

      const meta = txMeta(tx);
      const server = rpcServer();
      const auth = await readAccountAuth(meta.sourceAccount, server);
      const threshold = requiredThreshold(tx.built as unknown as import("@stellar/stellar-sdk").Transaction, auth);
      const nonInvoker = nonInvokerAddresses(tx);
      const session: MultisigSession = {
        id: newSessionId(),
        kind,
        xdr: meta.xdr,
        hash: meta.hash,
        builtAt: Date.now(),
        maxTime: meta.maxTime,
        sourceAccount: meta.sourceAccount,
        sequence: meta.sequence,
        fee: meta.fee,
        contractId,
        fn,
        requiredThreshold: threshold,
        auth,
        quoteLedger: quoteLedger ?? meta.quoteLedger,
        ledgerSequence: tx.simulation?.latestLedger,
        nonInvoker,
        ...(closeTime !== undefined ? { closeTime } : {}),
        args,
      };
      upsertMultisigSession(session);
      return session;
    },
  });
}

export interface MultisigImportResult {
  session: MultisigSession;
  weight: number;
  signedBy: string[];
  unknown: number;
}

/** Merges an imported signed XDR into a session (any number of times) and persists it. */
export function useImportMultisig() {
  return useMutation({
    mutationFn: async ({ session, importedXdr }: { session: MultisigSession; importedXdr: string }): Promise<MultisigImportResult> => {
      const built = TransactionBuilder.fromXDR(session.xdr, NETWORK_PASSPHRASE) as import("@stellar/stellar-sdk").Transaction;
      const merged = mergeSigned(built, importedXdr.trim(), NETWORK_PASSPHRASE);
      const xdrOut = merged.toEnvelope().toXDR("base64");
      const hash = Buffer.from(merged.hash()).toString("hex").toLowerCase();
      if (hash !== session.hash) {
        throw new UserFacingError({ kind: "contract", message: "The imported transaction does not match the prepared one." });
      }
      const { weight, signedBy, unknown } = signatureWeight(merged, session.auth, NETWORK_PASSPHRASE);
      const next: MultisigSession = { ...session, xdr: xdrOut };
      upsertMultisigSession(next);
      return { session: next, weight, signedBy, unknown };
    },
  });
}

/**
 * Submits a multisig session once the on-ledger weight meets the threshold.
 * Re-reads the account sequence to catch `tx_bad_seq` early, rejects expired
 * or under-threshold sessions, submits via RPC and polls `getTransaction`.
 */
export function useSubmitMultisig() {
  const queryClient = useQueryClient();
  const tracker = useTxTracker();
  const { networkEpoch, assertNetworkCurrent } = useWalletNetwork();
  return useMutation({
    mutationFn: async ({ session }: { session: MultisigSession }): Promise<{ txHash: string; ledger: number }> => {
      const tx = TransactionBuilder.fromXDR(session.xdr, NETWORK_PASSPHRASE) as import("@stellar/stellar-sdk").Transaction;
      const hash = Buffer.from(tx.hash()).toString("hex").toLowerCase();
      if (hash !== session.hash) {
        throw new UserFacingError({ kind: "contract", message: "The session XDR no longer matches the prepared transaction. Prepare it again." });
      }
      const server = rpcServer();
      const freshAuth = await readAccountAuth(session.sourceAccount, server).catch((err: unknown) => {
        throw new UserFacingError(describeError(err), err);
      });
      const expectedSeq = (BigInt(session.sequence) - 1n).toString();
      if (freshAuth.sequence.toString() !== expectedSeq) {
        // Any other transaction from the source bumps the sequence and
        // invalidates the prepared one.
        throw new UserFacingError({
          kind: "stale-sequence",
          code: "txBadSeq",
          message: "Another transaction from this account changed the sequence. Prepare it again with a fresh quote.",
        });
      }
      const { weight, signedBy } = signatureWeight(tx, freshAuth, NETWORK_PASSPHRASE);
      const threshold = requiredThreshold(tx, freshAuth);
      if (weight < threshold) {
        throw new UserFacingError({
          kind: "bad-auth",
          code: "tx_bad_auth",
          message: `This account needs more signatures to meet its threshold (${weight}/${threshold}). Collect the remaining signatures before submitting.`,
        });
      }
      void signedBy;
      let latestClose = 0;
      try {
        const latest = await server.getLatestLedger();
        latestClose = Number((latest as unknown as { closeTime?: string | number }).closeTime ?? 0);
      } catch {
        latestClose = 0;
      }
      if (isExpiredByWallClock(session.maxTime) || (latestClose > 0 && isExpiredByLedger(session.maxTime, latestClose))) {
        throw new UserFacingError({
          kind: "expired",
          code: "tx_too_late",
          message: "This transaction expired before it was submitted. Prepare it again with a fresh quote.",
        });
      }
      if (session.closeTime !== undefined && latestClose > 0 && latestClose >= session.closeTime) {
        throw new UserFacingError({ kind: "contract", code: "MarketClosed", message: "This market has closed. Trading has stopped." });
      }
      assertNetworkCurrent?.(networkEpoch);
      const lifecycle = new TxLifecycle({
        server: () => server,
        contract: session.kind === "transfer" ? "usdc" : "marketCore",
        onHash: (txHash) => {
          tracker.track({
            hash: txHash,
            kind: session.kind === "transfer" ? "usdc-transfer" : session.kind,
            holder: session.sourceAccount,
            marketId: session.args?.market_id,
            amounts: session.args ?? {},
            networkPassphrase: NETWORK_PASSPHRASE,
            maxTime: session.maxTime,
          });
        },
      });
      const { txHash, ledger } = await lifecycle.submitSigned(tx);
      for (const key of tradeInvalidationKeys(session.args?.market_id ?? "", session.sourceAccount)) {
        void queryClient.invalidateQueries({ queryKey: key });
      }
      return { txHash, ledger };
    },
  });
}

/** True when the connected wallet is not among the account's ed25519 signers. */
export function isCoordinatorWarning(session: MultisigSession, connectedAddress: string | null): boolean {
  if (!connectedAddress) return false;
  return !session.auth.signers.some((s) => s.type === "ed25519" && s.key === connectedAddress);
}

export { isMultisigAccount };
export type { AccountAuth, MultisigSession };
