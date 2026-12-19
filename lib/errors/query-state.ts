import { ApiError, isAuthError } from "@/lib/api/client";
import { createServerlessTranslator, currentLocale } from "@/lib/i18n";
import { ScopeChangedError } from "@/lib/query/scope";
import { userMessage } from "./display";

export type QueryErrorKind =
  | "offline" | "unreachable" | "rate-limited" | "unauthorized" | "forbidden"
  | "not-found" | "invalid-response" | "server" | "cancelled" | "unknown";

export interface QueryErrorState {
  kind: QueryErrorKind;
  /** `env.now()` timestamp after which a rate-limited request may be retried. */
  retryAt?: number;
  /** Request id the user can quote to support. */
  reference?: string;
  message: string;
}

export interface QueryEnv {
  online: boolean;
  /** Monotonic clock (`performance.now`), so a wall-clock jump cannot stretch the countdown. */
  now: () => number;
  /** Overrides the response `Date` header when converting an HTTP-date `Retry-After`. */
  serverDateMs?: number;
  /** A 404 from a list route means the backend is older than this app, not that a record is missing. */
  listRoute?: boolean;
}

const DEFAULT_RETRY_S = 30;
const MAX_RETRY_S = 900;

/**
 * Seconds to wait. An HTTP-date `Retry-After` is measured against the server's
 * own `Date` header, so a skewed device clock cannot distort it.
 */
function retrySecondsFrom(error: ApiError, serverDateMs?: number): number | undefined {
  const raw = error.headers?.get("Retry-After")?.trim();
  if (raw && !/^\d+$/.test(raw)) {
    const at = Date.parse(raw);
    const sent = serverDateMs ?? Date.parse(error.headers?.get("Date") ?? "");
    if (!Number.isNaN(at) && !Number.isNaN(sent)) return Math.ceil((at - sent) / 1000);
  }
  return error.retryAfterSeconds;
}

export function classifyQueryError(error: unknown, env: QueryEnv): QueryErrorState | null {
  if (!error) return null;
  const { name, code } = error as { name?: string; code?: string };
  if (error instanceof ScopeChangedError || name === "AbortError" || code === "SCOPE_CHANGED") {
    return { kind: "cancelled", message: "" };
  }
  if (!(error instanceof ApiError)) {
    return { kind: env.online ? "unknown" : "offline", message: userMessage(error) };
  }

  const t = createServerlessTranslator(currentLocale());
  const state = (kind: QueryErrorKind, message = userMessage(error)): QueryErrorState => ({ kind, message, reference: error.requestId });

  if (error.code === "BACKEND_UNREACHABLE") {
    return env.online ? state("unreachable", t("states.unreachable")) : state("offline", t("states.offline"));
  }
  if (error.status === 429 || error.code === "RATE_LIMITED" || error.code === "POW_REQUIRED") {
    const seconds = Math.min(Math.max(retrySecondsFrom(error, env.serverDateMs) ?? DEFAULT_RETRY_S, 1), MAX_RETRY_S);
    return { ...state("rate-limited"), retryAt: env.now() + seconds * 1000 };
  }
  if (isAuthError(error)) return state("unauthorized");
  if (error.status === 403) return state("forbidden");
  if (error.status === 404) return env.listRoute ? state("server", t("states.outOfDate")) : state("not-found");
  // Schema issue paths stay in `details`; they are reported, never shown.
  if (error.code === "INVALID_RESPONSE") return state("invalid-response", t("states.invalidResponse"));
  return state(error.status >= 500 ? "server" : "unknown");
}
