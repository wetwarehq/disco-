/**
 * Thin adapter for `ekzhang/jax-js` (`@jax-js/jax`) — the `[Aa]` recursion/tensor compute layer.
 * Keeps `@jax-js/jax` optional at daemon runtime while giving agents and Activity surfaces a
 * typed contract for WASM/WebGPU numerical computation without Python.
 */

export type JaxBackend = 'webgpu' | 'wasm' | 'cpu';

export interface JaxRuntimeInfo {
  available: boolean;
  backend: JaxBackend;
  packageName: string;
}

export interface JaxModuleLike {
  numpy?: Record<string, unknown>;
  grad?: (...args: unknown[]) => unknown;
  jit?: (...args: unknown[]) => unknown;
  defaultDevice?: (device: string) => void;
}

/** Detect the best available numerical backend for the current JS runtime. */
export function detectJaxBackend(env: { hasWebGpu?: boolean; hasWasm?: boolean } = {}): JaxBackend {
  const hasWebGpu =
    env.hasWebGpu ?? Boolean(typeof globalThis !== 'undefined' && 'navigator' in globalThis && (globalThis.navigator as { gpu?: unknown })?.gpu);
  if (hasWebGpu) return 'webgpu';
  const hasWasm = env.hasWasm ?? typeof WebAssembly !== 'undefined';
  if (hasWasm) return 'wasm';
  return 'cpu';
}

/** Dynamically load `@jax-js/jax` when installed in the runtime or sandbox. */
export async function loadJaxModule(
  importer: (specifier: string) => Promise<unknown> = (specifier) => import(specifier),
): Promise<JaxModuleLike | null> {
  try {
    const mod = (await importer('@jax-js/jax')) as JaxModuleLike;
    return mod ?? null;
  } catch {
    return null;
  }
}

export async function inspectJaxRuntime(
  importer?: (specifier: string) => Promise<unknown>,
): Promise<JaxRuntimeInfo> {
  const mod = await loadJaxModule(importer);
  return {
    available: mod !== null,
    backend: detectJaxBackend(),
    packageName: '@jax-js/jax',
  };
}

/** Concise prompt guidance injected into agent instructions for `[Aa]` JAX.js apps. */
export const JAX_JS_CONTRACT =
  'For browser numerical/ML/simulation compute ([Aa]), vendor `@jax-js/jax` (preinstalled in `/opt/ensemble/node_modules/@jax-js/jax` in the sandbox) into `./public-app/vendor/` and prefer WebGPU with WASM fallback.';
