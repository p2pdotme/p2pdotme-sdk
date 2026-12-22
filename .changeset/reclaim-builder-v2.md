---
"@p2p-foundation/sdk": minor
---

zkkyc: opt-in Reclaim Builder (`api: "v2"`) for `createReclaimFlow`

Reclaim is retiring the legacy app flow. `createReclaimFlow` takes a new optional
`api: "v1" | "v2"` param; the default stays `"v1"`, so existing callers change nothing.
Any other `api` value fails with `VALIDATION_ERROR`.

With `api: "v2"` the flow uses reclaim-session-service's `/v2/reclaim/sessions` routes:
it creates the session there (same body as `/v1`), `requestUrl` is Builder's
`verificationUrl`, `start()` navigates the current tab to it and polls the service for
the result, and resuming with `sessionId` polls only. Proofs go through the same GitHub
check and `transformForOnchain`, and `ReclaimProofResult` is unchanged.

v2 polls no faster than every 4000 ms and waits out rate limits (`Retry-After`), reporting
them as a new `rate_limited` status. It gives up with `RECLAIM_SESSION_ENDPOINT_FAILED`
after about 2 minutes of consecutive network errors or 5xx, or at once on a response
that isn't the expected JSON, and with `RECLAIM_SESSION_EXPIRED` once the session's
`expiresAt` is 2 minutes past. A second `start()` while polling returns the same result.

New error codes for v2 outcomes: `RECLAIM_VERIFICATION_REJECTED`,
`RECLAIM_VERIFICATION_CANCELLED`, `RECLAIM_SESSION_EXPIRED`. A v2 `error` maps to
`RECLAIM_PROOF_GENERATION_FAILED` and an unknown session to `RECLAIM_SESSION_NOT_FOUND`.
