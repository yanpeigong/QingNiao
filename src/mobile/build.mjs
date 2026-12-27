import { copyFile, mkdir } from 'node:fs/promises';
const dir = new URL('../../dist/mobile/',import.meta.url);
await mkdir(dir,{recursive:true});
for (const file of ['index.html','app.js','style.css']) {
  await copyFile(new URL('./web/' + file,import.meta.url), new URL(file,dir));
}
await copyFile(new URL('../../docs/assets/qingniao.png',import.meta.url),new URL('logo.png',dir));
