import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const PUBLIC_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../public',
);

interface ManifestIcon {
  src: string;
  sizes?: string;
  type?: string;
  purpose?: string;
}

interface WebManifest {
  name?: string;
  short_name?: string;
  start_url?: string;
  display?: string;
  icons?: ManifestIcon[];
}

describe('PWA assets', () => {
  it('provides a valid standalone webmanifest with 192x192 and 512x512 icons', () => {
    const manifestPath = path.join(PUBLIC_DIR, 'manifest.webmanifest');
    const raw = fs.readFileSync(manifestPath, 'utf8');
    const manifest = JSON.parse(raw) as WebManifest;

    assert.equal(manifest.display, 'standalone');
    assert.equal(manifest.start_url, '/');
    assert.ok(manifest.name && manifest.name.length > 0);
    assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 2);

    const pngSizes = new Set(
      manifest.icons
        .filter((icon) => icon.type === 'image/png')
        .map((icon) => icon.sizes),
    );
    assert.ok(pngSizes.has('192x192'));
    assert.ok(pngSizes.has('512x512'));

    for (const icon of manifest.icons) {
      const rel = icon.src.replace(/^\/+/, '');
      const fullPath = path.join(PUBLIC_DIR, rel);
      assert.ok(fs.existsSync(fullPath), `Missing manifest icon ${icon.src}`);
      const bytes = fs.readFileSync(fullPath);
      if (icon.type === 'image/png') {
        assert.deepEqual([...bytes.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
      } else if (icon.type === 'image/svg+xml') {
        assert.ok(bytes.toString('utf8').includes('<svg'));
      }
    }
  });

  it('provides a service worker that explicitly bypasses /api/ routes', () => {
    const swPath = path.join(PUBLIC_DIR, 'sw.js');
    const swSource = fs.readFileSync(swPath, 'utf8');
    assert.ok(swSource.includes("url.pathname.startsWith('/api/')"));
    assert.ok(swSource.includes("'/index.html'"));
  });
});
