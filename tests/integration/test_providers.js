const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  BaseProviderAdapter,
  ClaudeProviderAdapter,
  GeminiProviderAdapter,
  OllamaProviderAdapter,
  OpenRouterProviderAdapter,
  ProviderRegistry,
  registry
} = require('../../js/providers.js');

test('ProviderRegistry - Detección, resolución y herencia de BaseProviderAdapter', () => {
  require('../../js/providers-webllm.js');
  assert.equal(registry.detect('http://localhost:11434'), 'ollama');
  assert.equal(registry.detect('https://api.anthropic.com/v1'), 'claude');
  assert.equal(registry.detect('https://openrouter.ai/api/v1'), 'openrouter');
  assert.equal(registry.detect('https://generativelanguage.googleapis.com/v1beta/openai'), 'gemini');
  assert.equal(registry.detect('http://localhost:1234/v1'), 'openai');
  assert.equal(registry.detect('https://mi-servidor.local', 'claude'), 'claude');

  assert.equal(registry.resolve('https://api.anthropic.com/v1').id, 'claude');
  assert.equal(registry.resolve('http://localhost:11434').id, 'ollama');
  assert.equal(registry.resolve('http://localhost:1234/v1').id, 'openai');
  assert.equal(registry.defaultAdapter, registry.get('openai'));

  const ids = [...registry.adapters.keys()];
  assert.ok(ids.includes('webllm'));
  for (const [id, adapter] of registry.adapters) {
    assert.ok(adapter instanceof BaseProviderAdapter, `${id} no extiende BaseProviderAdapter`);
  }
  assert.ok(registry.defaultAdapter instanceof BaseProviderAdapter);
});

test('OpenAIAdapter y OpenRouterAdapter - Normalización de endpoint, payload y parseo de chunks SSE', () => {
  const adapter = new BaseProviderAdapter();
  assert.equal(adapter.normalizeEndpoint('http://localhost:1234/v1'), 'http://localhost:1234/v1/chat/completions');
  assert.equal(adapter.normalizeEndpoint('http://localhost:1234/v1/chat/completions'), 'http://localhost:1234/v1/chat/completions');

  const payload = adapter.buildPayload({
    model: 'gpt-4o',
    messages: [{ role: 'user', content: 'Hola' }],
    reasoningEffort: 'medium'
  });
  assert.equal(payload.model, 'gpt-4o');
  assert.equal(payload.stream, true);
  assert.equal(payload.reasoning_effort, 'medium');
  assert.deepEqual(payload.stream_options, { include_usage: true });

  const payloadSync = adapter.buildPayload({
    model: 'gpt-4o',
    messages: [{ role: 'user', content: 'Hola' }],
    stream: false
  });
  assert.equal(payloadSync.stream_options, undefined);

  const routerTools = [{ type: 'function', function: { name: 'get_current_time', parameters: { type: 'object', properties: {} } } }];
  const routerPayload = new OpenRouterProviderAdapter().buildPayload({
    model: 'deepseek/deepseek-r1',
    messages: [{ role: 'user', content: 'Test' }],
    reasoningEffort: 'high',
    toolsList: routerTools
  });
  assert.deepEqual(routerPayload.reasoning, { effort: 'high' });
  assert.equal(routerPayload.reasoning_effort, 'high');
  assert.equal(routerTools[0].cache_control, undefined, 'OpenRouter no muta la lista de herramientas recibida');
  assert.deepEqual(routerPayload.tools[0].cache_control, { type: 'ephemeral' });

  const rChunk = adapter.parseStreamChunk({ choices: [{ delta: { reasoning_content: 'Pensando paso 1...' } }] });
  assert.equal(rChunk.reasoningChunk, 'Pensando paso 1...');
  assert.equal(rChunk.textChunk, '');

  const tChunk = adapter.parseStreamChunk({ choices: [{ delta: { content: 'Respuesta' } }] });
  assert.equal(tChunk.textChunk, 'Respuesta');

  const toolChunk = adapter.parseStreamChunk({
    choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'search_web', arguments: '{"q":"test"}' } }] } }]
  });
  assert.equal(toolChunk.toolCallDeltas.length, 1);
  assert.equal(toolChunk.toolCallDeltas[0].function.name, 'search_web');

  const uChunk = adapter.parseStreamChunk({ usage: { prompt_tokens_details: { cached_tokens: 1500 }, total_tokens: 2000 } });
  assert.equal(uChunk.cachedTokens, 1500);
});

test('OpenAIAdapter - Auto-recuperación de errores HTTP 400 en parámetros raíz e historial de razonamiento', () => {
  const adapter = new BaseProviderAdapter();
  const payload = { model: 'test', reasoning_effort: 'high', tools: [{ type: 'function' }] };

  const rec1 = adapter.handleHttpError(400, "Unknown parameter 'reasoning_effort'", payload);
  assert.equal(rec1.retry, true);
  assert.equal(payload.reasoning_effort, undefined);

  const rec2 = adapter.handleHttpError(400, "Server does not support tools/functions", payload);
  assert.equal(rec2.retry, true);
  assert.equal(payload.tools, undefined);

  const histPayload = {
    reasoning_effort: 'high',
    messages: [
      { role: 'user', content: 'Hola' },
      { role: 'assistant', content: null, reasoning_content: 'plan', tool_calls: [{ id: 'c1' }] }
    ]
  };
  const recovery = adapter.handleHttpError(400, "messages[1]: unexpected field 'reasoning_content'", histPayload);
  assert.deepEqual(recovery, { retry: true, reason: 'reasoning_history_rejected' });
  assert.equal('reasoning_content' in histPayload.messages[1], false);
  assert.equal(histPayload.reasoning_effort, 'high');

  const routerPayload = {
    reasoning: { effort: 'high' },
    messages: [{ role: 'assistant', content: null, reasoning: 'plan', tool_calls: [{ id: 'c1' }] }]
  };
  assert.equal(adapter.handleHttpError(400, "Unknown parameter 'reasoning'", routerPayload).reason, 'reasoning_rejected');
  assert.equal(routerPayload.messages[0].reasoning, 'plan');
});

test('OpenAIAdapter - Un nivel de razonamiento rechazado pasa al admitido más cercano que enumera el servidor', () => {
  const adapter = new BaseProviderAdapter();
  const llamaPayload = { model: 'test', reasoning_effort: 'medium' };
  const llama = adapter.handleHttpError(400, 'reasoning_effort "medium" is not supported by the chat template, supported levels: low, high, xhigh', llamaPayload);
  assert.deepEqual(llama, { retry: true, reason: 'reasoning_level_adjusted', reasoningEffort: 'high' }, 'A igual distancia gana el nivel superior');
  assert.equal(llamaPayload.reasoning_effort, 'high');

  const templatePayload = { model: 'test', reasoning_effort: 'xhigh' };
  adapter.handleHttpError(400, 'Unexpected reasoning effort xhigh. Supported efforts are low and off.', templatePayload);
  assert.equal(templatePayload.reasoning_effort, 'low');

  const routerPayload = { model: 'test', reasoning: { effort: 'medium' }, reasoning_effort: 'medium' };
  adapter.handleHttpError(400, 'reasoning effort medium not supported; supported: off', routerPayload);
  assert.equal(routerPayload.reasoning_effort, 'none', '"off" cuenta como none');

  const silentPayload = { model: 'test', reasoning_effort: 'medium' };
  assert.equal(adapter.handleHttpError(400, 'reasoning_effort "medium" is not supported', silentPayload).reason, 'reasoning_rejected');
  assert.equal('reasoning_effort' in silentPayload, false, 'Sin niveles enumerados se quita el parámetro');
});

test('ClaudeAdapter - Formato de mensajes, bloques tool_use/tool_result, presupuesto de thinking, caché y streaming', () => {
  const adapter = new ClaudeProviderAdapter();
  assert.equal(adapter.normalizeEndpoint('https://api.anthropic.com/v1'), 'https://api.anthropic.com/v1/messages');

  const formatted = adapter.formatMessages([
    {
      role: 'user',
      content: [
        { type: 'text', text: 'Mira esto' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==' } }
      ]
    }
  ]);
  assert.equal(formatted[0].content[1].type, 'image');
  assert.equal(formatted[0].content[1].source.media_type, 'image/png');
  assert.equal(formatted[0].content[1].source.data, 'iVBORw0KGgoAAAANSUhEUg==');

  const toolsList = [{ type: 'function', function: { name: 'get_weather', parameters: { type: 'object', properties: {} } } }];
  const payload = adapter.buildPayload({
    model: 'claude-3-7-sonnet',
    reasoningEffort: 'medium',
    toolsList,
    messages: [
      { role: 'system', content: 'Eres un bot' },
      { role: 'user', content: 'Tiempo en Madrid y París' },
      {
        role: 'assistant',
        content: 'Consulto las dos.',
        thinking: 'dos llamadas',
        reasoning_signature: 'firma',
        tool_calls: [
          { id: 'c1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Madrid"}' } },
          { id: 'c2', type: 'function', function: { name: 'get_weather', arguments: 'no es json' } }
        ]
      },
      { role: 'tool', tool_call_id: 'c1', name: 'get_weather', content: '22C' },
      { role: 'tool', tool_call_id: 'c2', name: 'get_weather', content: { error: 'bad args' } }
    ]
  });

  assert.deepEqual(payload.thinking, { type: 'enabled', budget_tokens: 2048 });
  assert.equal(payload.temperature, 1.0);
  assert.equal(toolsList[0].cache_control, undefined, 'La lista de herramientas recibida no se modifica');
  assert.ok(payload.tools[0].cache_control);
  assert.ok(payload.system[0].cache_control);
  assert.deepEqual(payload.messages[1], {
    role: 'assistant',
    content: [
      { type: 'thinking', thinking: 'dos llamadas', signature: 'firma' },
      { type: 'text', text: 'Consulto las dos.' },
      { type: 'tool_use', id: 'c1', name: 'get_weather', input: { city: 'Madrid' } },
      { type: 'tool_use', id: 'c2', name: 'get_weather', input: {} }
    ]
  });
  assert.equal(payload.messages.length, 3, 'Los resultados paralelos van en un único turno user');
  assert.deepEqual(payload.messages[2].content.map(block => [block.type, block.tool_use_id, block.content]), [
    ['tool_result', 'c1', '22C'],
    ['tool_result', 'c2', '{"error":"bad args"}']
  ]);
  assert.deepEqual(payload.tool_choice, { type: 'auto' });
  assert.equal(payload.max_tokens, 32000);

  // Streaming chunks y usage
  assert.equal(adapter.parseStreamChunk({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'plan' } }).reasoningField, 'thinking');
  assert.equal(adapter.parseStreamChunk({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: '' } }).reasoningSignature, '');
  const start = adapter.parseStreamChunk({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_1', name: 'get_weather', input: {} } });
  assert.deepEqual(start.toolCallDeltas, [{ index: 1, id: 'toolu_1', function: { name: 'get_weather', arguments: '' } }]);
  const args = adapter.parseStreamChunk({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"city":' } });
  assert.deepEqual(args.toolCallDeltas, [{ index: 1, function: { arguments: '{"city":' } }]);
  const complete = adapter.parseStreamChunk({ type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'toolu_2', name: 'now', input: { tz: 'UTC' } } });
  assert.equal(complete.toolCallDeltas[0].function.arguments, '{"tz":"UTC"}');

  const msgStart = adapter.parseStreamChunk({ type: 'message_start', message: { usage: { input_tokens: 4, cache_read_input_tokens: 319, cache_creation_input_tokens: 10, output_tokens: 0 } } });
  assert.equal(msgStart.usage.prompt_tokens, 333);
  assert.equal(msgStart.cachedTokens, 319);
  assert.equal(msgStart.cacheCreationTokens, 10);
  const msgDelta = adapter.parseStreamChunk({ type: 'message_delta', usage: { output_tokens: 57 } });
  assert.equal(msgDelta.usage.prompt_tokens, undefined);
  assert.equal(msgDelta.usage.output_tokens, 57);
});

test('ClaudeAdapter - tool_choice, imágenes sin visión y límite de salida del modelo', () => {
  const adapter = new ClaudeProviderAdapter();
  const tools = [{ type: 'function', function: { name: 'read_file' } }];
  const choice = toolChoice => adapter.buildPayload({ model: 'm', messages: [{ role: 'user', content: 'x' }], toolsList: tools, toolChoice }).tool_choice;
  assert.deepEqual(choice('none'), { type: 'none' });
  assert.deepEqual(choice('required'), { type: 'any' });
  assert.deepEqual(choice({ type: 'function', function: { name: 'read_file' } }), { type: 'tool', name: 'read_file' });

  const textOnly = adapter.formatMessages([{ role: 'user', content: [
    { type: 'text', text: 'Mira' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }
  ] }], { ...adapter.getCapabilities(), vision: false });
  assert.deepEqual(textOnly[0].content, [{ type: 'text', text: 'Mira' }]);

  const payload = adapter.buildPayload({ model: 'm', messages: [{ role: 'user', content: 'x' }], reasoningEffort: 'xhigh' });
  const recovery = adapter.handleHttpError(400, 'max_tokens: 32000 > 8192, which is the maximum allowed number of output tokens for m', payload);
  assert.equal(recovery.reason, 'max_tokens_rejected');
  assert.equal(payload.max_tokens, 8192);
  assert.equal(payload.thinking.budget_tokens, 4096, 'El presupuesto de razonamiento queda por debajo del nuevo límite');

  const nextPayload = adapter.buildPayload({ model: 'm', messages: [{ role: 'user', content: 'y' }], reasoningEffort: 'xhigh' });
  assert.equal(nextPayload.max_tokens, 8192, 'Las llamadas siguientes al mismo modelo usan directamente el límite aprendido');
  assert.equal(nextPayload.thinking.budget_tokens, 4096);

  // Aislamiento por endpoint
  const payloadEp1 = adapter.buildPayload({ endpoint: 'https://proxy1.api', model: 'm-iso', messages: [{ role: 'user', content: 'x' }] });
  assert.equal(JSON.parse(JSON.stringify(payloadEp1))._endpoint, undefined, '_endpoint no es enumerable ni se serializa');
  adapter.handleHttpError(400, 'max_tokens: 32000 > 8192, which is the maximum allowed number of output tokens', payloadEp1);
  assert.equal(adapter.buildPayload({ endpoint: 'https://proxy1.api', model: 'm-iso', messages: [{ role: 'user', content: 'x' }] }).max_tokens, 8192);
  assert.equal(adapter.buildPayload({ endpoint: 'https://proxy2.api', model: 'm-iso', messages: [{ role: 'user', content: 'x' }] }).max_tokens, 32000, 'Distinto endpoint para el mismo modelo no hereda el límite');

  // Restauración de temperatura del perfil si el servidor rechaza thinking
  const thinkingPayload = adapter.buildPayload({ model: 'm-temp', messages: [{ role: 'user', content: 'x' }], temperature: 0, reasoningEffort: 'medium' });
  assert.equal(thinkingPayload.temperature, 1.0);
  assert.equal(JSON.parse(JSON.stringify(thinkingPayload))._profileTemperature, undefined, '_profileTemperature no se serializa');
  const thinkingRecovery = adapter.handleHttpError(400, 'thinking is not supported by this model', thinkingPayload);
  assert.equal(thinkingRecovery.reason, 'reasoning_rejected');
  assert.equal(thinkingPayload.thinking, undefined);
  assert.equal(thinkingPayload.temperature, 0, 'Restaura la temperatura del perfil tras retirar thinking');
});

test('Adaptadores - Errores dentro del streaming y motivo de fin', () => {
  const base = new BaseProviderAdapter();
  assert.equal(base.parseStreamChunk({ error: { message: 'Provider returned error', code: 502 } }).error, 'Provider returned error');
  assert.equal(base.parseStreamChunk({ error: 'context overflow' }).error, 'context overflow');
  assert.equal(base.parseStreamChunk({ choices: [{ delta: {}, finish_reason: 'length' }] }).truncatedBy, 'length');
  assert.equal(base.parseStreamChunk({ choices: [{ delta: {}, finish_reason: 'stop' }] }).truncatedBy, undefined);
  assert.equal(base.parseStreamChunk({ choices: [{ delta: { content: 'a' } }] }).error, undefined);

  const claude = new ClaudeProviderAdapter();
  assert.equal(claude.parseStreamChunk({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }).error, 'Overloaded');
  assert.equal(claude.parseStreamChunk({ type: 'message_delta', delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 9 } }).truncatedBy, 'max_tokens');
  assert.equal(claude.parseStreamChunk({ choices: [{ delta: { content: 'a' } }] }).textChunk, 'a', 'Claude en formato OpenAI pasa por el adaptador base');
});

test('OllamaAdapter - Endpoints y parseo de modelos de Ollama (/api/tags)', () => {
  const adapter = new OllamaProviderAdapter();
  assert.equal(adapter.normalizeEndpoint('http://localhost:11434'), 'http://localhost:11434/v1/chat/completions');
  assert.equal(adapter.normalizeEndpoint('http://localhost:11434/api/chat'), 'http://localhost:11434/api/chat');

  const endpoints = adapter.getModelEndpoints('http://localhost:11434');
  assert.ok(endpoints.includes('http://localhost:11434/api/tags'));

  const parsedModels = adapter.parseModelsResponse({
    models: [
      { name: 'llama3:latest', size: 4000000 },
      { name: 'deepseek-r1:8b', size: 5000000 }
    ]
  });
  assert.equal(parsedModels.length, 2);
  assert.equal(parsedModels[0].id, 'llama3:latest');
  assert.equal(parsedModels[1].id, 'deepseek-r1:8b');
});

test('Capabilities - Utilización en buildPayload para filtrar parámetros no soportados', () => {
  // 1. Proveedor sin soporte de Prompt Caching (ej: Ollama) no debe inyectar stream_options.include_usage
  const ollamaAdapter = new OllamaProviderAdapter();
  const ollamaPayload = ollamaAdapter.buildPayload({
    model: 'llama3:latest',
    messages: [{ role: 'user', content: 'test' }]
  });
  assert.equal(ollamaPayload.stream_options, undefined, 'Ollama no debe tener stream_options');

  const ollamaParsed = ollamaAdapter.parseStreamChunk({ done: true, prompt_eval_count: 85, eval_count: 140 });
  assert.deepEqual(ollamaParsed.usage, { prompt_tokens: 85, completion_tokens: 140, total_tokens: 225 });

  // 2. Proveedor con capability tools: false no debe inyectar tools
  const noToolsAdapter = new BaseProviderAdapter({
    capabilities: { tools: false }
  });
  const noToolsPayload = noToolsAdapter.buildPayload({
    model: 'simple-model',
    messages: [{ role: 'user', content: 'test' }],
    toolsList: [{ type: 'function', function: { name: 'search_web' } }]
  });
  assert.equal(noToolsPayload.tools, undefined, 'No debe inyectar tools si tools=false');
  assert.equal(noToolsPayload.tool_choice, undefined);

  // 3. Proveedor con capability reasoning: false no debe inyectar reasoning_effort
  const noReasoningAdapter = new BaseProviderAdapter({
    capabilities: { reasoning: false }
  });
  const noReasoningPayload = noReasoningAdapter.buildPayload({
    model: 'simple-model',
    messages: [{ role: 'user', content: 'test' }],
    reasoningEffort: 'high'
  });
  assert.equal(noReasoningPayload.reasoning_effort, undefined, 'No debe inyectar reasoning si reasoning=false');

  // 4. Proveedor con vision: false debe filtrar o degradar imágenes
  const noVisionAdapter = new BaseProviderAdapter({
    capabilities: { vision: false }
  });
  const textOnlyMessages = noVisionAdapter.formatMessages([
    {
      role: 'user',
      content: [
        { type: 'text', text: 'Descripción textual' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,123' } }
      ]
    }
  ]);
  assert.equal(textOnlyMessages[0].content, 'Descripción textual', 'Debe extraer sólo texto si vision=false');
});

test('Temperatura del modelo omite el parámetro incluso con thinking y al reintentar', () => {
  for (const adapter of [new BaseProviderAdapter(), new ClaudeProviderAdapter()]) {
    const payload = adapter.buildPayload({ model: 'test', messages: [{ role: 'user', content: 'hola' }], temperature: 'default' });
    assert.equal('temperature' in payload, false);
    assert.equal(adapter.handleHttpError(400, 'thinking and reasoning_effort not supported', payload).retry, true);
    assert.equal('temperature' in payload, false);
  }
});

test('Reasoning intensity - ninguno envía el apagado explícito de cada protocolo y se retira si se rechaza', () => {
  const messages = [{ role: 'user', content: 'hola' }];
  const openAIPayload = new BaseProviderAdapter().buildPayload({ model: 'test', messages, reasoningEffort: 'none' });
  assert.equal(openAIPayload.reasoning_effort, 'none');

  const routerPayload = new OpenRouterProviderAdapter().buildPayload({ model: 'test', messages, reasoningEffort: 'none' });
  assert.deepEqual(routerPayload.reasoning, { effort: 'none' });

  const claude = new ClaudeProviderAdapter();
  const claudePayload = claude.buildPayload({ model: 'claude-test', messages, temperature: 0.3, reasoningEffort: 'none' });
  assert.deepEqual(claudePayload.thinking, { type: 'disabled' });
  assert.equal(claudePayload.temperature, 0.3, 'Sin razonamiento se respeta la temperatura del perfil');
  assert.equal(claude.buildPayload({ model: 'claude-test', messages, temperature: 0, reasoningEffort: 'none' }).temperature, 0, 'Temperatura 0 no pasa a 0,7');
  assert.equal(new BaseProviderAdapter().buildPayload({ model: 'test', messages, temperature: 0 }).temperature, 0);
  assert.equal(new BaseProviderAdapter().buildPayload({ model: 'test', messages, temperature: '' }).temperature, 0.7);

  const geminiPayload = new GeminiProviderAdapter().buildPayload({ model: 'gemini-pro', messages, reasoningEffort: 'none' });
  const recovery = new GeminiProviderAdapter().handleHttpError(400, 'Thinking cannot be disabled for this model.', geminiPayload);
  assert.equal(recovery.reason, 'reasoning_rejected');
  assert.equal(geminiPayload.reasoning_effort, undefined, 'Un modelo con razonamiento mínimo recibe la petición sin el parámetro');

  const geminiMax = new GeminiProviderAdapter().buildPayload({ model: 'gemini-flash', messages, reasoningEffort: 'xhigh' });
  assert.equal(geminiMax.reasoning_effort, 'high', 'Máximo pide el nivel más alto que admite Gemini');

  const omitted = new BaseProviderAdapter().buildPayload({ model: 'test', messages, reasoningEffort: '' });
  assert.equal(omitted.reasoning_effort, undefined, 'Un nivel vacío no envía parámetro');
});

test('GeminiAdapter - Normalización de endpoints, stripping de prefijo models/ y formatMessages con llamadas paralelas', () => {
  const adapter = new GeminiProviderAdapter();
  assert.equal(adapter.normalizeEndpoint('https://generativelanguage.googleapis.com/v1beta/openai'), 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions');
  assert.deepEqual(
    adapter.getModelEndpoints('https://generativelanguage.googleapis.com/v1beta/openai'),
    [
      'https://generativelanguage.googleapis.com/v1beta/models',
      'https://generativelanguage.googleapis.com/v1beta/openai/v1/models',
      'https://generativelanguage.googleapis.com/v1beta/openai/models'
    ]
  );
  assert.deepEqual(
    adapter.getModelEndpoints('http://localhost:8080/v1'),
    ['http://localhost:8080/v1/models']
  );
  assert.equal(adapter.buildModelHeaders('https://generativelanguage.googleapis.com/v1beta/models', 'k-gem')['x-goog-api-key'], 'k-gem');
  assert.equal(adapter.buildModelHeaders('https://generativelanguage.googleapis.com/v1beta/models', 'k-gem').Authorization, undefined);

  const parsedModels = adapter.parseModelsResponse({
    models: [
      { name: 'models/gemini-1.5-flash', displayName: 'Gemini 1.5 Flash', inputTokenLimit: 1048576 },
      { name: 'models/gemini-2.0-flash', displayName: 'Gemini 2.0 Flash' },
      { name: 'models/embedding-001', displayName: 'Embedding' }
    ]
  });
  assert.equal(parsedModels.length, 2);
  assert.equal(parsedModels[0].id, 'gemini-1.5-flash');
  assert.equal(parsedModels[0].details.inputTokenLimit, 1048576);
  assert.equal(parsedModels[1].id, 'gemini-2.0-flash');

  const payload = adapter.buildPayload({
    model: 'models/gemini-1.5-flash',
    messages: [
      { role: 'user', content: 'hola' },
      { role: 'tool', tool_call_id: 'call_999', name: 'render_chart', content: '{"success":true}' }
    ],
    reasoningEffort: 'none'
  });
  assert.equal(payload.model, 'gemini-1.5-flash');
  assert.equal(payload.reasoning_effort, 'none');
  assert.equal(payload.stream_options, undefined);
  assert.equal('temperature' in payload, false);
  assert.equal('top_p' in payload, false);
  assert.equal('top_k' in payload, false);
  assert.equal(payload.messages.length, 3);
  assert.equal(payload.messages[1].role, 'assistant');
  assert.ok(payload.messages[1].tool_calls);
  assert.equal(payload.messages[2].role, 'tool');

  const leadingAssistantPayload = adapter.buildPayload({
    model: 'gemini-2.0-flash',
    messages: [
      { role: 'system', content: 'system prompt' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', function: { name: 'search_web', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'call_1', name: 'search_web', content: 'results' }
    ]
  });
  assert.deepEqual(leadingAssistantPayload.messages.map(m => m.role), ['system', 'user', 'assistant', 'tool']);

  const formattedParallel = adapter.formatMessages([
    { role: 'system', content: 'Sistema' },
    { role: 'user', content: 'Busca dos cosas' },
    { role: 'assistant', content: null, tool_calls: [
      { id: 'call_a', type: 'function', function: { name: 'search_a', arguments: '{}' } },
      { id: 'call_b', type: 'function', function: { name: 'search_b', arguments: '{}' } }
    ] },
    { role: 'tool', tool_call_id: 'call_a', name: 'search_a', content: 'A' },
    { role: 'tool', tool_call_id: 'call_b', name: 'search_b', content: 'B' }
  ]);
  assert.deepEqual(formattedParallel.map(message => message.role), ['system', 'user', 'assistant', 'tool', 'tool']);

  const afterSystem = adapter.formatMessages([
    { role: 'system', content: 'Sistema' },
    { role: 'assistant', content: 'Saludo inicial' }
  ]);
  assert.deepEqual(afterSystem.map(message => message.role), ['system', 'user', 'assistant']);

  const geminiNoVision = adapter.formatMessages([
    {
      role: 'user',
      content: [
        { type: 'text', text: 'Solo texto' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }
      ]
    }
  ], { ...adapter.getCapabilities(), vision: false });
  assert.equal(geminiNoVision[0].content, 'Solo texto', 'Gemini degrada imágenes a texto cuando vision=false');

  const parallelNoIds = adapter.formatMessages([
    { role: 'user', content: 'Dos llamadas' },
    { role: 'assistant', content: null, tool_calls: [
      { type: 'function', function: { name: 'a', arguments: '{}' } },
      { type: 'function', function: { name: 'b', arguments: '{}' } }
    ] }
  ]);
  assert.notEqual(parallelNoIds[1].tool_calls[0].id, parallelNoIds[1].tool_calls[1].id, 'Las llamadas paralelas sin id reciben identificadores distintos');
});

test('Multimodal Adapters - un lote con evidencia visual mantiene su bloque y formato en Gemini, Claude, OpenAI y Ollama', () => {
  const evidence = { role: 'user', content: [
    { type: 'text', text: 'Visual evidence returned by download_image: https://example.com/a.png' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } }
  ] };
  const history = [
    { role: 'system', content: 'System instruction' },
    { role: 'user', content: 'Compara' },
    { role: 'assistant', content: null, tool_calls: [
      { id: 'call_img', type: 'function', function: { name: 'download_image', arguments: '{}' }, extra_content: { google: { thought_signature: 'sig' } } },
      { id: 'call_txt', type: 'function', function: { name: 'search_web', arguments: '{}' } }
    ] },
    { role: 'tool', tool_call_id: 'call_img', name: 'download_image', content: 'Image retrieved.' },
    { role: 'tool', tool_call_id: 'call_txt', name: 'search_web', content: 'Results.' },
    evidence
  ];

  const gemini = new GeminiProviderAdapter().formatMessages(history);
  assert.deepEqual(gemini.map(m => m.role), ['system', 'user', 'assistant', 'tool', 'tool', 'assistant', 'user']);
  assert.equal(gemini[2].tool_calls[0].extra_content.google.thought_signature, 'sig');
  assert.equal(gemini[5].content, 'Tool information received.');
  assert.deepEqual(gemini[6].content, evidence.content);

  const claude = new ClaudeProviderAdapter().buildPayload({ model: 'claude-3-7-sonnet', messages: history }).messages;
  assert.deepEqual(claude.map(m => m.role), ['user', 'assistant', 'user']);
  assert.deepEqual(claude[2].content.map(part => part.type), ['tool_result', 'tool_result', 'text', 'image']);
  const imagePart = claude[2].content.find(p => p.type === 'image');
  assert.equal(imagePart.source.type, 'base64');
  assert.equal(imagePart.source.media_type, 'image/png');
  assert.equal(imagePart.source.data, 'iVBORw0KGgo=');

  const openai = new BaseProviderAdapter({ id: 'openai', label: 'OpenAI', capabilities: { vision: true } }).formatMessages(history);
  assert.deepEqual(openai.map(m => m.role), ['system', 'user', 'assistant', 'tool', 'tool', 'user']);
  assert.deepEqual(openai[5].content, evidence.content);

  const openaiNoVision = new BaseProviderAdapter({ id: 'openai-text', label: 'OpenAI Text', capabilities: { vision: false } }).formatMessages(history);
  assert.equal(typeof openaiNoVision[5].content, 'string');
  assert.ok(openaiNoVision[5].content.includes('Visual evidence returned'));
  assert.ok(!openaiNoVision[5].content.includes('data:image'));

  const ollama = new OllamaProviderAdapter().formatMessages(history);
  assert.deepEqual(ollama[5].content, evidence.content);
});
