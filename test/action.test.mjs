import test from 'node:test';
import assert from 'node:assert/strict';
import { readAction } from '../scripts/lib/action.mjs';

const SYNTHETIC_ACTION = `name: Example
description: an example composite action
inputs:
  workflow-path:
    description: Path to verify
    default: .github/workflows/release.yml
runs:
  using: composite
  steps:
    - name: Install
      shell: bash
      run: pnpm install --frozen-lockfile
    - name: Verify
      shell: bash
      run: node ./scripts/verify-release-shape.mjs "$WORKFLOW_PATH"
      env:
        WORKFLOW_PATH: \${{ inputs.workflow-path }}
`;

function assertThrowsError(text, prefix) {
  assert.throws(
    () => readAction(text),
    (err) => err instanceof Error && err.message.startsWith(prefix),
  );
}

test('reader-returns-inputs-and-composite-steps', () => {
  const result = readAction(SYNTHETIC_ACTION);
  assert.strictEqual(result.using, 'composite');
  assert.deepStrictEqual(Object.keys(result.inputs), ['workflow-path']);
  assert.strictEqual(result.inputs['workflow-path'].default, '.github/workflows/release.yml');
  assert.strictEqual(result.steps.length, 2);
  assert.strictEqual(result.steps[1].run, 'node ./scripts/verify-release-shape.mjs "$WORKFLOW_PATH"');
  assert.deepStrictEqual(result.steps[1].env, { WORKFLOW_PATH: '${{ inputs.workflow-path }}' });
});

// The text and parse checks live in workflow.mjs and keep its own "workflow:"
// message prefix when action.mjs reuses them; only action.mjs's own
// structural checks below throw with its "action:" prefix.
test('reader-refuses-an-anchor-and-alias', () => {
  assertThrowsError('runs:\n  using: composite\n  steps: &s\n    - run: echo hi\n  foo: *s\n', 'workflow:');
});

test('reader-refuses-a-tab', () => {
  assertThrowsError('runs:\n\tusing: composite\n', 'workflow:');
});

test('reader-refuses-runs-using-not-composite', () => {
  assertThrowsError('runs:\n  using: node20\n', 'action:');
});

test('reader-refuses-a-non-list-steps-value', () => {
  assertThrowsError('runs:\n  using: composite\n  steps: {}\n', 'action:');
});

test('reader-refuses-a-non-mapping-runs-value', () => {
  assertThrowsError('runs: hello\n', 'action:');
});
