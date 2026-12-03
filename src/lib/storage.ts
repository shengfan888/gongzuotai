import { mkdir,writeFile,readFile,unlink } from 'node:fs/promises';
import { resolve,dirname } from 'node:path';
import { dataDir } from './config';
import { DomainError } from './contracts';
function filePath(key:string){if(!/^[a-zA-Z0-9/_\-.]+$/.test(key)||key.includes('..'))throw new DomainError(400,'INVALID_FILE','文件路径无效。');const root=resolve(dataDir(),'storage');const path=resolve(root,key);if(!path.startsWith(root+ (process.platform==='win32'?'\\':'/')))throw new DomainError(400,'INVALID_FILE','文件路径无效。');return path;}
export async function putFile(key:string,data:Buffer,mime:string){
  if(process.env.S3_BUCKET){const {S3Client,PutObjectCommand}=await import('@aws-sdk/client-s3');const client=new S3Client({region:process.env.S3_REGION||'auto',endpoint:process.env.S3_ENDPOINT,forcePathStyle:!!process.env.S3_ENDPOINT});await client.send(new PutObjectCommand({Bucket:process.env.S3_BUCKET,Key:key,Body:data,ContentType:mime}));}
  else{const path=filePath(key);await mkdir(dirname(path),{recursive:true});await writeFile(path,data,{flag:'wx'});}
}
export async function getFile(key:string){
  if(process.env.S3_BUCKET){const {S3Client,GetObjectCommand}=await import('@aws-sdk/client-s3');const client=new S3Client({region:process.env.S3_REGION||'auto',endpoint:process.env.S3_ENDPOINT,forcePathStyle:!!process.env.S3_ENDPOINT});const result=await client.send(new GetObjectCommand({Bucket:process.env.S3_BUCKET,Key:key}));if(!result.Body)throw new DomainError(404,'NOT_FOUND','文件不存在。');return Buffer.from(await result.Body.transformToByteArray());}
  return readFile(filePath(key));
}
export async function deleteFile(key:string){
  if(process.env.S3_BUCKET){const {S3Client,DeleteObjectCommand}=await import('@aws-sdk/client-s3');const client=new S3Client({region:process.env.S3_REGION||'auto',endpoint:process.env.S3_ENDPOINT,forcePathStyle:!!process.env.S3_ENDPOINT});await client.send(new DeleteObjectCommand({Bucket:process.env.S3_BUCKET,Key:key}));}
  else try{await unlink(filePath(key));}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
}
