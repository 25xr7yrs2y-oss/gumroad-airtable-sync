import { readFile, writeFile } from 'node:fs/promises';

const coreMarker = /\/\* BEGIN SHARED SYNC CORE \*\/[\s\S]*?\/\* END SHARED SYNC CORE \*\//;
const core = (await read('lib/sync-core.mjs')).match(coreMarker)?.[0];
if (!core) throw new Error('Shared core markers are missing.');

function file(path) {
  return new URL(`../${path}`, import.meta.url);
}

function read(path) {
  return readFile(file(path), 'utf8');
}

async function update(path, transform) {
  const source = await read(path);
  const result = transform(source);
  if (result === source) return;
  if (process.argv.includes('--check')) throw new Error(`${path} is out of sync with lib/sync-core.mjs.`);
  await writeFile(file(path), result);
}

await update('airtable-native/gumroad_ping_automation.js', (script) => {
  if (!coreMarker.test(script)) throw new Error('Airtable script is missing its shared core markers.');
  return script.replace(coreMarker, () => core);
});

await update('n8n/gumroad_airtable_self_healing.workflow.json', (source) => {
  const workflow = JSON.parse(source);
  let embedded = 0;
  for (const node of workflow.nodes) {
    if (typeof node.parameters?.jsCode !== 'string' || !coreMarker.test(node.parameters.jsCode)) continue;
    node.parameters.jsCode = node.parameters.jsCode.replace(coreMarker, () => core);
    embedded += 1;
  }
  if (embedded === 0) throw new Error('n8n workflow is missing its shared core markers.');
  return `${JSON.stringify(workflow, null, 2)}\n`;
});
