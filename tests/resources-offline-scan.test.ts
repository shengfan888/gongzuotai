import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {randomUUID,createHash} from 'node:crypto';
import sharp from 'sharp';
import {createDatabase} from '../src/lib/db';
import {seedDemo} from '../src/lib/seed';
import {uploadAsset} from '../src/lib/uploads';
import {assertAssetAvailable} from '../src/lib/access';
import {processAssetScans,assertAssetScanReviewAllowed,runClamAvFile,handleAssetScanning} from '../src/lib/asset-scanning';
import {putFile} from '../src/lib/storage';
import {clearResourceDraft,readResourceDraft,writeResourceDraft,mergeResourceDraft,draftCachePrefix,RESOURCE_DRAFT_TTL,type DraftContext} from '../src/lib/resources-draft-cache';
import {type Actor,DomainError} from '../src/lib/contracts';
import {withPrivateMaterial} from '../src/lib/private-materials';

test('offline resource draft restores selected controlled values only within account/resource/schema and expiry boundaries',()=>{
 const memory=new Map<string,string>(),storage={get length(){return memory.size},key:(index:number)=>[...memory.keys()][index]??null,getItem:(key:string)=>memory.get(key)??null,setItem:(key:string,value:string)=>{memory.set(key,value)},removeItem:(key:string)=>{memory.delete(key)}};
 const context:DraftContext={accountId:'account-one',supplierId:'supplier-one',resourceId:'resource-one',category:'venue',schema:'schema-one'},fields=[{name:'name',label:'资源名称'},{name:'city',label:'城市'},{name:'capacity',label:'参考容量',type:'number'},{name:'phone',label:'联系电话'},{name:'address',label:'地址'},{name:'description',label:'服务说明'},{name:'custom_note',label:'补充文本'},{name:'legal_name',label:'主体名称'},{name:'menu',label:'菜单'}],now=Date.now();
 const original=writeResourceDraft(storage,context,fields,{name:'会议厅本机草稿',city:'北京',capacity:60,phone:'13800138000',address:'客户私人住址',description:'私密备注',custom_note:'隐私文本',legal_name:'个人主体',menu:'联系人电话：13800138000'},5,now);
 assert.deepEqual(original.values,{name:'会议厅本机草稿',city:'北京',capacity:60});assert.equal(readResourceDraft(storage,{...context,accountId:'other'},fields,now),null);assert.equal(readResourceDraft(storage,{...context,resourceId:'other'},fields,now),null);
 const current={...context,schema:'schema-two'},cached=readResourceDraft(storage,current,fields,now)!;assert.equal(cached.context.schema,'schema-one');assert.equal(cached.baseline,5);
 // A reviewed conflict merges only explicit choices with the current server baseline.
 const restored=mergeResourceDraft(cached,current,fields,{name:'服务器第六版',city:'上海',capacity:80,address:'当前服务器地址'},['name','phone']);assert.deepEqual(restored,{name:'会议厅本机草稿',city:'上海',capacity:80,address:'当前服务器地址'});
 assert.throws(()=>mergeResourceDraft(cached,{...current,accountId:'other'},fields,{},['name']),/其他账号/);
 assert.throws(()=>mergeResourceDraft(cached,current,fields,{},['name'],now+RESOURCE_DRAFT_TTL+1),/24 小时/);assert.equal(readResourceDraft(storage,current,fields,now+RESOURCE_DRAFT_TTL+1),null);assert.equal(memory.size,0);
 const fresh={...context,resourceId:undefined};storage.setItem('sf-resource-draft:account-one:supplier-one:venue',JSON.stringify({saved_at:new Date(now).toISOString(),fields:{name:'旧草稿',description:'不能遗留',phone:'13800138000'}}));const legacy=readResourceDraft(storage,fresh,fields,now)!;assert.equal(legacy.legacy,true);assert.deepEqual(legacy.values,{name:'旧草稿'});assert.equal([...memory.keys()].some(key=>key.startsWith('sf-resource-draft:')),false);assert.ok([...memory.keys()].some(key=>key.startsWith(draftCachePrefix(fresh))));clearResourceDraft(storage,fresh);assert.equal(memory.size,0);
 assert.throws(()=>writeResourceDraft({...storage,setItem:()=>{throw Error('Storage disabled')}},context,fields,{name:'页面仍保留'},1,now),/Storage disabled/);
});

test('ClamAV adapter distinguishes infection, operational failure and a killed timeout',async()=>{
 const previous=process.env.CLAMAV_DRIVER;process.env.CLAMAV_DRIVER='clamscan';try{
  assert.equal(await runClamAvFile('private-material.bin',async(_file,args,options)=>{assert.ok(args.includes('--alert-exceeds-max=yes'));assert.equal(options.timeout,60000)}),'clean');
  assert.equal(await runClamAvFile('private-material.bin',async()=>{throw {code:1}}),'infected');
  await assert.rejects(runClamAvFile('private-material.bin',async()=>{throw {code:2}}),error=>error instanceof DomainError&&error.code==='ASSET_SCAN_FAILED');
  await assert.rejects(runClamAvFile('private-material.bin',async()=>{throw {code:1,killed:true,signal:'SIGTERM'}}),error=>error instanceof DomainError&&error.code==='ASSET_SCAN_TIMEOUT');
 }finally{if(previous===undefined)delete process.env.CLAMAV_DRIVER;else process.env.CLAMAV_DRIVER=previous;}
});

test('queued scans cover original and derivatives; failures quarantine and infected sources cannot be manually released',async()=>{
 const previousMode=process.env.ASSET_SCAN_MODE,previousDir=process.env.DATA_DIR;process.env.ASSET_SCAN_MODE='clamav';
 try{await withPrivateMaterial('scan',async directory=>{process.env.DATA_DIR=directory;const db=await createDatabase({memory:true});try{
  await seedDemo(db);const owner=(await db.query("SELECT id,name,role,org_id,permissions,is_demo FROM users WHERE role='supplier' LIMIT 1")).rows[0] as Actor;
  const capability=async()=>({mode:'clamav',configured:true,available:true,engine:'fixture',reason:'Test adapter; no installed antivirus claim'});
  const upload=async()=>{const png=await sharp({create:{width:80,height:80,channels:3,background:'#eeeeee'}}).png().toBuffer(),form=new FormData();form.set('file',new File([new Uint8Array(png)],randomUUID()+'.png',{type:'image/png'}));form.set('purpose','resource');form.set('visibility','private');form.set('rights_confirmed','true');return uploadAsset(db,owner,form)};
  const first=await upload();assert.equal(first.malware_scan_status,'pending');assert.equal(first.scan_status,'quarantined');let row=(await db.query('SELECT * FROM media_assets WHERE id=$1',[first.id])).rows[0];await assert.rejects(assertAssetScanReviewAllowed(db,row),/尚未完成病毒扫描/);
  const scanned:string[]=[];await processAssetScans(db,1,{capability,scanFile:async path=>{scanned.push(createHash('sha256').update(await readFile(path)).digest('hex'));return 'clean'}});row=(await db.query('SELECT * FROM media_assets WHERE id=$1',[first.id])).rows[0];assert.equal(row.malware_scan_status,'clean');assert.equal(row.scan_status,'ready');assert.ok(scanned.includes(row.source_hash));assert.equal(scanned.length,3);await assertAssetAvailable(db,row);
  // A historical derivative references the original upload, and must not bypass its scan result.
  const derivedId=randomUUID(),key=`uploads/${derivedId}.webp`,derived=await sharp({create:{width:40,height:40,channels:3,background:'#cccccc'}}).webp().toBuffer();await putFile(key,derived,'image/webp');await db.query("INSERT INTO media_assets(id,owner_id,org_id,visibility,scan_status,rights_confirmed,purpose,original_name,storage_key,mime_type,byte_size,source_hash,is_demo,source_asset_id,original_storage_key) VALUES($1,$2,$3,'private','ready',true,'resource','derived.webp',$4,'image/webp',$5,$6,true,$7,$8)",[derivedId,owner.id,owner.org_id,key,derived.length,createHash('sha256').update(derived).digest('hex'),row.id,row.original_storage_key]);
  const paths:string[]=[];await processAssetScans(db,1,{capability,scanFile:async path=>{paths.push(path);return 'infected'}});assert.equal(paths.length,1);await assert.rejects(readFile(paths[0]),{code:'ENOENT'});const original=(await db.query('SELECT * FROM media_assets WHERE id=$1',[row.id])).rows[0],copy=(await db.query('SELECT * FROM media_assets WHERE id=$1',[derivedId])).rows[0];assert.equal(original.malware_scan_status,'infected');assert.equal(copy.status,'revoked');await assert.rejects(assertAssetAvailable(db,copy));await assert.rejects(db.query("UPDATE media_assets SET status='active',scan_status='ready',malware_scan_status='clean' WHERE id=$1",[row.id]),/INFECTED_ASSET_IMMUTABLE/);
  const second=await upload();await processAssetScans(db,1,{capability,scanFile:async()=>{throw new DomainError(503,'ASSET_SCAN_TIMEOUT','病毒扫描超时，文件继续隔离。')}});const failed=(await db.query('SELECT * FROM media_assets WHERE id=$1',[second.id])).rows[0];assert.equal(failed.malware_scan_status,'failed');assert.equal(failed.scan_status,'quarantined');await assert.rejects(assertAssetScanReviewAllowed(db,failed),/尚未完成病毒扫描/);const retried=await db.transaction(tx=>handleAssetScanning('asset.scan.retry',{id:second.id},{db:tx,actor:owner,now:new Date().toISOString()}));assert.equal(retried?.malware_scan_status,'pending');
 }finally{await db.close()}});}finally{if(previousMode===undefined)delete process.env.ASSET_SCAN_MODE;else process.env.ASSET_SCAN_MODE=previousMode;if(previousDir===undefined)delete process.env.DATA_DIR;else process.env.DATA_DIR=previousDir;}
});
