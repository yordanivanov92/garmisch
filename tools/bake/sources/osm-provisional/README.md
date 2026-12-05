# Provisional OpenStreetMap extract

A stand-in for the real frozen extract in `../osm/`, which `npm run bake:probe` writes all or nothing and which has
not completed yet: the Overpass mirror it may use failed most of its queries. `npm run bake:osm-provisional` freezes
the answers that did arrive (the download cache in `.cache/sources/osm/`) with the probe's own code: the same
queries (`tools/bake/osmQueries.ts`), the same checks, sorted keys and gzip. Every answer is trimmed to the tags the
bake reads (`OSM_TAG_KEYS` in `tools/bake/lib/osm.ts`); contact details and addresses removed. `manifest.json` has the
real manifest's shape plus `"provisional": true` and `missing`, the queries that have no answer yet.

The answers come from different snapshot dates of a stale mirror (May, June and July 2026; each answer's
`timestamp` in `manifest.json` says which), so they can disagree with each other: a lift way of one date may lack a
pylon or station node of the other. `npm run bake:features` reads this folder only while `../osm/manifest.json` is
missing or incomplete, says so in its log and in `tools/bake/reports/features.json`, and bakes the categories of the
missing queries as empty ("pending"). Once the real freeze lands, it replaces this folder and the bake is run again.

Data © OpenStreetMap contributors, available under the Open Database License (ODbL),
https://www.openstreetmap.org/copyright.
