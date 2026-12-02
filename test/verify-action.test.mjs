import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { readAction } from '../scripts/lib/action.mjs';

const ACTION_PATH = fileURLToPath(
  new URL('../.github/actions/verify-release-shape/action.yml', import.meta.url),
);
const ACTION_TEXT = readFileSync(ACTION_PATH, 'utf8');
const ACTION = readAction(ACTION_TEXT);

const VERIFY_RUN = 'node "${{ github.action_path }}/../../../scripts/verify-release-shape.mjs" "$WORKFLOW_PATH"';
const INSTALL_RUN =
  'pnpm install --frozen-lockfile --ignore-scripts --prod --dir "${{ github.action_path }}/../../.."';

test('verify-action-runs-the-verifier-on-the-given-path', () => {
  assert.strictEqual(ACTION.using, 'composite');
  assert.ok('workflow-path' in ACTION.inputs, 'action must declare input "workflow-path"');
  assert.strictEqual(ACTION.inputs['workflow-path'].default, '.github/workflows/release.yml');

  const lastStep = ACTION.steps.at(-1);
  assert.strictEqual(lastStep.run, VERIFY_RUN);
  assert.deepStrictEqual(lastStep.env, { WORKFLOW_PATH: '${{ inputs.workflow-path }}' });
});

test('verify-action-installs-from-the-committed-lockfile-without-scripts', () => {
  assert.ok(ACTION.steps.length >= 2, 'action must have at least an install step and a verify step');
  const installStep = ACTION.steps.at(-2);
  assert.strictEqual(installStep.run, INSTALL_RUN);

  for (const step of ACTION.steps) {
    const run = step.run;
    if (typeof run !== 'string') continue;
    assert.ok(!/\bnpm install\b/.test(run), `step "${step.name ?? step.id}" must not run "npm install"`);
    assert.ok(
      !/@[0-9]+(?:\.[0-9]+)*\b/.test(run),
      `step "${step.name ?? step.id}" must not name a package with a version`,
    );
  }
});

test('verify-action-holds-no-secret-and-no-other-uses', () => {
  assert.ok(!ACTION_TEXT.includes('secrets.'), 'action file must not reference secrets.*');
  assert.ok(!ACTION_TEXT.includes('uses:'), 'action file must not hold a "uses:" key');
  for (const step of ACTION.steps) {
    assert.strictEqual(step.uses, undefined);
  }
});
