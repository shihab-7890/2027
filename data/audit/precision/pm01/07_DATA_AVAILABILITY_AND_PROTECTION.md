# Data availability and protection

PM-01 uses prior artifacts only for architecture and cache verification. It does not load market candles.

Approved development periods: Jan–Feb 2025; Jan–Apr 2026; Aug 2026; Dec 2026 through Dec 29 UTC. The established source is the sealed Finage XAUUSD M1 export with SHA-256 `321c6cf67f9069d617472ff498224846a827031f6925f0b706a3d4f8676ffe80`. Prior segment/warmup rules are retained by existing research runners. No segment bridging or synthetic candles are allowed.

Reserved candidate periods remain May, June, September and October 2026. Phase 12 inventory reported May/June/September/October missing from its canonical local M1 store. The later journal/registry outputs do not establish clean independence for all four; treat them as reserved until a metadata-only provenance audit is completed. No candle values were accessed. No retrieval, API call, credential read, purchase or external order occurred.

All code must reject observations at or after `2026-12-30T00:00:00Z`. The PM-01 smoke run uses a timestamp before this cutoff and no bars. Reserved data must not be loaded merely because a file or trade summary exists; source provenance and prior inspection coverage must first be established.
