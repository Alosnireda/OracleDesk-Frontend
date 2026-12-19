import { describe, expect, it } from "vitest";
import { ApiError } from "@/lib/api/client";
import { ScopeChangedError } from "@/lib/query/scope";
import { classifyQueryError, type QueryEnv } from "../query-state";

const env: QueryEnv = { online: true, now: () => 1_000 };
const api = (status: number, code: string, extra: { retryAfter?: number; headers?: Headers; details?: unknown } = {}) =>
  new ApiError({ code, message: code, details: extra.details }, status, extra.retryAfter, undefined, extra.headers);
const kind = (error: unknown, over: Partial<QueryEnv> = {}) => classifyQueryError(error, { ...env, ...over })?.kind;

describe("classifyQueryError", () => {
  it("returns null without an error", () => {
    expect(classifyQueryError(null, env)).toBeNull();
  });

  it("tells offline from unreachable", () => {
    const error = api(0, "BACKEND_UNREACHABLE");
    expect(kind(error)).toBe("unreachable");
    expect(kind(error, { online: false })).toBe("offline");
  });

  it("sets retryAt from a 429 Retry-After", () => {
    expect(classifyQueryError(api(429, "RATE_LIMITED", { retryAfter: 30 }), env)?.retryAt).toBe(31_000);
  });

  it("measures an HTTP-date Retry-After against the server's Date header, not the device clock", () => {
    const server = Date.now() - 10 * 60_000;
    const headers = new Headers({ Date: new Date(server).toUTCString(), "Retry-After": new Date(server + 30_000).toUTCString() });
    expect(classifyQueryError(api(429, "RATE_LIMITED", { retryAfter: 1, headers }), env)?.retryAt).toBe(31_000);
  });

  it("classifies auth, permission and missing-record errors", () => {
    expect(kind(api(401, "TOKEN_EXPIRED"))).toBe("unauthorized");
    expect(kind(api(403, "FORBIDDEN"))).toBe("forbidden");
    expect(kind(api(404, "NOT_FOUND"))).toBe("not-found");
    expect(kind(api(404, "NOT_FOUND"), { listRoute: true })).toBe("server");
  });

  it("keeps schema issue paths out of the message", () => {
    const state = classifyQueryError(api(200, "INVALID_RESPONSE", { details: [{ path: ["markets", 0, "yesPrice"] }] }), env);
    expect(state?.kind).toBe("invalid-response");
    expect(state?.message).not.toContain("yesPrice");
  });

  it("treats scope changes and aborts as cancelled", () => {
    expect(kind(new ScopeChangedError())).toBe("cancelled");
    expect(kind(new DOMException("aborted", "AbortError"))).toBe("cancelled");
  });
});
