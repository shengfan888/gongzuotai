import {createHash,randomUUID} from 'node:crypto';
import {z} from 'zod';
import {audit} from './access';
import {type CommandContext,type Payload,type Sql,type Actor,invariant,expectedRevision} from './contracts';
import {ledgerUuid,ledgerAccount,ledgerStaff,ledgerFinance,ledgerEvidence,ledgerFlow,type LedgerRow} from './finance-ledger-access';

const fields=['external_ref','counterparty_name','amount','credit','debit','currency','occurred_at','booked_at','note'] as const;
export const financeColumnMapping=z.partialRecord(z.enum(fields),z.string().min(1).max(160)).refine(v=>!!v.amount||!!v.credit||!!v.debit,'请选择金额列，或收入/支出列。');
const delimiter=z.enum(['csv','tsv']);
const unit=z.enum(['major','minor']);
export function parseLedgerDelimited(text:string,kind:'csv'|'tsv'){
 invariant(Buffer.byteLength(text,'utf8')<=900_000,'文件过大，请按不超过500条分批导入。');
 const sep=kind==='csv'?',':'\t',rows:string[][]=[];let row:string[]=[],cell='',quoted=false;
 const input=text.replace(/^\uFEFF/,'');
 for(let i=0;i<input.length;i++){const c=input[i];if(c==='"'){if(quoted&&input[i+1]==='"'){cell+='"';i++;}else if(!quoted&&cell.length)cell+=c;else quoted=!quoted;}
  else if(!quoted&&c===sep){row.push(cell);cell='';}else if(!quoted&&(c==='\n'||c==='\r')){if(c==='\r'&&input[i+1]==='\n')i++;row.push(cell);if(row.some(v=>v.trim()))rows.push(row);row=[];cell='';}else cell+=c;}
 invariant(!quoted,'存在未闭合的引号，请检查CSV导出内容。');row.push(cell);if(row.some(v=>v.trim()))rows.push(row);
 invariant(rows.length>=2&&rows.length<=501,'需要表头及1至500条数据。');const headers=rows.shift()!.map(v=>v.trim());invariant(new Set(headers).size===headers.length&&headers.every(Boolean),'表头不可为空或重名。');return {headers,rows};
}
export function ledgerAmount(value:string,amountUnit:'major'|'minor'){
 const normalized=value.trim().replace(/[￥¥,，\s]/g,'');invariant(/^[+-]?\d+(?:\.\d{1,2})?$/.test(normalized),'金额格式无效，请使用数字和最多两位小数。');
 const sign=normalized.startsWith('-')?-1:1,[whole,fraction='']=normalized.replace(/^[+-]/,'').split('.');
 invariant(amountUnit==='major'||!fraction||/^0+$/.test(fraction),'分为单位时不能包含小数。');const n=amountUnit==='major'?BigInt(whole)*100n+BigInt(fraction.padEnd(2,'0')):BigInt(whole);
 invariant(n>0n&&n<=BigInt(Number.MAX_SAFE_INTEGER),'金额须大于0且不超出支持范围。');return Number(n)*sign;
}
export function ledgerImportedDate(value:string){
 if(!value.trim())return null;
 const v=value.trim();if(/^\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:[ T]\d{1,2}:\d{2}(?::\d{2})?)?$/.test(v)){const m=v.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/)!;const date=`${m[1]}-${m[2].padStart(2,'0')}-${m[3].padStart(2,'0')}`;const check=new Date(date+'T00:00:00Z');invariant(check.toISOString().slice(0,10)===date,'日期不存在。');const time=`${(m[4]||'00').padStart(2,'0')}:${m[5]||'00'}:${m[6]||'00'}`;const parsed=new Date(`${date}T${time}+08:00`);invariant(Number.isFinite(parsed.getTime())&&parsed.getTime()<=Date.now()+86400000,'实际日期无效或在未来。');return parsed.toISOString();}
 invariant(/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(v)&&Number.isFinite(Date.parse(v)),'日期请用年-月-日；不猜测日/月顺序或Excel数字日期。');invariant(Date.parse(v)<=Date.now()+86400000,'实际日期不能在未来。');return new Date(v).toISOString();
}
export async function duplicateLedgerFlows(db:Sql,actor:Actor,accountId:string,row:LedgerRow){
 return (await db.query(`SELECT id,external_ref,amount_minor,currency,status,account_id FROM finance_flows WHERE (own_org_id=$1 OR own_org_id IS NULL) AND ($2::boolean OR entered_by=$3) AND ((external_ref IS NOT NULL AND external_ref=$4 AND (account_id=$5 OR account_id IS NULL)) OR (account_id=$5 AND ($4::text IS NULL OR external_ref IS NULL) AND amount_minor=$6 AND currency=$7 AND counterparty_name IS NOT DISTINCT FROM $8 AND booked_at IS NOT DISTINCT FROM $9::timestamptz AND status<>'rejected')) ORDER BY created_at DESC LIMIT 10`,[actor.org_id,ledgerFinance(actor),actor.id,row.external_ref||null,accountId,row.amount_minor,row.currency,row.counterparty_name||null,row.booked_at||null])).rows;
}
type Creator=(input:Payload,ctx:CommandContext)=>Promise<LedgerRow>;
export async function handleFinanceImport(action:string,payload:Payload,ctx:CommandContext,createFlow:Creator):Promise<LedgerRow|undefined>{
 if(!['finance.mapping.save','finance.import.preview','finance.import.commit','finance.import.open'].includes(action))return;
 const {db,actor}=ctx;ledgerStaff(actor);
 if(action==='finance.import.open'){const p=z.object({import_id:ledgerUuid}).strict().parse(payload);const job=(await db.query('SELECT * FROM finance_imports WHERE id=$1 AND org_id=$2 AND ($3::boolean OR created_by=$4)',[p.import_id,actor.org_id,ledgerFinance(actor),actor.id])).rows[0];invariant(job,'导入批次不可访问。','NOT_FOUND',404);return job;}
 if(action==='finance.mapping.save'){
  const p=z.object({name:z.string().trim().min(1).max(100),delimiter,mapping:financeColumnMapping,amount_unit:unit}).strict().parse(payload);
  return (await db.query('INSERT INTO finance_import_mappings(id,org_id,name,delimiter,mapping,amount_unit,created_by) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(org_id,name) DO UPDATE SET delimiter=EXCLUDED.delimiter,mapping=EXCLUDED.mapping,amount_unit=EXCLUDED.amount_unit,revision=finance_import_mappings.revision+1 RETURNING *',[randomUUID(),actor.org_id,p.name,p.delimiter,JSON.stringify(p.mapping),p.amount_unit,actor.id])).rows[0];
 }
 if(action==='finance.import.preview'){
  const p=z.object({account_id:ledgerUuid,text:z.string().min(1).max(900000),delimiter,mapping:financeColumnMapping,amount_unit:unit,evidence_ref:z.string().min(1).max(2000),default_direction:z.enum(['receivable','payable']).default('receivable')}).strict().parse(payload);
  const account=await ledgerAccount(db,actor,p.account_id);await ledgerEvidence(db,actor,p.evidence_ref);const parsed=parseLedgerDelimited(p.text,p.delimiter);for(const heading of Object.values(p.mapping))invariant(parsed.headers.includes(heading),'列映射与当前文件表头不符，请重新选择。');
  const rows:LedgerRow[]=[];
  for(const [index,cells] of parsed.rows.entries()){
   const get=(key:typeof fields[number])=>p.mapping[key]?String(cells[parsed.headers.indexOf(p.mapping[key])]||'').trim():'';const row:LedgerRow={row_number:index+2,errors:[]};
   try{invariant(cells.length===parsed.headers.length,'此行列数与表头不一致。');let amount:number,direction=p.default_direction;
    if(p.mapping.amount){amount=ledgerAmount(get('amount'),p.amount_unit);if(amount<0)direction='payable';}
    else{const credit=get('credit'),debit=get('debit'),nonzero=(v:string)=>v&&!/^[￥¥,，\s0.]+$/.test(v);invariant(Number(!!nonzero(credit))+Number(!!nonzero(debit))===1,'收入与支出应只有一项大于0。');direction=nonzero(debit)?'payable':'receivable';amount=ledgerAmount(direction==='payable'?debit:credit,p.amount_unit);invariant(amount>0,'收入/支出独立列请填写正数。');}
    Object.assign(row,{direction,amount_minor:Math.abs(amount),currency:get('currency')||account.currency,external_ref:get('external_ref')||null,counterparty_name:get('counterparty_name')||null,occurred_at:ledgerImportedDate(get('occurred_at')),booked_at:ledgerImportedDate(get('booked_at')),note:get('note')});
    invariant(row.currency===account.currency,'币种与所选收付账户不同。');invariant((row.external_ref?.length||0)<=200&&(row.counterparty_name?.length||0)<=200&&row.note.length<=2000,'流水号、对方名称或备注过长。');row.duplicates=await duplicateLedgerFlows(db,actor,account.id,row);
    row.duplicate_in_batch=rows.some(previous=>!previous.errors.length&&((row.external_ref&&row.external_ref===previous.external_ref)||((!row.external_ref||!previous.external_ref)&&row.amount_minor===previous.amount_minor&&row.currency===previous.currency&&row.counterparty_name===previous.counterparty_name&&row.booked_at===previous.booked_at)));
   }catch(error){row.errors=[(error as Error).message];}rows.push(row);
  }
  const saved=(await db.query('INSERT INTO finance_imports(id,org_id,account_id,created_by,source_hash,rows,evidence_ref) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *',[randomUUID(),actor.org_id,account.id,actor.id,createHash('sha256').update(p.text).digest('hex'),JSON.stringify(rows),p.evidence_ref])).rows[0];await audit(db,actor,action,saved.id,{row_count:rows.length});return saved;
 }
 const p=z.object({import_id:ledgerUuid,expected_revision:z.number().int(),selections:z.array(z.object({row_number:z.number().int(),decision:z.enum(['create','link','skip']),existing_flow_id:ledgerUuid.optional(),possible_duplicate_ack:z.boolean().default(false)}).strict()).min(1).max(500)}).strict().parse(payload);
 const job=(await db.query('SELECT * FROM finance_imports WHERE id=$1 AND org_id=$2 AND ($3::boolean OR created_by=$4) FOR UPDATE',[p.import_id,actor.org_id,ledgerFinance(actor),actor.id])).rows[0];invariant(job,'导入批次不可访问。','NOT_FOUND',404);if(job.status==='committed')return job;expectedRevision(job.revision,p.expected_revision);invariant(new Set(p.selections.map(s=>s.row_number)).size===p.selections.length,'同一行不能重复选择。');const results:LedgerRow[]=[];
 for(const choice of p.selections){const row=job.rows.find((r:LedgerRow)=>r.row_number===choice.row_number);invariant(row,'导入行不存在。');if(choice.decision==='skip'){results.push({row_number:row.row_number,status:'skipped'});continue;}invariant(!row.errors.length,'请先跳过或修正格式错误的行，再导入。');
  if(choice.decision==='link'){invariant(choice.existing_flow_id,'请选择已存在的流水。');const flow=await ledgerFlow(db,actor,choice.existing_flow_id);invariant(flow.status!=='verified'||ledgerFinance(actor),'已核验流水的历史日期与账户关联须由财务补录。','FORBIDDEN',403);invariant(Number(flow.amount_minor)===row.amount_minor&&flow.direction===row.direction&&flow.currency===row.currency&&(!flow.account_id||flow.account_id===job.account_id),'金额、方向、币种或账户不一致，不能关联为同笔资金。');invariant(!flow.external_ref||!row.external_ref||flow.external_ref===row.external_ref,'流水号不同，不能将两笔真实资金直接合并。');await db.query('UPDATE finance_flows SET account_id=COALESCE(account_id,$2),counterparty_name=COALESCE(counterparty_name,$3),occurred_at=COALESCE(occurred_at,$4),booked_at=COALESCE(booked_at,$5),external_ref=COALESCE(external_ref,$6),revision=revision+1 WHERE id=$1',[flow.id,job.account_id,row.counterparty_name,row.occurred_at,row.booked_at,row.external_ref]);results.push({row_number:row.row_number,status:'linked',flow_id:flow.id});}
  else{const created=await createFlow({account_id:job.account_id,direction:row.direction,amount_minor:row.amount_minor,currency:row.currency,external_ref:row.external_ref||undefined,counterparty_name:row.counterparty_name||undefined,occurred_at:row.occurred_at||undefined,booked_at:row.booked_at||undefined,evidence_ref:job.evidence_ref,note:row.note,possible_duplicate_ack:choice.possible_duplicate_ack},ctx);results.push({row_number:row.row_number,status:created.existing?'already_exists':'created',flow_id:created.id});}
 }
 const updated=(await db.query("UPDATE finance_imports SET status='committed',results=$2,revision=revision+1 WHERE id=$1 RETURNING *",[job.id,JSON.stringify(results)])).rows[0];await audit(db,actor,action,job.id,{created:results.filter(r=>r.status==='created').length,linked:results.filter(r=>r.status==='linked').length});return updated;
}
