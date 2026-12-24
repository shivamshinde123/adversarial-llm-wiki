/**
 * The `app://` protocol handler. Electron-free, so it is tested by calling it
 * with plain `Request` objects: every response it returns, including errors,
 * carries the Content-Security-Policy and the other hardening headers.
 */
import { readFile as fsReadFile } from 'node:fs/promises';
import { RENDERER_RESPONSE_HEADERS, resolveRendererAsset } from './policy.ts';

export type ReadAsset = (filePath: string) => Promise<Uint8Array>;

function respond(status: number, body: BodyInit | null, contentType: string): Response {
  return new Response(body, {
    status,
    headers: { ...RENDERER_RESPONSE_HEADERS, 'content-type': contentType },
  });
}

export function createRendererProtocolHandler(
  rendererRoot: string,
  readAsset: ReadAsset = fsReadFile,
): (request: Request) => Promise<Response> {
  return async (request) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return respond(405, 'Method not allowed', 'text/plain; charset=utf-8');
    }
    const asset = resolveRendererAsset(rendererRoot, request.url);
    if (asset === null) {
      return respond(404, 'Not found', 'text/plain; charset=utf-8');
    }
    let body: Uint8Array;
    try {
      body = await readAsset(asset.filePath);
    } catch {
      return respond(404, 'Not found', 'text/plain; charset=utf-8');
    }
    return respond(200, request.method === 'HEAD' ? null : new Uint8Array(body), asset.mimeType);
  };
}
