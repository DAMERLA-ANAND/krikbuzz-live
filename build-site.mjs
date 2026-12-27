import { mkdir, copyFile } from 'node:fs/promises';
await mkdir('public', {recursive:true});
for (const asset of ['index.html','styles.css','app.js','explore.js', 'prediction-ui.js','conversation-ui.js','icon.svg','manifest.json','sw.js']) {
  await copyFile(asset, 'public/' + asset);
}
