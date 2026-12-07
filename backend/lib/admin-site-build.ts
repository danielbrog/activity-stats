import * as fs from 'fs';
import * as path from 'path';
import { buildSync } from 'esbuild';

/** The admin site's sources: TypeScript in `src/`, static files in `public/`. */
export const ADMIN_SITE_DIR = path.join(__dirname, '..', 'admin-site');

/**
 * Bump this when the build settings below change. The deploy only uploads the site when its
 * asset hash changes, and the hash covers the files in ADMIN_SITE_DIR and this value, not this
 * file's settings or the esbuild version.
 */
export const BUNDLE_REV = '1';

/**
 * Builds the site into `outDir`: `src/main.ts` bundled into one `app.js`, plus every file in
 * `public/`. Throws on any compile error, so a broken page stops `cdk deploy` instead of
 * deploying. Runs on the deploying machine during synth (no Docker).
 */
export function buildAdminSite(outDir: string, siteDir: string = ADMIN_SITE_DIR): void {
  // The copy below would silently replace the built script, and src/ changes would stop
  // reaching the site.
  if (fs.existsSync(path.join(siteDir, 'public', 'app.js'))) {
    throw new Error('admin-site/public/app.js would replace the built script: remove it, or change the build');
  }
  buildSync({
    entryPoints: [path.join(siteDir, 'src', 'main.ts')],
    outfile: path.join(outDir, 'app.js'),
    tsconfig: path.join(siteDir, 'tsconfig.json'),
    bundle: true,
    minify: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    legalComments: 'none',
    logLevel: 'silent',
  });
  fs.cpSync(path.join(siteDir, 'public'), outDir, { recursive: true });
}
