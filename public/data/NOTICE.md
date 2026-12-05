# Map data notice

`height.bin` and `meta.json` in this folder hold terrain heights for the Garmisch-Partenkirchen
area (10.94–11.21° E, 47.37–47.58° N). They were made by `tools/bake/terrain.ts` from **Terrain
Tiles by Mapzen** (Tilezen, terrarium encoding, zoom 13), served by AWS Open Data from
`s3.amazonaws.com/elevation-tiles-prod`.

Changes made: the zoom-13 tiles covering the area (about 12.9 m per sample here) were decoded,
stitched into one grid and stored as whole decimetres (16-bit). Nothing else was changed.

## Attribution

Tilezen's attribution list (github.com/tilezen/joerd, `docs/attribution.md`, "Required
attribution when using Mapzen's hosted service") asks for:

* Mapzen

and for each source used. The sources covering this area are:

* Austria terrain data © offene Daten Österreichs – Digitales Geländemodell (DGM) Österreich (released on data.gv.at; licence as listed by Tilezen: Creative Commons Namensnennung 3.0 Österreich, CC BY 3.0 AT);
* Europe terrain data produced using Copernicus data and information funded by the European Union - EU-DEM layers;
* Global ETOPO1 terrain data U.S. National Oceanic and Atmospheric Administration;
* Global GMTED2010 and SRTM terrain data courtesy of the U.S. Geological Survey.

Tilezen's full list, as published, for completeness:

```
* ArcticDEM terrain data DEM(s) were created from DigitalGlobe, Inc., imagery and
  funded under National Science Foundation awards 1043681, 1559691, and 1542736;
* Australia terrain data © Commonwealth of Australia (Geoscience Australia) 2017;
* Austria terrain data © offene Daten Österreichs – Digitales Geländemodell (DGM)
  Österreich;
* Canada terrain data contains information licensed under the Open Government
  Licence – Canada;
* Europe terrain data produced using Copernicus data and information funded by the
  European Union - EU-DEM layers;
* Global ETOPO1 terrain data U.S. National Oceanic and Atmospheric Administration
* Mexico terrain data source: INEGI, Continental relief, 2016;
* New Zealand terrain data Copyright 2011 Crown copyright (c) Land Information New
  Zealand and the New Zealand Government (All rights reserved);
* Norway terrain data © Kartverket;
* United Kingdom terrain data © Environment Agency copyright and/or database right
  2015. All rights reserved;
* United States 3DEP (formerly NED) and global GMTED2010 and SRTM terrain data
  courtesy of the U.S. Geological Survey.
```

ETOPO1, GMTED2010 and SRTM are U.S. Government works, not subject to copyright protection within
the United States. The data is provided as is, without warranty.

## Tree models

Tree models: Quaternius (CC0). The forest's spruces and bare trees (`src/forest/trees/`) are made from
Quaternius's low-poly nature models, released into the public domain (CC0 1.0); no attribution is
required, and it is given anyway.
