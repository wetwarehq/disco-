export interface HostRequestForChallenge {
  id: string;
  command: string;
  keys: readonly string[];
  expiresAt: number;
}

export function requestChallenge(request: HostRequestForChallenge): string;
