import React from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api/client";
import MarketsPageClient from "../page-client";

const error = new ApiError({ code: "INTERNAL", message: "unavailable" }, 503);
vi.mock("@/lib/hooks/useMarkets", async (original) => ({
  ...(await original<object>()),
  useInfiniteMarkets: () => ({ data: undefined, isLoading: false, error, refetch: vi.fn(), isFetching: false }),
}));
vi.mock("@/lib/hooks/useStellar", async (original) => ({
  ...(await original<object>()),
  useOnChainMarkets: () => ({ markets: [], isLoading: false }),
}));
vi.mock("@/lib/realtime/RealtimeProvider", async (original) => ({
  ...(await original<object>()),
  useRealtimeSubscription: () => {},
  useProvisionalPrice: () => undefined,
}));
vi.mock("@/lib/realtime/useBurst", () => ({ useBurstFeed: () => ({ rows: [], pausedProps: {} }) }));
vi.mock("@/lib/observability/report", async (original) => ({ ...(await original<object>()), reportError: vi.fn() }));
vi.mock("@/components/ui/filter-bar", () => ({ FilterBar: () => null }));

afterEach(cleanup);

describe("MarketsPageClient (Issue #484)", () => {
  it("shows the typed server state for a 503", () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MarketsPageClient />
      </QueryClientProvider>,
    );
    expect(screen.getByRole("alert")).not.toBeNull();
    expect(screen.getByRole("button", { name: /retry/i })).not.toBeNull();
    expect(screen.queryByText("Failed to load markets.")).toBeNull();
  });
});
