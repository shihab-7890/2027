# Data quality report

No candidate-month candles were available for inspection, so candidate OHLC quality checks were not run. The prior sealed archive fingerprint is `321c6cf67f9069d617472ff498224846a827031f6925f0b706a3d4f8676ffe80` and matches the documented `321c6cf67f9069d617472ff498224846a827031f6925f0b706a3d4f8676ffe80` fingerprint: True.

Not assessable for candidate periods: duplicate timestamps, missing market minutes, OHLC consistency, UTC alignment, holidays/closures, session boundaries, DST, unexpected gaps, candle completeness, and segment fingerprints. This is a data-availability limitation, not a clean-data finding. No warmup series could be assembled without the missing candidate source. No unrelated segments were bridged. Sealed cutoff preserved.
