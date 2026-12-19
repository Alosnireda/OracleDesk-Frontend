"use client";

import React, { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import { Icon, type IconName } from "@/components/ui/icon";
import { LiveRegion } from "@/components/ui/live-region";
import { useWallet } from "@/lib/contexts/WalletContext";
import { classifyQueryError, type QueryErrorKind, type QueryErrorState } from "@/lib/errors/query-state";
import { useTranslations } from "@/lib/i18n/provider";
import { reportError } from "@/lib/observability/report";
import { routes } from "@/lib/routes";

export interface QueryStateProps {
  query: { isLoading: boolean; error: unknown; refetch: () => unknown; isFetching: boolean };
  isEmpty: boolean;
  emptyKind?: "none" | "filtered" | "indexing";
  /** Shown when `emptyKind` is "none". */
  emptyLabel?: string;
  onClearFilters?: () => void;
  skeleton: React.ReactNode;
  /** Set for list endpoints; see `QueryEnv.listRoute`. */
  listRoute?: boolean;
  /** Route name attached to error reports. */
  route?: string;
  children: React.ReactNode;
}

const ICONS: Record<Exclude<QueryErrorKind, "cancelled">, IconName> = {
  offline: "cloud_off",
  unreachable: "cloud_off",
  "rate-limited": "hourglass_top",
  unauthorized: "lock",
  forbidden: "block",
  "not-found": "search_off",
  "invalid-response": "warning",
  server: "error",
  unknown: "error",
};
/** Offline, rate limits and 404s are expected conditions, not bugs. */
const REPORTED = new Set<QueryErrorKind>(["server", "invalid-response", "unknown"]);
const reported = new WeakSet<object>();
const monotonicNow = () => performance.now();
const BUTTON = "mt-4 px-4 py-2 bg-primary text-white rounded-lg font-label-caps text-label-caps disabled:opacity-60";

function subscribeOnline(listener: () => void) {
  window.addEventListener("online", listener);
  window.addEventListener("offline", listener);
  return () => {
    window.removeEventListener("online", listener);
    window.removeEventListener("offline", listener);
  };
}

export function QueryState({ query, isEmpty, emptyKind = "none", emptyLabel, onClearFilters, skeleton, listRoute, route, children }: QueryStateProps) {
  const t = useTranslations();
  const online = useSyncExternalStore(subscribeOnline, () => navigator.onLine, () => true);
  const { error, refetch, isLoading } = query;
  // Classified once per error, so a re-render never restarts the countdown.
  const state = useMemo(
    () => classifyQueryError(error, { online, listRoute, now: monotonicNow }),
    [error, online, listRoute],
  );

  useEffect(() => {
    if (!error || typeof error !== "object" || !state || !REPORTED.has(state.kind) || reported.has(error)) return;
    reported.add(error);
    reportError(error, { route });
  }, [error, state, route]);

  const offline = state?.kind === "offline";
  useEffect(() => {
    if (!offline) return;
    const retry = () => void refetch();
    window.addEventListener("online", retry);
    return () => window.removeEventListener("online", retry);
  }, [offline, refetch]);

  if (isLoading) return <>{skeleton}</>;

  if (state && state.kind !== "cancelled") {
    const panel = <ErrorPanel state={state} fetching={query.isFetching} onRetry={() => void refetch()} />;
    // A later page failing must not hide the items already loaded.
    return isEmpty ? panel : <>{children}{panel}</>;
  }
  if (!isEmpty) return <>{children}</>;
  if (state) return <>{skeleton}</>;

  // Offline, a query pauses without an error: don't call that an empty result.
  const message = !online ? t("states.offline")
    : emptyKind === "filtered" ? t("states.emptyFiltered")
    : emptyKind === "indexing" ? t("states.indexing")
    : emptyLabel ?? t("states.empty");
  return (
    <div className="text-center py-12 bg-surface-container-low rounded-xl border border-outline-variant text-on-surface-variant">
      <p>{message}</p>
      {online && emptyKind === "filtered" && onClearFilters && (
        <button type="button" onClick={onClearFilters} className={BUTTON}>{t("states.clearFilters")}</button>
      )}
      <LiveRegion message={message} />
    </div>
  );
}

function ErrorPanel({ state, fetching, onRetry }: { state: QueryErrorState; fetching: boolean; onRetry: () => void }) {
  const t = useTranslations();
  return (
    <div className="text-center py-12 bg-surface-container-low rounded-xl border border-error/20">
      <Icon name={ICONS[state.kind as keyof typeof ICONS]} className="text-error text-4xl mb-4" />
      {/* Only the message is an alert, so the ticking countdown is not re-announced. */}
      <div role="alert">
        <p className="text-on-surface-variant font-medium">{state.message}</p>
        {state.reference && (
          <p className="mt-2 text-sm font-data-mono text-on-surface-variant">{t("states.reference", { reference: state.reference })}</p>
        )}
      </div>
      {state.kind === "unauthorized" ? (
        <SignInButton />
      ) : state.kind === "not-found" ? (
        <Link href={routes.markets()} className={`inline-block ${BUTTON}`}>{t("states.goToMarkets")}</Link>
      ) : (
        <RetryButton key={state.retryAt} retryAt={state.retryAt} fetching={fetching} onRetry={onRetry} />
      )}
    </div>
  );
}

/** Separate so only the unauthorized state reads the wallet context. */
function SignInButton() {
  const t = useTranslations();
  const { ensureSession } = useWallet();
  return <button type="button" onClick={() => void ensureSession()} className={BUTTON}>{t("states.signIn")}</button>;
}

/** Owns the countdown, so a tick re-renders the button and not the list. */
function RetryButton({ retryAt, fetching, onRetry }: { retryAt?: number; fetching: boolean; onRetry: () => void }) {
  const t = useTranslations();
  const remaining = () => (retryAt === undefined ? 0 : Math.max(0, Math.ceil((retryAt - performance.now()) / 1000)));
  const [seconds, setSeconds] = useState(remaining);
  const waiting = seconds > 0;

  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => setSeconds(remaining()), 1000);
    return () => clearInterval(timer);
    // `retryAt` is fixed for this instance (it keys the component).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [waiting]);

  return (
    <button type="button" onClick={onRetry} disabled={waiting || fetching} className={BUTTON}>
      {waiting ? t("states.retryIn", { seconds }) : fetching ? t("states.retrying") : t("states.retry")}
    </button>
  );
}
