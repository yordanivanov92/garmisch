# Garmisch 3D map — design for piece 1 (the map itself)

Date: 2026-12-04
Status: awaiting approval

## Intent

One Android app that shows the Garmisch-Partenkirchen ski resort and the
Farchant valley as a single, explorable 3D winter map, good-looking enough
to sit next to Grand Mountain Adventure. Later pieces layer live weather,
crowd levels and parking on top of this map, so the map has to be accurate
(things are where they really are) and built to carry overlays.

The owner has not said what decision the app supports day to day. Working
assumption (my call): "what does the mountain look like right now, and
where should I go" — so the map must be quick to open, readable at a
glance, and usable with one hand.

## The whole project is four pieces

Each is its own design and build. This document covers piece 1 only.

1. **The 3D map and the app** (this document).
2. **Live weather**: radar-accurate rain and snow, reconstructed clouds.
3. **Crowds**: skier density and lift queues estimated from webcams.
4. **Parking**: only if a public data source exists.

Order is my proposal. Pieces 2 to 4 all draw onto the map from piece 1.

## Goals

- Real terrain. Elevation comes from survey data, no vertical exaggeration.
- Every downhill piste, lift, hut and restaurant in Garmisch-Classic and on
  the Zugspitze ski area, at its true position, with name and key facts.
- The Farchant valley floor with the cross-country tracks (loipen) around
  Farchant, on the same continuous map.
- A stylised "miniature" winter look: soft snow, crisp rock faces, chunky
  snow-capped conifers, long shadows, haze, tilt-shift blur.
- Touch navigation that feels like a map app: drag to pan, pinch to zoom,
  two-finger twist to rotate, two-finger vertical drag to tilt.
- Tap a piste, lift or hut to see a small card (name, difficulty, length,
  vertical drop, lift type).
- Works with no network. All map data ships inside the app.
- Holds 30 frames a second or better on a mid-range Android phone from
  2022 onward, with a quality setting for weaker or stronger phones.
- Every screen can be rendered and inspected in this sandbox before the
  owner sees it.

## Non-goals (for piece 1)

- Weather, clouds that mean anything, crowds, parking. Piece 1 shows a
  fixed fair-weather sky. Decorative clouds are allowed.
- Skiing or any gameplay. This is a map.
- Routing or navigation between points.
- iOS. Summer mode.
- Photographic realism, or scanned 3D models of real buildings. Buildings
  and lift stations are stylised models placed at real positions.

## Anti-goals

- A map that looks good but puts a piste or lift in the wrong place.
- A beautiful scene that stutters on the phone.
- Shipping something to the owner that has not been looked at here first.
- Requiring an account, a server of ours, or a paid API key to open the map.

## Constraints found during investigation

- **This sandbox can render the app.** Headless Chromium here supports
  WebGL2 through a software renderer. A spike rendered real terrain with
  170,000 trees, shadows and post-processing and produced screenshots.
  Software rendering is slow (about a second a frame), so it proves
  correctness and looks, not phone speed.
- **No Android emulator here by normal means.** The sandbox has no
  hardware virtualisation. The app's rendering engine on Android (the
  system WebView) is the same Chromium family as the browser used here.
- **Network is restricted.** Reachable today: npm, Maven, Gradle, the
  Copernicus 30 m elevation set and the Mapzen/AWS terrain tiles. Blocked
  until the owner approves a network change: the Android SDK download
  host, OpenStreetMap's Overpass API, the Bavarian open geodata server,
  the German weather service open data server, Open-Meteo.
- **The spike used roughly 30 m elevation data**, which is why the
  mountains look soft. Bavaria publishes a 1 m terrain model as open data
  (to be confirmed once the host is reachable). The Zugspitze summit ridge
  is the Austrian border; the far side needs a Tyrolean or Copernicus
  source.
- **The spike drew about 10 million triangles a frame.** That is far too
  many for a phone. The real app needs levels of detail.
- The repository is empty. Nothing to stay compatible with.

## Approaches considered

1. **three.js (WebGL2) inside a Capacitor Android app — chosen.** The only
   option proven to render in this sandbox, so every view can be checked
   before shipping. Same engine family as the Android WebView. The target
   look is stylised, which suits it. Trade-off: less performance headroom
   than a native engine, so triangle and draw-call budgets must be designed
   in and enforced by tests.
2. **Godot 4, native Android export.** More headroom. Rejected because the
   engine cannot be downloaded here today and software rendering of it
   here is unproven, so the builder would ship blind.
3. **Unity or Unreal.** Unity is what Grand Mountain Adventure uses.
   Rejected: neither can run here, so all building and testing would fall
   on the owner's PC.

The owner asked me to find the way; choosing option 1 is my call.

## Design

### Shape of the app

A single full-screen 3D view. Landscape and portrait both work. On top of
the view, kept minimal:

```
+--------------------------------------------------+
| [Classic] [Zugspitze] [Farchant]          [gear] |
|                                                  |
|                 3D map                           |
|                                                  |
|                         +---------------------+  |
|                         | Kandahar  (black)   |  |
|                         | 3.3 km   -920 m     |  |
|                         +---------------------+  |
| (compass)                                        |
+--------------------------------------------------+
```

- Three "fly to" buttons for the three areas.
- A compass that resets north when tapped.
- A settings sheet: quality (low, medium, high), time of day (real sun
  position by default, or a slider), labels on or off, and a diagnostics
  toggle that shows frames per second and the phone's graphics chip.
- A card that appears when something is tapped.

Colours, type and exact layout are the builder's call, within a calm,
snowy palette that does not compete with the map.

### The map area

One continuous block of terrain, roughly 20 km east-west by 23 km
north-south, covering Farchant in the north to the Zugspitze and the
Zugspitzplatt in the south, including Eibsee, Garmisch-Classic and the
town. Edges finish as a clean cut "diorama" block. Including the
Zugspitze ski area alongside Garmisch-Classic is my call: both are the
Garmisch resort.

### Where the data comes from

All data is fetched and processed once, on the build machine, by scripts
in the repository, and the results are bundled into the app. The phone
never downloads map data.

- **Elevation:** the Bavarian 1 m model for the Bavarian side, resampled
  to what the budgets allow (finer on the ski areas and around Farchant,
  coarser elsewhere). Fallback for the Austrian side and anywhere the fine
  data is missing: Copernicus 30 m. If the Bavarian server cannot be
  reached at all, the builder ships on the 30 m data and says so plainly.
- **Pistes, lifts, pylons, huts, restaurants, loipen, forest outlines,
  lakes, rivers, roads, railway, buildings:** OpenStreetMap.
- **Attribution** for both sources appears in the settings sheet.

The processing scripts must check their own output: every lift station
and piste point lands on the terrain within a small tolerance, nothing
falls outside the map, and feature counts match the source extract.

### What gets drawn

- **Terrain:** snow everywhere, rock where it is steep, colour baked from
  real slope and elevation. Drawn in tiles with levels of detail so nearby
  ground is sharp and far ground is cheap.
- **Forest:** instanced conifers placed inside real forest outlines from
  OpenStreetMap, thinning out at the tree line. Individual trees near the
  camera, cheaper stand-ins far away.
- **Pistes:** smooth groomed ribbons following the real piste lines, with
  a subtle corduroy texture and edge markers in the difficulty colour
  (blue, red, black).
- **Loipen:** thin parallel grooves along the real track lines in the
  Farchant valley, in their own colour.
- **Lifts:** cables between the real stations, pylons where OpenStreetMap
  has them (evenly spaced otherwise), with moving cabins or chairs by lift
  type. Station buildings as stylised models.
- **Huts and restaurants:** small stylised chalets with snowy roofs.
- **Town and villages:** simple extruded buildings with snowy roofs, the
  railway and main roads as thin lines. Enough to recognise the place.
- **Water:** Eibsee and other lakes as ice; the Loisach as a dark ribbon.
- **Sky and light:** sun at its real position for the current date and
  time, soft shadows, distance haze, tilt-shift blur that eases off when
  zoomed out, gentle colour grade.
- **Labels:** names for peaks, lifts, pistes and huts that appear and fade
  with zoom so the view never clutters.

Small ambient motion (moving cabins, drifting decorative clouds, sparkle
on snow) is welcome where the budget allows.

### Built to carry the later pieces

The scene exposes three hooks that pieces 2 to 4 will fill, so they do not
have to rework the map:

- a weather layer (cloud volumes, precipitation over map cells, light and
  haze settings),
- a per-piste and per-lift "busyness" value that can drive how many tiny
  skiers and queue figures are drawn,
- per-car-park status markers.

Piece 1 ships these as empty, with fair weather and no figures.

### Performance budgets

On the "medium" setting, for every camera preset: at most about 1.5
million triangles and 150 draw calls a frame, shadow map no larger than
2048, render resolution capped so the phone is not drawing more than
about 2.5 million pixels. Low and high scale these down and up. The exact
numbers are the builder's to tune; what is fixed is that budgets exist,
are measured by an automated test, and a view that breaks them fails the
build.

### How it is tested before the owner gets it

1. **Looks:** an automated script opens the app in headless Chromium at
   phone sizes (portrait and landscape), moves to a fixed list of camera
   positions, and saves screenshots. The builder looks at them. Approved
   screenshots become baselines; later changes are compared to them.
2. **Touch:** scripted pan, pinch, twist and tap gestures, checking that
   the camera ends up where expected, never goes under the ground, and
   that tapping a known piste opens the right card.
3. **Data:** the checks described under "Where the data comes from", plus
   spot checks of known facts (summit heights of Zugspitze and Alpspitze,
   the valley station heights).
4. **Budgets:** triangle and draw-call counts per camera preset, as above.
5. **The Android package:** built here with Gradle and inspected to
   confirm the app and its data are inside. Running it on Android here is
   attempted with an unaccelerated emulator as a launch-and-screenshot
   smoke test; this may prove too slow to be practical and is not
   promised.

**What cannot be tested here:** real speed and feel on a real phone's
graphics chip. That is the owner's part. The diagnostics toggle shows
frames per second and the graphics chip so one screenshot from the owner
tells the builder what to tune.

### Delivery

An installable Android package (APK) handed to the owner as a file, plus
the source in the repository on branch `ccr-ef7e0eac-y5bbr4`. Building the
package needs the owner to approve network access to the Android SDK
download host; fetching the real map data needs the OpenStreetMap and
Bavarian geodata hosts. The builder requests these when the build starts.

## Who decides it is done, and in what order

All of these are my calls.

- This is a personal app, installed directly on the owner's own phone. No
  store release, no range of devices to support. The owner's phone model
  is not yet known; until it is, budgets assume a mid-range 2022 phone.
- **First hand-over is early and plain:** terrain, trees and lighting
  only, in an installable package, so real phone speed is measured before
  the art is built on top. Work that needs only the hosts reachable today
  (renderer, 30 m terrain, test tooling) comes first, so nothing waits on
  the network approval.
- **Second hand-over is the full map** as described here.
- The builder checks every screenshot before hand-over. The owner decides
  whether the look is good enough. Piece 1 is done when the full map runs
  acceptably on the owner's phone and the owner accepts the look.
- **After sunset** the map shows a simple dusk or moonlit version of the
  same scene (cool low light, lit windows in town and huts). No separate
  night art. The time slider lets the owner go back to daylight.
- **Headroom for later pieces:** piece 1 may use at most about 70% of each
  budget on every quality level. The rest is reserved for clouds and
  figures.
- **What the hooks attach to:** busyness is per named piste and per lift.
  OpenStreetMap segments that share a name or number are grouped into one
  piste for tapping and for busyness, and the segments are kept so a later
  piece can vary density along the run. A weather cell is a 1 km square on
  the map grid, matching the rain radar.
- **The spike is not kept.** It lives outside the repository and is
  throwaway. The app and its screenshot tooling are built fresh, using
  what the spike showed.

## Left to the builder

- Project layout, build tooling, language (TypeScript expected).
- Terrain tiling scheme, level-of-detail method, file formats, how much
  the bundled data weighs (aim to keep the package under about 150 MB).
- The art: exact palette, models for trees, chalets, stations and cabins,
  shader details. The bar is the Grand Mountain Adventure look; the spike
  is a starting point, not the target.
- Label placement and decluttering rules.
- Exact budget numbers per quality level.

## Known risks

- **Phone performance** is the main one, and the one thing not measurable
  here. Mitigated by budgets, quality levels and the diagnostics readout.
- **Matching a studio game's polish.** The engine can do it; the art takes
  iteration. Expect a few rounds of screenshots and feedback.
- **OpenStreetMap gaps.** A piste or pylon may be missing or imprecise.
  The app shows what the source has; fixes go upstream or into a small
  local corrections file.
- **Data hosts stay blocked.** Then the map ships on 30 m terrain and
  without real pistes, which fails the goals. The network approval is a
  hard dependency.
