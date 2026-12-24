/**
 * Renderer entry. Runs sandboxed with no Node access; it reaches the main
 * process only through `window.wiki`. Screens arrive in later issues.
 */
import type { WikiApi } from '../shared/renderer-api.ts';

declare global {
  interface Window {
    readonly wiki: WikiApi;
  }
}

function setStatus(text: string): void {
  const status = document.getElementById('status');
  if (status !== null) status.textContent = text;
}

async function start(): Promise<void> {
  try {
    const info = await window.wiki.app.getInfo();
    setStatus(`Version ${info.version} · Electron ${info.electronVersion} · ${info.platform}-${info.arch}`);
  } catch {
    setStatus('The desktop shell could not reach the main process.');
  }

  // External links never navigate the window: the main process confirms first.
  document.addEventListener('click', (event) => {
    const target = event.target;
    const link = target instanceof Element ? target.closest('a[href]') : null;
    if (!(link instanceof HTMLAnchorElement)) return;
    event.preventDefault();
    void window.wiki.shell.openExternal(link.href).catch(() => setStatus('That link cannot be opened.'));
  });
}

void start();
