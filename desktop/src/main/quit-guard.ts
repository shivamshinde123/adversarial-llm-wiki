/**
 * Holds the app's quit until the Python helper has stopped, so quitting never
 * leaves a helper process behind. Electron-free for testing: `main.ts`
 * registers the returned function for `before-quit`.
 */
export interface Stoppable {
  stop(): Promise<void>;
}

export function createBeforeQuitHandler(
  getHelper: () => Stoppable | null,
  quit: () => void,
): (event: { preventDefault(): void }) => void {
  let stopped = false;
  let stopping = false;
  return (event) => {
    const helper = getHelper();
    if (stopped || helper === null) return;
    event.preventDefault();
    if (stopping) return;
    stopping = true;
    void helper
      .stop()
      .catch(() => {
        // Stopping already kills a helper that does not exit; quit regardless.
      })
      .finally(() => {
        stopped = true;
        quit();
      });
  };
}
