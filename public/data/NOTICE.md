# Map data notice

The map data in this folder (terrain, buildings, map features, trees and snow) is credited in the
app's settings, under Credits. The data itself is not in git: `npm run bake:all` makes it, and
`attribution.json` beside it holds these lines:

* Terrain and 3D buildings: Bayerische Vermessungsverwaltung – www.geodaten.bayern.de, licence CC BY 4.0.
  Resampled, merged and simplified for this map.
* Pistes, lifts, huts, forest, water and roads: © OpenStreetMap contributors, ODbL.
* Terrain outside Bavaria produced using Copernicus WorldDEM-30 © DLR e.V. 2010-2014 and © Airbus Defence
  and Space GmbH 2014-2018 provided under COPERNICUS by the European Union and ESA; all rights reserved.
  The organisations in charge of the Copernicus programme by law or by delegation do not incur any
  liability for any use of the Copernicus WorldDEM-30.
* Snow at the start: modelled from station and forecast data of Deutscher Wetterdienst (DWD), CC BY 4.0,
  via Bright Sky and opendata.dwd.de.

## Tree models

Tree models: Quaternius (CC0). The forest's spruces and bare trees (`src/forest/trees/`) are made from
Quaternius's low-poly nature models, released into the public domain (CC0 1.0); no attribution is
required, and it is given anyway.
