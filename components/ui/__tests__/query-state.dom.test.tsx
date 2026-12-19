import React from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api/client";
import { QueryState, type QueryStateProps } from "../query-state";

const { ensureSession, reportError } = vi.hoisted(() => ({ ensureSession: vi.fn(), reportError: vi.fn() }));
vi.mock("@/lib/contexts/WalletContext", () => ({ useWallet: () => ({ ensureSession }) }));
vi.mock("@/lib/observability/report", () => ({ reportError }));

const apiError = (status: number, code: string, retryAfter?: number) => new ApiError({ code, message: code }, status, retryAfter);

function show(error: unknown, props: Partial<QueryStateProps> = {}) {
  const refetch = vi.fn();
  const view = render(
    <QueryState query={{ isLoading: false, error, refetch, isFetching: false }} isEmpty skeleton={<p>loading</p>} {...props}>
      <p>items</p>
    </QueryState>,
  );
  return { refetch, view };
}
const button = (name: RegExp) => screen.getByRole("button", { name }) as HTMLButtonElement;

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  reportError.mockClear();
});

describe("QueryState", () => {
  it("counts down a rate limit, then re-enables retry", () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
    const { refetch } = show(apiError(429, "RATE_LIMITED", 3));
    expect(button(/try again in 3s/i).disabled).toBe(true);
    act(() => void vi.advanceTimersByTime(3000));
    expect(button(/^retry$/i).disabled).toBe(false);
    fireEvent.click(button(/^retry$/i));
    expect(refetch).toHaveBeenCalledOnce();
    expect(reportError).not.toHaveBeenCalled();
  });

  it("shows the request id and reports a server error once", () => {
    const error = new ApiError({ code: "INTERNAL", message: "boom", requestId: "abc" }, 500);
    show(error);
    expect(screen.getByRole("alert").textContent).toContain("Reference: abc");
    cleanup();
    show(error);
    expect(reportError).toHaveBeenCalledOnce();
  });

  it("offers to clear filters on a filtered empty result", () => {
    const onClearFilters = vi.fn();
    show(null, { emptyKind: "filtered", onClearFilters });
    fireEvent.click(button(/clear filters/i));
    expect(onClearFilters).toHaveBeenCalledOnce();
  });

  it("refetches when the browser comes back online", () => {
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const { refetch } = show(apiError(0, "BACKEND_UNREACHABLE"));
    expect(screen.getByRole("alert").textContent).toMatch(/offline/i);
    online.mockReturnValue(true);
    act(() => void window.dispatchEvent(new Event("online")));
    expect(refetch).toHaveBeenCalledOnce();
  });

  it("asks an unauthorized user to sign in", () => {
    show(apiError(401, "TOKEN_EXPIRED"));
    fireEvent.click(button(/sign in/i));
    expect(ensureSession).toHaveBeenCalledOnce();
  });

  it("keeps loaded items when a later request fails", () => {
    show(apiError(500, "INTERNAL"), { isEmpty: false });
    expect(screen.queryByText("items")).not.toBeNull();
    expect(screen.queryByRole("alert")).not.toBeNull();
  });
});
