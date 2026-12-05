# Snow model fixtures

Recorded, trimmed real data for the tests in `tests/unit/snow/`.

Weather and snow measurements: Deutscher Wetterdienst (DWD), CC BY 4.0, fetched through Bright Sky (`api.brightsky.dev`)
and `opendata.dwd.de`.

## Files

- `weather-01550.json`: Garmisch-Partenkirchen (DWD 01550, 719 m), hourly.
- `weather-05792.json`: Zugspitze (DWD 05792, 2956 m), hourly.

Recorded on 5 December 2026 (00:26 UTC), from 1 October 2026 to ten days ahead. Each file holds `recordedAt`, the
request `url`, `observedUntil` (the start of the station's first hour that comes from the MOSMIX forecast rather than
an observation; the season's forcing uses the earlier of the two stations) and `rows`, the Bright Sky rows trimmed to
the fields the model reads, in Bright Sky's default units (°C, mm, %, kWh/m², km/h). `precipitation`, `solar` and
`sunshine` of a row are the totals of the 60 minutes before its timestamp.

## Re-recording

    npx tsx tools/snow/record.ts

This overwrites the files above with the season up to the day it runs (the tests' expected values, such as the
valley's precipitation sum, are those of the recording on 5 December 2026 and may need updating).
