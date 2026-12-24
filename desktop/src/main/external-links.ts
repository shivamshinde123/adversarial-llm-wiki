/**
 * The only path from the app to `shell.openExternal`. Every URL passes the
 * http(s) scheme filter, is shown to the user in a confirmation dialog, and
 * is opened only after the user agrees. Electron-free for testing.
 */
import { parseExternalUrl } from '../shared/ipc-contract.ts';

export interface ExternalLinkDependencies {
  /** Shows the exact URL and resolves true only if the user chooses to open it. */
  readonly confirm: (url: string) => Promise<boolean>;
  /** Hands an already validated and confirmed URL to the operating system. */
  readonly open: (url: string) => Promise<void>;
}

export type ExternalLinkOpener = (url: unknown) => Promise<boolean>;

export function createExternalLinkOpener(deps: ExternalLinkDependencies): ExternalLinkOpener {
  // One dialog at a time: untrusted content cannot stack prompts.
  let pending = false;
  return async (candidate) => {
    const url = parseExternalUrl(candidate);
    if (url === null || pending) {
      return false;
    }
    pending = true;
    try {
      if (!(await deps.confirm(url))) {
        return false;
      }
      // Re-check the exact string handed to the OS.
      const confirmed = parseExternalUrl(url);
      if (confirmed === null) return false;
      await deps.open(confirmed);
      return true;
    } finally {
      pending = false;
    }
  };
}
