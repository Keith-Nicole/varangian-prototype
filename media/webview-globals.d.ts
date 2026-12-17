// Ambient types for the browser-side Webview scripts.
//
// The views are plain <script> files (no bundler, no modules), so everything a
// view needs at runtime is declared here as a global. Types shared with the
// Extension Host live in src/contract.ts, which is compiled into this program
// too and therefore contributes global interfaces (HostBanner, CostSnapshot…).

// DOM boundary: the UI kit accepts any element it can read/write, including
// Element instances returned by querySelector. style/hidden/className are
// optional because plain Element does not declare them, but every element the
// kit touches at runtime is an HTMLElement or SVGElement that has them.
type UiElement = Element & {
  style?: CSSStyleDeclaration;
  hidden?: boolean;
  className?: string;
  _lastHtml?: string;
};

interface VarangianUI {
  SCHEMA_VERSION: string;
  CAT_KEYS: CatKey[];
  CAT_LABEL: Record<CatKey, string>;
  CAT_COL: Record<CatKey, string>;
  SVC_COL: Record<string, string>;
  icon(name: string, cls?: string): string;
  esc(s: unknown): string;
  usdHr(n: unknown): string;
  usdDay(n: unknown): string;
  usdMo(n: unknown): string;
  pct(part: number, tot: number): string;
  fb(n: number): string;
  clock(ms?: number): string;
  shortSlice(s: unknown): string;
  displaySliceName(name: unknown): string;
  plural(n: number, one: string, many?: string): string;
  fmtBytes(b: number): string;
  nowMs(): number;
  checkSchema(msg: { schema_version?: string } | null | undefined): boolean;
  scopeChip(scope: string): string;
  warningNotices(warnings: Warning[], max?: number): string;
  setText(el: UiElement | null | undefined, val: unknown): void;
  setWidth(el: UiElement | null | undefined, pctVal: number): void;
  setHidden(el: UiElement | null | undefined, flag: unknown): void;
  setHtml(el: UiElement | null | undefined, html: string): void;
  stackHtml(cat: CatValues, total: number, large?: boolean): string;
  patchStack(el: UiElement | null | undefined, cat: CatValues, total: number): void;
  legendHtml(): string;
  svcTagHtml(name: string): string;
  overrideLabel(ov: SliceOverride | null | undefined): string;
  donutSvg(items: { value: number; color: string }[], total: number, centerVal: string, centerSub: string): string;
  drawTimeline(
    canvas: HTMLCanvasElement | null | undefined,
    history: HistoryPoint[],
    opts?: { slots?: number; width?: number; height?: number; hoverIdx?: number }
  ): void;
  bindChartHover(
    canvas: HTMLCanvasElement | null | undefined,
    tooltipEl: UiElement | null | undefined,
    getHistory: () => HistoryPoint[],
    onChange: (idx: number) => void
  ): void;
}

interface Window {
  VarangianUI: VarangianUI;
}

declare function acquireVsCodeApi(): {
  postMessage(message: WebviewToHostMessage): void;
  getState(): unknown;
  setState(state: unknown): void;
};
