// Copy only shared defaults from a Matou source checkout. Runtime commands differ.
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const [checkout, flag, ...extra] = process.argv.slice(2);
if (!checkout || (flag !== undefined && flag !== '--write') || extra.length) {
  console.error('Usage: node tools/sync-matou.mjs <matou checkout> [--write]');
  process.exit(2);
}
const native = resolve(checkout, 'apps/native');
const skill = 'runtime/control-assets/providers/claude-plugin/skills/agent-foreman';
const files = {
  'handbook.md': 'core/src/dispatch-handbook.md',
  'brief-template.md': skill + '/brief-template.md',
  'parallel.md': skill + '/parallel.md',
};
for (const [name, source] of Object.entries(files)) {
  const dest = new URL('../skills/agent-foreman/' + name, import.meta.url);
  const content = readFileSync(resolve(native, source));
  if (content.equals(readFileSync(dest))) {
    console.log('OK', name);
  } else if (flag === '--write') {
    writeFileSync(dest, content);
    console.log('Updated', name);
  } else {
    console.error('Different', name);
    process.exitCode = 1;
  }
}
