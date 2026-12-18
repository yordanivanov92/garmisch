# The map data

The baked map data the app draws is not in this repository yet. It lives under `public/data/`, which is ignored by
git apart from `public/data/NOTICE.md` (the credits): the terrain (`terrain/`, `map.json`), the buildings
(`buildings/`), the map's features (`features.json`), the forest (`landcover.zl`, `trees/`) and the snow (`snow/`).

It is made by the bake tools in this repository (`tools/bake/`, the `bake:*` scripts in `package.json`), from public
sources each script names in its header: Bavarian elevation models and LoD2 buildings, Copernicus GLO-30 elevation,
OpenStreetMap, and the weather records for the snow. In order: `bake:probe` and `bake:sources` (fetch and freeze the
sources), `bake:pyramid` (terrain), `bake:features`, `bake:buildings`, `bake:masks`, `bake:trees`, then
`bake:snow-freeze` and `bake:snow`.

Without it the app shows "Map data could not be loaded.", and the tests that read the real map (most of `npm test`
and `npm run e2e`) cannot run; the tests on the fixture map (`tests/fixtures/`) do not need it.
