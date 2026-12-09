---
"@p2pdotme/sdk": minor
---

fraud-engine: Fingerprint Pro device capture

`processBuyOrder` and `checkBuyOrder` now also identify the device with
Fingerprint Pro and send the event id to the fraud engine, which verifies it
server-side. The capture runs beside the screening and is never awaited, so
orders are never slower or blocked by it, and it reuses the screening's
signature, so the wallet is never asked to sign again. Nothing to configure: whether to
capture, the public key and region come from the engine
(`GET /fingerprint-pro/config`), and it is off until the engine turns it on.

Buy orders only (`buy_order`, `b2b_buy_order`); pay and sell orders are never
captured. New: `fraudEngine.captureDevice({ signer, trigger })` for buys placed
without `processBuyOrder`, plus standalone
`captureDevice`, `prepareDeviceCheck` and `loadDeviceCheckConfig` exports for
custom integrations. The open-source FingerprintJS path (`logFingerprint`,
`getFingerprint`) is unchanged.
