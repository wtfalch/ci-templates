import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { readAction } from '../scripts/lib/action.mjs';
import { readWorkflow } from '../scripts/lib/workflow.mjs';

const ACTION_PATH = fileURLToPath(
  new URL('../.github/actions/release-setup/action.yml', import.meta.url),
);
const ACTION_TEXT = readFileSync(ACTION_PATH, 'utf8');
const ACTION = readAction(ACTION_TEXT);

const PR_CHECK_PATH = fileURLToPath(new URL('../.github/workflows/pr-check.yml', import.meta.url));
const PR_CHECK = readWorkflow(readFileSync(PR_CHECK_PATH, 'utf8'));
const PR_CHECK_LINT_STEPS = PR_CHECK.jobs.lint.steps;

const INSTALL_RUN = 'pnpm install --frozen-lockfile --ignore-scripts';
const SHA_PATTERN = /^[^/]+\/[^@]+@[0-9a-f]{40}$/;

test('setup-action-runs-checkout-pnpm-node-and-install-in-order', () => {
  assert.strictEqual(ACTION.steps.length, 4);
  const [checkoutStep, pnpmStep, nodeStep, installStep] = ACTION.steps;

  assert.match(checkoutStep.uses, /^actions\/checkout@/);
  assert.match(pnpmStep.uses, /^pnpm\/action-setup@/);
  assert.match(nodeStep.uses, /^actions\/setup-node@/);
  assert.strictEqual(nodeStep.with.cache, 'pnpm');

  assert.strictEqual(installStep.uses, undefined);
  assert.strictEqual(installStep.run, INSTALL_RUN);
});

test('setup-action-pins-every-third-party-action-by-sha', () => {
  for (const step of ACTION.steps) {
    if (step.uses === undefined) continue;
    assert.match(step.uses, SHA_PATTERN, `"${step.uses}" must be owner/name@ plus 40 hex characters`);
  }

  const [checkoutStep, pnpmStep, nodeStep] = ACTION.steps;
  const [checkInCheckout, checkInPnpm, checkInNode] = PR_CHECK_LINT_STEPS;

  assert.strictEqual(checkoutStep.uses, checkInCheckout.uses);
  assert.strictEqual(pnpmStep.uses, checkInPnpm.uses);
  assert.strictEqual(nodeStep.uses, checkInNode.uses);
});

test('setup-action-takes-node-version-and-registry-url', () => {
  assert.ok('node-version' in ACTION.inputs, 'action must declare input "node-version"');
  assert.strictEqual(ACTION.inputs['node-version'].default, '22');
  assert.ok('registry-url' in ACTION.inputs, 'action must declare input "registry-url"');
  assert.strictEqual(ACTION.inputs['registry-url'].default, '');

  const nodeStep = ACTION.steps[2];
  assert.deepStrictEqual(nodeStep.with, {
    'node-version': '${{ inputs.node-version }}',
    'registry-url': '${{ inputs.registry-url }}',
    cache: 'pnpm',
  });
});

test('setup-action-holds-no-secret-and-no-id-token', () => {
  assert.ok(!ACTION_TEXT.includes('secrets.'), 'action file must not reference secrets.*');
  assert.ok(!ACTION_TEXT.includes('id-token'), 'action file must not reference id-token');
});
