// A drilldown carries the exact documents a Smart-Analyst note was about, so
// clicking the note opens the report already filtered to them instead of a
// general list the user has to search through (owner request, 2026-12-06).
export interface Drilldown {
  /** The screen the drilldown belongs to (sales / purchasing / accounting …). */
  tab: string;
  /** The document kind, matching AnalystLink['kind']. */
  kind: string;
  /** The exact record ids that caused the note. */
  ids: string[];
  /** Short Arabic label of the note, shown in the filter banner. */
  label: string;
}
