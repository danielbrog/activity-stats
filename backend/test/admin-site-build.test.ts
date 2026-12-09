import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { App, Stack } from 'aws-cdk-lib';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import { AdminSite } from '../lib/admin-site';
import { ADMIN_SITE_DIR, buildAdminSite } from '../lib/admin-site-build';

const tempDir = (name: string) => fs.mkdtempSync(path.join(os.tmpdir(), `admin-site-${name}-`));

/** What the site's files must never contain: ways to turn text into markup or code. */
const FORBIDDEN = [
  /\binnerHTML\b/,
  /\bouterHTML\b/,
  /\binsertAdjacentHTML\b/,
  /\bdocument\.write(ln)?\b/,
  /\beval\s*\(/,
  /\bnew\s+Function\b/,
  /\bsrcdoc\b/,
  /\bcreateContextualFragment\b/,
  /\bDOMParser\b/,
  /\bsetAttribute(NS|Node)?\b/, // set properties (className, scope, title) instead
  /\bset(Timeout|Interval)\(\s*['"`]/,
  /\b(set|parse)HTMLUnsafe\b/,
  /\bFunction\s*\(/,
  /javascript:/i,
  /\.on[a-z]+\s*=(?!=)/, // handler properties: use addEventListener
  /createElement\(\s*['"`]script/i,
  /\bimport\s*\(/,
  /\bimportScripts\b/,
  /\bnew\s+Worker\b/,
  // No form is ever submitted (CSP form-action 'none'): buttons are type=button.
  /\brequestSubmit\b/,
  /\.submit\s*\(/,
  /<form\b/i,
  /\bel\(\s*['"`]form['"`]/,
  // Tokens stay in sessionStorage and are never logged.
  /\blocalStorage\b/,
  /\bconsole\./,
];

describe('admin site build', () => {
  const out = tempDir('build');
  beforeAll(() => buildAdminSite(out));
  afterAll(() => fs.rmSync(out, { recursive: true, force: true }));

  test('makes one script plus the static pages and stylesheet, and nothing else', () => {
    expect(fs.readdirSync(out).sort()).toEqual(['app.js', 'error.html', 'index.html', 'style.css']);
    // config.json comes from the deployment itself, per stage; a copy here would be overwritten.
    expect(fs.readFileSync(path.join(out, 'app.js'), 'utf8')).toContain('Sign in');
  });

  test('a hand-made public/app.js is refused, not shipped over the built one', () => {
    const site = tempDir('clash');
    fs.cpSync(ADMIN_SITE_DIR, site, { recursive: true });
    fs.writeFileSync(path.join(site, 'public', 'app.js'), 'console.log("stale");\n');
    const clashOut = tempDir('clash-out');
    try {
      expect(() => buildAdminSite(clashOut, site)).toThrow(/public\/app\.js/);
    } finally {
      for (const dir of [site, clashOut]) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // esbuild doesn't check types (`npm run build` does); it fails on syntax and missing files.
  test('a build error throws instead of deploying a broken page', () => {
    const site = tempDir('broken');
    fs.cpSync(ADMIN_SITE_DIR, site, { recursive: true });
    fs.writeFileSync(path.join(site, 'src', 'main.ts'), 'import { missing } from "./nowhere";\nmissing();\n');
    const brokenOut = tempDir('broken-out');
    try {
      expect(() => buildAdminSite(brokenOut, site)).toThrow(/nowhere/);
    } finally {
      for (const dir of [site, brokenOut]) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('neither the sources nor the built script can turn text into markup or code, or leak tokens', () => {
    const srcDir = path.join(ADMIN_SITE_DIR, 'src');
    const files = [
      ...fs
        .readdirSync(srcDir, { recursive: true, withFileTypes: true })
        .filter((e) => e.isFile())
        .map((e) => path.join(e.parentPath, e.name)),
      path.join(out, 'app.js'),
    ];
    expect(files.length).toBeGreaterThan(2);
    for (const file of files) {
      const text = fs.readFileSync(file, 'utf8');
      for (const pattern of FORBIDDEN) {
        expect({ file: path.basename(file), pattern: String(pattern), match: pattern.test(text) }).toEqual({
          file: path.basename(file),
          pattern: String(pattern),
          match: false,
        });
      }
    }
  });
});

test.each(['auth.ts', 'queue.ts', 'decide.ts'])('%s touches no page globals, so jest tests what ships', (file) => {
  const source = fs.readFileSync(path.join(ADMIN_SITE_DIR, 'src', file), 'utf8');
  expect(source.match(/\b(window|document|sessionStorage|localStorage|location|history|navigator|fetch)\b/g)).toBeNull();
});

test('no page holds a form, so nothing can trip the CSP form-action', () => {
  const publicDir = path.join(ADMIN_SITE_DIR, 'public');
  const pages = fs.readdirSync(publicDir).filter((name) => name.endsWith('.html'));
  expect(pages.length).toBeGreaterThan(0);
  for (const page of pages) expect(fs.readFileSync(path.join(publicDir, page), 'utf8')).not.toMatch(/<form\b/i);
});

test('only el.ts makes elements, so all text goes in through textContent', () => {
  const makers = fs
    .readdirSync(path.join(ADMIN_SITE_DIR, 'src'), { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && fs.readFileSync(path.join(e.parentPath, e.name), 'utf8').includes('createElement'))
    .map((e) => e.name);
  expect(makers).toEqual(['el.ts']);
});

test('the stylesheet stays on the site and keeps rider text in its box', () => {
  const css = fs.readFileSync(path.join(ADMIN_SITE_DIR, 'public', 'style.css'), 'utf8');
  expect(css).not.toMatch(/@import|url\(/i);
  // `anywhere` would let columns shrink to one letter, and the height cap would then cut names.
  expect(css).not.toContain('overflow-wrap: anywhere');
  for (const rule of ['overflow-wrap: break-word', 'unicode-bidi: plaintext', 'min-width: 12em', 'color-scheme']) {
    expect(css).toContain(rule);
  }
  const index = fs.readFileSync(path.join(ADMIN_SITE_DIR, 'public', 'index.html'), 'utf8');
  expect(index).toContain('<link rel="stylesheet" href="/style.css">');
});

describe('admin site deployment with real bundling', () => {
  // The stack tests skip bundling to stay fast, so this runs the real path once: CDK calls
  // the local build during synth, never Docker.
  test('stages the built site, not the sources', () => {
    const outdir = tempDir('synth');
    try {
      const app = new App({ outdir });
      const stack = new Stack(app, 'SiteOnly', { env: { account: '1'.repeat(12), region: 'us-east-2' } });
      new AdminSite(stack, 'AdminSite', {
        userPool: new cognito.UserPool(stack, 'Pool'),
        signInUrl: 'https://sign-in.example',
        apiDomainName: 'api.example',
      });
      app.synth();
      const staged = fs
        .readdirSync(outdir)
        .filter((d) => d.startsWith('asset.'))
        .map((d) => path.join(outdir, d))
        .filter((d) => fs.statSync(d).isDirectory() && fs.existsSync(path.join(d, 'app.js')));
      expect(staged).toHaveLength(1);
      expect(fs.readdirSync(staged[0]).sort()).toEqual(['app.js', 'error.html', 'index.html', 'style.css']);
    } finally {
      fs.rmSync(outdir, { recursive: true, force: true });
    }
  }, 30_000);
});
