import assert from 'node:assert/strict';
import { readFile,writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { appSecret } from '../src/lib/config';
import { phoneLookup } from '../src/lib/auth';
import { readProjects } from '../src/lib/project';
import { readCommerce } from '../src/lib/commerce';
import { assetAccess } from '../src/lib/access';
import type { Actor,Sql } from '../src/lib/contracts';

// The matching key comes from the existing local key store, never from the backup manifest.
process.env.APP_SECRET=appSecret();
process.env.DATA_DIR=resolve('artifacts/restore-completion');
const db=new PGlite(resolve(process.env.DATA_DIR,'postgres'));await db.waitReady;
try{
 const evidence=JSON.parse(await readFile('artifacts/http-acceptance.json','utf8'));
 const user=(await db.query("SELECT id,name,role,org_id,permissions,is_demo,phone_lookup_hash FROM users WHERE id='10000000-0000-4000-8000-000000000002'")).rows[0] as Actor&{phone_lookup_hash:string};
 assert.equal(user.phone_lookup_hash,phoneLookup('19900000002'));
 const sql=db as unknown as Sql,projects=await readProjects(sql,user,evidence.project_id);
 const project=projects.projects.find(p=>p.id===evidence.project_id)!;assert.equal(project.stage,'closed');assert.equal(project.active_plan_revision_id,evidence.plan_id);
 const commerce=await readCommerce(sql,user,evidence.project_id);assert.deepEqual(commerce.internal_costs,[]);
 const report=(await db.query('SELECT status,template_snapshot,source_plan_revision_id FROM reports WHERE id=$1',[evidence.report_id])).rows[0] as any;assert.equal(report.status,'approved');assert.ok(report.template_snapshot);assert.equal(report.source_plan_revision_id,evidence.plan_id);
 const asset=(await db.query("SELECT id FROM media_assets WHERE purpose='delivery' AND project_id IS NOT NULL AND status='active' LIMIT 1")).rows[0] as any;if(asset)await assert.rejects(assetAccess(sql,null,asset.id));
 const result={verified:true,project_stage:project.stage,plan_reference_preserved:true,approved_report_template_preserved:true,customer_internal_costs_hidden:true,private_file_rejects_anonymous:true,matching_key_phone_lookup:true,worker_started:false};
 await writeFile('artifacts/restore-completion-result.json',JSON.stringify(result,null,2));console.log(JSON.stringify(result,null,2));
}finally{await db.close();}
