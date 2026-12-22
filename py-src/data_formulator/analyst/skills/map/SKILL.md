---
name: map
description: >-
  Build an interactive map from workspace data: choropleths, bubbles, points,
  density, hexbins, flows, spikes, paths, and labels over world, US state or
  county, or custom boundaries (or on a street map for local places), a globe, and
  controls such as a time slider, metric switch, filters, and search.
when_to_use: >-
  The user asks for a map or anything geographic (by country, state, county,
  city, region, coordinates, routes, origins and destinations), or asks to
  change an existing map (*.map.json). A map is the default overview of how a
  measure varies across places; draw maps as map files with this skill rather
  than as Map or Choropleth charts or maps inside an app. Not for
  non-geographic charts (use visualize), or when the question is really a
  ranking or exact comparison of a few places (a sorted bar chart reads better;
  it can sit beside the map).
always_on: false
tools: []
actions:
  - write_map
---

# Skill: Maps

A map is a JSON spec saved as `files/<name>.map.json` with `write_map`; the
built-in map renderer draws it on the canvas, reading workspace tables live.
The user can pan, zoom (double-click a region to zoom to it), hover for
tooltips, click to select (shift adds), and restyle layers in the Style panel.
A report embeds a map by its path, `![caption](files/<name>.map.json)`,
as a still picture of how the map first opens (title, legend; no controls).

## Plan

1. Ground it in data. Find the table and the exact columns that place each
   row: a region key (country code or name, US state, county FIPS, or a
   property of a custom boundary file) or longitude/latitude. Derive a tidy
   table first with `create_data` when needed: one row per place (or per place
   and period for a time slider), with clean numeric measures. Aggregate large
   data per place with `sql` rather than drawing raw rows. Places you look up
   (addresses, landmarks, buildings, through Nominatim or another geocoder):
   save the response under `scratch/` (`curl -o scratch/<name>.json …`), read
   the coordinates from it in `create_data`, and list it in `input_sources`
   with an `acquisition` note; never type coordinates from memory.
2. Choose the map before the template. Two decisions shape everything else:
   - **The grain of the places decides the map.**
     - Countries (the world, a continent, a group of countries): a drawn
       map. Leave `view.area` unset to frame the data, `"world"` for the
       whole world, or a list to isolate a region
       (`"area": ["KEN", "TZA", "UGA"]`; the neighbours are faded).
     - US states: a drawn map with `"area": ["USA"]` (Albers USA, Alaska
       and Hawaii inset), or a few states (`["US-WA", "US-OR"]`).
     - US counties: the same, with regions keyed by FIPS
       (`"keyType": "fips"`); counties are drawn wherever a layer joins them.
     - Any other units (another country's provinces or districts, a city's
       neighbourhoods or council wards, school zones, historical borders,
       sales territories): find their boundaries online and use them as the
       area (Custom geography, below), drawn. Do this whenever the built-in
       boundaries do not match the data's places: a map of the right units
       is worth the download; never settle for coarser built-in ones or
       dots where regions belong.
     - Finer than any boundaries (venues, addresses, points across a city or
       metro, routes, a region inside a country): a street map. Reach for
       `"streets": "lines"` (the quietest: white land, grey water, roads as
       fine lines, so the data carries the colour) or `"colour"` (the
       familiar colourful street map, when the streets, parks and water are
       part of the story) first; `"light"` (grey, with parks and land use)
       and `"dark"` (with a dark look) when asked. Set `area` to the places
       it covers, or leave it unset to frame the data. A street map is local: never for world, continent or
       whole-country comparisons.
     On a template, `properties.geography` (`us-states`, `us-counties`, a
     file) sets both the join and the area.
   - **Globe or flat** (drawn maps; a street map is always flat). A globe
     (`"projection": "orthographic"`, optionally `"spin": true`) when the
     story is how places connect across the earth: flights, migration or
     trade across oceans, routes reaching both Asia and Europe, the polar
     regions, or an overview where the earth itself is the subject. It shows
     one hemisphere at a time, so never use it to compare values across all
     countries. Otherwise flat (the default): choropleths and bubbles across
     the world (Equal Earth, true to area), a continent, a country. People
     can still flip between flat and globe with the button by the zoom
     controls; the saved projection is the one the map opens in.
3. Pick the template (below) that fits the question:
   - Rates, shares, per-capita values by region: `choropleth`.
   - Counts or totals by region or city: `bubbles` (area-true), or `spikes`
     for many overlapping places; `cartogram` to size regions by value.
   - Changes at places (gains and losses, swings): `spikes` sized and coloured
     by the change itself — negative values point down, and a change field
     takes a diverging colour.
   - Individual locations: `points` (thousands are fine); many overlapping
     points: `density` (hexagon bins or a heatmap). To single out notable
     rows (M7+ quakes over all quakes' density), add `highlight` (below).
   - Origin → destination: `flows` (`"curve": "great-circle"` for flights or
     shipping). A journey's stops in order (an itinerary, an expedition, a
     tour; up to a couple of dozen stops): `routes` — each leg is its own
     arrow, coloured and sized by the row it leaves (`size` for the crew or
     cargo on that leg), `label` names the stops. Many closely spaced fixes
     (storms, GPS, animal tracks): `tracks`, one line per `group`. All show
     which way they go with arrowheads (flows: where few arrive; on a busy
     flow map lines also fade in from their origin, and a sparse one rings
     where flows start); `direction` can instead be
     `animate` (moving dashes), `taper`, or `none` — use `none` for routes
     from one hub (every line leaves it; the hub is marked and named). With
     coordinates, also bind `origin`/`destination` to the place names: they
     label the ends. A flat world map centres on the Pacific by itself when
     that keeps more routes whole; leave `view.rotate` unset. For routes
     reaching both Asia and Europe, a globe (`projection: orthographic`)
     shows every route whole. Give flows a non-blue `color` that stands out
     on the map unless a colour column is bound (blue lines read as
     rivers and sea routes): a warm, bright one on the default dark style
     (e.g. `"#f28e2b"`, `"#ff6b5b"`, `"#f1ce63"`), a dark one on light styles
     (e.g. `"#c0392b"`, `"#7a5195"`, `"#3d3d3d"`).
   - Wind, currents, or headings at places: `vectors` — one row per grid cell
     or station with lat, lon, and either `angle` (degrees clockwise from
     north, the way it points) or `u`+`v` (east and north components; their
     length sizes the arrow unless `size` is bound). Convert "wind from"
     bearings by adding 180°.
   - Two related rates at once (income vs. poverty): `bivariate`.
   Never encode totals with a choropleth (big regions dominate); normalize to
   rates or use bubbles. Use the layer spec for several layers, labels-only
   maps, or boundary overlays (`shapes`).
4. Bind only the channels the question needs: `time` for a playable slider,
   `filter` for a short category column (at most 30 values; never a measure).
   Offer alternatives as options (below) rather than leaving people to pick
   columns themselves: when the data has other comparable measures (same
   unit or kind: fossil/nuclear/renewable TWh, several rates), the main
   measure channel lists them, 2–4 with the asked-for one first, so the map
   gets a switch; useful category columns go in filter options. Extra `controls` (a `range` filter, `stats`) can sit
   beside a template.
5. Read the result: `write_map` returns `warnings` (unmatched keys, missing
   coordinates, constant controls) and `color_scales` (each colour field's
   spread, and places per class under breaks you set). Fix real problems (clean names, set
   `keyType`, filter out aggregates like "World") with `edit_file`.
6. Follow-ups: decide whether the user wants the earlier map changed, the
   new view added to it (a layer, a measure switch, a time slider), or a
   separate map beside it, and keep the earlier map unless they meant to
   change it. A new map that shows the same content as an earlier one (the
   same measure and unit over the same kind of places) decides whether the two
   should compare: when they should (a drill-down from the world to a region,
   the same measure for another period), reuse the earlier map's colour
   classes and size range (Comparable scales, below); when the new map is about
   detail the earlier scale would wash out, let it fit its own data.

## Templates (use these first)

A template is a kind of map bound to columns. Pick one, bind the columns, and
let the fields' semantics, the theme, and the style decide the rest:

```json
{"template": "choropleth",
 "data": {"table": "indicators"},
 "encoding": {"region": "country", "color": "gdp_per_capita", "time": "year"},
 "fields": {"gdp_per_capita": {"semanticType": "Price", "unit": "USD"}},
 "properties": {"classes": 5}}
```

| template | needs | also takes |
|---|---|---|
| `choropleth` | region, color (a rate, not a total) | label, time, filter |
| `bubbles` | region or lat+lon, size | color, label, time, filter |
| `points` | lat+lon | color, size, label, time, filter |
| `density` | lat+lon | weight, time, filter |
| `spikes` | region or lat+lon, size | color, label, time, filter |
| `flows` | origin or originLat+originLon, destination or destinationLat+destinationLon | size, color, time, filter |
| `routes` | lat+lon, order | group, label, color, size, time, filter |
| `tracks` | lat+lon, group | order, color, size, time, filter |
| `bivariate` | region, color, color2 | label, time, filter |
| `cartogram` | region, size | color, label, time, filter |
| `vectors` | lat+lon, angle or u+v | size, color, time, filter |

Channels name columns. `time` adds a playable slider, opening on its last
frame (the latest); to open on another value of the time column (when the
last frame holds little of the data), add the slider to `controls` with its
`value`: `{"type": "slider", "field": "<time>", "value": …}`. `filter` adds
checkboxes; `tooltip` (a list) sets the tooltip fields. `label` writes a name
on each mark where it fits: use it for up to a few dozen places; with
hundreds of regions or points (counties, every turbine) the names crowd the
map, so leave it off and let tooltips and search name them.

The choice channels — `color`, `color2`, `size`, `weight`, `label`, `time`,
`filter` — also take options, the columns people may choose among:

- `"size": ["fossil_twh", "nuclear_twh", "renewable_twh"]` shows the first;
  several measure options put a switch on the map (color and size given the
  same list share one switch).
- `"filter": {"field": "continent", "options": ["continent", "income_group"]}`
  shows `field`; leave `field` out to offer a channel without showing it
  (e.g. `"time": {"options": ["year"]}` for a slider people can turn on).

The Style panel lets people pick among these options (and None for optional
channels); it does not offer other columns, so offer what is worth choosing.
Where marks go (region, lat/lon, origin/destination, group, order) takes one
column. Properties (all
optional): `geography` (`world`, `us-states`, `us-counties`, or a
`files/…` GeoJSON with `featureKey`), `keyType`, `classes`, `method`,
`scheme`, `reverse`, `thresholds`, `domain`, `colors`, `color`, `sizeRange`, `sizeDomain`, `markSize`, `opacity`, `density` (`hexbin` or `heatmap`), `radius`,
`colorType`, `curve` (flows and routes), `direction` (flows, routes and tracks: `taper`, `arrow`, `animate`,
`none`), `play` (false: no play button), `search`, `details`
(default on), `stats` (default off), `highlight` (below). `fields`, `view`, `title`-level text
(`subtitle`, `source`), and extra `controls` work as below. Marks are already
semi-transparent with outlines: leave `opacity` unset unless a dense layer
needs fading, or the map turns washed out. Leave `sizeRange` unset too: sizes
fit the number and spread of values and the panel, which reads best. Set it
(`[smallest, largest]` px on a full canvas: bubble radius, spike height, flow
width; smaller panels scale it) only to customize; it is then kept as set.
`markSize` is one size for every mark when no column sets sizes. With many
thousands of places, bubbles shrink to fit and overlap; consider whether a
`density` map (hexbins or heatmap) shows the pattern better.

Colour: bind the `color` channel when colour encodes data. Otherwise every
mark takes one colour: the theme's, unless `properties.color` (any CSS
colour) sets it. Set it when the measure has a conventional colour — fossil
fuels dark grey or brown, renewables green, emissions and heat warm red or
orange, rain and water blue — or to keep a map consistent with related
charts. `properties.scheme` picks the ramp for a
colour column, or for density (hexbins and heatmaps). A scheme you name is
drawn exactly as designed on every style; left unset, the default ramp suits
the style (on the dark default, a diverging ramp's middle recedes and its ends
glow, where a named diverging scheme's pale middle would be the brightest
colour). In a layer spec, use
`color: {"value": "#…"}` or `color: {"field", "scheme"}`.

Category colours are set per value, as in Color in the visualization guidance: a
role (`positive`, `negative`, `neutral`) for what a value means, hex for a
thing's own colour. On a template use `properties.colors`, in a layer `colors`
in its `color`, keyed by the values as they appear in the data:
`{"Republican": "#d62728", "Democratic": "#1f5fbf", "No race": "neutral"}`.
Without them, colours pinned on the field elsewhere in the session and the
colours its values already have in the session's charts apply on their own.
Ordered levels take `sortOrder` in `fields` (below), not `properties.domain`.
A diverging measure with meaningful sides is set by its scheme and sign: `rdBu`
is red for low values and blue for high, so map a Democratic-minus-Republican
margin with `rdBu`, and state the sign in the subtitle. For the other way round
(a temperature anomaly: warm red, cool blue), keep `rdBu` and set
`"reverse": true` (`properties.reverse` on a template, `reverse` in a layer's
`color`).

Comparable scales: each map, and each option of a measure switch, fits its
colours to its own data (quantiles; diverging measures continuous, or classed
when a few places lie far out) and bubbles to its largest value. When
views show the same measure in the same unit and the reader compares them (two
groups, two years, a drill-down, an earlier map in the session), give them one
scale with round breaks that cover all their values; otherwise let each fit.

- Per field, in `fields`: `"thresholds": [20, 40, 60, 80]` (class breaks) or
  `"domain": [0, 100]`. A measure switch uses each option's own, so `poorest`
  and `richest` can share breaks while `gap` keeps its own.
- For the whole map: `properties.thresholds`, or `domain` with `method`
  (`continuous`, `equal`, `log`); `sizeDomain` (`[0, max]`) for bubbles.
- To match an earlier map or app, copy these from its file; when it fit its
  own data, give both one scale that covers both.

Highlight (`density`, `points`, `bubbles`, `spikes` placed by lat/lon): rows
meeting one condition are drawn as points above the map, with checkboxes to
show or hide each layer; the time slider and filters apply to both.
`{"field", "op", "value", "label", "color"}` — `op` as in layer filters
(default `==`), `label` names the layer (default the condition), `color`
defaults to a dark red. Sized by `weight` or `size` when bound.

```json
{"template": "density",
 "data": {"table": "quakes"},
 "encoding": {"lat": "lat", "lon": "lon", "weight": "magnitude", "time": "year"},
 "properties": {"density": "heatmap", "highlight": {"field": "magnitude", "op": ">=", "value": 7, "label": "M7+"}}}
```

The user can switch the map type, choose among the offered columns, and
change these properties in the Style panel. Write a layer spec (below) only when the map
needs layers a template cannot make (e.g. regions under bubbles from another
table) or linked layers.

## Layer spec

```json
{
  "subtitle": "GDP per capita, 1960–2020",
  "source": "World Bank",
  "view": {},
  "data": {"gdp": {"table": "gdp_per_capita"}},
  "fields": {"gdp_pc": {"semanticType": "Price", "unit": "USD", "displayName": "GDP per capita"}},
  "layers": [
    {"id": "gdp", "type": "regions", "data": "gdp", "key": "iso3",
     "color": {"field": "gdp_pc", "aggregate": "mean"},
     "tooltip": ["country", "gdp_pc"]}
  ],
  "controls": [
    {"type": "slider", "field": "year", "data": "gdp", "play": true},
    {"type": "search", "layer": "gdp"},
    {"type": "details", "layer": "gdp"}
  ]
}
```

`write_map` takes `title` and `map` (this object without the title).

### view

A map says **where** it is (`area`) and is one of two kinds:

- a **drawn map** (the default): our own land, water, borders and names in
  any projection — for world, continent, country and state maps,
  choropleths, bubbles and flows;
- a **street map** (`streets`): OpenStreetMap streets in Web Mercator, as
  the street map draws them (its own borders and names, which follow the
  zoom: countries, then states, cities, towns) — for local maps: a city, a
  metro area, a state or a country's interior (points, routes,
  neighbourhoods), or when the user asks for streets or a live map. It is
  pinned round its area: it zooms out only a few steps and does not become a
  world map.

- `area`: where the map is. Leave it unset to frame the data (European data
  shows Europe; data spanning the world shows the world, without
  Antarctica). `"world"` shows the whole world even for regional data (use it
  only when the user asks for the world context). A list of places isolates
  them: countries by ISO code or name (`["KEN", "TZA", "UGA"]`), US states as
  ISO 3166-2 (`["US-WA", "US-OR"]`), `["USA"]` for the United States. A
  workspace GeoJSON/TopoJSON file (`files/….geojson`) is a place of its own
  (Custom geography, below). It is never a point: to centre on one, leave
  `area` unset (the map frames the data) or set `center` and `zoom`. A
  drawn map shows the full outline when doing so costs at most 20% of
  the data-fitted scale. The
  area decides the boundaries drawn and
  joined by default: a US area draws states (counties when a layer joins
  counties), a file its own shapes, anything else the world's countries.
- `outside` (drawn maps with a list of places): `faded` (default: the
  neighbours in quiet grey for context, without names), `hidden` (the places
  alone), or `shown`. A US area in Albers USA always shows just the US.
- `streets`: `lines` (white land, grey water, roads as fine grey lines: the
  quietest, best under data) or `colour` (colourful OpenStreetMap: parks
  green, water blue, roads coloured) first; `light` (grey, with parks and
  land use) or `dark` (dark grey) when asked. Unset is a drawn map.
  "A colourful map", "mono" or "grey background" on a street map mean
  switching `streets`. A street map keeps the drawn map's `style` and
  `projection` in the file, unused, for switching back; its own tone (light
  or dark) sets the panels. Leave country, state and world maps drawn.
- `projection` (drawn maps): `equalEarth` (world default; a site with its
  own world boundaries sets its own), `naturalEarth`, `eckert4` (the UN's
  world maps), `mercator` (default for a list of places or a file: flat, as
  web maps draw a country, city or region), `equirectangular`,
  `orthographic` (a globe: drag to rotate; `spin: true` rotates it until
  touched), `albersUsa` (default for a US area; insets Alaska and Hawaii),
  `albers`, `conicEqualArea`, `azimuthalEqualArea`, `stereographic`,
  `transverseMercator`, `planar` (a plan's own x/y; Plans, below).
- `boundaries`: with `area` unset, `"us-states"` or `"us-counties"` draws US
  boundaries but fits the data (e.g. hikes in Washington). The default
  projection is Albers USA. An explicit `area` supplies its own geography;
  use `area: ["USA"]` for the entire country.
- `borders: false` leaves the boundaries off (data alone on the page).
- `center` `[lon, lat]` with `zoom` sets an explicit view: `zoom` 1 fits the
  whole world in the panel (whatever the `area`), and `zoom` multiplies that
  scale; it is not a web-map zoom level (a country needs about 10, a city
  about 200–400). Prefer leaving both unset: the map frames the data. When a
  few stray far-off rows widen the frame, filter them out in the data (and say
  so) rather than setting a view.
- `graticule: true` draws latitude/longitude lines.
- `layout`: leave it unset (`auto`). The controls, timeline and legend are
  placed where they cover the least data and leave the map largest (a globe
  gets a column beside it; a US map often gets a row along the bottom). Set
  `top` (a row under the title), `bottom` (a row along the bottom) or `side`
  (a column at the left) only when the user asks for one.
- `style` (drawn maps): the look — `dark` (default; dark land and water filling
  the frame), `light` (Datawrapper-like grey land with white borders on the
  page), `muted` (near-white land drawn by grey borders: a stage for strong
  colours), `atlas` (blue water filling the frame, warm land), `minimal`
  (outlines, for print). Leave it unset unless the user asks for a look (a
  light map, a print or report look).
- `theme`: a chart theme (`datawrapper`, `nyt`, `economist`, `swiss`,
  `nature`, `mckinsey`, `powerbi`, `powerbi-light`, `pop`, `cartoon`, one of
  the user's saved themes by id, or `none`); it sets the title font, single and categorical colours, and the
  sequential and diverging ramps. Omit it to follow the app's chart theme, so
  maps match the session's charts.
- `labels: false` hides the drawn map's country and state names (shown where they fit).

### fields: say what the data is, not how to colour it

Annotate the measures the map encodes with Flint semantic types, as charts
do. The map then picks the rest: aggregation (counts and amounts sum, rates
and averages average), diverging colours around a midpoint for signed
measures, units and currency in legends and tooltips, and readable labels.

```json
"fields": {
  "gdp_per_capita": {"semanticType": "Price", "unit": "USD", "displayName": "GDP per capita"},
  "unemployment": {"semanticType": "Percentage"},
  "vote_margin": {"semanticType": "PercentageChange", "unit": "pts"},
  "temp_anomaly": {"semanticType": "Temperature", "unit": "°C", "divergingMidpoint": 0},
  "completion_band": {"sortOrder": ["Under 50%", "50–75%", "75–90%", "90%+"]},
  "population": "Count"
}
```

Common types: `Count`, `Amount` (money totals), `Price` (money per unit or
per person), `Percentage`, `PercentageChange`, `Profit`, `Quantity`,
`Temperature`, `Score`, `Number`, and `Category`. `divergingMidpoint` declares the
comparison (an average, a target). `thresholds` or `domain` gives the field
its colour scale, for maps and switch options that compare (Comparable scales,
above). `sortOrder` lists a category's values in order, every one the data
has, and the legend follows it. To show ordered levels (bands, tiers, Low to
High) as a scale, read them as ordinal: `properties.colorType: "ordinal"` on a
template, `"type": "ordinal"` in a layer's `color`. They then take places on the
theme's ramp, as in charts; role names on their ends in `colors` say which end
is good. Tables in the session usually carry these annotations already; `fields` overrides them. Prefer this over setting
`scheme`, `type`, `midpoint`, `format`, or `title` by hand; set those only
when the default is wrong.

### data

Named sources: `{"table": "name"}`, `{"sql": "select …", "tables": ["a",
"b"]}` (read-only DuckDB over workspace tables, by table name), or
`{"values": [...]}` for a few hand-made rows (≤ 2,000). Up to 50,000 rows are
read per source.

### layers

Common keys: `id` (unique; controls name layers by it), `type`, `name`
(legend/layer list), `data`, `filter` (`[{"field", "op", "value"}]`, ops
`== != > >= < <= in between contains`), `opacity`, `visible`, `tooltip`
(fields as names or `{"field", "label", "format"}`), `text`
(a label field).

Placing rows:
- Regions: `key` (column) with optional `keyType`: `auto` (default; detects
  ISO numeric, ISO2, ISO3, names), `iso3`, `iso2`, `iso-numeric`,
  `country-name`, `us-state` (names, USPS codes, or FIPS), `fips` (5-digit
  counties). `geo` chooses the boundaries: `countries`,
  `us-states`, `us-counties`, or a workspace file `files/x.geojson`
  (GeoJSON or TopoJSON) with `featureKey` naming the feature property the key
  matches (case-insensitive). Without `geo`, the map's area decides (see `area`).
- Coordinates: `lon` and `lat` columns.
- Flows: `from` and `to`, each `{"key": …}` (region centroid) or
  `{"lon": …, "lat": …}`.
- Paths: `lon`, `lat`, `group` (one line per value), `order` (sort field);
  `"legs": true` draws each leg between consecutive rows as its own flow (a
  route of stops: it bows as `curve` says, takes the colour and width of the
  row it leaves, and gets its own arrowhead).

Rows that share a region (or point) are aggregated: `color.aggregate`
defaults to `mean`, `size.aggregate` to `sum`; set `sum`, `mean`, `median`,
`min`, `max`, `count`, or `first` to match the measure.

Encodings:
- `color`: `{"field", "type", "scheme", "colors", "method", "classes", "thresholds",
  "domain", "midpoint", "reverse", "aggregate", "format", "title"}` or
  `{"value": "#hex"}`. Numbers default to 5 quantile classes; `method`:
  `quantile`, `equal`, `jenks` (natural breaks), `threshold` (with
  `thresholds`), `continuous`, `log`. Diverging data (change, anomaly, vote
  margin): `"type": "diverging"` with `midpoint` (default 0) and a diverging
  scheme (`rdBu`, `rdYlBu`, `rdYlGn`, `brBG`, `piYG`, `puOr`, `prGn`,
  `spectral`). Sequential schemes: `blues`, `greens`, `oranges`, `reds`,
  `purples`, `greys`, `viridis`, `magma`, `inferno`, `plasma`, `cividis`,
  `ylOrRd`, `ylGnBu`, `buPu`, … Text fields are categorical: a categorical
  scheme (`tableau10`, `set2`, `dark2`, `paired`, …) recolours their values in
  its order (pins and roles still apply), and a sequential one places ordered
  levels along its ramp. The legend toggles categories.
- Bivariate: `{"type": "bivariate", "field", "field2", "scheme"}` colours
  3×3 tertile classes of two measures (`blueRed`, `purpleGold`, `greenPink`)
  with a grid legend.
- `prefix`/`suffix` on colour and size add text around numbers (`"$"`, `" kt"`).
- `size`: `{"field", "range", "domain", "aggregate", "format", "title"}` or
  `{"value": n}`. `range` (`[smallest, largest]` px), like `sizeRange`: leave
  it unset to fit the data. Defaults: bubbles up to 32 px radius
  (area-true); spikes up to 120 px high; flows/paths up to 10 px wide.
  `domain` (`[low, high]`)
  fixes the values sizes span instead of the data's, so sizes compare across
  maps (bubbles always start at zero).
- `hexbin`/`heatmap`: `radius` (px), `weight` (field); hexbins colour by
  count, or by `color.field` with `color.aggregate`.
- `vectors`: `lon`, `lat`, and `angle` (degrees clockwise from north) or `u`
  and `v`; `size` sets arrow length (default up to 28 px), `color` as usual.

Other layer options: `curve` on flows and legged paths (`arc` default, `great-circle` default
on the globe, `straight`); `direction` on flows and paths (`arrow`,
`taper`, `animate`, `none`; layers default to none, templates to arrow); `"layout": "dorling"` on bubbles;
`selectionFilter: {"layer": "states", "field": "state", "by": "state"}`
shows only rows whose `field` matches the rows the user selected in another
layer (`by` names that layer's field; default `field`) — click a state to see
its stores.

`{"param": "name"}` can replace `color.field`, `size.field`, a filter's
`field`, or a filter's `value`, so a control drives it.
`"when": {"param": "measure", "in": ["students"]}` shows a layer only while
that param holds one of the values (the layers control leaves it to the
switch): one `select` can offer shares (a regions layer) and counts (a
bubbles layer, never a choropleth) side by side.

### controls

- `slider`: `field` + `data` steps through the field's values (years, dates)
  and filters that data's layers to the current value; `play: true` adds a
  play button (`interval` ms per step, default 350); a time-like slider joins the
  widget group. Without `field`: a numeric `param` with `min`, `max`, `step`.
- `select`: `options` `[{"label", "value"}]` sets `param` (e.g. switch the
  colour field: options are column names, layers use `{"param": "metric"}`),
  or `field` + `data` lists the field's values and filters (with "All").
- `checkboxes`: `field` + `data` (or `options`): show only the checked values.
- `range`: `field` + `data`: a two-ended numeric filter.
- `search`: find a place by name and zoom to it (`layer` limits it).
- `layers`: toggle layer visibility.
- `details`: a side panel with the clicked place's fields (`fields`, `layer`).
- `stats`: a summary of a layer's places (count, total or average, top 5)
  that follows the selection (`layer`, `label`; `fields` picks the measure:
  the first one is summarized).

A time slider keeps one colour and size scale across its frames, so frames
compare. Users can also shift-drag (or use the selection tool) to lasso
marks; `details` and `stats` then describe the selection.

A control with `field` filters every layer reading its `data` (or, without
`data`, every layer whose rows have the field); set `"filter": false` to only
set the param. `value` sets the initial value (sliders default to the latest).

## Examples

US states, metric switch, labels:

```json
{"view": {"area": ["USA"]},
 "data": {"s": {"table": "state_stats"}},
 "layers": [{"id": "states", "type": "regions", "data": "s", "key": "state", "keyType": "us-state", "text": "abbr",
   "color": {"field": {"param": "metric"}, "scheme": "blues"}, "tooltip": ["state", "population", "median_income"]}],
 "controls": [{"type": "select", "param": "metric", "label": "Measure",
   "options": [{"label": "Median income", "value": "median_income"}, {"label": "Poverty rate", "value": "poverty_rate"}]},
   {"type": "stats", "layer": "states"}]}
```

City points on a street map, by category, with a density view:

```json
{"view": {"streets": "lines"},
 "data": {"trips": {"sql": "select lon, lat, kind, fare from rides where fare > 0", "tables": ["rides"]}},
 "layers": [
   {"id": "density", "type": "hexbin", "data": "trips", "lon": "lon", "lat": "lat", "radius": 14, "name": "Trips per hexagon"},
   {"id": "pts", "type": "points", "data": "trips", "lon": "lon", "lat": "lat", "color": {"field": "kind"}, "visible": false}],
 "controls": [{"type": "layers"}, {"type": "checkboxes", "field": "kind", "data": "trips"}]}
```

Flows on a globe:

```json
{"view": {"projection": "orthographic", "spin": true},
 "data": {"m": {"table": "migration"}},
 "layers": [{"id": "flows", "type": "flows", "data": "m", "from": {"key": "origin_iso3"}, "to": {"key": "dest_iso3"},
   "size": {"field": "migrants"}, "color": {"value": "#e15759"}}]}
```

Custom boundaries: see Custom geography (below).

## Custom geography (beyond the built-in maps)

The built-in boundaries are countries, US states and US counties. For anything
else — a city's neighbourhoods, parks or council districts, another country's
provinces, school zones, historical borders, a campus, coastlines and lakes for
a local map — go and find boundaries online and plug them in, without waiting
to be asked: the data's own units make the map. A city-scale map drawn on the
world map shows only a coarse blob of coast; give it its own geography (or
draw it on a street map: `streets`).

1. Find GeoJSON (or TopoJSON) for the place, roughly in this order:
   - the user's files or connected sources;
   - the place's open-data portal: city, county and state GIS sites
     (ArcGIS Hub layers export with
     `…/FeatureServer/<n>/query?where=1%3D1&outFields=*&f=geojson`; Socrata
     portals with `https://<portal>/resource/<id>.geojson`; CKAN portals list
     GeoJSON resources with
     `<portal>/api/3/action/package_search?q=<place>&fq=res_format:GeoJSON`,
     and each resource's `url` is the file);
   - geoBoundaries for any country's administrative units:
     `https://www.geoboundaries.org/api/current/gbOpen/<ISO3>/ADM1/` (or
     `ADM2`) returns JSON whose `simplifiedGeometryGeoJSON` is the file;
   - OpenStreetMap via Nominatim for one place's outline:
     `https://nominatim.openstreetmap.org/search?q=<place>&format=geojson&polygon_geojson=1&limit=1`
     (send a User-Agent; at most one request a second);
   - Natural Earth (`https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/…`)
     for coastlines, lakes, rivers and populated places.
   When you do not know the portal or layer, look it up (the portal's own
   catalog search, or a web search tool if you have one). Do not
   invent geometry; if nothing can be fetched, ask the user for a file.
2. Download it to `scratch/`: with `execute_python_script` (urllib; send a
   User-Agent) where Python reaches the web, else `run_terminal` (terminal
   skill) with `curl -L -o scratch/<name>.geojson <url>`. Then save the map's
   copy with `create_file` (`path: "files/<name>.geojson"`, Python `code`
   reading the scratch file). Keep the features and properties the map needs,
   give each feature a `name` (it labels the map and tooltips), and round
   coordinates to 5 decimals (about 1 m) so the file stays light. Coordinates
   must be longitude/latitude (WGS84, EPSG:4326), as GeoJSON exports normally
   are; `write_map` rejects projected coordinates. A file of any size is
   read from disk, but a few MB draws briskly.

   ```python
   import json
   doc = json.load(open("scratch/neighborhoods.geojson"))
   def rounded(c): return [rounded(x) for x in c] if isinstance(c[0], list) else [round(v, 5) for v in c]
   doc = {"type": "FeatureCollection", "features": [
       {"type": "Feature", "properties": {"name": f["properties"]["S_HOOD"]},
        "geometry": {**f["geometry"], "coordinates": rounded(f["geometry"]["coordinates"])}}
       for f in doc["features"] if f.get("geometry")]}
   content = json.dumps(doc)
   ```
3. Plug it in:
   - As the area, `"view": {"area": "files/<name>.geojson"}` (on a
     template, `view` works the same): its polygons are the land (named ones
     labelled where they fit), its lines (streets, rivers, transit) are drawn
     as lines, and the map is flat (Mercator) and frames the data
     (the map frames the whole file). Points, bubbles, flows and
     density draw over it as on any map.
   - Regions coloured by data: a layer's `key` joins the file's features on
     `featureKey` (the property the key matches; default the feature id or
     `name`), against the area's file unless `geo` names another. On a
     template, `properties.geography: "files/<name>.geojson"` with
     `featureKey` joins it and also makes it the area.
   - Outlines over another map (districts over a street map): a `shapes`
     layer, `{"type": "shapes", "geo": "files/<name>.geojson"}`.
   - Credit the boundaries in `source` ("Neighborhoods: City of Seattle GIS").

`write_map` checks the file: it must exist and be GeoJSON or TopoJSON in
longitude/latitude, and it warns when most points fall outside it.

### Plans: flat x/y maps that are not on the earth

A floor plan, seating chart, site or venue plan, warehouse layout or game
board is a map of its own: a GeoJSON file whose coordinates are plain x/y
(metres, feet, pixels), not longitude/latitude. Set
`"view": {"area": "files/<plan>.geojson", "projection": "planar"}`: the
plan draws flat as given, its rooms and areas as the land (named ones
labelled), its lines (walls, aisles) as lines. Data shares the plan's
units: `lon` and `lat` name the x and y columns of points, bubbles, density,
paths and flows, and regions join the plan's features by `featureKey`
(occupancy by room, sales by aisle). y grows upward, as in CAD and GIS;
for screen or image coordinates, where y grows downward, negate y in the
file and the data alike. Other `files/…` layers on the map are read in the
same units. Leave `center`, `zoom`, `rotate`, `streets` and `graticule`
unset. Build the plan from the user's drawing or data (a CAD or GIS export,
room rectangles from a table); never invent a building's layout.

## Revising

Small changes (scheme, classes, a filter, a control): `edit_file` with
targeted replacements on the JSON and the map's `content_hash`. Rewrites:
`write_map` with `path` and `expected_content_hash`. The user's Style-panel
edits are saved into the same file, so read it before rewriting.

Going back ("back to", "the original", "as before"): find the version the
user means in the conversation and restore every key the later edits
changed — an edit that swapped `streets` for a `style` is undone by putting the
street map back, not only by removing the style. When unsure which earlier look
they mean, name the candidates (by what the user saw: "the colourful street
map", "the dark map") rather than guessing.
