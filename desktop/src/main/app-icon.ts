/**
 * The app's own icon for its windows. electron-builder embeds the same icon in
 * the installer and the .exe (electron-builder.json), which is what the
 * taskbar and the Start menu shortcut show; the window icon covers runs from
 * an unpacked build too. `scripts/build.mjs` copies both files into
 * `dist/icons/`, so they ship inside the app's ASAR.
 */
import path from 'node:path';

export const ICON_FILES = Object.freeze({ win32: 'icon.ico', other: 'icon-256.png' });

/** The window icon for a platform: the multi-size .ico on Windows, a 256px PNG elsewhere. */
export function windowIconPath(mainDir: string, platform: NodeJS.Platform): string {
  return path.join(mainDir, '..', 'icons', platform === 'win32' ? ICON_FILES.win32 : ICON_FILES.other);
}
