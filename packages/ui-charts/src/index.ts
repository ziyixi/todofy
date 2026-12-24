/**
 * @ziyixi/ui-charts: the charts of the overviews and the frame around them, without a framework. A chart is a plain
 * value (`columns({...})`) that `mountChart` or `chartBox` paints; `@ziyixi/ui-charts/react` paints the same values in
 * React. An app loads `@ziyixi/ui-tokens/tokens.css`, `@ziyixi/ui-kit/kit.css` and `@ziyixi/ui-charts/charts.css`.
 */
export { clock, count, footLabel, LABEL_ROW, moment, monthDay, PLOT_TOP, valueLines, type ValueAxis } from './axis.ts';
export { mountChart, type ChartView, type Drawing, type Frame } from './chart.ts';
export { columns, cutAt, type ColumnSeries, type ColumnsOptions } from './columns.ts';
export type { Cursor } from './cursor.ts';
export {
  binTotals,
  DAY_RANGES,
  dayBins,
  dayGroups,
  hourBins,
  isShort,
  tookBar,
  tookWords,
  type DayCounts,
  type SeriesName,
} from './days.ts';
export { flow, type FlowLink, type FlowOptions, type FlowStop } from './flow.ts';
export {
  heat,
  matrix,
  type CellState,
  type HeatOptions,
  type MatrixCell,
  type MatrixOptions,
  type MatrixRow,
} from './grid.ts';
export { history, type HistoryBins, type HistoryOptions } from './history.ts';
export {
  rangeBar,
  records,
  type RangeBarOptions,
  type RecordGroup,
  type RecordRow,
  type RecordsOptions,
} from './lists.ts';
export { systemMap, type MapOptions, type MapRoute, type MapStop } from './map.ts';
export {
  board,
  chartBox,
  facts,
  figure,
  holdHeight,
  legend,
  openDetail,
  panel,
  stateMark,
  steps,
  type DetailWindow,
  type Fact,
  type FigureOptions,
  type LegendItem,
  type PanelOptions,
  type Step,
} from './page.ts';
export {
  DAY,
  dayWords,
  HOUR,
  rangeChoices,
  rangeOf,
  rangeSpan,
  rangeWords,
  READY_RANGES,
  shortDay,
  spanWords,
  type ReadyRange,
  type Span,
} from './range.ts';
export { bars, ring, split, type BarsOptions, type RingOptions, type Share, type SplitOptions } from './shares.ts';
export { spark, type SparkOptions } from './spark.ts';
export { draw, fitText, ink, rowName, SERIES_ORDER, seriesColour, textWidth, type Colour } from './svg.ts';
export {
  timeline,
  type TimelineLane,
  type TimelineLines,
  type TimelineOptions,
  type TimelineRun,
  type TimelineSeries,
} from './timeline.ts';
export { hideTip, showTip, type Tip, type TipRow } from './tip.ts';
export type { Mark } from './marks.ts';
export type { State } from './words.ts';
