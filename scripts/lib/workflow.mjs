// Reads a GitHub Actions workflow file into a plain object, and refuses the
// YAML features a workflow has no use for (anchors, aliases, merge keys,
// explicit tags, duplicate keys, a second document, and anything outside
// printable ASCII plus newline). A composite action's `action.yml` shares
// the same text and YAML safety rules, so `checkPlainWorkflowText` and
// `parseStrictYaml` are exported for that reader to reuse.
import { parseDocument, visit, isAlias } from 'yaml';

const PARSE_OPTIONS = {
  uniqueKeys: true,
  strict: true,
  version: '1.2',
  keepSourceTokens: true,
};

function fail(message) {
  throw new Error(`workflow: ${message}`);
}

// Only printable ASCII (0x20-0x7e) and newline (0x0a) are allowed, so a tab,
// a carriage return, or any character outside that range is refused here,
// before the text ever reaches the YAML parser.
export function checkPlainWorkflowText(text) {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.codePointAt(i);
    if (code !== 0x0a && (code < 0x20 || code > 0x7e)) {
      fail(`text holds a character outside printable ASCII or newline at offset ${i}`);
    }
  }
}

// Parses one YAML document into a plain JS value, refusing a second
// document, duplicate keys, anchors, aliases, merge keys and explicit tags.
export function parseStrictYaml(text) {
  checkPlainWorkflowText(text);
  const doc = parseDocument(text, PARSE_OPTIONS);
  if (doc.errors.length > 0) {
    fail(doc.errors[0].message.split('\n')[0]);
  }
  visit(doc, (_key, node) => {
    if (!node || typeof node !== 'object') return;
    if (isAlias(node)) fail('an alias is not allowed');
    if (node.anchor) fail('an anchor is not allowed');
    if (node.tag) fail('an explicit tag is not allowed');
  });
  return doc.toJS();
}

function asArray(value) {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

function requireMapping(value, what) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    fail(`${what} must be a mapping`);
  }
}

function readTriggers(on) {
  if (typeof on === 'string') return { triggers: [on], pushTags: undefined };
  if (Array.isArray(on)) return { triggers: on, pushTags: undefined };
  if (on && typeof on === 'object') {
    const triggers = Object.keys(on);
    const push = on.push;
    const pushTags = push && typeof push === 'object' && Array.isArray(push.tags) ? push.tags : undefined;
    return { triggers, pushTags };
  }
  return { triggers: [], pushTags: undefined };
}

function readStep(step) {
  requireMapping(step, 'a step');
  return {
    id: step.id,
    name: step.name,
    uses: step.uses,
    run: step.run,
    if: step.if,
    env: step.env,
    with: step.with,
    keys: Object.keys(step),
  };
}

function readJob(job) {
  requireMapping(job, 'a job');
  if (job.steps !== undefined && !Array.isArray(job.steps)) {
    fail("a job's steps must be a list");
  }
  return {
    uses: job.uses,
    with: job.with,
    secrets: job.secrets,
    needs: asArray(job.needs),
    runsOn: job['runs-on'],
    timeoutMinutes: job['timeout-minutes'],
    permissions: job.permissions,
    if: job.if,
    env: job.env,
    concurrency: job.concurrency,
    steps: job.steps ? job.steps.map(readStep) : undefined,
    keys: Object.keys(job),
  };
}

export function readWorkflow(text) {
  const data = parseStrictYaml(text);
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    fail('a workflow file must be a mapping');
  }
  const { triggers, pushTags } = readTriggers(data.on);
  const jobsValue = data.jobs ?? {};
  requireMapping(jobsValue, 'jobs');
  const jobs = {};
  for (const [jobId, job] of Object.entries(jobsValue)) {
    jobs[jobId] = readJob(job);
  }
  return {
    triggers,
    pushTags,
    permissions: data.permissions,
    env: data.env,
    concurrency: data.concurrency,
    jobs,
  };
}
