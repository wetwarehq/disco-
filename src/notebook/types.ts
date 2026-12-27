export type CellKind = 'code' | 'markdown';

export interface NotebookCell {
  id: string;
  title: string;
  kind: CellKind;
  source: string;
  /** Optional explicit variable exports; auto-inferred from top-level declarations when omitted. */
  outputs?: string[];
}

export interface NotebookSpec {
  version: 1;
  title: string;
  summary: string;
  cells: NotebookCell[];
  /** Optional initial values for reactive UI controls (sliders, selects, toggles). */
  controls?: Record<string, unknown>;
}

export interface TableOutput {
  __kind: 'table';
  title?: string;
  columns?: string[];
  rows: Record<string, unknown>[];
}

export interface GraphPoint {
  x: string | number;
  y: number;
  label?: string;
}

export interface GraphSeries {
  name: string;
  color?: string;
  points: GraphPoint[];
}

export interface GraphOutput {
  __kind: 'graph';
  type: 'bar' | 'line' | 'area' | 'scatter' | 'pie';
  title?: string;
  xLabel?: string;
  yLabel?: string;
  series: GraphSeries[];
}

export interface DiagramNode {
  id: string;
  label: string;
  group?: string;
  kind?: 'default' | 'start' | 'end' | 'decision' | 'data';
}

export interface DiagramEdge {
  from: string;
  to: string;
  label?: string;
  style?: 'solid' | 'dashed';
}

export interface DiagramOutput {
  __kind: 'diagram';
  title?: string;
  layout?: 'LR' | 'TB';
  nodes: DiagramNode[];
  edges: DiagramEdge[];
}

export interface KpiItem {
  label: string;
  value: string | number;
  delta?: string;
}

export interface KpiOutput {
  __kind: 'kpi';
  title?: string;
  items: KpiItem[];
}

export interface MarkdownOutput {
  __kind: 'markdown';
  text: string;
}

export interface ControlOutput {
  __kind: 'control';
  controlType: 'slider' | 'select' | 'toggle' | 'number';
  key: string;
  label: string;
  value: unknown;
  min?: number;
  max?: number;
  step?: number;
  options?: string[];
}

export interface StackOutput {
  __kind: 'stack';
  items: RichOutput[];
}

export type RichOutput =
  | TableOutput
  | GraphOutput
  | DiagramOutput
  | KpiOutput
  | MarkdownOutput
  | ControlOutput
  | StackOutput;
