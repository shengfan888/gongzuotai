import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { createDatabase } from '../src/lib/db';
import { seedDemo } from '../src/lib/seed';
import { seedResources } from '../src/lib/resources';
import { uploadAsset } from '../src/lib/uploads';
import { executeCommand } from '../src/lib/dispatch';
import { processSupplierRecognition } from '../src/lib/resources-recognition';
import type { Actor } from '../src/lib/contracts';

process.env.DATA_DIR=await mkdtemp(join(tmpdir(),'shengfan-ocr-check-'));
process.env.OCR_MODE='wasm';
const db=await createDatabase({memory:true});
try{
 await seedDemo(db);await seedResources(db);
 const supplier=(await db.query("SELECT id,name,role,org_id,permissions,is_demo FROM users WHERE role='supplier' LIMIT 1")).rows[0] as Actor;
 const source=Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1800" height="600"><rect width="100%" height="100%" fill="white"/><g fill="black" font-family="Microsoft YaHei" font-size="48"><text x="60" y="120">企业名称： SHENGFAN DEMO COMPANY</text><text x="60" y="250">统一社会信用代码： 91310000DEMO123456</text><text x="60" y="380">注册地址： BEIJING DEMO STREET</text><text x="60" y="520">SYNTHETIC TEST ONLY</text></g></svg>');
 const png=await sharp(source).png().toBuffer(),form=new FormData();form.set('file',new File([new Uint8Array(png)],'synthetic-registration.png',{type:'image/png'}));form.set('purpose','identity');form.set('visibility','private');form.set('rights_confirmed','true');
 const asset=await uploadAsset(db,supplier,form);
 const job=await executeCommand(db,supplier,{action:'supplier.recognition.request',payload:{supplier_id:supplier.org_id,asset_id:asset.id,document_type:'business_registration'}},randomUUID());
 assert.equal(job.status,'queued');await processSupplierRecognition(db,1);
 const result=(await db.query('SELECT status,candidates,engine,last_error FROM supplier_recognition_jobs WHERE id=$1',[job.id])).rows[0];assert.equal(result.status,'needs_confirmation',JSON.stringify(result));assert.ok(result.candidates.some((c:any)=>c.field==='legal_name'&&c.value.includes('DEMO')));assert.ok(result.candidates.every((c:any)=>c.confirmation_state==='unconfirmed'));
 console.log(JSON.stringify({engine:result.engine,status:result.status,fields:result.candidates.map((c:any)=>c.field),real_documents:false,external_ocr_requests:0},null,2));
}finally{await db.close();}

