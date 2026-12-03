import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, unlinkSync, mkdtempSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { verifyReleaseShape } from '../scripts/verify-release-shape.mjs';

const FIXTURE_PATH = fileURLToPath(new URL('./fixtures/release-valid.yml', import.meta.url));
const SCRIPT_PATH = fileURLToPath(new URL('../scripts/verify-release-shape.mjs', import.meta.url));
const VALID_TEXT = readFileSync(FIXTURE_PATH, 'utf8');

const GATE_USES = 'wtfalch/ci-templates/.github/workflows/release-gate.yml@aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const NPM_USES = 'wtfalch/ci-templates/.github/workflows/release-npm.yml@aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const DEPLOY_USES =
  'wtfalch/ci-templates/.github/workflows/release-deploy.yml@aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

const RULE_TRIGGERS = 'release-triggers-are-tags-and-dispatch-only';
const RULE_TOP_PERMISSIONS = 'release-top-level-permissions-are-contents-read';
const RULE_PINNED = 'release-calls-only-pinned-template-workflows';
const RULE_NO_SECRETS_INHERIT = 'release-never-passes-secrets-inherit';
const RULE_SHIP_NEEDS_ALL = 'release-ship-needs-the-gate-and-every-other-job';
const RULE_NPM_ID_TOKEN = 'release-npm-job-alone-holds-id-token';
const RULE_EXACTLY_ONE = 'release-has-exactly-one-gate-and-one-ship-job';
const RULE_UNKNOWN_KEYS = 'release-refuses-unknown-keys';
const RULE_JOB_PERMISSIONS = 'release-job-permissions-never-escalate';
const RULE_JOB_SHAPE_EXCLUSIVE = 'job-refuses-uses-and-steps-together';
const RULE_REAL_JOB_NO_WITH_OR_SECRETS = 'real-job-refuses-with-and-secrets';
const RULE_REAL_JOB_NEEDS_GATE = 'real-job-needs-the-gate';
const RULE_REAL_JOB_RUNS_ON = 'real-job-runs-on-the-runner-label';
const RULE_REAL_JOB_BOUNDED = 'real-job-is-bounded';
const RULE_REAL_JOB_CONTENTS_READ_ONLY = 'real-job-holds-contents-read-only';
const RULE_REAL_JOB_NO_SECRET_IN_ENV = 'real-job-holds-no-secret-in-job-or-top-level-env';
const RULE_SECRETS_ONLY_IN_TEST_STEP_ENV = 'secrets-sit-only-in-test-step-env';
const RULE_SECRET_ENV_KEY_EQUALS_NAME = 'secret-env-key-equals-secret-name';
const RULE_REAL_JOB_STEPS_ALLOWLIST = 'real-job-steps-are-an-allowlist';
const RULE_REAL_JOB_STEP_KNOWN_KEYS = 'real-job-steps-hold-only-known-keys';
const RULE_EVERY_TAG_HAS_PACKAGES_LINE = 'release-every-tag-pattern-has-a-packages-line';
const RULE_SHIP_NAMES_PACKAGES = 'release-ship-names-its-packages';

// Replaces one exact, unique substring of the valid fixture and hands back
// the mutated text, so every test below edits the same known-good starting
// point instead of hand-writing a whole file.
function mutate(oldStr, newStr) {
  const occurrences = VALID_TEXT.split(oldStr).length - 1;
  assert.strictEqual(occurrences, 1, `"${oldStr}" must occur exactly once in the fixture`);
  const mutated = VALID_TEXT.replace(oldStr, newStr);
  assert.notStrictEqual(mutated, VALID_TEXT);
  return mutated;
}

function assertViolation(text, ruleId) {
  const violations = verifyReleaseShape(text);
  assert.ok(
    violations.some((v) => v.startsWith(`${ruleId}:`)),
    `expected a "${ruleId}" violation, got ${JSON.stringify(violations)}`,
  );
}

test('valid-fixture-keeps-every-rule', () => {
  assert.deepStrictEqual(verifyReleaseShape(VALID_TEXT), []);
});

test('triggers-refuse-pull-request-and-friends', () => {
  const extraTriggers = ['pull_request', 'pull_request_target', 'schedule', 'workflow_run'];
  for (const trigger of extraTriggers) {
    const text = mutate('  workflow_dispatch:\n', `  workflow_dispatch:\n  ${trigger}: null\n`);
    const violations = verifyReleaseShape(text);
    assert.ok(
      violations.some((v) => v.startsWith(`${RULE_TRIGGERS}:`) && v.includes(trigger)),
      `expected a trigger violation naming "${trigger}", got ${JSON.stringify(violations)}`,
    );
  }
});

test('triggers-refuse-push-branches', () => {
  const text = mutate("    tags:\n      - 'v*'\n", "    tags:\n      - 'v*'\n    branches:\n      - main\n");
  assertViolation(text, RULE_TRIGGERS);
});

test('triggers-refuse-a-tag-pattern-with-no-leading-v-star', () => {
  const text = mutate("      - 'v*'\n", "      - '*'\n");
  assertViolation(text, RULE_TRIGGERS);
});

test('triggers-accept-a-prefixed-tag-pattern', () => {
  let text = mutate("      - 'v*'\n", "      - 'authz-store-v*'\n");
  text = text.replace('        v packages/example\n', '        authz-store-v packages/example\n');
  assert.deepStrictEqual(verifyReleaseShape(text), []);
});

test('top-level-permissions-refuse-id-token', () => {
  const text = mutate('permissions:\n  contents: read\n', 'permissions:\n  contents: read\n  id-token: write\n');
  assertViolation(text, RULE_TOP_PERMISSIONS);
});

test('top-level-permissions-refuse-any-write', () => {
  const text = mutate('permissions:\n  contents: read\n', 'permissions:\n  contents: write\n');
  assertViolation(text, RULE_TOP_PERMISSIONS);
});

test('top-level-permissions-refuse-missing', () => {
  const text = mutate('permissions:\n  contents: read\n\n', '');
  assertViolation(text, RULE_TOP_PERMISSIONS);
});

test('pinned-templates-refuse-a-branch-ref', () => {
  const text = mutate(GATE_USES, 'wtfalch/ci-templates/.github/workflows/release-gate.yml@main');
  assertViolation(text, RULE_PINNED);
});

test('pinned-templates-refuse-a-tag-name', () => {
  const text = mutate(GATE_USES, 'wtfalch/ci-templates/.github/workflows/release-gate.yml@v1.2.3');
  assertViolation(text, RULE_PINNED);
});

test('pinned-templates-refuse-another-repo', () => {
  const text = mutate(
    GATE_USES,
    'other/ci-templates/.github/workflows/release-gate.yml@aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  );
  assertViolation(text, RULE_PINNED);
});

test('pinned-templates-refuse-a-local-path', () => {
  const text = mutate(GATE_USES, './.github/workflows/release-gate.yml');
  assertViolation(text, RULE_PINNED);
});

test('secrets-refuse-inherit-on-a-called-job', () => {
  const text = mutate(`    uses: ${GATE_USES}\n`, `    uses: ${GATE_USES}\n    secrets: inherit\n`);
  assertViolation(text, RULE_NO_SECRETS_INHERIT);
});

test('secrets-refuse-a-name-other-than-deploy-token', () => {
  const text = mutate(
    `    uses: ${GATE_USES}\n`,
    `    uses: ${GATE_USES}\n    secrets:\n      FOO: \${{ secrets.FOO }}\n`,
  );
  assertViolation(text, RULE_NO_SECRETS_INHERIT);
});

test('secrets-refuse-deploy-token-on-a-non-deploy-template', () => {
  const text = mutate(
    `    uses: ${NPM_USES}\n`,
    `    uses: ${NPM_USES}\n    secrets:\n      DEPLOY_TOKEN: \${{ secrets.DEPLOY_TOKEN }}\n`,
  );
  assertViolation(text, RULE_NO_SECRETS_INHERIT);
});

test('secrets-refuse-a-secrets-expression-in-with', () => {
  const text = mutate(
    `    uses: ${GATE_USES}\n`,
    `    uses: ${GATE_USES}\n    with:\n      token: \${{ secrets.FOO }}\n`,
  );
  assertViolation(text, RULE_NO_SECRETS_INHERIT);
});

test('ship-job-needs-refuses-a-missing-job', () => {
  const text = mutate('needs:\n      - gate\n      - build\n      - test\n', 'needs:\n      - gate\n      - build\n');
  assertViolation(text, RULE_SHIP_NEEDS_ALL);
});

test('ship-job-if-refuses-when-missing', () => {
  const text = mutate("    if: startsWith(github.ref, 'refs/tags/') && github.event_name != 'workflow_dispatch'\n", '');
  assertViolation(text, RULE_SHIP_NEEDS_ALL);
});

test('ship-job-if-refuses-another-expression', () => {
  const text = mutate(
    "    if: startsWith(github.ref, 'refs/tags/') && github.event_name != 'workflow_dispatch'\n",
    "    if: github.event_name == 'push'\n",
  );
  assertViolation(text, RULE_SHIP_NEEDS_ALL);
});

test('id-token-refuses-on-the-gate-job', () => {
  const text = mutate(`    uses: ${GATE_USES}\n`, `    permissions:\n      id-token: write\n    uses: ${GATE_USES}\n`);
  assertViolation(text, RULE_NPM_ID_TOKEN);
});

test('id-token-refuses-on-a-deploy-job', () => {
  const text = mutate(`    uses: ${NPM_USES}\n`, `    uses: ${DEPLOY_USES}\n`);
  assertViolation(text, RULE_NPM_ID_TOKEN);
});

test('id-token-refuses-on-a-real-job', () => {
  const text = mutate(
    '  build:\n    needs: gate\n',
    '  build:\n    needs: gate\n    permissions:\n      id-token: write\n',
  );
  assertViolation(text, RULE_NPM_ID_TOKEN);
});

test('npm-job-id-token-needs-contents-read-too', () => {
  const text = mutate('    permissions:\n      contents: read\n      id-token: write\n', '    permissions:\n      id-token: write\n');
  assertViolation(text, RULE_NPM_ID_TOKEN);
});

test('job-permissions-refuse-an-unrelated-write-even-on-the-npm-job', () => {
  // id-token: write plus contents: read is correct for the npm job, but a
  // job's own permissions block can name any scope, and only id-token is
  // special-cased -- packages: write on the same job must still be refused.
  const text = mutate(
    '      contents: read\n      id-token: write\n',
    '      contents: read\n      id-token: write\n      packages: write\n',
  );
  assertViolation(text, RULE_JOB_PERMISSIONS);
});

test('job-permissions-refuse-write-on-a-real-job', () => {
  // A job's own `permissions:` replaces the top-level value for that job in
  // real GitHub Actions, so a real job can escalate past the checked
  // top-level "contents: read" unless its own block is checked too.
  const text = mutate(
    '  build:\n    needs: gate\n',
    '  build:\n    needs: gate\n    permissions:\n      contents: write\n',
  );
  assertViolation(text, RULE_JOB_PERMISSIONS);
});

test('job-permissions-refuse-a-string-shorthand', () => {
  const text = mutate('  build:\n    needs: gate\n', '  build:\n    needs: gate\n    permissions: write-all\n');
  assertViolation(text, RULE_JOB_PERMISSIONS);
});

test('job-permissions-accept-a-job-with-no-permissions-of-its-own', () => {
  // `build` has no `permissions:` in the valid fixture, so it inherits the
  // checked top-level value; that must not be a violation on its own.
  assert.deepStrictEqual(verifyReleaseShape(VALID_TEXT), []);
});

test('pinned-templates-refuse-a-near-miss-name', () => {
  // The allowed template names are interpolated into a regex; an unescaped
  // "." there would match any character, accepting a uses: string that is
  // not actually one of the three template workflows.
  const nearMiss = `wtfalch/ci-templates/.github/workflows/release-gateXyml@${'0'.repeat(40)}`;
  const text = mutate(GATE_USES, nearMiss);
  assertViolation(text, RULE_PINNED);
});

test('secrets-refuse-bracket-indexing-in-with', () => {
  const text = mutate(
    `    uses: ${GATE_USES}\n`,
    `    uses: ${GATE_USES}\n    with:\n      token: "\${{ secrets['NPM_TOKEN'] }}"\n`,
  );
  assertViolation(text, RULE_NO_SECRETS_INHERIT);
});

test('secrets-refuse-toJSON-of-secrets-in-with', () => {
  const text = mutate(
    `    uses: ${GATE_USES}\n`,
    `    uses: ${GATE_USES}\n    with:\n      dump: "\${{ toJSON(secrets) }}"\n`,
  );
  assertViolation(text, RULE_NO_SECRETS_INHERIT);
});

test('top-level-permissions-refuse-null-without-crashing', () => {
  const text = mutate('permissions:\n  contents: read\n', 'permissions: null\n');
  assertViolation(text, RULE_TOP_PERMISSIONS);
});

test('secrets-refuse-null-without-crashing', () => {
  const text = mutate(`    uses: ${GATE_USES}\n`, `    uses: ${GATE_USES}\n    secrets: null\n`);
  assertViolation(text, RULE_NO_SECRETS_INHERIT);
});

test('exactly-one-refuses-a-gate-job-not-named-gate', () => {
  let text = mutate('  gate:\n    uses:', '  setup:\n    uses:');
  text = text.replace('    needs: gate\n', '    needs: setup\n');
  text = text.replace('      - gate\n', '      - setup\n');
  assertViolation(text, RULE_EXACTLY_ONE);
});

test('exactly-one-refuses-two-gate-jobs', () => {
  const text = mutate(
    `  gate:\n    uses: ${GATE_USES}\n`,
    `  gate:\n    uses: ${GATE_USES}\n\n  gate2:\n    uses: ${GATE_USES}\n`,
  );
  assertViolation(text, RULE_EXACTLY_ONE);
});

test('exactly-one-refuses-no-ship-job', () => {
  const text = mutate(`    uses: ${NPM_USES}\n`, '    runs-on: ubuntu-latest\n    steps:\n      - run: npm publish\n');
  assertViolation(text, RULE_EXACTLY_ONE);
});

test('exactly-one-refuses-two-ship-jobs', () => {
  const text = mutate(
    `    uses: ${NPM_USES}\n`,
    `    uses: ${NPM_USES}\n\n  ship2:\n    needs:\n      - gate\n      - build\n      - ship\n    if: startsWith(github.ref, 'refs/tags/') && github.event_name != 'workflow_dispatch'\n    uses: ${DEPLOY_USES}\n`,
  );
  assertViolation(text, RULE_EXACTLY_ONE);
});

test('unknown-keys-refuses-a-top-level-key', () => {
  const text = mutate('name: Release\n', 'name: Release\nrun-name: Release\n');
  assertViolation(text, RULE_UNKNOWN_KEYS);
});

test('unknown-keys-refuses-a-job-key', () => {
  const text = mutate('  build:\n    needs: gate\n', '  build:\n    needs: gate\n    foo: bar\n');
  assertViolation(text, RULE_UNKNOWN_KEYS);
});

test('unknown-keys-accepts-concurrency-on-a-job-and-at-the-top', () => {
  // The valid fixture already carries `concurrency` both at the top level
  // and on the `build` job; the earlier zero-violations assertion covers it.
  assert.deepStrictEqual(verifyReleaseShape(VALID_TEXT), []);
});

test('a-text-the-reader-refuses-returns-one-violation-with-its-message', () => {
  const violations = verifyReleaseShape('jobs:\n  a: &anchor\n    runs-on: ubuntu-latest\n  b: *anchor\n');
  assert.strictEqual(violations.length, 1);
  assert.ok(violations[0].startsWith('workflow:'));
});

test('cli-exits-zero-with-no-output-on-a-valid-file', () => {
  const result = spawnSync(process.execPath, [SCRIPT_PATH, FIXTURE_PATH], { encoding: 'utf8' });
  assert.strictEqual(result.status, 0);
  assert.strictEqual(result.stdout, '');
});

test('cli-exits-one-and-prints-each-violation-on-a-broken-file', () => {
  const brokenText = mutate('permissions:\n  contents: read\n', 'permissions:\n  contents: write\n');
  const brokenPath = path.join(path.dirname(FIXTURE_PATH), 'release-broken-for-cli-test.yml');
  writeFileSync(brokenPath, brokenText);
  try {
    const result = spawnSync(process.execPath, [SCRIPT_PATH, brokenPath], { encoding: 'utf8' });
    assert.strictEqual(result.status, 1);
    const printedLines = result.stdout.trim().split('\n');
    assert.strictEqual(printedLines.length, verifyReleaseShape(brokenText).length);
    assert.ok(printedLines.every((line) => line.length > 0));
  } finally {
    unlinkSync(brokenPath);
  }
});

test('triggers-refuse-push-keys-other-than-tags', () => {
  for (const extra of ['branches-ignore:\n      - foo', 'paths:\n      - src/**', 'tags-ignore:\n      - x']) {
    const text = mutate("  push:\n    tags:\n", `  push:\n    ${extra}\n    tags:\n`);
    assertViolation(text, RULE_TRIGGERS);
  }
});

test('secrets-refuse-uppercase-bare-and-nested-secrets-in-with', () => {
  for (const value of ['${{ SECRETS.FOO }}', '${{ secrets }}', '${{ Secrets["FOO"] }}']) {
    const text = mutate(`    uses: ${GATE_USES}\n`, `    uses: ${GATE_USES}\n    with:\n      token: '${value}'\n`);
    assertViolation(text, RULE_NO_SECRETS_INHERIT);
  }
  const nested = mutate(
    `    uses: ${GATE_USES}\n`,
    `    uses: ${GATE_USES}\n    with:\n      token:\n        inner: \${{ secrets.FOO }}\n`,
  );
  assertViolation(nested, RULE_NO_SECRETS_INHERIT);
});

test('secrets-refuse-a-reference-past-a-literal-double-brace-in-the-same-expression', () => {
  // A string literal inside the expression can itself contain the two
  // characters "}}" (GitHub Actions' own format('{0}}}', ...) escaping is
  // one way to write one). A reader that carves out `${{ ... }}` spans and
  // stops each one at the first literal `}}` ends the span there, before a
  // genuine `secrets.*` reference later in the same expression.
  const text = mutate(
    `    uses: ${GATE_USES}\n`,
    `    uses: ${GATE_USES}\n    with:\n      message: "\${{ format('{0}}}', 'x') && secrets.FOO }}"\n`,
  );
  assertViolation(text, RULE_NO_SECRETS_INHERIT);
});

test('cli-exits-one-when-reached-through-a-symlinked-path', () => {
  const brokenText = mutate('permissions:\n  contents: read\n', 'permissions:\n  contents: write\n');
  const dir = mkdtempSync(path.join(tmpdir(), 'verify-link-'));
  const link = path.join(dir, 'repo');
  symlinkSync(path.resolve(path.dirname(SCRIPT_PATH), '..'), link);
  const brokenPath = path.join(dir, 'broken.yml');
  writeFileSync(brokenPath, brokenText);
  try {
    const result = spawnSync(process.execPath, [path.join(link, 'scripts', 'verify-release-shape.mjs'), brokenPath], {
      encoding: 'utf8',
    });
    assert.strictEqual(result.status, 1);
    assert.ok(result.stdout.trim().length > 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('secrets-accept-plain-text-that-names-secrets-without-an-expression', () => {
  const text = mutate(`    uses: ${GATE_USES}\n`, `    uses: ${GATE_USES}\n    with:\n      check-command: pnpm test:secrets\n`);
  assert.deepStrictEqual(
    verifyReleaseShape(text).filter((v) => v.startsWith(`${RULE_NO_SECRETS_INHERIT}:`)),
    [],
  );
});

test('secrets-refuse-an-expression-in-one-value-even-when-another-value-is-plain', () => {
  const text = mutate(
    `    uses: ${GATE_USES}\n`,
    `    uses: ${GATE_USES}\n    with:\n      a: plain\n      b: "\${{ format('}}', SECRETS.FOO) }}"\n`,
  );
  assertViolation(text, RULE_NO_SECRETS_INHERIT);
});

test('job-shape-exclusive-refuses-uses-and-steps-together', () => {
  const text = mutate(`    uses: ${NPM_USES}\n`, `    uses: ${NPM_USES}\n    steps:\n      - run: pnpm check\n`);
  assertViolation(text, RULE_JOB_SHAPE_EXCLUSIVE);
});

test('real-job-no-with-or-secrets-refuses-secrets-on-a-job-with-no-uses', () => {
  const text = mutate(
    '  build:\n    needs: gate\n',
    '  build:\n    needs: gate\n    secrets:\n      FOO: ${{ secrets.FOO }}\n',
  );
  assertViolation(text, RULE_REAL_JOB_NO_WITH_OR_SECRETS);
});

test('real-job-no-with-or-secrets-refuses-with-on-a-job-with-no-uses', () => {
  const text = mutate('  build:\n    needs: gate\n', '  build:\n    needs: gate\n    with:\n      foo: bar\n');
  assertViolation(text, RULE_REAL_JOB_NO_WITH_OR_SECRETS);
});

test('real-job-needs-the-gate-refuses-a-real-job-that-does-not-need-it', () => {
  const text = mutate('  build:\n    needs: gate\n', '  build:\n    needs: other\n');
  assertViolation(text, RULE_REAL_JOB_NEEDS_GATE);
});

test('real-job-runs-on-refuses-ubuntu-latest-a-matrix-expression-and-a-list', () => {
  for (const runsOn of ['ubuntu-latest', '${{ matrix.os }}', '\n      - ubuntu-latest']) {
    const text = mutate(
      '    runs-on: puzl-ubuntu-latest\n    timeout-minutes: 10\n',
      `    runs-on: ${runsOn}\n    timeout-minutes: 10\n`,
    );
    assertViolation(text, RULE_REAL_JOB_RUNS_ON);
  }
});

test('real-job-bounded-refuses-missing-zero-31-and-an-expression', () => {
  const missing = mutate('    timeout-minutes: 10\n', '');
  assertViolation(missing, RULE_REAL_JOB_BOUNDED);
  for (const timeout of ['0', '31', "${{ vars.TIMEOUT }}"]) {
    const text = mutate('    timeout-minutes: 10\n', `    timeout-minutes: ${timeout}\n`);
    assertViolation(text, RULE_REAL_JOB_BOUNDED);
  }
});

test('real-job-contents-read-only-refuses-a-permissions-block-with-no-contents-key', () => {
  const text = mutate('  build:\n    needs: gate\n', '  build:\n    needs: gate\n    permissions: {}\n');
  assertViolation(text, RULE_REAL_JOB_CONTENTS_READ_ONLY);
});

test('real-job-contents-read-only-refuses-id-token', () => {
  const text = mutate(
    '  build:\n    needs: gate\n',
    '  build:\n    needs: gate\n    permissions:\n      id-token: write\n',
  );
  assertViolation(text, RULE_REAL_JOB_CONTENTS_READ_ONLY);
});

test('real-job-contents-read-only-refuses-write', () => {
  const text = mutate(
    '  build:\n    needs: gate\n',
    '  build:\n    needs: gate\n    permissions:\n      contents: write\n',
  );
  assertViolation(text, RULE_REAL_JOB_CONTENTS_READ_ONLY);
});

test('real-job-no-secret-in-env-refuses-a-secret-in-top-level-env', () => {
  const text = mutate(
    'permissions:\n  contents: read\n\nconcurrency:',
    'permissions:\n  contents: read\n\nenv:\n  SOME_SECRET: ${{ secrets.SOME_SECRET }}\n\nconcurrency:',
  );
  assertViolation(text, RULE_REAL_JOB_NO_SECRET_IN_ENV);
});

test('real-job-no-secret-in-env-refuses-a-secret-in-a-real-jobs-own-env', () => {
  const text = mutate(
    '  build:\n    needs: gate\n',
    '  build:\n    needs: gate\n    env:\n      SOME_SECRET: ${{ secrets.SOME_SECRET }}\n',
  );
  assertViolation(text, RULE_REAL_JOB_NO_SECRET_IN_ENV);
});

test('secrets-only-in-test-step-env-refuses-a-secret-in-run', () => {
  const text = mutate('      - run: pnpm install --frozen-lockfile\n', '      - run: echo ${{ secrets.FOO }}\n');
  assertViolation(text, RULE_SECRETS_ONLY_IN_TEST_STEP_ENV);
});

test('secrets-only-in-test-step-env-refuses-a-secret-in-with', () => {
  const text = mutate(
    '      - run: pnpm check\n',
    '      - run: pnpm check\n        with:\n          token: ${{ secrets.FOO }}\n',
  );
  assertViolation(text, RULE_SECRETS_ONLY_IN_TEST_STEP_ENV);
});

test('secrets-only-in-test-step-env-refuses-a-secret-in-if', () => {
  const text = mutate('        if: always()\n', '        if: "${{ secrets.FOO }}"\n');
  assertViolation(text, RULE_SECRETS_ONLY_IN_TEST_STEP_ENV);
});

test('secrets-only-in-test-step-env-refuses-a-secret-in-env-of-a-non-test-step', () => {
  const text = mutate(
    '      - run: pnpm check\n',
    '      - run: pnpm check\n        env:\n          FOO: ${{ secrets.FOO }}\n',
  );
  assertViolation(text, RULE_SECRETS_ONLY_IN_TEST_STEP_ENV);
});

test('secrets-only-in-test-step-env-refuses-a-secret-on-a-step-with-uses', () => {
  const text = mutate(
    '      - uses: wtfalch/ci-templates/.github/actions/release-setup@aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n      - id: real-example\n',
    "      - uses: wtfalch/ci-templates/.github/actions/release-setup@aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n        with:\n          token: ${{ secrets.FOO }}\n      - id: real-example\n",
  );
  assertViolation(text, RULE_SECRETS_ONLY_IN_TEST_STEP_ENV);
});

test('secret-env-key-equals-name-refuses-several-near-misses', () => {
  const mismatches = [
    '${{ secrets.OTHER }}',
    'secrets.NPM_TOKEN',
    "${{ secrets['NPM_TOKEN'] }}",
    "${{ format('{0}', secrets.NPM_TOKEN) }}",
    'prefix ${{ secrets.NPM_TOKEN }} suffix',
  ];
  for (const value of mismatches) {
    const text = mutate('          NPM_TOKEN: ${{ secrets.NPM_TOKEN }}\n', `          NPM_TOKEN: "${value}"\n`);
    assertViolation(text, RULE_SECRET_ENV_KEY_EQUALS_NAME);
  }
});

test('real-job-steps-allowlist-refuses-another-uses-step', () => {
  const text = mutate('      - run: pnpm check\n', '      - uses: actions/checkout@v4\n');
  assertViolation(text, RULE_REAL_JOB_STEPS_ALLOWLIST);
});

test('real-job-steps-allowlist-refuses-a-missing-setup-step', () => {
  const text = mutate(
    '      - uses: wtfalch/ci-templates/.github/actions/release-setup@aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n      - run: pnpm install --frozen-lockfile\n',
    '      - run: pnpm install --frozen-lockfile\n',
  );
  assertViolation(text, RULE_REAL_JOB_STEPS_ALLOWLIST);
});

test('real-job-steps-allowlist-refuses-unsafe-run-commands', () => {
  const badRuns = ['sh -c x', 'node -e x', 'pnpm build && curl x', 'pnpm dlx x', 'pnpm add x', 'pnpm exec curl x'];
  for (const run of badRuns) {
    const text = mutate('      - run: pnpm check\n', `      - run: ${run}\n`);
    assertViolation(text, RULE_REAL_JOB_STEPS_ALLOWLIST);
  }
});

test('real-job-steps-known-keys-refuses-an-unknown-step-key', () => {
  const text = mutate('      - run: pnpm check\n', '      - run: pnpm check\n        continue-on-error: true\n');
  assertViolation(text, RULE_REAL_JOB_STEP_KNOWN_KEYS);
});

test('real-job-steps-known-keys-refuses-secrets-in-a-step-name', () => {
  const text = mutate('      - run: pnpm check\n', '      - name: ${{ secrets.FOO }}\n        run: pnpm check\n');
  assertViolation(text, RULE_REAL_JOB_STEP_KNOWN_KEYS);
});

test('secret-env-refuses-a-test-step-env-that-is-not-a-mapping', () => {
  const text = mutate(
    '        env:\n          NPM_TOKEN: ${{ secrets.NPM_TOKEN }}\n          TEST_API_KEY: ${{ secrets.TEST_API_KEY }}\n',
    '        env: ${{ fromJSON(toJSON(secrets)) }}\n',
  );
  assertViolation(text, RULE_SECRET_ENV_KEY_EQUALS_NAME);
});

test('secret-env-refuses-github-token', () => {
  const text = mutate(
    '          NPM_TOKEN: ${{ secrets.NPM_TOKEN }}\n',
    '          GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}\n',
  );
  assertViolation(text, RULE_SECRET_ENV_KEY_EQUALS_NAME);
});

test('real-job-run-refuses-anything-outside-the-positive-pattern', () => {
  const refused = [
    'pnpm test & curl evil',
    'pnpm test > out',
    'pnpm test < in',
    'pnpm --filter x exec curl evil',
    'pnpm -r dlx evil',
    'pnpm -c x',
    'pnpm install evil',
    'pnpm install --frozen-lockfile evil',
    'pnpm i evil',
    'pnpm create evil',
    'pnpm update',
    'pnpm node -e x',
    'pnpm test ${{ github.ref_name }}',
    'pnpm test $HOME',
    'pnpm test\\ x',
    'pnpm test --require ./x.js',
    'pnpm run --dir x',
    'pnpm run -r x',
    'pnpm --filter -r test',
    'pnpm --filter --dir test',
    'pnpm test:-r x',
    'pnpm test:real --loader=./x.mjs',
    'pnpm run cleanup -r ./x',
    'pnpm test --script-shell ./x',
    'pnpm --filter x test -- --import ./x',
  ];
  for (const run of refused) {
    const text = mutate('        run: pnpm test:secrets\n', `        run: ${JSON.stringify(run)}\n`);
    assertViolation(text, RULE_REAL_JOB_STEPS_ALLOWLIST);
  }
});

test('real-job-run-accepts-the-forms-a-real-suite-uses', () => {
  const accepted = [
    'pnpm build',
    'pnpm install --frozen-lockfile --ignore-scripts',
    'pnpm --filter @wtfalch/example test:real contract/real/example.real.ts',
    'pnpm run cleanup',
  ];
  for (const run of accepted) {
    const text = mutate('        run: pnpm test:secrets\n', `        run: ${JSON.stringify(run)}\n`);
    assert.deepStrictEqual(
      verifyReleaseShape(text).filter((v) => v.startsWith(`${RULE_REAL_JOB_STEPS_ALLOWLIST}:`)),
      [],
      run,
    );
  }
});

test('called-job-refuses-env', () => {
  const text = mutate(
    '  gate:\n    uses: ',
    '  gate:\n    env:\n      X: ${{ secrets.A }}\n    uses: ',
  );
  assertViolation(text, RULE_REAL_JOB_NO_SECRET_IN_ENV);
});

test('verifier-refuses-a-tag-pattern-no-packages-line-covers', () => {
  const withHouseTag = mutate("      - 'v*'\n", "      - 'v*'\n      - 'house-v*'\n");
  assertViolation(withHouseTag, RULE_EVERY_TAG_HAS_PACKAGES_LINE);

  const withBothLines = withHouseTag.replace(
    '        v packages/example\n',
    '        v packages/example\n        house-v packages/house\n',
  );
  assert.deepStrictEqual(verifyReleaseShape(withBothLines), []);

  // A prefix that is only the start of the pattern leaves more than `*`
  // after it ("v*" after "house-"), so it does not cover the pattern.
  const withShortLine = withHouseTag.replace(
    '        v packages/example\n',
    '        v packages/example\n        house- packages/house\n',
  );
  assertViolation(withShortLine, RULE_EVERY_TAG_HAS_PACKAGES_LINE);
});

test('verifier-refuses-a-release-npm-job-with-no-packages', () => {
  const noWith = mutate('    with:\n      packages: |\n        v packages/example\n', '');
  assertViolation(noWith, RULE_SHIP_NAMES_PACKAGES);

  const emptyPackages = mutate('      packages: |\n        v packages/example\n', "      packages: ''\n");
  assertViolation(emptyPackages, RULE_SHIP_NAMES_PACKAGES);

  const deployShip = mutate(NPM_USES, DEPLOY_USES);
  assert.deepStrictEqual(
    verifyReleaseShape(deployShip).filter((v) => v.startsWith(`${RULE_SHIP_NAMES_PACKAGES}:`)),
    [],
    'a release-deploy ship job must never be asked for packages',
  );
});

test('verifier-accepts-several-prefixed-tag-patterns', () => {
  const withAuthzTag = mutate("      - 'v*'\n", "      - 'v*'\n      - 'authz-store-v*'\n");
  const withBothLines = withAuthzTag.replace(
    '        v packages/example\n',
    '        v packages/example\n        authz-store-v packages/authz-store\n',
  );
  assert.deepStrictEqual(verifyReleaseShape(withBothLines), []);
});
