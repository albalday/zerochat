const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const path = require('node:path');
const { test } = require('node:test');
const { promisify } = require('node:util');
const askUser = require('../../js/tools/builtin/ask-user.tool.js');
const renderChart = require('../../js/tools/builtin/render-chart.tool.js');

const readAcpContract = `
import json
from backend import zerochat

print(json.dumps({
    "definitions": [zerochat.ASK_USER_TOOL_DEFINITION, zerochat.CHART_TOOL_DEFINITION],
    "textLimits": {
        "question": zerochat.ASK_USER_MAX_QUESTION_CHARS,
        "label": zerochat.ASK_USER_MAX_LABEL_CHARS,
        "description": zerochat.ASK_USER_MAX_DESCRIPTION_CHARS,
    },
}))
`;

test('ACP publica los mismos esquemas y límites que ask_user y render_chart en JS', async () => {
  const python = process.platform === 'win32' ? 'python' : 'python3';
  const { stdout } = await promisify(execFile)(python, ['-c', readAcpContract], {
    cwd: path.resolve(__dirname, '../infrastructure/py')
  });
  const { definitions, textLimits } = JSON.parse(stdout);

  for (const { definition } of [askUser, renderChart]) {
    const acp = definitions.find(tool => tool.name === definition.name);
    assert.ok(acp, definition.name);
    assert.deepEqual(acp.inputSchema, definition.parameters, definition.name);
  }

  const { minItems, maxItems } = definitions[0].inputSchema.properties.options;
  const makeOptions = count => Array.from({ length: count }, (_, index) => ({ label: String(index) }));
  for (const [count, allowed] of [[minItems - 1, false], [minItems, true], [maxItems, true], [maxItems + 1, false]]) {
    const result = await askUser.execute({ question: 'Choose?', options: makeOptions(count) });
    assert.equal(result.success, allowed, `ask_user: ${count} options`);
  }

  for (const extra of [0, 1]) {
    const question = 'q'.repeat(textLimits.question + extra);
    const label = 'l'.repeat(textLimits.label + extra);
    const description = 'd'.repeat(textLimits.description + extra);
    const options = makeOptions(minItems);
    options[0] = { label, description };
    const result = await askUser.execute({ question, options });
    assert.equal(result.success, true);
    for (const [field, input, actual] of [
      ['question', question, result.question],
      ['label', label, result.options[0].label],
      ['description', description, result.options[0].description]
    ]) {
      const expected = extra ? `${input.slice(0, textLimits[field] - 1)}…` : input;
      assert.equal(actual, expected, `ask_user: ${field} at limit + ${extra}`);
    }
  }
});
