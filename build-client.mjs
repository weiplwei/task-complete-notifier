import { readFileSync, writeFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const read = (p) => readFileSync(resolve(root, p));

const completion = `data:audio/wav;base64,${read('assets/completion.wav').toString('base64')}`;
const interaction = `data:audio/wav;base64,${read('assets/interaction.wav').toString('base64')}`;
const failure = `data:audio/wav;base64,${read('assets/failure.wav').toString('base64')}`;
const mascot = `data:image/webp;base64,${read('assets/mascot-128.webp').toString('base64')}`;

const template = readFileSync(resolve(root, 'client.template.js'), 'utf8');
for (const marker of ['__COMPLETION_VOICE_DATA__', '__INTERACTION_VOICE_DATA__', '__FAILURE_VOICE_DATA__', '__MASCOT_IMAGE_DATA__']) {
  if (!template.includes(marker)) throw new Error(`template missing ${marker}`);
}

const out = template
  .replaceAll("'__COMPLETION_VOICE_DATA__'", JSON.stringify(completion))
  .replaceAll("'__INTERACTION_VOICE_DATA__'", JSON.stringify(interaction))
  .replaceAll("'__FAILURE_VOICE_DATA__'", JSON.stringify(failure))
  .replaceAll("'__MASCOT_IMAGE_DATA__'", JSON.stringify(mascot));

writeFileSync(resolve(root, 'client.js'), out);
console.log(`client.js written: ${out.length} bytes`);
