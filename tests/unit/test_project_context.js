const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ProjectContext = require('../../js/project-context.js');

test('ProjectContext.computeStatus - resuelve cada estado según configuración, servidor y lectura', () => {
  const base = { projectMode: true, cwd: '/repo', readAvailable: true };
  assert.equal(ProjectContext.computeStatus({ ...base, projectMode: false, helperRead: { status: 'ok' } }), 'disabled');
  assert.equal(ProjectContext.computeStatus({ ...base, cwd: '', helperRead: { status: 'ok' } }), 'unavailable');
  assert.equal(ProjectContext.computeStatus({ ...base, readAvailable: false, helperRead: { status: 'ok' } }), 'unavailable');
  assert.equal(ProjectContext.computeStatus({ ...base, noProject: true, helperRead: { status: 'ok' } }), 'no_project');
  assert.equal(ProjectContext.computeStatus({ ...base, projectMode: false, noProject: true, helperRead: { status: 'ok' } }), 'no_project');
  assert.equal(ProjectContext.computeStatus({ ...base, helperRead: { status: 'denied' } }), 'no_access');
  assert.equal(ProjectContext.computeStatus({ ...base, helperRead: { status: 'missing' } }), 'missing');
  assert.equal(ProjectContext.computeStatus({ ...base, helperRead: { status: 'ok' } }), 'ready');
  assert.equal(ProjectContext.computeStatus({ ...base, helperRead: { status: 'unavailable' } }), 'unavailable');
  assert.equal(ProjectContext.computeStatus({ ...base, helperRead: { status: 'error' } }), 'error');
  assert.equal(ProjectContext.computeStatus(), 'disabled');
});

test('ProjectContext - skills/zerochat/project-init/task.py mantiene paridad exacta con .zerochat/task.py', () => {
  const diskPath = path.resolve(__dirname, '../../.zerochat/task.py');
  const templatePath = path.resolve(__dirname, '../../skills/zerochat/project-init/task.py');
  assert.equal(fs.readFileSync(templatePath, 'utf-8').trim(), fs.readFileSync(diskPath, 'utf-8').trim());
});

test('ProjectContext.refreshSkills y ChatEngine - refresca con o sin projectMode y respeta orden de caché KV y read_file', async t => {
  const State = require('../../js/state.js');
  const Config = require('../../js/config-store.js');
  const MCP = require('../../js/mcp.js');
  const AgentCore = require('../../js/agent-core.js');
  const Engine = require('../../js/chat-engine.js');

  const prevMcp = State.get('mcp');
  const prevConfig = Config.getActive();
  let readEnabled = true;
  const fakeReadTool = new AgentCore.Tool({
    definition: { name: 'read_file', description: 'read_file' },
    category: 'mcp',
    metadata: { mcpServerId: MCP.LOCAL_SERVER_ID },
    isAvailable: () => readEnabled,
    execute: async () => ({})
  });
  let rpcCalls = 0;

  t.after(() => {
    State.set('mcp', prevMcp);
    Config.updateRuntime(prevConfig);
  });

  t.mock.method(AgentCore.registry, 'getTool', name => (name === 'read_file' ? fakeReadTool : null));
  t.mock.method(AgentCore.registry, 'getActiveTools', () => (readEnabled ? [fakeReadTool] : []));
  t.mock.method(MCP.manager, 'request', async method => {
    if (method === 'zerochat/skills/list') {
      rpcCalls += 1;
      return {
        skills: [{ name: 'fresh', path: '/s/fresh/SKILL.md', description: 'Fresh skill' }],
        truncated: false,
        block: '*Available skills:* When a task matches one of these skills, read its SKILL.md with read_file before proceeding:\n- fresh (/s/fresh/SKILL.md): Fresh skill'
      };
    }
    throw new Error(`Unexpected RPC ${method}`);
  });

  State.set('mcp', { status: 'connected', serverInfo: { cwd: '/repo', noProjectDir: '/general' } });
  MCP.manager.recordSkills('/repo', {
    skills: [{ name: 'cached', path: '/s/cached/SKILL.md', description: 'From initialize' }],
    truncated: false,
    block: '*Available skills:* When a task matches one of these skills, read its SKILL.md with read_file before proceeding:\n- cached (/s/cached/SKILL.md): From initialize'
  });

  // Primera llamada consume la caché de initialize sin RPC; funciona con projectMode: false.
  await ProjectContext.refreshSkills();
  assert.equal(rpcCalls, 0);
  const firstTurn = ProjectContext.turnContext({ ...prevConfig, projectMode: false });
  assert.equal(firstTurn.projectContext, null);
  assert.equal(firstTurn.skills.skills[0].name, 'cached');

  // Siguiente llamada refresca desde zerochat/skills/list.
  await ProjectContext.refreshSkills();
  assert.equal(rpcCalls, 1);
  const secondTurn = ProjectContext.turnContext({ ...prevConfig, projectMode: false });
  assert.equal(secondTurn.skills.skills[0].name, 'fresh');

  // Al cambiar de proyecto, turnContext no filtra el catálogo del proyecto anterior antes del refresco.
  State.set('mcp', { status: 'connected', serverInfo: { cwd: '/other-repo', noProjectDir: '/general' } });
  assert.equal(ProjectContext.turnContext({ ...prevConfig, projectMode: false }).skills, null);
  State.set('mcp', { status: 'connected', serverInfo: { cwd: '/repo', noProjectDir: '/general' } });
  await ProjectContext.refreshSkills();

  // En buildEffectiveMessages: skillsBlock va tras projectBlock y antes de RAG y fecha.
  const built = Engine.buildEffectiveMessages(
    [{ role: 'user', content: 'Hola', timestamp: '2026-12-13T12:00:00Z' }],
    { ...prevConfig, projectMode: true },
    {
      projectContext: { status: 'ready', cwd: '/repo', block: '*Project mode:* norms and state' },
      projectDirectory: '/repo',
      skills: secondTurn.skills,
      currentRagSystemContext: '*Knowledge base:* active'
    }
  );
  const sys = built[0].content;
  assert.ok(sys.indexOf('*Project mode:*') < sys.indexOf('*Available skills:*'));
  assert.ok(sys.indexOf('*Available skills:*') < sys.indexOf('*Knowledge base:*'));

  // Sin read_file disponible, ni turnContext ni buildEffectiveMessages inyectan skills.
  readEnabled = false;
  assert.equal(ProjectContext.turnContext({ ...prevConfig, projectMode: false }).skills, null);
  const withoutRead = Engine.buildEffectiveMessages(
    [{ role: 'user', content: 'Hola' }],
    { ...prevConfig, projectMode: false },
    { skills: secondTurn.skills }
  );
  assert.doesNotMatch(withoutRead[0].content, /\*Available skills:\*/);
});
