# Snow model fixtures

Recorded, trimmed real data for the tests in `tests/unit/snow/`.

Weather and snow measurements: Deutscher Wetterdienst (DWD), CC BY 4.0, fetched through Bright Sky (`api.brightsky.dev`)
and `opendata.dwd.de`.

## Files

- `weather-01550.json`: Garmisch-Partenkirchen (DWD 01550, 719 m), hourly.
- `weather-05792.json`: Zugspitze (DWD 05792, 2956 m), hourly.
- `daily-{01550,01734,02759,03307,03677}.json`: measured snow depth (cm) at the morning observation (06:00 UTC) of
  Garmisch-Partenkirchen (719 m), Grainau-Eibsee (1008 m), Krün (873 m), Mittenwald-Buckelwiesen (983 m) and
  Oberammergau (832 m), from the season start, read from DWD's daily precipitation-station files
  (`climate/daily/more_precip/recent/tageswerte_RR_{id}_akt.zip`, column `SH_TAG`; missing days left out).
- `poi-{10963,Z917_,Z914_}.json`: measured snow depth (cm), hourly, of Garmisch-Partenkirchen (719 m), Osterfelderkopf
  (1800 m) and Zugspitzplatt (2420 m), from DWD's POI weather reports (`weather/weather_reports/poi/{id}-BEOB.csv`,
  column `total_snow_depth`). These files hold only the last 25 hours, so there is no season-long series above
  about 1000 m: these are the 25 hours before the recording.
- `raw/tageswerte_RR_01550_akt.zip`, `raw/Z914_-BEOB.csv`: two of those files exactly as fetched, for the parsers' tests.

The weather was recorded on 5 December 2026 (00:26 UTC), from 1 October 2026 to ten days ahead; the snow depths on
5 December 2026 (01:22 UTC): the daily files then ran to 3 December, the hourly ones to 5 December, 00:00 UTC.
The weather files hold `recordedAt`, the request `url`, `observedUntil` (the start of the station's first hour that
comes from the MOSMIX forecast rather than an observation; the season's forcing uses the earlier of the two stations)
and `rows`, the Bright Sky rows trimmed to the fields the model reads, in Bright Sky's default units (°C, mm, %, kWh/m², km/h). `precipitation`, `solar` and
`sunshine` of a row are the totals of the 60 minutes before its timestamp.

Each snow-depth file holds `recordedAt`, the request `url`, the station key, name and height, and `readings`
(`at`, UTC, and `depthCm`).

## Re-recording

    npx tsx tools/snow/record.ts             # everything
    npx tsx tools/snow/record.ts weather     # only the weather files
    npx tsx tools/snow/record.ts readings    # only the snow depths and the raw samples

This overwrites the files it records with the season up to the day it runs (the tests' expected values, such as the
valley's precipitation sum and the season check's numbers, are those of the recordings on 5 December 2026 and may need
updating).
