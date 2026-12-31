---
name: visualization
description: Transform workspace inputs and commit charts.
always_on: false
tools: []
actions:
  - visualize
---

# Visualization

Use `visualize` to run Python that produces a DataFrame and render it as a
chart. The result returns as an observation, so inspect it before deciding what
to do next.

## Progressive Visual Analysis

When grounded data supports a view that advances the question, publish it and
use the returned evidence to guide subsequent analysis; do not reserve all charts
for final delivery. Reuse useful views and avoid redundant charts. Respect explicit
nonvisual requests; prefer a scalar or table for exact lookups or validation tallies.
Inspect the returned data, specification, and diagnostics, claiming visual inspection
only when image evidence is available. Verify numerical claims independently.
Before comparing periods, check that the first and last periods are complete;
flag or exclude partial ones. Answer from the data; label facts it cannot support.

## Inputs and Publication

Each `visualize` parameter describes what to write in it. Keep the code standalone and
every encoded field an output column.

Choose the chart from the analytical intent: comparison, trend, distribution,
relationship, composition, deviation, ranking, uncertainty, or spatial pattern.
Order time chronologically, ordinal values semantically, and rankings by their
measure. Aggregate, bin, facet, or limit excessive categories when needed.

Common chart contracts:

| Intent | Chart types | Required encoding shape |
|---|---|---|
| relationship | Scatter Plot, Regression | quantitative x and y |
| comparison | Bar Chart, Grouped Bar Chart, Lollipop Chart | category and value |
| trend | Line Chart, Area Chart | ordered x and value |
| distribution | Histogram, Density Plot, Boxplot, Violin Plot | raw quantitative values |
| composition | Stacked Bar Chart, Pie Chart, Streamgraph | value plus category |
| uncertainty | Range Area Chart | x, lower y, upper y2 |
| spatial | a map file: load `map` and call `write_map`; Map or Choropleth charts only when a chart is explicitly asked for | longitude/latitude or region id |

Pass raw values to Histogram and ECDF Plot rather than precomputing bins or a
CDF. Keep every row: never sample or `head()` a table to make a chart draw
faster; the app chooses the rows it draws, and a sample changes the statistics
you read from the table. Regression computes its trend line; do not calculate predictions in code.
Pie Chart uses `size` for wedge values. Grouped Bar Chart uses `group`. Map uses
longitude/latitude; Choropleth uses region `id` and quantitative `color`.
All encoded fields must exist in the output DataFrame.

## Color

Color what carries meaning; plain names are colored by the theme. Set colors
with `colors` on the field in `field_metadata`, keyed by the values as they
appear in the data; they apply wherever the field appears in the session, in
charts, maps and apps.

- Sides (included/excluded, gain/loss, pass/fail, on time/late, a `true` that
  is bad news): name each side by role, `positive`, `negative` or `neutral`.
  Roles are the theme's own colors, so they suit any theme. Which side is good
  depends on the data (a rise in costs is negative); decide it:
  `{"status": {"semantic_type": "Category", "colors": {"Included": "positive",
  "Excluded": "negative", "Pending": "neutral"}}}`.
- Two values with no better side (girls/boys, urban/rural, yes/no as plain
  facts) take the theme's first two colors. In some themes those are blue and
  red, which can read as good and bad; judge whether it would here, and if so
  give each a hex color: `{"sex": {"semantic_type": "Category", "colors":
  {"Girls": "#7b5cd6", "Boys": "#18a87b"}}}`.
- Ordered levels (low/medium/high, bins, quintiles, Likert): give `sort_order`,
  which orders them. Whether a chart shows them as a scale is the chart's
  reading: set the color channel's `type` to `ordinal` and the levels take fixed
  places on the theme's ramp; leave it nominal and they keep distinct colors.
  Bins typed `Range` read as a scale on their own. When an end is good or bad, name the
  ends by role (and `neutral` only on a level that is neither, such as Medium;
  levels between the ends lean to their side): `{"risk": {"semantic_type":
  "Category", "sort_order": ["Low", "Medium", "High"], "colors": {"Low":
  "positive", "High": "negative"}}}`.
- Things with their own color (a party, brand, team, energy source): hex, the
  same in every theme: `{"party": {"semantic_type": "Category", "colors":
  {"Republican": "#d62728", "Democratic": "#1f5fbf"}}}`.
- Plain names (countries, products, segments): the theme colors them, and they
  keep their colors across the session's charts and maps. About ten colors are
  as many as readers tell apart; past that, keep the leading values and group
  the rest as "Other", which takes the theme's grey.
- A diverging measure whose sides mean something (a party margin, surplus versus
  deficit): match each side's color. A diverging scheme runs from the low end:
  `redblue` is red for low values and blue for high. Orient the measure so the
  sides land right (a Democratic-minus-Republican margin with `redblue`: negative
  is Republican and red), set the scheme, and state the sign in the subtitle.