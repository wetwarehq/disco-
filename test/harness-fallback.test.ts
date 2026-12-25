import { describe, expect, it, vi } from 'vitest';
import { withFallback } from '../src/agent/harness.js';

describe('withFallback', () => {
  it('returns a successful primary attempt without retrying', async () => {
    const attempt = vi.fn(async (model: string) => `response from ${model}`);
    const onFallback = vi.fn();

    await expect(withFallback(attempt, 'primary', 'fallback', undefined, onFallback)).resolves.toBe(
      'response from primary',
    );
    expect(attempt).toHaveBeenCalledOnce();
    expect(attempt).toHaveBeenCalledWith('primary');
    expect(onFallback).not.toHaveBeenCalled();
  });

  it('retries with the fallback model and reports the primary error', async () => {
    const primaryError = new Error('primary unavailable');
    const attempt = vi
      .fn<(model: string) => Promise<string>>()
      .mockRejectedValueOnce(primaryError)
      .mockResolvedValueOnce('fallback response');
    const onFallback = vi.fn();

    await expect(withFallback(attempt, 'primary', 'fallback', undefined, onFallback)).resolves.toBe(
      'fallback response',
    );
    expect(attempt.mock.calls).toEqual([['primary'], ['fallback']]);
    expect(onFallback).toHaveBeenCalledOnce();
    expect(onFallback).toHaveBeenCalledWith(primaryError);
  });

  it('rethrows when no fallback is configured', async () => {
    const error = new Error('primary unavailable');
    const attempt = vi.fn<(model: string) => Promise<string>>().mockRejectedValueOnce(error);

    await expect(withFallback(attempt, 'primary', undefined, undefined, vi.fn())).rejects.toBe(error);
    expect(attempt).toHaveBeenCalledOnce();
  });

  it('rethrows without retrying when the signal is aborted', async () => {
    const error = new Error('primary unavailable');
    const attempt = vi.fn<(model: string) => Promise<string>>().mockRejectedValueOnce(error);
    const controller = new AbortController();
    controller.abort();

    await expect(withFallback(attempt, 'primary', 'fallback', controller.signal, vi.fn())).rejects.toBe(error);
    expect(attempt).toHaveBeenCalledOnce();
  });

  it("propagates the fallback attempt's own failure", async () => {
    const primaryError = new Error('primary unavailable');
    const fallbackError = new Error('fallback unavailable');
    const attempt = vi
      .fn<(model: string) => Promise<string>>()
      .mockRejectedValueOnce(primaryError)
      .mockRejectedValueOnce(fallbackError);

    await expect(withFallback(attempt, 'primary', 'fallback', undefined, vi.fn())).rejects.toBe(fallbackError);
    expect(attempt.mock.calls).toEqual([['primary'], ['fallback']]);
  });
});
