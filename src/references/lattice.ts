import { blake3 } from '../ledger/blake3.js';
import { emptyGraph, join, root, type Vertex } from '../ledger/git1.js';
import { deterministicTextStalk, projectEmbeddingToStalk } from '../tools/openrouter-embeddings.js';
import {
  frameFromSeed,
  gaugeCovariantParallelTransport,
  hypersphereDistance,
  hypersphereExp,
  hypersphereLog,
  loopHolonomy,
} from './transport.js';
import { matVec, transpose } from '../sheaf/orthogonal.js';
import type { AnchorRole, ReferenceAsset } from './ingest.js';

export interface AnchorElement {
  id: string;
  role: AnchorRole;
  name: string;
  description: string;
  asset: ReferenceAsset;
  stalk: Float32Array;
  frame: Float32Array;
  weight: number;
}

export interface AnchorTransportReport {
  root: string;
  anchors: { id: string; role: AnchorRole; retention: number; driftRad: number }[];
  holonomyRad: number;
}

const ROLE_ORDER: readonly AnchorRole[] = ['character', 'object', 'environment', 'style'];
const ROLE_CUES: Record<AnchorRole, string> = {
  character: 'keep the same character',
  object: 'keep the same object',
  environment: 'same setting',
  style: 'same look',
};

function descriptionFor(asset: ReferenceAsset): string {
  if (asset.kind === 'text' && asset.text) return asset.text.slice(0, 120).replace(/\s+/g, ' ').trim();
  return asset.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function cleanCue(value: string): string {
  return value
    .replace(/\d+(?:[.,]\d+)?\s*(?:mm|cm|km|m|in|ft|px|sec|s|fps|gb|mb)?\b/gi, '')
    .replace(/\b(?:mm|cm|km|fps|px)\b/gi, '')
    .replace(/\s+/g, ' ')
    .replace(/[;,.:\s]+$/g, '')
    .trim();
}

function angularCosine(a: Float32Array, b: Float32Array): number {
  const distance = hypersphereDistance(a, b);
  return Math.cos(distance);
}

function descriptionsContext(anchors: readonly AnchorElement[]): string {
  return anchors.map((anchor) => anchor.description).filter(Boolean).join(' ');
}

export class AnchorElementLattice {
  private currentContext: Float32Array;
  private readonly elements: AnchorElement[];
  private readonly graphRoot: string;
  private readonly d: number;
  private readonly embed?: (text: string) => Promise<Float32Array>;
  private readonly retention = new Map<string, number>();

  private constructor(
    anchors: AnchorElement[],
    rootHex: string,
    d: number,
    initialContext: Float32Array,
    embed?: (text: string) => Promise<Float32Array>,
  ) {
    this.elements = anchors;
    this.graphRoot = rootHex;
    this.d = d;
    this.currentContext = initialContext;
    this.embed = embed;
  }

  static async build(
    assets: readonly ReferenceAsset[],
    opts: { d?: number; context?: string; embed?: (text: string) => Promise<Float32Array> } = {},
  ): Promise<AnchorElementLattice> {
    const d = opts.d ?? 8;
    if (!Number.isInteger(d) || d < 2) throw new RangeError('anchor stalk dimension must be at least 2');
    const anchors: AnchorElement[] = [];
    for (const asset of assets) {
      const description = descriptionFor(asset);
      const text = description || asset.name;
      const embedded = opts.embed
        ? projectEmbeddingToStalk(await opts.embed(text), d)
        : deterministicTextStalk(text, d);
      anchors.push({
        id: asset.id,
        role: asset.role,
        name: asset.name,
        description,
        asset,
        stalk: embedded,
        frame: frameFromSeed(asset.id, d),
        weight: asset.weight,
      });
    }

    const vertices: Vertex[] = anchors.map((anchor) => ({
      id: `anchor/${anchor.id}`,
      rank: 0,
      payload: blake3(Buffer.from(JSON.stringify({
        id: anchor.id,
        role: anchor.role,
        name: anchor.name,
        descriptionHash: Buffer.from(blake3(Buffer.from(anchor.description, 'utf8'))).toString('hex'),
      }), 'utf8')),
    }));
    const graph = join(emptyGraph(), { vertices, edges: [] }, blake3);
    const rootHex = Buffer.from(root(graph, blake3)).toString('hex');
    const initialText = opts.context?.trim() || descriptionsContext(anchors);
    const initialContext = opts.embed
      ? projectEmbeddingToStalk(await opts.embed(initialText || 'reference anchors'), d)
      : deterministicTextStalk(initialText || 'reference anchors', d);
    return new AnchorElementLattice(anchors, rootHex, d, initialContext, opts.embed);
  }

  get size(): number {
    return this.elements.length;
  }

  root(): string {
    return this.graphRoot;
  }

  transport(nextContext: string): AnchorTransportReport {
    const end = deterministicTextStalk(nextContext, this.d);
    const anchors: AnchorTransportReport['anchors'] = [];
    let firstTangent: Float32Array | undefined;
    for (const anchor of this.elements) {
      const tangent = hypersphereLog(anchor.stalk, this.currentContext);
      if (!firstTangent) firstTangent = tangent;
      const local = matVec(anchor.frame, tangent, this.d);
      const transportedLocal = gaugeCovariantParallelTransport(
        local,
        this.currentContext,
        end,
        anchor.frame,
        anchor.frame,
      );
      const transported = matVec(transpose(anchor.frame, this.d), transportedLocal, this.d);
      const moved = hypersphereExp(transported, end);
      const driftRad = hypersphereDistance(anchor.stalk, moved);
      anchors.push({
        id: anchor.id,
        role: anchor.role,
        retention: angularCosine(anchor.stalk, moved),
        driftRad,
      });
      this.retention.set(anchor.id, anchors[anchors.length - 1]!.retention);
    }
    const holonomyRad = firstTangent
      ? loopHolonomy(this.currentContext, [end], firstTangent).angleRad
      : 0;
    this.currentContext = end;
    return { root: this.graphRoot, anchors, holonomyRad };
  }

  cues(maxChars = 240): string {
    const ordered = [...this.elements].sort((a, b) => {
      const role = ROLE_ORDER.indexOf(a.role) - ROLE_ORDER.indexOf(b.role);
      if (role !== 0) return role;
      const score =
        b.weight * (this.retention.get(b.id) ?? 1) -
        a.weight * (this.retention.get(a.id) ?? 1);
      return score || a.id.localeCompare(b.id);
    });
    const clauses: string[] = [];
    let total = 0;
    for (const anchor of ordered) {
      const desc = cleanCue(anchor.description);
      if (!desc) continue;
      const clause = `${ROLE_CUES[anchor.role]}: ${desc}`;
      const addition = (clauses.length ? 2 : 0) + clause.length;
      if (total + addition > maxChars) {
        const remaining = maxChars - total - (clauses.length ? 2 : 0);
        if (remaining > ROLE_CUES[anchor.role].length + 2) {
          clauses.push(clause.slice(0, remaining).trimEnd());
        }
        break;
      }
      clauses.push(clause);
      total += addition;
    }
    return clauses.join('; ');
  }

  primaryImage(): ReferenceAsset | undefined {
    return this.elements
      .filter((anchor) => anchor.asset.kind === 'image')
      .sort((a, b) => {
        const role = ROLE_ORDER.indexOf(a.role) - ROLE_ORDER.indexOf(b.role);
        return role || b.weight - a.weight || a.id.localeCompare(b.id);
      })[0]?.asset;
  }

  imageAssets(limit = 4): ReferenceAsset[] {
    return this.elements
      .filter((anchor) => anchor.asset.kind === 'image')
      .sort((a, b) => {
        const role = ROLE_ORDER.indexOf(a.role) - ROLE_ORDER.indexOf(b.role);
        return role || b.weight - a.weight || a.id.localeCompare(b.id);
      })
      .slice(0, Math.max(0, limit))
      .map((anchor) => anchor.asset);
  }

  midjourneyFlags(): string {
    const urls = (roles: readonly AnchorRole[]) => this.elements
      .filter((anchor) => anchor.asset.kind === 'image' && roles.includes(anchor.role) && anchor.asset.url?.startsWith('https://'))
      .sort((a, b) => ROLE_ORDER.indexOf(a.role) - ROLE_ORDER.indexOf(b.role) || b.weight - a.weight)
      .map((anchor) => anchor.asset.url!);
    const character = urls(['character', 'object']);
    const style = urls(['environment', 'style']);
    return [
      ...(character.length ? [`--cref ${character.join(' ')}`] : []),
      ...(style.length ? [`--sref ${style.join(' ')}`] : []),
    ].join(' ');
  }
}
