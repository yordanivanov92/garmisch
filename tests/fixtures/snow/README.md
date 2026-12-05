# Snow model fixtures

Recorded, trimmed real data for the tests in `tests/unit/snow/`.

Weather and snow measurements: Deutscher Wetterdienst (DWD), licensed under CC BY 4.0
(https://creativecommons.org/licenses/by/4.0/), fetched through Bright Sky (`api.brightsky.dev`) and
`opendata.dwd.de`. The files below are trimmed (shortened) from DWD's data as each entry says; the two files under
`raw/` are not.

## Files

- `weather-01550.json`: Garmisch-Partenkirchen (DWD 01550, 719 m), hourly; trimmed to the fields the model reads.
- `weather-05792.json`: Zugspitze (DWD 05792, 2956 m), hourly; trimmed to the fields the model reads.
- `daily-{01550,01734,02759,03307,03677}.json`: the daily observations of Garmisch-Partenkirchen (719 m),
  Grainau-Eibsee (1008 m), Krün (873 m), Mittenwald-Buckelwiesen (983 m) and Oberammergau (832 m), trimmed to the days
  from the season start and to the columns below, read from DWD's daily precipitation-station files
  (`climate/daily/more_precip/recent/tageswerte_RR_{id}_akt.zip`): snow depth and new-snow depth (cm, columns
  `SH_TAG`, `NSH_TAG`) at the morning observation (06:00 UTC of the day), and the precipitation (mm, `RS`) and its form
  (`RSF`: 0 none, 4 unknown, 6 rain, 7 snow, 8 mixed) of the measuring day that starts then (05:51 UTC of the day to
  05:50 UTC of the next). Missing values are `null`.
- `poi-{10963,Z917_,Z914_}.json`: measured snow depth (cm), hourly, of Garmisch-Partenkirchen (719 m), Osterfelderkopf
  (1800 m) and Zugspitzplatt (2420 m), from DWD's POI weather reports (`weather/weather_reports/poi/{id}-BEOB.csv`,
  column `total_snow_depth`). These files hold only the last 25 hours, so there is no season-long series above
  about 1000 m: these are the 25 hours before the recording.
- `raw/tageswerte_RR_01550_akt.zip`, `raw/Z914_-BEOB.csv`: two of those files exactly as fetched, for the parsers' tests.

The weather was recorded on 5 December 2026 (00:26 UTC), from 1 October 2026 to ten days ahead; the hourly snow
depths on 5 December 2026 (01:22 UTC, to 5 December, 00:00 UTC) and the daily files at 01:42 UTC (to 3 December).
The weather files hold `recordedAt`, the request `url`, `firstForecastAt` (the timestamp of the station's first row
that comes from the MOSMIX forecast rather than an observation; the season's forcing uses the earlier of the two
stations, and its observations end an hour before it, as that row holds the totals of the hour before it) and `rows`,
the Bright Sky rows trimmed to the fields the model reads, in Bright Sky's default units (°C, mm, %, kWh/m², km/h).
`precipitation`, `solar` and `sunshine` of a row are the totals of the 60 minutes before its timestamp.

Each snow-depth file holds `recordedAt`, the request `url`, the station key, name and height, and `readings`
(`at`, UTC, and `depthCm`; in the daily files also `newSnowCm`, `precipMm` and `precipForm`).

## Re-recording

    npx tsx tools/snow/record.ts             # everything
    npx tsx tools/snow/record.ts weather     # only the weather files
    npx tsx tools/snow/record.ts daily       # only the daily station files and their raw sample
    npx tsx tools/snow/record.ts poi         # only the hourly POI snow depths and their raw sample

This overwrites the files it records with the season up to the day it runs (the tests' expected values, such as the
valley's precipitation sum and the season check's numbers, are those of the recordings on 5 December 2026 and may need
updating).

## `start/`: the fixture map's snow start

The frozen sources the fixture map's snow start is baked from (`tests/fixtures/makeFixtures.ts` runs the snow bake,
`tools/bake/snow.ts`, on the fixture map with them; no network). The same files and manifest as the real freeze in
`tools/bake/sources/snow/` (see its README for every file), cut from the freeze of 5 December 2026 (06:13 UTC) by

    npx tsx tools/bake/snow.ts cut --from 2026-11-24T00:00:00Z --forecast-hours 48 --out tests/fixtures/snow/start

that is, the weather rows from 24 November 2026 to 48 hours after each station's first forecast hour (trimmed to the
fields the model reads), and the station files exactly as fetched. The fixture's snow starts from none on 24 November,
before the season's first big snowfall (26/27 November); the bake lists that in its `provisional`.
