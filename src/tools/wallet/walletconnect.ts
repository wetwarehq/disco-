import { SignClient } from '@walletconnect/sign-client';
import type { WalletClient } from './index.js';
import type { WalletStore } from './store.js';

/** Public ID, shared with wetwarehq/wallet-connect. */
const DEFAULT_PROJECT_ID = 'cb9aa2fb5c2f782e81aab148b693d420';

export function createWalletConnectClient(opts: {
  projectId?: string;
  origin: string;
}): (storage: WalletStore) => Promise<WalletClient> {
  return async (storage) =>
    SignClient.init({
      projectId: opts.projectId ?? DEFAULT_PROJECT_ID,
      storage: storage as NonNullable<Parameters<typeof SignClient.init>[0]>['storage'],
      logger: 'silent',
      metadata: {
        name: 'Disco',
        description: 'Wetware Discord fleet',
        url: opts.origin,
        icons: [`${opts.origin}/connect/icon.svg`],
      },
    });
}
