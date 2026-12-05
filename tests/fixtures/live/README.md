# Live data fixtures

Recorded real data for the tests in `tests/unit/live/`.

Radar and weather: Deutscher Wetterdienst (DWD), CC BY 4.0, via Bright Sky

## Files

- `radar-<UTC yyyymmddThhmm>.json`: the answer of Bright Sky's radar endpoint for the box over the map
  (`https://api.brightsky.dev/radar?bbox=996,614,1035,647&format=compressed`), unchanged except that it is
  re-serialised compactly. 25 frames, 5 minutes apart; each `precipitation_5` is base64 of zlib of 40 × 34 uint16
  little-endian values, north row first, in 0.01 mm per 5 minutes.
  - `radar-20261205T0120.json`: frames 00:15–02:15 UTC on 5 December 2026, analysis time 01:15 UTC (13 measured
    frames, 12 forecast). Every frame is dry.

## Recording

    npx tsx tools/live/record.ts radar

One request per run; it adds a new file named after the time of the run and leaves older ones in place.
