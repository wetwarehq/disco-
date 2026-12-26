import { join } from 'node:path';
import { buildPrompt, type Prompt } from '../agent/prompt.js';
import { GitHubReader } from '../context/github.js';
import { formatIssues, LinearDigest, selectIssues } from '../context/linear.js';
import { rank } from '../context/og.js';
import { routeIndex, selectNodes, SpecbaseCache } from '../context/specbase.js';
import type { Envelope } from '../envelope.js';
import { classify } from '../router/classify.js';
import type { Route } from '../router/rules.js';
import type { FleetConfig, Runtime } from './config.js';

export function specbaseRefreshMs(token?: string): number {
  return token ? 10 * 60_000 : 60 * 60_000;
}

export class ContextGate {
  private specbases: SpecbaseCache;
  private linear: LinearDigest | null;

  constructor(
    private rt: Runtime,
    fleet: FleetConfig,
    fetchFn: typeof fetch = fetch,
  ) {
    this.specbases = new SpecbaseCache(
      new GitHubReader(rt.githubToken, fetchFn),
      join(rt.dataDir, 'cache', 'specbases'),
      specbaseRefreshMs(rt.githubToken),
    );
    this.linear =
      rt.linearApiKey && fleet.defaults.linearTeam
        ? new LinearDigest(rt.linearApiKey, fleet.defaults.linearTeam, fetchFn, undefined, {
            cachePath: join(rt.dataDir, 'cache', `linear-${fleet.defaults.linearTeam}.json`),
          })
        : null;
    this.fetchFn = fetchFn;
  }
  private fetchFn: typeof fetch;

  /** A context source that is down degrades the prompt; it never fails the job. */
  async prompt(e: Envelope, r: Route, opts: { delegate?: boolean; turnContext?: string[] } = {}): Promise<Prompt> {
    const bases = (await Promise.all(r.specbases.map((repo) => this.specbases.get(repo).catch(() => null)))).filter(
      (b) => b !== null,
    );
    const nodes: string[] = [];
    for (const b of bases) {
      let ids: string[] | undefined;
      if (rank(b.rows, e.text).length === 0 && this.rt.classifierModel && this.rt.openrouterApiKey) {
        ids = await classify(e.text, b.rows, { apiKey: this.rt.openrouterApiKey, model: this.rt.classifierModel, fetchFn: this.fetchFn });
      }
      nodes.push(...selectNodes(b, e.text, ids));
    }
    const issues = this.linear ? await this.linear.issues().then((all) => formatIssues(selectIssues(all, e.text))).catch(() => '') : '';
    return buildPrompt(e, {
      role: r.persona?.role ?? r.bot.role,
      personas: r.persona || !opts.delegate ? undefined : r.bot.personas,
      routeIndexes: bases.map(routeIndex),
      nodes,
      issues,
      turnContext: opts.turnContext,
    });
  }
}
