'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const YAML = require('yaml');
const Ajv2020 = require('ajv/dist/2020');
const addFormats = require('ajv-formats');

const specPath = path.join(__dirname, '..', '..', '..', 'api', 'openapi.yaml');
const spec = YAML.parse(fs.readFileSync(specPath, 'utf8'));
const ajv = new Ajv2020({ strict: false, allErrors: true, validateSchema: false });
addFormats(ajv);
ajv.addSchema({ $id: 'oas', components: spec.components });

// Validate a JSON body against components.schemas[name]; fails the test with the list of problems.
function expectSchema(name, data) {
  const validate = ajv.compile({ $ref: `oas#/components/schemas/${name}` });
  const ok = validate(data);
  assert.ok(ok, `response does not match schema ${name}: ${JSON.stringify(validate.errors)}\nbody: ${JSON.stringify(data)}`);
}
function expectProblem(res, status) {
  assert.strictEqual(res.status, status, `expected ${status}, got ${res.status}: ${JSON.stringify(res.json)}`);
  assert.ok((res.headers.get('content-type') || '').includes('application/problem+json'), 'errors must be application/problem+json');
  expectSchema('Problem', res.json);
}
function expectStatus(res, status) {
  assert.strictEqual(res.status, status, `expected ${status}, got ${res.status}: ${JSON.stringify(res.json)}`);
}
module.exports = { spec, expectSchema, expectProblem, expectStatus };
