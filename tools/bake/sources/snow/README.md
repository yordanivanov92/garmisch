# Frozen snow sources

The weather and the measured snow depths the snow bake (`tools/bake/snow.ts`, `npm run bake:snow`) starts the app's
snow from. Frozen once by `npm run bake:snow-freeze`; the bake reads only these files and the baked map, so two bakes
give the same bytes.

## Credit and licence

Weather and snow measurements: **Deutscher Wetterdienst (DWD)**, licensed under CC BY 4.0
(https://creativecommons.org/licenses/by/4.0/). The hourly weather was fetched through Bright Sky (`api.brightsky.dev`),
which serves DWD's observations and MOSMIX forecasts; the station files from `opendata.dwd.de`.

Changes made: the two weather files are **trimmed to the fields used** (see below); the station files are exactly as
fetched.

## Files

- `manifest.json`: for every frozen file its name, request `url`, fetch time (`fetchedAt`), size in bytes and SHA-256 as
  stored here, and whether it was trimmed; `frozenAt`, the end of the freeze, which the baked start state gives as its
  build time; `missing`, the files the freeze could not fetch or read, with the reason. The bake refuses a file whose
  size or hash no longer matches.
- `weather-01550.json` (Garmisch-Partenkirchen, 719 m) and `weather-05792.json` (Zugspitze, 2956 m): Bright Sky's
  hourly rows from 1 October of the season to the freeze plus the forecast its answer carries (to 7 days ahead, the
  window the app itself asks for), trimmed to the fields the snow model reads (`timestamp`, `temperature`, `dew_point`,
  `relative_humidity`, `precipitation`, `cloud_cover`, `solar`, `sunshine`, `wind_speed`, in Bright Sky's default
  units), one row per line; with the request `url`, `fetchedAt` and `firstForecastAt`, the first hour whose row comes
  from the MOSMIX forecast rather than an observation (null when none does).
- `tageswerte_RR_{01550,01734,02759,03307,03677}_akt.zip`: DWD's daily precipitation-station files
  (`climate_environment/CDC/observations_germany/climate/daily/more_precip/recent/`) of Garmisch-Partenkirchen,
  Grainau-Eibsee, Krün, Mittenwald-Buckelwiesen and Oberammergau; the snow depth at the morning observation.
- `{10963,Z917_,Z914_}-BEOB.csv`: DWD's hourly weather reports (`weather/weather_reports/poi/`) of
  Garmisch-Partenkirchen, Osterfelderkopf (1800 m) and Zugspitzplatt (2420 m); the snow depth of the last 25 hours.

## Re-freezing

    npm run bake:snow-freeze     # replaces these files with the season up to now
    npm run bake:snow            # bakes public/data/snow from them

The freeze asks each host at most once a second, as `garmisch-map-bake/1.0`, and sends nothing else.
