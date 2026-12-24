---
name: chart_craft
description: Chart intent and read-back discipline — state the one-sentence point before charting, choose the form from the communication goal, and check the returned chart against the claim.
when_to_use: >-
  Before creating or revising a chart whose point matters — a comparison,
  trend, distribution, relationship or share the user will act on — and
  whenever a chart comes back looking wrong or surprising.
always_on: false
tools: []
actions: []
---

# Chart craft

The `visualize` action and its chart contracts come from the baseline
(`visualization`); this skill is the discipline around them: decide what the
chart must prove before choosing its form, and read the result back against
that claim before presenting it. Both steps ride along in the calls you
already make — no extra turns, no questions to the user.

## One sentence first

Before the `visualize` call, state the chart's point in one sentence, in the
note accompanying the call: the measure, the dimension, and the direction or
contrast that matters ("Premium revenue overtook standard revenue in March
and the gap is widening"). The `display_instruction` carries its question
form; the closing message carries the sentence itself once the data supports
it. If you cannot state the point yet, the chart is exploratory: chart the
overview or distribution first, say that is what it is, and let the point
emerge from the result instead of dressing a fishing trip as a finding.

## Choose the form from the goal

| Goal | First choices | Notes |
|---|---|---|
| comparison | Bar Chart, Grouped Bar Chart, Lollipop Chart | Sort by the measure unless the categories have a natural order. |
| trend / change | Line Chart, Area Chart, Slope Chart, Bump Chart | Time on x, chronological; check the first and last periods are complete. |
| distribution | Histogram, Density Plot, Boxplot, Violin Plot, ECDF Plot | Pass raw values; the chart bins and summarizes. |
| relationship | Scatter Plot, Regression, Connected Scatter Plot | Quantitative x and y; Regression computes its own trend line. |
| proportion / composition | Stacked Bar Chart, Streamgraph; Pie Chart or Donut Chart only for a few parts | Past roughly five parts, bars beat pies: slices stop being comparable. |
| geographic | a map file (load `map`, call `write_map`) | Map or Choropleth charts only when a chart is explicitly asked for. |

The form serves the sentence: if the point is a ranking, the chart is
sorted; if it is a gap between two series, both series are present and the
gap is the visual event; if it is a share, the parts visibly sum to the whole.

## Read it back

`visualize` returns the generated code, a summary of the transformed data,
and a chart reference — not diagnostics, and not the full data: the summary
shows every row only when the result is small (60 rows or fewer); above
that it is a 5-row sample. Read back what that observation actually
supports, and when a check needs the full data — category counts, rows
excluded for nulls — verify it against the underlying data through the
explore path rather than counting in the sample.

- **Encodings match the claim.** The field on each channel is the field the
  sentence names, and the aggregation is the intended one (a total is `sum`,
  a typical value is `average`, a volume is `count`). A chart of the wrong
  measure is wrong no matter how clean it looks.
- **Scales are honest.** Length-encoded charts (Bar Chart, Stacked Bar
  Chart, Area Chart) read honestly only from a zero baseline — and the
  chart specification exposes no scale, domain or zero property, so you
  cannot re-commit the same chart with the axis set to zero. If the
  returned chart's baseline is not zero, the remedies are to switch to a
  position-encoded form (Lollipop Chart, Ranged Dot Plot, Scatter Plot),
  whose reading does not depend on the baseline, or to keep the form and
  disclose the truncated baseline in the note that accompanies the chart.
  A log scale is justified only when the values span orders of magnitude —
  and then the subtitle says so.
- **Categories are complete.** When completeness matters, count the
  distinct categories in the underlying data (explore path, not the
  summary sample) against the ones the chart shows. Too many to read
  (about ten colors is the practical limit) means aggregate, bin, or keep
  the leaders and group the rest as "Other" — never let categories drop
  silently. Rows the renderer excluded for nulls in an encoded field are
  also a silent drop: count them in the underlying data the same way and
  disclose the number.
- **Nothing reads as zero that is not zero.** Nulls are excluded, not
  plotted at zero; a category absent from the data is not a zero bar. On a
  Choropleth, regions without data stay uncolored — check they were not
  filled with 0 upstream, which would paint "no data" as "none of it".
- **Order is the intended one.** Time chronological, ordinal levels in
  their semantic order, rankings by their measure — verify it happened,
  do not assume the spec was honored.

## Fix or disclose

A read-back failure you can fix, fix: re-commit with `replaces` set, per
the baseline's fixing-versus-exploring rule. One you cannot fix (a partial
last period, rows dropped for nulls, a source that lacks a category) gets
one plain line in the reply — the caveat travels with the chart, not in a
footnote the user has to hunt for.

## Worked example

"Show revenue by region" comes back as a Bar Chart whose value axis starts
at 40,000: the smallest region looks a third the size of the largest when
it is actually 82% of it. The read-back catches the non-zero baseline, and
the specification offers no axis property to repair it with — so the chart
is re-committed as a Lollipop Chart (position, not bar length, carries the
value, and the values are labelled so the small differences stay
readable), or the bars are kept and the accompanying note discloses that
the axis starts at 40,000 and the bar lengths are not proportional to the
values. Presenting the first version with a confident "the West dominates"
would have stated the opposite of the data.
