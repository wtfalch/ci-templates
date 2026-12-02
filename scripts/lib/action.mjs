// Reads a composite GitHub Action's action.yml into a plain object, reusing
// the same text and YAML safety refusals `readWorkflow` applies to a
// workflow file: no anchors, aliases, merge keys, explicit tags, duplicate
// keys, a second document, or any character outside printable ASCII plus
// newline.
import { parseStrictYaml } from './workflow.mjs';

function fail(message) {
  throw new Error(`action: ${message}`);
}

function requireMapping(value, what) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    fail(`${what} must be a mapping`);
  }
}

function readInput(name, input) {
  requireMapping(input, `input "${name}"`);
  return {
    description: input.description,
    required: input.required,
    default: input.default,
    keys: Object.keys(input),
  };
}

function readInputs(inputs) {
  if (inputs === undefined) return {};
  requireMapping(inputs, 'inputs');
  const result = {};
  for (const [name, input] of Object.entries(inputs)) {
    result[name] = readInput(name, input);
  }
  return result;
}

function readStep(step) {
  requireMapping(step, 'a step');
  return {
    id: step.id,
    name: step.name,
    uses: step.uses,
    run: step.run,
    shell: step.shell,
    if: step.if,
    env: step.env,
    with: step.with,
    keys: Object.keys(step),
  };
}

export function readAction(text) {
  const data = parseStrictYaml(text);
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    fail('an action file must be a mapping');
  }
  const runs = data.runs;
  requireMapping(runs, 'runs');
  if (runs.using !== 'composite') {
    fail('runs.using must be "composite"');
  }
  if (runs.steps !== undefined && !Array.isArray(runs.steps)) {
    fail("runs's steps must be a list");
  }
  return {
    name: data.name,
    description: data.description,
    inputs: readInputs(data.inputs),
    using: runs.using,
    steps: runs.steps ? runs.steps.map(readStep) : [],
    keys: Object.keys(data),
  };
}
