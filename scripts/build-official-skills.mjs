// Genera el manifiesto de la réplica oficial, incluidos los recursos de cada skill.
import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';

const catalog = new URL('../skills/zerochat/', import.meta.url);

async function collect(directory, prefix = '') {
  const files = {};
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
    if (entry.name.startsWith('.') || entry.name === '__pycache__') continue;
    const relative = prefix + entry.name;
    const url = new URL(encodeURIComponent(entry.name), directory);
    if (entry.isDirectory()) {
      Object.assign(files, await collect(new URL(url.href + '/'), relative + '/'));
    } else if (entry.isFile() && prefix) {
      files[relative] = createHash('sha256').update(await readFile(url)).digest('hex');
    } else if (entry.isSymbolicLink()) {
      throw new Error('El catálogo oficial no admite enlaces: ' + relative);
    }
  }
  return files;
}

await writeFile(new URL('manifest.json', catalog), JSON.stringify(await collect(catalog), null, 2) + '\n');
