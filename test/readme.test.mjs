// Holds README.md to three promises: its one runnable example passes the
// shape verifier, it names every input of the three release templates with
// each one's default, and it says where the pin comes from.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { verifyReleaseShape } from '../scripts/verify-release-shape.mjs';
import { parseStrictYaml } from '../scripts/lib/workflow.mjs';

const README_PATH = fileURLToPath(new URL('../README.md', import.meta.url));
const README = readFileSync(README_PATH, 'utf8');

const TEMPLATE_WORKFLOWS = ['release-gate.yml', 'release-npm.yml', 'release-deploy.yml'];
const SHA = 'a'.repeat(40);

function fencedBlocks(info) {
  const pattern = new RegExp('```' + info + '\\n([\\s\\S]*?)\\n```', 'g');
  const blocks = [];
  let match;
  while ((match = pattern.exec(README)) !== null) {
    blocks.push(match[1]);
  }
  return blocks;
}

test('readme-release-example-passes-the-verifier', () => {
  const blocks = fencedBlocks('yaml release');
  assert.strictEqual(blocks.length, 1, 'README must hold exactly one ```yaml release fenced block');
  const text = blocks[0].replaceAll('<sha>', SHA);
  assert.deepStrictEqual(verifyReleaseShape(text), []);
});

// The README tells a deploying repo to "swap the `ship` job for
// `release-deploy.yml`" but never shows the swap, so a reader keeps the npm
// job's `permissions: {contents: read, id-token: write}` and gets no
// `with: deploy-command` or `secrets: DEPLOY_TOKEN` -- a file the gate
// refuses (`id-token` on a job that doesn't call release-npm.yml) or, once
// that's fixed by hand, one GitHub refuses at run time (`deploy-command` is
// required). This holds the swap to a fenced example spliced into the main
// one in place of its `ship:` job, so the two can never drift apart.
test('readme-deploy-swap-example-passes-the-verifier', () => {
  const baseBlocks = fencedBlocks('yaml release');
  assert.strictEqual(baseBlocks.length, 1, 'README must hold exactly one ```yaml release fenced block');
  const deployBlocks = fencedBlocks('yaml release-deploy-ship');
  assert.strictEqual(
    deployBlocks.length,
    1,
    'README must hold exactly one ```yaml release-deploy-ship fenced block showing the full ship-job swap',
  );

  const base = baseBlocks[0];
  const shipStart = base.indexOf('\n  ship:');
  assert.ok(shipStart !== -1, 'the ```yaml release example must hold a "  ship:" job to splice the swap into');

  const deployed = base.slice(0, shipStart) + '\n' + deployBlocks[0];
  const text = deployed.replaceAll('<sha>', SHA);
  assert.deepStrictEqual(verifyReleaseShape(text), []);
});

// The README's own convention for showing a workflow_call input's default:
// a required input (no "default" key at all) reads "required"; an empty
// string default reads "''"; anything else reads its plain string form.
// Every row in the README's inputs tables is written to match this.
function defaultString(input) {
  if (!Object.hasOwn(input, 'default')) return 'required';
  if (input.default === '') return "''";
  return String(input.default);
}

test('readme-names-every-input-of-the-release-workflows', () => {
  for (const file of TEMPLATE_WORKFLOWS) {
    const workflowPath = fileURLToPath(new URL(`../.github/workflows/${file}`, import.meta.url));
    const raw = parseStrictYaml(readFileSync(workflowPath, 'utf8'));
    const inputs = raw.on.workflow_call.inputs;
    assert.ok(inputs && typeof inputs === 'object', `${file} must declare workflow_call.inputs`);

    for (const [name, input] of Object.entries(inputs)) {
      const nameToken = `\`${name}\``;
      const rows = README.split('\n').filter((line) => line.includes(nameToken));
      assert.ok(rows.length > 0, `README must name input "${name}" of ${file} in backticks`);

      const defaultToken = `\`${defaultString(input)}\``;
      assert.ok(
        rows.some((row) => row.includes(defaultToken)),
        `README's row for input "${name}" of ${file} must hold its default as ${defaultToken}`,
      );
    }
  }
});

test('readme-says-where-the-pin-comes-from', () => {
  assert.ok(
    README.includes('git ls-remote https://github.com/wtfalch/ci-templates main'),
    'README must show the git ls-remote command for finding the pin',
  );
  assert.ok(
    /pins a commit SHA, not `main`/.test(README),
    'README must say a caller pins a commit SHA, not "main"',
  );
});

test('readme-says-the-tarball-is-packed-by-pnpm', () => {
  assert.ok(
    README.includes(
      '`release-npm.yml` packs the package with `pnpm pack`, checks that tarball, and publishes that file',
    ),
    'README must say the tarball is packed by pnpm, checked, then published as that file',
  );
});
