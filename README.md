# Your Place

**Type any address and get the area around it as a 3D architect’s model: the real terrain underneath,
every building standing on top. Save a poster or a watertight STL to 3D print it. Free, no account,
works on your phone.**

**[Open Your Place →](https://yourplace3d.github.io/3d-city/)** · [How it works](https://yourplace3d.github.io/3d-city/about/) · [Changelog](CHANGELOG.md)

<p>
  <img src="public/screenshot.jpg" alt="Your Place showing Stuttgart as a 3D model on its valley terrain, with the settings panel open" width="73%" />
  <img src="public/screenshot-phone.jpg" alt="Your Place on a phone, showing Lisbon’s hills and the river Tagus" width="24%" />
</p>

## What you can do

- **Search anything:** an address, a street, a village, a postcode or `lat, lon`, or use your location.
  Postcode and county results land on their village, not in a field.
- **See it in 3D:** any square from 300 m to 4 km around it, in 100 m steps, with terrain you can exaggerate (1×–5×) and contour lines.
  The ground is one plain colour, or with “Landscape” it takes the colours and the shading of a printed relief
  map from the place's real heights: green-beige lowlands, olive-khaki, a warm orange-tan and grey-brown higher up,
  grey rock on steep faces, clear blue water, and on mountains snow above a snow line you can move
  (never on a town or village: there is no snow where there are no mountains).
  Buildings stand at their mapped height; where none is mapped the app estimates it and says how many.
  Show them in white, grey, sand or dark, or coloured by height (yellow through magenta to indigo, never
  green or light blue, so they don't look like parks or water).
- **Find a house:** slide the plate, tap a building to pin it, and “Centre here” to rebuild the square around it,
  or double-tap / double-click a spot to load the area there in one go.
- **Correct a building:** tap it, then “Height and roof”: set its height with a slider (metres and floors) and
  give it a flat, gabled, hipped or pyramid roof; a gabled roof can be turned. The model, the poster, the
  3D print and the share link follow, and the correction is remembered on that device. The map itself
  stays as it is; a link next to the controls opens the
  [OSM Simple 3D Editor](https://github.com/felispimeja/osm-simple3d-editor) at the same spot for those
  who want to correct it for everyone.
- **In your language:** English, Spanish, Portuguese (Brazil) or German, from the browser's language or the picker in
  the settings. Share links carry no language, so each visitor sees their own.
- **Share it:** the link opens the same view with the same house pinned and your corrected buildings. It holds coordinates, never the address you typed.
- **Keep it:** download a poster image with the place name and coordinates (both can be replaced): the 3D view as
  you see it, or a flat street map of the square in warm, ink or night colours, with bold main roads, fine side
  streets and your pinned building marked. Or an STL file to 3D print
  (10, 15 or 20 cm wide; 2 km on 15 cm is 1:13,300), in one piece or in up to 8 × 8 tiles that fit your
  print bed. For painting, water sits 1 mm below the land, parks and woods (0.6 mm) can stand above it,
  and roads can stand 0.4 mm above it or be cut 0.6 mm into it. Every exported shell is checked to be
  watertight. For multi-material printers, save it in colour instead: a 3MF already painted, by default
  1 ground, 2 buildings and title, 3 roads, 4 water; parks and woods are a part of their own, and each
  part's filament can be changed (1 to 5). Level roads are painted flush.
- **Go bigger, square by square:** "Make a bigger map from several squares" fixes the area, print
  size and terrain, and an arrow pad loads the square next door. Every square's print measures from
  one shared base, so the pieces meet exactly at the edges; "Download the whole map" saves 2 × 2 or
  3 × 3 squares in one ZIP, as STL or in colour.

## Controls

| | Touch | Mouse | Keyboard (model focused) |
| --- | --- | --- | --- |
| Turn and tilt | one finger | drag | arrow keys |
| Slide | two fingers | right-drag or Shift-drag | Shift + arrow keys |
| Zoom | pinch | wheel | + / − |
| Move the pin | tap a building or the ground | click | — |
| Load the area there | double-tap | double-click | — |
| North up / reset | compass / reset buttons | | N / 0 |

## Run it yourself

```bash
npm install
npm run dev        # http://localhost:5173
npm run build      # static site in dist/ — host it anywhere (relative paths)
npm test           # unit tests (vitest)
npm run e2e        # build + headless-browser test (needs Playwright), screenshots in e2e/out/
```

It is a static TypeScript app on three.js with no server and no API keys: the browser fetches map
tiles, terrain and address search straight from free public services.

**Deploys.** `.github/workflows/pages.yml` runs the unit tests, builds, and publishes `dist/` to
GitHub Pages on every push to `main`. One-time setup: **Settings → Pages → Build and deployment →
Source: GitHub Actions**. To publish a release, add its section to [CHANGELOG.md](CHANGELOG.md),
then run the **Release** workflow from the Actions tab with the version number (or push a tag such
as `v1.0.1`). It creates the tag and a GitHub release with that version’s notes.

**Own domain.** Point a DNS `CNAME` record (e.g. `3d.example.com`) at `yourplace3d.github.io`, enter the
domain under **Settings → Pages → Custom domain**, and change `SITE_URL` in `vite.config.ts` (or set
the `SITE_URL` environment variable in the build) so canonical links, preview images and the sitemap
use it.

## How it works

```
search ─▶ geocode (Photon / Nominatim)
            │
            ▼
   ┌── terrain tiles (Terrarium PNG, AWS) ──▶ N×N height grid ──▶ terrain mesh + plinth     ─┐
   ├── vector tiles (OpenFreeMap): buildings with heights ──▶ one merged extruded mesh      ├─▶ three.js scene
   └── vector tiles: roads/water/green/sea ──▶ canvas texture draped on the terrain         ─┘
                                           └▶ sea polygons → flatten to 0 m
       (Overpass API only when the tiles fail: raw OSM, height rule, coastline flood fill)
```

- `src/geo/` — data: projection, polygon utilities, terrain tiles, Overpass queries and parsing,
  the height rule, coastline sea fill, geocoding, an IndexedDB cache for Overpass responses.
- `src/scene/` — rendering: terrain + plinth, merged building mesh, the draped map-layer texture,
  the Landscape ground under it (`landscape.ts`: colours from the height grid), shader patches
  (contour lines, the relief shading of the Landscape ground, contact darkening), the viewer
  (camera, lights, controls, export).
- `src/ui/` — search combobox, loading status, poster composition. `src/main.ts` wires it together.
- `src/export/` — what leaves the app as a file: the print (STL, colour 3MF, tiles, roads, water) and
  the street map of the map poster.

Design notes:

- **Exaggeration applies to terrain only.** Each building vertex keeps its ground elevation and its
  height above ground, so moving the slider re-evaluates `y = (ground − ref) × ex + height` without
  rebuilding geometry; contour lines are computed per fragment from the real elevation.
- **Map layers are a texture, not geometry.** Rasterising roads/water/green into one canvas keeps
  them glued to the terrain at any exaggeration and costs no triangles; toggling a layer is a redraw.
- **The Landscape ground is a picture of the heights, and the 3D view shades it.** For every pixel
  the height grid gives a colour by metres above sea level (absolute, not stretched over each
  square), rock by the real slope, and snow above the snow line, less of it on steep faces. The
  picture is drawn into the map-layer canvas in place of the plain fill, under water, roads and the
  70 % see-through parks and woods, so it costs no triangles and the poster gets it for free. It is
  painted again only when the heights change (the sea is levelled, roofs are taken out of the
  ground) or the snow line moves. Painting takes 0.04–0.07 s for 1024 × 1024 px (phones, and squares
  up to 2.5 km) and 0.11–0.13 s for the largest picture, 1536 × 1536 px, in the browser test; with
  the processor slowed four times, 0.3–0.4 s for the largest.

  Light and shade are not in the picture. In this look the ground's material lights the surface
  evenly and then shades it as a relief map is shaded (`materials.ts`): a hillshade from the
  north-west at 45°, worked out for every point that is drawn, up to 34 % darker on slopes turned
  from the light and up to 12 % lighter on slopes that face it. So the shading lies on everything
  painted on the ground (woods, roads, a lake in a valley) and follows the exaggeration slider at
  once, with nothing to repaint. And nothing is shaded twice: the scene's sun stands in the same
  place, but it no longer lights this ground slope by slope, and neither the ground nor the plinth's
  walls throw shadows in this look, so a mountainside never falls into one flat shadow. Buildings
  and the pin still throw theirs; on ground turned from the light those fade out, since the sun
  would not reach it. The plain ground is lit and shadowed as before.

  The colours are those of a printed relief map. They get darker with height and stay clear of the
  water's blue, so the heights don't rest on telling green from red.
- **Snow is for mountains.** Buildings are white by default, and nobody wants white ground between
  white houses, on screen or in a print. So the snow line keeps clear of them (`snowRange` in
  `landscape.ts`). It begins where snow usually stays all year at the latitude. It cannot be set
  lower than 150 m above the highest houses of a village, on the slider's next 100 m step; snow
  comes in over a band of 150 m, so the white begins at least 75 m above them. A village is 20
  buildings within 100 m of height, which also follows the upper edge of a town up a slope; fewer
  are huts, farms on their own or a lift station, and may stand in snow. A place whose highest
  ground does not reach its lowest line has no snow and no snow slider: every town in the lowlands.
  Buildings up where the snow begins (a summit station) stay in it, unless there are 200 or more:
  no town stands in lasting snow, so there the line begins above the town instead (the high
  plateaus of Tibet and the Andes, too dry for the snow their latitude suggests). Until a place's
  buildings have arrived, the line cannot be set lower than it begins.

  With the real map, in squares of 2 or 4 km: Stuttgart, Hamburg, Lisbon, Innsbruck, Tromsø, La Paz
  and Cusco have no snow slider. Zermatt's goes down to 2,000 m (2 km; its houses reach 1,774 m)
  or 2,500 m (4 km, clear of the hamlets above the village), Chamonix's to 1,500 m, Davos's to
  2,200 m, Grindelwald's to 1,700 m. On the Matterhorn, the Gornergrat and the Zugspitze it goes
  down to 1,000 m: their few buildings are huts and stations.
- **The sea comes from coastlines, not elevation.** Terrain tiles report harbour water as ~0 m while
  polders sit below sea level, so elevation can't tell them apart. OSM coastlines (land on the left)
  are rasterised and the sea side flood-filled, then checked against the terrain before use.
- **Rural searches land on the village, not in a field.** Geocoders place a postcode or
  administrative area at the middle of its area — for rural postcodes that is open country between
  villages. Such results are resolved to the settlement the geocoder names for them, and a square
  with fewer than 10 buildings offers the nearest village or town outside it ("Kleinfelde is 2.0 km
  north-east — Go to Kleinfelde").
- **The print is a union of closed shells.** The STL holds a terrain block (height grid on top,
  side walls, flat base) and one closed prism per building that starts inside the block. Slicers
  union overlapping shells, so a building on a slope is exactly "the part above ground" without any
  boolean geometry in the browser. Scale is the print width over the square (15 cm for 2 km is
  1:13,300); buildings keep their real height at that scale, the terrain uses the on-screen
  exaggeration, and the base is 3 mm under the lowest point.
- **Every shell is closed, and no two shells touch.** Map data is messy, so each footprint is
  cleaned (repeated points, points on straight walls, hairline spikes), checked (simple rings,
  courtyards clear of the outer wall, a roof triangulation whose boundary is exactly the walls'
  top edges) and repaired with a polygon union when needed. Buildings cut by tile edges are joined
  again, and every building is inset by about 0.01 mm so terraced houses and stacked building
  parts never share a point (slicers close gaps that small). An outline that cannot be repaired is
  left out, and the dialog says so. Checked with trimesh on live data for Stuttgart 2 and 4 km,
  Barcelona's Eixample, Berlin courtyards, Hong Kong and a village: 38,692 shells, all watertight
  and outward-facing; one Barcelona building was left out.
- **Raised roads are their own pieces, not carved into the terrain.** The height grid's points are
  4–10 m apart, coarser than most roads, so a road in the grid would be a soft groove. Instead each
  road is cut into short pieces wherever the ground under it bends; each piece is a closed shell whose
  top follows the printed terrain (the same two triangles per grid cell) 0.4 mm up and whose floor is
  buried in the block. Corners up to 90° are mitred, sharper ones get an octagon, and pieces overlap
  slightly instead of sharing faces. Roads thinner than 0.3 mm at true scale are left out, the rest
  are at least 0.5 mm wide, and bridges keep a level deck between their ends.
- **Sunken roads are cut into the terrain block itself.** Slicers only add shells, so a groove can't
  be a piece of its own. Where the roads are comes from a field of "distance to the nearest road
  edge" sampled about every 0.2 mm of the print; its zero line, traced cell by cell (marching
  squares), is the road edge, so overlapping roads merge and ends come out round without any
  polygon union. Each crossing of that edge with a grid line is computed once and shared by both
  cells, so the block stays one closed shell: cells the edge crosses are split into land and road
  faces (earcut), 0.6 mm apart, with vertical walls between; the rest keep the terrain's two
  triangles. Bridges stay raised. About 0.3–0.5 s for a dense 2 km square.
- **The colour file paints, it doesn't split.** Water and parks are only moved grid points of the
  terrain block, so they can't be pieces of their own, and parts that overlap get resolved
  differently by each slicer. So the 3MF holds the same closed shells as the STL, as one object,
  and each triangle carries its filament the way the slicers store their own multi-material painting
  (`paint_color` for Bambu Studio and OrcaSlicer, `slic3rpe:mmu_segmentation` for PrusaSlicer, one
  code for both). Triangles record which part they belong to, and each part's filament is applied
  only when the file is written. The ground's top triangles are water where two of their three
  corners are, else parks and woods where two are; buried undersides stay unpainted. Level roads are cut into the ground's top as sunken
  roads are, at no depth: their edges split the triangles, so the paint follows the road exactly. Sliced in PrusaSlicer 2.7 as a four-filament printer,
  every point of a test town well inside one colour came out on top in that filament.
- **A pitched roof is a height over the outline's bounding rectangle, not a skeleton.** The roof
  belongs to the smallest rectangle around the footprint: the ridge runs along its long side (gabled,
  hipped) or it has one apex (pyramid), at a pitch of 0.6 and at most half the building's height.
  Such a roof is the lowest of a few planes, so it only bends along straight lines (ridge, hips).
  The footprint's triangles are cut along those lines; each piece then lies under one plane and is
  simply lifted. Cut points are shared by the triangles on both sides and by the wall below, so the
  shell is closed by construction, and a print tile keeps its part of the whole building's roof.
  Outlines with courtyards, or that fill less than 60 % of their rectangle, stay flat: one roof
  across an L or a yard would look wrong. No new dependency.
- **The street map poster is a hierarchy of lines.** It is drawn from the model's own data (the
  same roads, water, parks and footprints), straight onto a canvas, so the preview is the poster in
  small. Line widths are shares of the map's side, heaviest for motorways and lightest for footpaths,
  and each class also has its own tone; lighter classes are drawn first, so main roads lie on top.
  As the area shrinks the lines grow with the power 0.45 of the scale, not with the scale: a 300 m
  map has bolder lines than a 4 km one but stays a drawing of lines, not of road surfaces. Alleys are
  left out above 2 km and footpaths above 1 km, where they would only blur the grid. Everything of
  one colour and width goes into one path, so pieces that meet at a tile edge leave no seam. No
  labels on the map itself: the title carries the name.
- **A correction names a spot, not a building.** The tiles carry no ids, so a fix is a point
  (six decimals) plus a height and a roof; it changes the tallest building standing there. That
  survives new map data as long as the house is still there.
- **Renders on demand.** Frames are drawn only while the camera moves or something changes.

## Technical choices

- **Renderer:** three.js, not MapLibre — the physical-model look (plinth walls, contact shadow,
  poster renders, STL export) needs full control of the geometry.
- **No server:** the browser fetches public services directly, behind small interfaces
  (`loadHeightGrid`, the tile loader, `overpass`, `suggest`) that an own tile server or geocoder could
  replace if traffic outgrows the free services.
- **Elevation:** Mapzen/AWS Terrarium tiles (worldwide, CORS, no key; ~10–30 m sources incl.
  SRTM, EU-DEM, 3DEP) instead of Copernicus GLO-30 GeoTIFFs, which need server-side processing.
- **Search engines:** the app page and a static “How it works” page (`about/`) carry titles,
  descriptions, canonical links, Open Graph images and structured data; the build writes
  `sitemap.xml` and `robots.txt` from `SITE_URL`.

## Data and licences

- Map data © OpenStreetMap contributors, ODbL. Attribution is shown in the app, on posters, in
  the STL file header and in the 3MF's metadata; please keep “© OpenStreetMap contributors” next to anything you share.
- Vector tiles: [OpenFreeMap](https://openfreemap.org), schema © [OpenMapTiles](https://openmaptiles.org).
  Fallback map data: the [Overpass API](https://overpass-api.de).
- Terrain: Mapzen terrain tiles on AWS Open Data — see the
  [attribution list](https://github.com/tilezen/joerd/blob/master/docs/attribution.md).
- Address search: [Photon](https://photon.komoot.io) by komoot (suggestions, place names for shared
  links) and [Nominatim](https://nominatim.org) (only when you press Enter before suggestions arrive,
  per its usage policy).
- Photon, Nominatim and Overpass are shared community services with fair-use limits. If the app gets
  very popular, the address search should move to an own or paid geocoder.

## Privacy

No account, no cookies, no tracking. To see how much the app is used, it counts a few things
anonymously: the app opened, a model built, a poster or a print file saved, each one number per day in a
small Supabase database (`src/count.ts`, `docs/supabase/counts.sql`). Nothing about the visitor is sent
or kept: no ID, nothing stored on the device, not the place. What you type in the search box goes from
your browser to Photon or Nominatim; share links hold only coordinates, the view and the buildings
you corrected; map data you loaded is cached on your device, and your corrections are kept there too.

## Known limitations

- No LiDAR surface model yet, so many heights are estimates (the app says how many).
- Building parts follow Simple 3D Buildings only partly: roofs are flat unless you set one (mapped
  roof shapes aren't read; the tiles don't carry them), outlines hosting `building:part`s are dropped.
- Pitched roofs fit simple outlines only; an L, a U or a block around a courtyard stays flat.
  On prints of large areas a roof is small: 3 m of roof is 0.2 mm at 1:13,300.
- Terrain sea-floor values are clamped at −30 m until coastlines arrive; places far below sea level
  (Dead Sea, Death Valley) are flattened by that clamp.
- No level of detail yet; the 4 km area at full density can be heavy on older phones.
- The Landscape look knows heights, not climate: a desert at 300 m gets the same soft green-beige as
  a meadow, and the snow line starts from the latitude alone (move it with the slider). Its lowest
  setting is 1,000 m, above the real line in the far north and south. What counts as a village is a
  rule of thumb (20 buildings within 100 m of height), and so is what counts as a town above the
  line (200 buildings): a village of fewer, higher than the snow its latitude suggests, begins in
  the snow until the line is moved up. Where few buildings are mapped, fewer are kept clear. A large steep face turned from
  the light is one dark grey-brown mass, and near-vertical walls can show level streaks that come
  from the elevation data. Parks and meadows on ground above about 600 m differ from it mostly by
  their green, so people who see red and green alike tell them apart less well there; woods are
  darker than the ground as well as greener, and water stays clear at every height.

## Ideas for later

- **Colour the blocks.** The OpenMapTiles building layer has a `colour` field (from OSM
  `building:colour` / `building:material`) where mappers recorded one, so a "real colours" style is
  cheap. Letting people paint their own house builds on the pin, which already marks one building.
- **Photos on the buildings.** Aerial imagery on roofs and ground is the realistic first step —
  the hard part is an imagery licence that allows it. Street-level photos on façades are a much
  bigger job (coverage, licensing, matching photos to walls).
- **Send a correction to OpenStreetMap**, so a fixed height or roof helps everyone, not only your
  own model and links.
- **Names on the street map** (neighbourhoods, main streets), with a hierarchy that doesn't crowd the lines.
- **A name engraved in the base**, and more **poster styles** (title layouts, other formats).

## Testing

`npm test` covers projection, terrain decoding/resampling, polygon clipping and ring assembly,
OSM parsing (multipolygons, courtyards, building parts, clipping), the height rule, the sea fill,
building-mesh winding and exaggeration, pitched roofs (closed shells for odd outlines, tiles, volumes),
corrected buildings in the link, the street map poster (line weights by road class, drawing order,
what is left out of large areas, the pinned building, titles in other scripts), the Landscape ground (slope, colours by
height, rock, the snow line by latitude and how it keeps clear of villages and towns, the relief shading and its limits, the colours of water and
greens on it, the picture against its reference colour, the look in the link), the ground material's
shader patch (that it still finds its places and names in three.js's shaders), URL state, and the
STL export (every shell closed and outward-facing, volumes, binary format) and the colour 3MF (paint
codes read back the way the slicers read them, closed by vertex index, which parts get which filament).

`npm run e2e` serves the build, answers Overpass and geocoding from a deterministic synthetic city
(`e2e/fixtures/synthetic-city.mjs`), uses real terrain tiles, and drives search, every control,
keyboard camera, pinning a building (click, drag, share-link round-trip, "Centre here"),
height and roof of a building (raise, gabled, turn, a courtyard block stays flat, link round-trip),
Shift-arrow and two-finger sliding, share link round-trip, poster download, the street map poster
(preview colours, palettes, print size, the remembered choice), STL download (size and
base checked; raised and sunken roads closed), the colour 3MF (painted, closed), a bigger map (two neighbouring squares meet at the seam, the link reopens the square, the whole map as STL and in colour), an Overpass outage with retry, a phone
viewport, and dark mode with reduced motion. It fails on any console error.

The Landscape ground has a part of its own there: the switch, the link, a town in the lowlands
without snow or a snow line (also when a link asks for one),
see-through parks in their deeper green, roads as before and water in its deeper blue (the chips in
the panel show those colours), the 3D poster, a 4 km mountain square with the snow line, its slider
and its link and the time painting takes, a village in a high valley that the snow stays clear of
(by the slider and by a link, with the note for a line above all the ground),
the shading the 3D view shows measured against the hillshade at some 900 spots seen from above (and
again with the terrain twice as steep, with no repaint), and the coast.

## Licence

The code is released under the [MIT Licence](LICENSE). Map data and terrain shown by the app keep
their own licences (see “Data and licences” above).
