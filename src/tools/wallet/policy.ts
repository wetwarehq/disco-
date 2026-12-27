export class WalletError extends Error {}

export function assertWalletUser(userId: string, allowedUsers: string[]): void {
  if (allowedUsers.length === 0) {
    throw new WalletError('/wallet is off: set integrations.wallet.allowedUsers in fleet.json.');
  }
  if (!allowedUsers.includes(userId)) throw new WalletError('This account is not authorized to use /wallet.');
}
