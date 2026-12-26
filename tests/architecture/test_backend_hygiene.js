const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../..');
const PY_DIR = path.join(ROOT, 'py');
const ZEROCHAT_PY = path.join(ROOT, 'zerochat.py');
const PYTHON_BIN = process.platform === 'win32' ? 'python' : 'python3';

function listPyFiles(dir) {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name === '__pycache__') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...listPyFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.py')) {
      files.push(full);
    }
  }
  return files.sort();
}

test('Backend Higiene - zerochat.py coincide con la compilación AST de py/', () => {
  const compiled = execFileSync(PYTHON_BIN, [path.join(ROOT, 'scripts', 'build-backend.py'), '--stdout'], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024
  });
  const zerochatContent = fs.readFileSync(ZEROCHAT_PY, 'utf8');
  assert.equal(zerochatContent, compiled, 'zerochat.py debe coincidir exactamente con la salida de npm run build:backend');
});

test('Backend Higiene - ningún archivo en py/ usa capturas genéricas silenciosas (except Exception: pass o except:)', () => {
  const offenders = [];

  for (const file of listPyFiles(PY_DIR)) {
    const rel = path.relative(ROOT, file).replace(/\\/g, '/');
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/^\s*except\s*:/.test(line)) {
        offenders.push(`${rel}:${i + 1} except:`);
      }
      // except Exception (con o sin «as e») seguido de pass, en la misma línea o en la siguiente.
      const generic = line.match(/^\s*except\s+(?:Exception|BaseException)(?:\s+as\s+\w+)?\s*:\s*(.*)$/);
      if (generic && (generic[1].trim() || (lines[i + 1] || '').trim()) === 'pass') {
        offenders.push(`${rel}:${i + 1} except Exception: pass`);
      }
    }
  }

  assert.deepEqual(offenders, [], `Usa excepciones específicas o registra/justifica el error:\n${offenders.join('\n')}`);
});

test('Backend Higiene - paridad entre LOCAL_TOOLS_DEFINITIONS y LOCAL_TOOL_HANDLERS', () => {
  const code = [
    'import json',
    'import zerochat',
    'local_names = [item["name"] for item in zerochat.LOCAL_TOOLS_DEFINITIONS]',
    'controller_names = [item["name"] for item in zerochat.CONTROLLER_TOOL_DEFINITIONS]',
    'handlers = sorted(zerochat.LOCAL_TOOL_HANDLERS.keys())',
    'print(json.dumps({"local": local_names, "controller": controller_names, "handlers": handlers}))'
  ].join('\n');
  const data = JSON.parse(execFileSync(PYTHON_BIN, ['-c', code], { cwd: ROOT, encoding: 'utf8' }));
  assert.ok(data.local.length >= 8, 'Deben existir herramientas locales definidas');
  const expected = [...data.local, ...data.controller];
  assert.equal(new Set(expected).size, expected.length, 'No debe haber nombres de herramientas duplicados');
  assert.deepEqual(data.handlers, [...expected].sort(), 'LOCAL_TOOL_HANDLERS debe coincidir exactamente con las definiciones');
});

test('Backend Higiene - el proceso no cambia de directorio ni lee el suyo fuera del arranque', () => {
  // El proyecto viaja en el SecurityContext de cada petición: un Path.cwd() olvidado actuaría en otra carpeta.
  // Solo se admite al arrancar: la carpeta inicial del proyecto.
  const allowed = new Set([
    'py/security/context.py:PROJECT_DIR = Path.cwd().resolve()'
  ]);
  const offenders = [];
  for (const file of listPyFiles(PY_DIR)) {
    const rel = path.relative(ROOT, file).replace(/\\/g, '/');
    fs.readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
      if (/os\.chdir\(|Path\.cwd\(\)|os\.getcwd\(\)|from\s+os\s+import\s+[^#\n]*\b(?:chdir|getcwd)\b/.test(line) && !allowed.has(`${rel}:${line.trim()}`)) {
        offenders.push(`${rel}:${i + 1} ${line.trim()}`);
      }
    });
  }
  assert.deepEqual(offenders, [], `Usa el SecurityContext del proyecto en lugar del directorio del proceso:\n${offenders.join('\n')}`);
});

test('Backend Higiene - paridad JS-Python de niveles de razonamiento y contratos RAG', () => {
  const Defaults = require('../../js/defaults.js');
  const limits = fs.readFileSync(path.join(PY_DIR, 'core', 'limits.py'), 'utf8');
  const levels = limits.match(/^RUN_REASONING_LEVELS\s*=\s*\(([^)]*)\)/m);
  assert.ok(levels, 'RUN_REASONING_LEVELS debe existir en core/limits.py');
  assert.deepEqual(levels[1].split(',').map(level => level.trim().replace(/^"|"$/g, '')).filter(Boolean), Object.keys(Defaults.REASONING_LEVEL_LABEL_KEYS));
  const ragStore = fs.readFileSync(path.join(PY_DIR, 'rag', 'store.py'), 'utf8');
  const parsePySet = name => {
    const match = ragStore.match(new RegExp(`^${name}\\s*=\\s*frozenset\\(\\{([^}]*)\\}\\)`, 'm'));
    assert.ok(match, `${name} debe existir en rag/store.py`);
    return match[1].split(',').map(item => item.trim().replace(/^"|"$/g, '')).filter(Boolean).sort();
  };
  const parsePyInt = (name, source = ragStore) => {
    const match = source.match(new RegExp(`^${name}\\s*=\\s*(\\d+)\\s*$`, 'm'));
    assert.ok(match, `${name} debe existir en Python`);
    return Number(match[1]);
  };
  const MCP = require('../../js/mcp.js');
  assert.equal(parsePyInt('TOOL_WAIT_MAX_SECONDS', limits), MCP.TOOL_WAIT_CHUNK_SECONDS);
  assert.equal(parsePyInt('TOOL_LONG_WAIT_MAX_SECONDS', limits), MCP.TOOL_LONG_WAIT_MAX_SECONDS);
  assert.deepEqual(parsePySet('RAG_FILE_TYPES'), [...Defaults.RAG_FILE_TYPES].sort());
  assert.deepEqual(parsePySet('RAG_LANGUAGES'), Object.keys(Defaults.RAG_LANGUAGE_LABEL_KEYS).sort());
  assert.equal(parsePyInt('RAG_MAX_NAME_CHARS'), Defaults.RAG_MAX_NAME_CHARS);
  assert.equal(parsePyInt('RAG_MAX_DESCRIPTION_CHARS'), Defaults.RAG_MAX_DESCRIPTION_CHARS);

  // Topes y formato de knowledge_*: el navegador resuelve su rama y mezcla con las del servidor con las mismas cifras.
  const knowledge = fs.readFileSync(path.join(PY_DIR, 'tools', 'knowledge.py'), 'utf8');
  const knowledgeNames = Object.keys(Defaults).filter(name => name.startsWith('KNOWLEDGE_'));
  assert.ok(knowledgeNames.length > 0);
  for (const name of knowledgeNames) {
    if (Array.isArray(Defaults[name])) {
      const set = knowledge.match(new RegExp(`^${name}\\s*=\\s*frozenset\\(\\{([^}]*)\\}\\)`, 'm'));
      assert.ok(set, `${name} debe existir en tools/knowledge.py`);
      assert.deepEqual(set[1].split(',').map(item => item.trim().replace(/^"|"$/g, '')).filter(Boolean).sort(), [...Defaults[name]].sort(), name);
      continue;
    }
    const match = knowledge.match(new RegExp(`^${name}\\s*=\\s*(\\d+|"[^"]*")\\s*$`, 'm'));
    assert.ok(match, `${name} debe existir en tools/knowledge.py`);
    assert.equal(match[1].startsWith('"') ? JSON.parse(match[1]) : Number(match[1]), Defaults[name], name);
  }

  // Paridad de contratos de almacenamiento entre py/storage/db.py y js/storage.js.
  const Storage = require('../../js/storage.js');
  const dbSource = fs.readFileSync(path.join(PY_DIR, 'storage', 'db.py'), 'utf8');
  const maxBlobMatch = dbSource.match(/^MAX_BLOB_SIZE\s*=\s*([^\n#]+)/m);
  assert.ok(maxBlobMatch, 'MAX_BLOB_SIZE debe existir en storage/db.py');
  const pyMaxBlob = maxBlobMatch[1].trim().split('*').reduce((acc, part) => acc * Number(part.trim()), 1);
  assert.equal(Storage.MAX_BLOB_SIZE, pyMaxBlob);
  assert.equal(parsePyInt('MAX_BLOB_IDS_PER_CHECK', dbSource), Storage.MAX_BLOB_IDS_PER_CHECK);
  assert.equal(parsePyInt('MAX_CONVERSATION_TITLE_LENGTH', dbSource), Storage.MAX_CONVERSATION_TITLE_LENGTH);
  const blobIdMatch = dbSource.match(/^BLOB_ID_PATTERN\s*=\s*re\.compile\(r"([^"]+)"\)/m);
  assert.ok(blobIdMatch, 'BLOB_ID_PATTERN debe existir en storage/db.py');
  assert.equal(blobIdMatch[1], Storage.BLOB_ID_PATTERN.source);

  // Paridad de catálogos de skills entre py/core/limits.py, py/tools/skills.py y js/defaults.js.
  const skillLevelsMatch = limits.match(/^SKILL_CATALOG_LEVELS\s*=\s*\(([^)]*)\)/m);
  assert.ok(skillLevelsMatch, 'SKILL_CATALOG_LEVELS debe existir en core/limits.py');
  assert.deepEqual(
    skillLevelsMatch[1].split(',').map(item => item.trim().replace(/^"|"$/g, '')).filter(Boolean),
    Defaults.SKILL_CATALOG_LEVELS
  );
  const skillsPy = fs.readFileSync(path.join(PY_DIR, 'tools', 'skills.py'), 'utf8');
  const maxBlockMatch = skillsPy.match(/^MAX_SKILLS_BLOCK_CHARS\s*=\s*(\d+)\s*$/m);
  assert.ok(maxBlockMatch, 'MAX_SKILLS_BLOCK_CHARS debe existir en tools/skills.py');
  assert.equal(Number(maxBlockMatch[1]), Defaults.MAX_SKILLS_BLOCK_CHARS, 'MAX_SKILLS_BLOCK_CHARS');
});

test('Backend Higiene - paridad entre CLI_PROFILE_SPECS, CLI_ADAPTERS y ChatProviders', () => {
  const dbSource = fs.readFileSync(path.join(PY_DIR, 'storage', 'db.py'), 'utf8');
  const acpRunSource = fs.readFileSync(path.join(PY_DIR, 'run_mode', 'acp_run.py'), 'utf8');
  const specsBlock = dbSource.match(/CLI_PROFILE_SPECS\s*=\s*\{([\s\S]*?)\n\}/);
  const adaptersBlock = acpRunSource.match(/CLI_ADAPTERS\b[^=]*=\s*\{([\s\S]*?)\n\}/);
  assert.ok(specsBlock, 'CLI_PROFILE_SPECS debe existir en storage/db.py');
  assert.ok(adaptersBlock, 'CLI_ADAPTERS debe existir en run_mode/acp_run.py');
  const extractKeys = block => [...block.matchAll(/^\s*([A-Z0-9_]+)\s*:/gm)].map(m => m[1]).sort();
  assert.deepEqual(extractKeys(adaptersBlock[1]), extractKeys(specsBlock[1]));

  // Paridad JS <-> Python: ids, endpoint y requiresProjectWrite de cada agente CLI.
  const Providers = require('../../js/providers.js');
  const pyConsts = Object.fromEntries(
    [...dbSource.matchAll(/^([A-Z0-9_]+_CLI_(?:TYPE|URL))\s*=\s*"([^"]+)"/gm)].map(m => [m[1], m[2]])
  );
  const pySpecs = [...specsBlock[1].matchAll(/^\s*([A-Z0-9_]+)\s*:\s*\{[^}]*"url"\s*:\s*([A-Z0-9_]+)/gm)]
    .map(([, typeKey, urlKey]) => [pyConsts[typeKey], pyConsts[urlKey]])
    .sort(([a], [b]) => a.localeCompare(b));
  const pyWrites = Object.fromEntries(
    [...adaptersBlock[1].matchAll(/^\s*([A-Z0-9_]+)\s*:\s*CliAdapter\([\s\S]*?requires_project_write=(True|False)/gm)]
      .map(([, typeKey, flag]) => [pyConsts[typeKey], flag === 'True'])
  );
  const jsCliAdapters = [...Providers.registry.adapters.values()]
    .filter(adapter => adapter.getCapabilities().serverOnly === true)
    .sort((a, b) => a.id.localeCompare(b.id));
  assert.deepEqual(jsCliAdapters.map(a => [a.id, a.getConnectionConfig().endpoint]), pySpecs);
  assert.deepEqual(
    Object.fromEntries(jsCliAdapters.map(a => [a.id, a.getCapabilities().requiresProjectWrite === true])),
    pyWrites
  );
});

// Una definición de nivel superior de py/ que solo aparece en su propia definición no tiene consumidor: está muerta
// o solo la usan las pruebas, que no cuentan como uso (AGENTS.md §2). Las decoradas se registran al definirse.
const UNUSED_PY_DEFINITIONS_SCRIPT = `
import ast, collections, json, re, sys
sources = {path: open(path, encoding="utf-8").read() for path in sys.argv[1:]}
uses = collections.Counter(re.findall(r"\\w+", "\\n".join(sources.values())))
offenders = []
for path, source in sources.items():
    for node in ast.parse(source).body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            if node.decorator_list:
                continue
            names = [node.name]
        elif isinstance(node, (ast.Assign, ast.AnnAssign)):
            targets = node.targets if isinstance(node, ast.Assign) else [node.target]
            names = [target.id for target in targets if isinstance(target, ast.Name)]
        else:
            continue
        for name in names:
            if uses[name] == 1:
                offenders.append(f"{path}:{node.lineno} {name}")
print(json.dumps(offenders))
`;

test('Backend Higiene - ninguna definición de nivel superior de py/ queda sin consumidor en py/', () => {
  const files = listPyFiles(PY_DIR).map(file => path.relative(ROOT, file));
  const output = execFileSync(PYTHON_BIN, ['-c', UNUSED_PY_DEFINITIONS_SCRIPT, ...files], { cwd: ROOT, encoding: 'utf8' });
  assert.deepEqual(JSON.parse(output), [], 'Definiciones sin uso en py/ (o usadas solo por las pruebas)');
});

test('Backend Higiene - paridad JS-Python de las instrucciones globales', () => {
  const Defaults = require('../../js/defaults.js');
  const keys = [
    'DEFAULT_FORMAT_PROMPT', 'INSTRUCTION_FILE_IDS', 'LEARNED_INSTRUCTIONS_HEADER',
    'MAX_FORMAT_INSTRUCTIONS_CHARS', 'MAX_GLOBAL_INSTRUCTIONS_CHARS', 'MAX_LEARNED_INSTRUCTIONS_CHARS'
  ];
  const code = [
    'import json, sys',
    'import zerochat',
    'print(json.dumps({key: getattr(zerochat, key) for key in sys.argv[1:]}))'
  ].join('\n');
  const python = JSON.parse(execFileSync(PYTHON_BIN, ['-c', code, ...keys], { cwd: ROOT, encoding: 'utf8' }));
  assert.deepEqual(python, Object.fromEntries(keys.map(key => [key, Defaults[key]])));
});

test('Run Mode - el estado es independiente del lanzamiento y ambos del despacho RPC', () => {
  const code = `
import ast
from pathlib import Path

for name, forbidden in {
    "state": {"run_mode.launcher", "run_mode.rpc", "subprocess", "security.controller", "core.rpc", "rag.store"},
    "launcher": {"run_mode.rpc", "core.rpc", "rag.store"},
}.items():
    tree = ast.parse(Path("run_mode", name + ".py").read_text(encoding="utf-8"))
    imports = {node.module for node in ast.walk(tree) if isinstance(node, ast.ImportFrom)}
    imports.update(alias.name for node in ast.walk(tree) if isinstance(node, ast.Import) for alias in node.names)
    assert not imports & forbidden, (name, imports & forbidden)
`;
  execFileSync(PYTHON_BIN, ['-c', code], { cwd: PY_DIR });
});
