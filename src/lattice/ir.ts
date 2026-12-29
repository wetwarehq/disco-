export type DialectName =
  | 'builtin'
  | 'ts'
  | 'py'
  | 'sh'
  | 'doc'
  | 'sym'
  | 'dep'
  | 'call'
  | 'effect';

export interface Location {
  file: string;
  line: number;
  col?: number;
  endLine?: number;
}

export interface MlirType {
  dialect: string;
  name: string;
  params?: string[];
}

export type AttributeValue =
  | string
  | number
  | boolean
  | null
  | AttributeValue[]
  | { [key: string]: AttributeValue };

export interface Value {
  id: string;
  type: MlirType;
}

export interface Block {
  label: string;
  args: Value[];
  ops: Operation[];
}

export interface Region {
  blocks: Block[];
}

export interface Operation {
  id: string;
  dialect: DialectName;
  name: string;
  symName?: string;
  operands: string[];
  results: Value[];
  attrs: Record<string, AttributeValue>;
  regions: Region[];
  loc: Location;
}

export interface SymbolEntry {
  symName: string;
  qname: string;
  kind: 'func' | 'class' | 'type' | 'var' | 'script' | 'section';
  file: string;
  dialect: DialectName;
  exported: boolean;
  line: number;
  endLine?: number;
  opId: string;
  lines: number;
}

export interface FileSummary {
  path: string;
  dialect: DialectName;
  lines: number;
  bytes: number;
  imports: number;
  symbols: number;
  calls: number;
  effects: number;
}

export interface ModuleStats {
  files: number;
  skippedFiles: number;
  truncated: boolean;
  totalLines: number;
  totalBytes: number;
  ops: number;
  symbols: number;
  imports: number;
  calls: number;
  effects: number;
  dialects: Record<string, number>;
}

export interface ModuleOp {
  name: string;
  root: Operation;
  symbols: Record<string, SymbolEntry>;
  files: FileSummary[];
  stats: ModuleStats;
}

export function mlirType(dialect: string, name: string, params?: string[]): MlirType {
  return params && params.length > 0 ? { dialect, name, params } : { dialect, name };
}

export function formatMlirType(type: MlirType): string {
  if (type.dialect === 'builtin') {
    return type.params?.length ? `${type.name}<${type.params.join(', ')}>` : type.name;
  }
  const base = `!${type.dialect}.${type.name}`;
  return type.params?.length ? `${base}<${type.params.join(', ')}>` : base;
}

export function fullOpName(op: Pick<Operation, 'dialect' | 'name'>): string {
  return `${op.dialect}.${op.name}`;
}

export function createBlock(label: string, ops: Operation[] = [], args: Value[] = []): Block {
  return { label, args, ops };
}

export function createRegion(ops: Operation[] = [], label = 'bb0', args: Value[] = []): Region {
  return { blocks: [createBlock(label, ops, args)] };
}

export function createOp(input: {
  id: string;
  dialect: DialectName;
  name: string;
  symName?: string;
  operands?: string[];
  results?: Value[];
  attrs?: Record<string, AttributeValue>;
  regions?: Region[];
  loc: Location;
}): Operation {
  return {
    id: input.id,
    dialect: input.dialect,
    name: input.name,
    ...(input.symName !== undefined ? { symName: input.symName } : {}),
    operands: input.operands ?? [],
    results: input.results ?? [],
    attrs: input.attrs ?? {},
    regions: input.regions ?? [],
    loc: input.loc,
  };
}

export function* walkOps(op: Operation): Generator<Operation> {
  yield op;
  for (const region of op.regions) {
    for (const block of region.blocks) {
      for (const child of block.ops) {
        yield* walkOps(child);
      }
    }
  }
}

export function fileOps(module: ModuleOp): Operation[] {
  const topBlock = module.root.regions[0]?.blocks[0];
  return topBlock ? topBlock.ops : [];
}
