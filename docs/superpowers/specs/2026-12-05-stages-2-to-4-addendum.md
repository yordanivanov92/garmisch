# Addendum: the full map, snow, and live layers (stages 2 to 4)

Date: 2026-12-05 (written overnight)
Status: decided by the builder under the owner's standing instruction
("proceed with all the possible tasks", "if you have a better suggestion,
go with that"). The owner can overturn any of it in the morning.
Extends: `2026-12-04-garmisch-3d-map-design.md`. Where the two disagree,
this one wins.

## What the owner added on the evening of 4 December

- Keep going overnight through every task that can be done; review each
  as usual; send screenshots of visual changes.
- Nothing janky or weird-looking. A visual glitch is a defect.
- Snow cover per area from real data, with melting driven by where the
  sun lands. Pistes hold more snow, and snow machines sometimes add more.
  A better suggestion is welcome. The aim is a high-quality simulation.
- Buildings in the towns as well.

## What the research found (details in the research notes)

| Need | Source | Result |
|---|---|---|
| Fine terrain, Bavaria | Bavarian survey office, 1 m and 5 m models | Works. 1 m sample reads the Alpspitze at 2627.99 m. |
| Terrain, Austrian side | Copernicus 30 m | Works. Surface model, about 13 m low on the Zugspitze. |
| 3D buildings | Bavarian survey office, building models with roof shapes | Reachable. |
| Pistes, lifts, huts, tracks, forest, water, roads | OpenStreetMap through the Kumi Overpass mirror | Works. Mirror data is from July 2026. |
| Weather history, current, forecast | German weather service through Bright Sky | Works, no key. |
| Rain radar | German weather service | Works; Bright Sky also serves it as plain numbers. |
| Snow depth measurements | Weather service (Garmisch), avalanche service stations | Garmisch works; Zugspitze station has no snow depth since February 2026; avalanche service to be probed. |
| Lift and piste status | Resort site (HTML), Intermaps | HTML works; Intermaps to be probed. |
| Parking | Resort site | Only "free" or "occupied" per car park. |
| Webcams | foto-webcam.eu, Panomax | foto-webcam.eu terms allow only showing the current image with a link and credit. Any other use needs written consent. |
| Open-Meteo | | Refuses requests from the build sandbox (daily limit on a shared address). Not used. |

Licences require visible credit: Bavarian survey office (CC BY 4.0),
OpenStreetMap contributors (ODbL), Copernicus, German weather service
(CC BY 4.0).

## Stage 2: the full map

Everything the first design listed for the second hand-over, plus:

**Terrain is rebuilt as a pyramid.** The first hand-over holds one 13 m
grid for the whole map. That cannot carry 1 m data. Stage 2 replaces it
with a quadtree of terrain tiles, each the same number of samples, at
doubling resolution: the whole map at about 10 m, and the three areas
people look at closely (Garmisch-Classic, the Zugspitze ski area with
Eibsee, Farchant and its tracks) down to about 2.5 m. Tiles load from
inside the app as the camera needs them and are dropped when memory is
tight. Neighbouring detail levels blend smoothly (no popping). The bake
uses the 5 m model for the wide map and the 1 m model for the detail
areas, with Copernicus only where Bavaria has no data. The join at the
border is blended over a few hundred metres so there is no step.

A whole-map grid at about 10 m stays in memory for logic (camera limits,
picking, the snow model).

**Things are baked with their true height.** Every lift station, pylon,
hut, building, tree and track point gets its elevation from the 1 m model
when the data is prepared, not at run time.

**Buildings** come from the survey office's 3D building models: real
footprints, real heights, real roof shapes, with snow on the roofs. All
buildings in the map area are included. Far away they are drawn as
simpler shapes. Lift stations and huts that have a name in OpenStreetMap
are highlighted versions of their real building where one exists, and a
stylised chalet where none does.

**Forest** uses real forest outlines from OpenStreetMap in place of the
first hand-over's stand-in pattern.

**Pistes** are painted onto the snow from a baked mask: groomed
corduroy, edge lines in the difficulty colour. Pistes mapped as areas
use their real outline; pistes mapped as a line get a typical width. The
same mask tells the snow model where grooming and snowmaking apply, and
tells the app what was tapped.

**Lifts** are 3D: cables, pylons at their mapped positions, cabins or
chairs that move, by lift type.

**Tracks, water, roads, railway, peaks, car parks** as in the first
design. Labels are crisp text laid over the 3D view and thinned out
automatically so they never pile up.

**The three overlay hooks** from the first design (weather layer,
busyness per piste and lift, car-park status) are added here, empty.

## Stage 3: snow

A snowpack model that runs on the phone, on a grid of about 50 m cells.

- **Weather input:** hourly observations from the Zugspitze (2962 m) and
  Garmisch (719 m) stations through Bright Sky, from 1 October to now,
  plus the forecast for the coming days. Having a summit and a valley
  station gives a measured temperature gradient for every hour, so each
  cell gets a temperature for its own altitude.
- **Build-up:** precipitation falls as snow where the cell is cold
  enough, with more precipitation higher up. Steep rock sheds snow.
- **Melt:** from air temperature plus the sunlight that actually reaches
  the cell. Sunlight depends on the sun's position, the slope's angle to
  it, cloud cover, and whether surrounding mountains shade the cell at
  that hour (horizon angles are precomputed per cell). Old snow is
  darker and melts faster than fresh snow. Forest shades the ground.
- **Pistes:** groomed snow is denser and lasts longer. Where the resort
  makes snow, the model adds machine snow on cold, dry nights until a
  base depth is reached.
- **Calibration:** modelled depth is compared with measured depth
  (Garmisch station, avalanche service stations if reachable, the
  resort's reported valley and mountain depths) and corrected so the
  model agrees with the measurements at those altitudes.
- **Webcams are not used to measure snow.** They cannot give depth, and
  the main site's terms forbid processing. This is the builder's call.
- **What you see:** the terrain shows snow depth honestly: bare grass,
  scree and forest floor where there is none, patchy edges where it is
  thin, white where it is deep. Pistes stay white longest. Trees carry
  snow only after recent snowfall. The time slider can run forward over
  the forecast to show melt and new snow.
- **Without network** the app shows the last computed state and says how
  old it is.

The model is deterministic and tested against the measured record: run
it over this season so far and compare with what the stations saw.

## Stage 4: live layers

- **Rain and snow:** the radar grid (1 km cells, 5 minutes, with the
  two-hour forecast) drawn as precipitation over the map; rain or snow
  decided by each cell's temperature from the snow model's weather input.
- **Clouds:** a reconstruction, not a measurement. Cloud amount and base
  from station observations and forecast, placement guided by satellite
  cloud images if they prove usable. Labelled as approximate.
- **Lift and piste status:** open or closed from the resort, if a
  source can be read reliably.
- **Car parks:** free or occupied, as the resort publishes.
- **Crowds:** not from foto-webcam.eu without written consent. Panomax
  terms are checked first. If no webcam source permits it, busyness is an
  estimate from time, day, weather and lift status, clearly labelled as an
  estimate, and webcams are shown as linked pictures.

## Order and hand-overs

Finish the first hand-over, then stage 2, then stage 3, then stage 4.
Each stage ends with an installable app, screenshots, and a short list of
what could not be done and why.

## Accepted costs

- The terrain rebuild in stage 2 replaces part of what the first
  hand-over built (tile layout, surface texture, tree placement input).
  Camera, sun, quality presets, interface, tests and packaging carry over.
- Phone speed is still unmeasured. Budgets and quality levels stay in
  force and every stage keeps the 70% rule until the owner reports
  numbers.
- The app grows. The bundled data target rises from 150 MB to 250 MB.

## Stage 3 decisions after the source research (5 December, overnight)

Each source below was called from the build machine and its answer read.

- **Weather comes from two stations.** Garmisch (719 m) measures
  precipitation but no sunshine; the Zugspitze (2956 m) measures sunshine
  and radiation but no precipitation. The model takes precipitation from
  the valley and scales it with height, takes measured radiation from the
  summit, and takes temperature, humidity and cloud from both, so every
  cell gets values for its own altitude. Inversions (cold valley, warm
  sunny summit) fall out of this without special handling.
- **The grid is 40 m**, not 50 m: it divides the 10 m logic grid evenly
  (512 × 640 cells).
- **Pistes are a second layer** on the same grid. A 40 m cell is wider
  than most pistes, so each cell that holds piste carries two snowpacks:
  natural ground and piste. The picture chooses between them with the
  fine piste mask.
- **Snowmaking is rule-based.** The resort publishes nothing about it.
  Where OpenStreetMap marks a piste as having snowmaking, the model makes
  snow on cold, dry nights from 1 November until a base is reached.
- **Measured depths for correction:** Garmisch (719 m) and Grainau-Eibsee
  (1008 m) daily, Osterfelder (1800 m) and Zugspitzplatt (2420 m) hourly.
  The two high stations publish only their last 25 hours, so the season's
  history at altitude is not available; the app keeps every reading it
  sees. The Zugspitze summit station stopped reporting snow depth in
  February 2026.
- **The avalanche service's own station data is not used:** its data
  server could not be reached from the build machine, and its terms ask
  for consent. The same two stations are read from the weather service's
  open files instead.
- **The resort's snow report is not read for the model.** Its mountain
  figure is the Zugspitzplatt sensor, which the open files already give.
- **Not modelled in this version:** wind moving snow, avalanches moving
  snow (steep ground simply holds little), the glacier's old ice, and
  refreezing. The picture is honest about depth; it is not a forecast of
  conditions.
- **The DWD files have no cross-origin headers**, so the phone fetches
  them through the native side of the app. Bright Sky can be fetched
  directly.

## Stage 4 findings so far

- **Rain and snow radar** works through Bright Sky: 1 km cells, every
  5 minutes, with a two-hour forecast, a few kilobytes per request.
- **Clouds:** cloud amount comes from the stations and the forecast.
  EUMETSAT serves satellite cloud pictures without a key, at 3–5 km
  detail and about 20 minutes late; usable as a hint for where clouds
  sit, not as a measurement. Its terms page could not be read from the
  build machine and must be checked before release.
- **Lift and piste status, car parks:** only the resort's own pages cover
  all three areas. They are plain web pages with all rights reserved and
  no programming interface. The app can read them as a browser would for
  the owner's personal use; publishing the app would need the operator's
  permission. Car parks are "free" or "occupied" only.
- **Webcams:** foto-webcam.eu pictures are shown unmodified with link and
  credit (18 cameras in the map area). Panomax terms could not be read;
  no automated use. Busyness is therefore a labelled estimate.
