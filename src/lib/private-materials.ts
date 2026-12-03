import {mkdtemp,chmod,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {resolve,join,sep} from 'node:path';
import {invariant} from './contracts';
/** Random private child directory, never a caller-provided deletion path. */
export async function withPrivateMaterial<T>(purpose:'ocr'|'scan',work:(directory:string)=>Promise<T>):Promise<T>{
 const parent=resolve(tmpdir()),prefix='sf-private-'+purpose+'-',directory=await mkdtemp(join(parent,prefix));
 try{await chmod(directory,0o700);return await work(directory)}finally{const absolute=resolve(directory);invariant(absolute.startsWith(parent+sep+prefix)&&absolute.slice((parent+sep).length).indexOf(sep)<0,'临时材料清理范围无效。');await rm(absolute,{recursive:true,force:true});}
}
