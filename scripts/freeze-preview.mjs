import {cp,mkdir,access,writeFile,readFile,readdir} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {createHash} from 'node:crypto';
import {existsSync} from 'node:fs';

const root=process.cwd(),review=process.argv.includes('--review'),target=resolve(root,'.data',review?'preview-review-2026-12-02':'preview-baseline-2026-12-02');
await access(resolve(root,'.next/standalone/server.js'));
if(existsSync(join(target,'manifest.json')))throw Error('Completed preview baseline already exists; it must not be overwritten.');
await mkdir(target,{recursive:true});
await cp(resolve(root,'.next/standalone'),join(target,'runtime'),{recursive:true,dereference:true});
await cp(resolve(root,'public'),join(target,'runtime/public'),{recursive:true});
await cp(resolve(root,'.next/static'),join(target,'runtime/.next/static'),{recursive:true});
await cp(resolve(root,'assets/ocr'),join(target,'runtime/assets/ocr'),{recursive:true});
await cp(resolve(root,'migrations'),join(target,'runtime/migrations'),{recursive:true});
const files=[];
async function inventory(dir){for(const item of await readdir(join(root,dir),{withFileTypes:true})){const path=dir+'/'+item.name;if(item.isDirectory())await inventory(path);else{const bytes=await readFile(join(root,path));files.push({path,sha256:createHash('sha256').update(bytes).digest('hex')})}}}
await inventory('src');await inventory('public');await inventory('migrations');
await writeFile(join(target,'manifest.json'),JSON.stringify({created_at:new Date().toISOString(),label:review?'2026-12-02 approved product changes':'Before the 2026-12-02 backend changes',runtime:join(target,'runtime'),data:review?join(target,'data'):join(root,'.data'),port:review?3101:3000,files},null,2));
console.log(JSON.stringify({frozen:target,files:files.length}));
