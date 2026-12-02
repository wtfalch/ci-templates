import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const packageJsonPath = fileURLToPath(new URL('../package.json', import.meta.url));
const pkg = JSON.parse(readFileSync(packageJsonPath, 'utf8'));

test('pnpm-test-runs-the-node-test-runner', () => {
  assert.strictEqual(pkg.private, true);
  assert.strictEqual(pkg.scripts.test, 'node --test');
  assert.strictEqual(pkg.scripts.check, 'pnpm test');
});
