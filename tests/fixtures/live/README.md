# Live data fixtures

Recorded real data for the tests in `tests/unit/live/`.

Radar and weather: Deutscher Wetterdienst (DWD), CC BY 4.0, via Bright Sky

Cloud base (`cloudbase-*.csv`): Deutscher Wetterdienst (DWD), CC BY 4.0, from opendata.dwd.de

Satellite cloud mask (`satellite-*.json`): EUMETSAT

## Files

- `radar-<UTC yyyymmddThhmm>.json`: the answer of Bright Sky's radar endpoint for the box over the map
  (`https://api.brightsky.dev/radar?bbox=996,614,1035,647&format=compressed`), unchanged except that it is
  re-serialised compactly. 25 frames, 5 minutes apart; each `precipitation_5` is base64 of zlib of 40 × 34 uint16
  little-endian values, north row first, in 0.01 mm per 5 minutes.
  - `radar-20261205T0120.json`: frames 00:15–02:15 UTC on 5 December 2026, analysis time 01:15 UTC (13 measured
    frames, 12 forecast). Every frame is dry.
- `weather-<UTC yyyymmddThhmm>.json`: Bright Sky `/weather` rows of the valley (Garmisch, DWD 01550) and the summit
  (Zugspitze, DWD 05792) as `{ recordedMs, observedUntilMs, valley, summit }`, each row trimmed to the fields the sky
  and the snow model read (`trimSkyRows` in `src/live/sky.ts`). `observedUntilMs` is the first forecast row's time.
  - `weather-20261205T0140.json`: 3 December 13:00 to 7 December 01:00 UTC, observed until 5 December 02:00. A strong
    inversion: valley stratus coming and going under a very dry, clear summit; an overcast summit with full sunshine
    (probably thin high cloud) on the 3rd; a quiet forecast.
  - `weather-20261105T0000.json`: 5 November 00:00 to 6 November 23:00 UTC, all observed. Valley fog (visibility
    130–960 m) under a dry, sunny summit; evening stratus; cloud arriving and the summit going into cloud late on the 6th.
  - `weather-20261119T0000.json`: 19 November 00:00 to 20 November 23:00 UTC, all observed. A front: rain in the
    valley, the summit in thick cloud at −8 °C (visibility 0–100 m at 91–95 % humidity over water).
- `cloudbase-<UTC yyyymmddThhmm>.csv`: DWD's observation file for Garmisch
  (`https://opendata.dwd.de/weather/weather_reports/poi/10963-BEOB.csv`), unchanged: the last 25 hours,
  semicolon-separated, decimal comma, `---` for missing, three header rows (names, units, German descriptions).
  - `cloudbase-20261205T0140.csv`: 4 December 01:00 to 5 December 01:00 UTC; 13 hours have a cloud base (30–380 m
    above the station).
- `satellite-<UTC yyyymmddThhmm>.json`: EUMETSAT's cloud-mask picture (layer `msg_fes:clm`, 18 × 14 pixels, north-up
  over lat 47.30–47.65, lon 10.85–11.30) as `{ timeMs, cols, rows, rgba }`, `rgba` the base64 of the decoded pixels
  (4 bytes each), `timeMs` the picture's time as the server names it. White is cloud, green (0, 192, 0) clear land.
  - `satellite-20261205T0115.json`: night. Half the pixels say cloud while both stations report a clear sky: the
    mask is not to be trusted at night over snow.
  - `satellite-20261204T1100.json`: day. Cloud only over the foreland in the north; the Garmisch valley pixel is
    clear while the valley station reported 100 % stratus 60 m above it (too small for 3 × 4.6 km pixels).

## Recording

    npx tsx tools/live/record.ts radar
    npx tsx tools/live/record.ts weather satellite
    npx tsx tools/live/record.ts weather:2026-11-19T00:00Z satellite:2026-12-04T11:00Z

One request per run and source; it adds new files named after the time of the run (or of the data asked for) and
leaves older ones in place. `weather` without a time takes the last 36 hours and 48 hours of forecast, with a time
the 48 hours from then; `satellite` without a time takes the newest picture and the cloud-base file.
