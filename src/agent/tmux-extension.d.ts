interface TmuxToolApi {
  registerTool(tool: {
    name: string;
    label: string;
    description: string;
    parameters: Record<string, unknown>;
    execute(toolCallId: string, params: Record<string, unknown>): Promise<{
      content: Array<{ type: 'text'; text: string }>;
      details: Record<string, never>;
      isError?: boolean;
    }>;
  }): void;
}

export function isTmuxKey(key: string): boolean;
export function sshxSocketUrl(reader: string): string;
export function sshxZeros(secret: string): Promise<Uint8Array>;
export function cborEncode(value: unknown): Uint8Array;
export function cborDecode(input: Uint8Array | ArrayBuffer): unknown;
interface SshxSocket {
  binaryType: string;
  send(data: Uint8Array): void;
  close(): void;
  addEventListener(type: 'message', listener: (event: { data: ArrayBuffer | Uint8Array }) => void): void;
  addEventListener(type: 'error' | 'close', listener: () => void): void;
}
export function registerTmuxTool(
  pi: TmuxToolApi,
  options?: {
    label?: string;
    cwd?: string;
    sessionDir?: string;
    server?: string;
    invoke?: (args: string[]) => Promise<string>;
    spawn?: typeof import('node:child_process').spawn;
    connect?: (url: string) => SshxSocket;
  },
): void;
declare const tmuxExtension: (pi: TmuxToolApi) => void;
export default tmuxExtension;
