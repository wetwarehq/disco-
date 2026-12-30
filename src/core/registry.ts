import {
  failedEnvelope,
  type BridgeAdapter,
  type FleetEvent,
  type ResultEnvelope,
} from './primitives.js';

/**
 * Single declarative registry for external bridges and event routing.
 * Replaces duplicated dispatch tables across gateway.ts, hook.ts, and *-directives.ts.
 */
export class BridgeRegistry {
  private readonly adapters = new Map<string, BridgeAdapter<unknown, unknown>>();

  register<I, O>(adapter: BridgeAdapter<I, O>): this {
    if (this.adapters.has(adapter.name)) {
      throw new Error(`bridge already registered: ${adapter.name}`);
    }
    this.adapters.set(adapter.name, adapter as BridgeAdapter<unknown, unknown>);
    return this;
  }

  names(): string[] {
    return [...this.adapters.keys()];
  }

  async dispatch(event: FleetEvent): Promise<ResultEnvelope<unknown>> {
    const adapter = this.adapters.get(event.intent);
    if (!adapter) {
      return failedEnvelope(`unknown bridge intent: ${event.intent}`);
    }
    if (!adapter.validate(event.payload)) {
      return failedEnvelope(`invalid payload for bridge: ${adapter.name}`);
    }
    try {
      const result = await adapter.execute(event.payload, {
        actor: event.actor,
        scope: event.scope,
      });
      if (result.value !== null) {
        return { ...result, value: adapter.redact(result.value) };
      }
      return result;
    } catch (error) {
      return failedEnvelope(error instanceof Error ? error.message : String(error));
    }
  }
}
