const fs = require('node:fs');
const path = require('node:path');

const srcCandidates = [
  path.resolve(__dirname, '../../ml/artifacts'),
  path.resolve(__dirname, '../src/modules/chat/nlu/artifacts'),
];
const destDir = path.resolve(__dirname, '../dist/modules/chat/nlu/artifacts');
const files = ['model.onnx', 'model.onnx.data', 'vocab.json', 'labels.json', 'manifest.json'];

fs.mkdirSync(destDir, { recursive: true });

let copied = 0;
for (const dir of srcCandidates) {
  if (!fs.existsSync(dir)) continue;
  for (const file of files) {
    const src = path.join(dir, file);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(destDir, file));
      copied++;
    }
  }
  if (copied > 0) break;
}

console.log(`[copy-nlu-artifacts] Copied ${copied} artifact file(s) to ${destDir}`);

