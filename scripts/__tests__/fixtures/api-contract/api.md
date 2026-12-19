<!-- Trimmed from OracleDesk-Backend docs/api.md. -->

#### `POST /auth/challenge`

Rate-limited. Request:

```json
{ "address": "GABC…", "memo": "42" }
```

`address` must be a Stellar G… public key (or an M… muxed address, see below).
`memo` is optional and, when present, must be an unsigned 64-bit decimal
string (id `0` and `18446744073709551615` are valid).

Login identities (#46): a plain `G…` account, a `G…` account with an id
`memo`, or an `M…` muxed address (SEP-23). Muxed logins carry the sub-identity
inside the address and must not send a `memo`. The signature always comes from
the base `G…` key; the server binds the sub-identity into the challenge and
stores it with the challenge.

Response `200`:

```json
{
  "transaction": "<base64 TransactionEnvelope XDR>",
  "networkPassphrase": "Test SDF Network ; September 2015",
  "expiresAt": "2026-10-07T15:05:00.000Z"
}
```

The challenge is stored in Redis under its transaction hash with a 300 s TTL
(`AUTH_CHALLENGE_TTL_SECONDS`). At most `AUTH_MAX_OUTSTANDING_PER_ADDRESS`
unused challenges per address and `AUTH_MAX_OUTSTANDING_PER_IP` per network may
be outstanding at once (#50).

Errors: `400 INVALID_ADDRESS`, `400 INVALID_MEMO` (bad id, or a memo combined
with an `M…` address), `429 RATE_LIMITED`, `429 AUTH_IP_LIMIT`.

#### `POST /trade/copy` (auth)

Request `{ traceId: uuid, marketId: uuid, amountRaw: "10000000" }`.
Response:

```json
{
  "copyTradeId": "uuid",
  "expiresAt": "2026-10-17T03:30:00.000Z",
  "transactionPayload": {
    "contractId": "C… (market-core)",
    "onChainMarketId": "0",
    "outcome": "Yes",
    "collateralInRaw": "10000000",
    "userWallet": "G…",
    "traceReference": "bafy…"
  },
  "instructions": "Quote, then sign market_core.buy with min_shares_out from the quote. Then call PATCH /trade/copy/:id/confirm with the transaction hash."
}
```

The direction comes from the trace's edge. The server refuses when there's
no trace, the edge is zero, the market has no `onChainMarketId`
(`409 MARKET_NOT_ON_CHAIN`, `422 NO_EDGE`), the trace's registry verdict is not
`VALID` (`409 TRACE_NOT_TRUSTED` with `details.verdict`; re-read live with a
60 s cache whenever the stored check is older than `COPY_TRADE_VERDICT_MAX_AGE_SECS`),
or the user has reached the open copy trade
limit (`429 COPY_TRADE_LIMIT_REACHED` when ≥ `COPY_TRADE_MAX_PENDING` open trades exist).
Unconfirmed trades expire after `COPY_TRADE_TTL_MINUTES` (default 30).
`min_shares_out` isn't in the payload because it must come from a quote taken right before signing.

