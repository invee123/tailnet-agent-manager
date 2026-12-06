import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function walkTsFiles(dir) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkTsFiles(full));
    } else if (entry.isFile() && /\.(ts|tsx|mts|js|mjs)$/.test(entry.name)) {
      results.push(full);
    }
  }
  return results;
}

const errors = [];

// 1. packages/shared/src must remain browser-safe (no node:* or Node built-in imports)
for (const file of walkTsFiles(path.join(rootDir, 'packages/shared/src'))) {
  const text = fs.readFileSync(file, 'utf8');
  if (/(?:from\s+['"]node:|import\s+['"]node:|require\(['"]node:)/.test(text)) {
    errors.push(`Forbidden node:* import in shared package: ${path.relative(rootDir, file)}`);
  }
}

// 2. packages/mcp/src and packages/frontend/src must never import ssh2 (must use backend HTTP/WS API)
for (const pkg of ['mcp', 'frontend']) {
  for (const file of walkTsFiles(path.join(rootDir, `packages/${pkg}/src`))) {
    const text = fs.readFileSync(file, 'utf8');
    if (/(?:from\s+['"]ssh2['"]|import\s+['"]ssh2['"]|require\(['"]ssh2['"]\))/.test(text)) {
      errors.push(`Forbidden ssh2 import in ${pkg} package: ${path.relative(rootDir, file)}`);
    }
  }
}

// 3. Ensure no file defaults a server listener to 0.0.0.0
for (const file of walkTsFiles(path.join(rootDir, 'packages/backend/src'))) {
  const text = fs.readFileSync(file, 'utf8');
  if (/\.listen\([^)]*['"]0\.0\.0\.0['"]/.test(text)) {
    errors.push(`Forbidden 0.0.0.0 listen call in ${path.relative(rootDir, file)}`);
  }
}

if (errors.length > 0) {
  for (const err of errors) {
    console.error(`[boundary-check] ERROR: ${err}`);
  }
  process.exit(1);
}

console.log('[boundary-check] All architectural boundary checks passed.');
