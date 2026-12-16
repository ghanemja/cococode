import * as fs from 'node:fs';

/** Read from package.json so the version has a single source of truth. */
export const VERSION: string = (() => {
  try {
    const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: string };
    return pkg.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
})();

/**
 * The command's name: "coco", or "opencad" when started as opencad (CAD first). The launcher sets it
 * before loading anything else.
 */
export const APP_NAME: string = (globalThis as { COCO_APP_NAME?: string }).COCO_APP_NAME ?? 'coco';

/** opencad: the CAD agent. It starts in CAD mode unless --code is given. */
export const IS_OPENCAD = APP_NAME === 'opencad';
