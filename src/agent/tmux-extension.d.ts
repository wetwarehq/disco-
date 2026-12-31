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
export function registerTmuxTool(
  pi: TmuxToolApi,
  options?: {
    label?: string;
    cwd?: string;
    sessionDir?: string;
    server?: string;
    invoke?: (args: string[]) => Promise<string>;
    spawn?: typeof import('node:child_process').spawn;
  },
): void;
declare const tmuxExtension: (pi: TmuxToolApi) => void;
export default tmuxExtension;
