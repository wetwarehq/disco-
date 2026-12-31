import { createHash } from 'node:crypto';

export interface HostRequestChallengeInput {
  id: string;
  command: string;
  keys: readonly string[];
  expiresAt: number;
}

function digest(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('base64url');
}

export function hostRequestChallenge(request: HostRequestChallengeInput): string {
  return digest(
    JSON.stringify({
      v: 1,
      id: request.id,
      command: request.command,
      keys: request.keys,
      expiresAt: request.expiresAt,
    }),
  );
}

export function hostEnrollmentChallenge(token: string): string {
  return digest(`disco-host-enroll\n${token}`);
}

export function hostEnrollmentApprovalChallenge(credential: { id: string; publicKey: string }): string {
  return digest(
    JSON.stringify({
      v: 1,
      enroll: credential.id,
      publicKey: credential.publicKey,
    }),
  );
}
