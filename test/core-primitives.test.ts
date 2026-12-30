import { describe, expect, it } from 'vitest';
import {
  canPassGate,
  okEnvelope,
  type BilatticeValue,
  type BridgeAdapter,
  type FleetEvent,
} from '../src/core/primitives.js';
import { BridgeRegistry } from '../src/core/registry.js';

describe('core primitives', () => {
  it('allows only corroborated bilattice values through decision gates', () => {
    const states: Array<BilatticeValue<number>['support']> = [
      'unjudged',
      'partial',
      'widened',
      'conflicted',
    ];
    for (const support of states) {
      expect(canPassGate({ value: 1, support, witnesses: [] })).toBe(false);
    }
    expect(canPassGate({ value: 1, support: 'corroborated', witnesses: ['w1'] })).toBe(true);
  });

  it('validates, executes, and redacts via BridgeRegistry', async () => {
    const echo: BridgeAdapter<{ text: string }, { text: string; secret: string }> = {
      name: 'echo',
      validate: (input): input is { text: string } =>
        typeof input === 'object' && input !== null && typeof (input as { text?: unknown }).text === 'string',
      execute: async (input) => okEnvelope({ text: input.text, secret: 'raw' }, 'root:1'),
      redact: (out) => ({ ...out, secret: '[redacted]' }),
    };
    const registry = new BridgeRegistry().register(echo);
    const event: FleetEvent = {
      id: '1',
      source: 'discord',
      actor: 'u1',
      scope: 'c1',
      intent: 'echo',
      payload: { text: 'hi' },
      timestamp: 0,
    };
    expect(await registry.dispatch(event)).toEqual({
      status: 'ok',
      root: 'root:1',
      value: { text: 'hi', secret: '[redacted]' },
    });
    expect(await registry.dispatch({ ...event, intent: 'missing' })).toMatchObject({
      status: 'failed',
    });
    expect(await registry.dispatch({ ...event, payload: { nope: 1 } })).toMatchObject({
      status: 'failed',
    });
  });
});
