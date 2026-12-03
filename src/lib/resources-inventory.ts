import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { audit,projectAccess } from './access';
import { Actor,CommandContext,expectedRevision,invariant,Payload,Sql } from './contracts';
import { assertSupplierPermission } from './resources-access';

const uuid=z.string().uuid(),time=z.string().datetime(),quantity=z.coerce.number().positive().max(1000000).refine(n=>Math.abs(n*10000-Math.round(n*10000))<0.00001,'数量最多四位小数。');
export async function inventoryHoldUsage(db:Sql,poolId:string,startAt:string,endAt:string,excludeHoldId?:string):Promise<number> {
  return Number((await db.query("SELECT COALESCE(SUM(quantity),0) AS n FROM resource_inventory_holds WHERE inventory_pool_id=$1 AND status='active' AND expires_at>now() AND start_at<$3 AND end_at>$2 AND ($4::uuid IS NULL OR id<>$4)",[poolId,startAt,endAt,excludeHoldId??null])).rows[0].n);
}
export async function assertInventoryHold(db:Sql,actor:Actor,input:{hold_id:string;pool_id:string;project_id:string;start_at:string;end_at:string;quantity:string|number}) {
  const p=z.object({hold_id:uuid,pool_id:uuid,project_id:uuid,start_at:time,end_at:time,quantity}).parse(input);
  await projectAccess(db,actor,p.project_id);await db.query('SELECT id FROM inventory_pools WHERE id=$1 FOR UPDATE',[p.pool_id]);
  const hold=(await db.query('SELECT h.*,r.supplier_id FROM resource_inventory_holds h JOIN resources r ON r.id=h.resource_id WHERE h.id=$1 FOR UPDATE OF h',[p.hold_id])).rows[0];
  invariant(hold&&hold.inventory_pool_id===p.pool_id&&hold.project_id===p.project_id&&hold.status==='active'&&new Date(hold.expires_at)>new Date()&&new Date(hold.start_at)<=new Date(p.start_at)&&new Date(hold.end_at)>=new Date(p.end_at)&&Number(hold.quantity)>=p.quantity,'临时占位已到期、已使用或与本次预订范围不一致。','HOLD_UNAVAILABLE',409);
  await assertSupplierPermission(db,actor,hold.supplier_id,'execute');
  return (await db.query("UPDATE resource_inventory_holds SET status='consumed',ended_at=now(),end_reason='已用于预订确认；剩余未使用的占位同时释放。',revision=revision+1 WHERE id=$1 RETURNING *",[hold.id])).rows[0];
}
export async function expireResourceHolds(db:Sql) {
  const rows=(await db.query("UPDATE resource_inventory_holds SET status='expired',ended_at=now(),end_reason='临时占位超过有效期，容量自动释放；未形成已确认预订。',revision=revision+1 WHERE status='active' AND expires_at<=now() RETURNING id,project_id,resource_id")).rows;
  for(const row of rows)await db.query("INSERT INTO outbox_events(id,event_type,object_id,payload,status) VALUES($1,'resource.hold.expired',$2,$3,'recorded')",[randomUUID(),row.id,JSON.stringify(row)]);return rows.length;
}
async function trustedCapacity(db:Sql,poolId:string,startAt:string,endAt:string) {
  const rows=(await db.query("SELECT * FROM availability WHERE inventory_pool_id=$1 AND status='active' AND (valid_until IS NULL OR valid_until>now()) AND start_at<$3 AND end_at>$2",[poolId,startAt,endAt])).rows;
  invariant(!rows.some(a=>a.kind==='blocked'||Number(a.capacity)===0),'所选时段包含禁售或暂停接单记录，需先复核档期。','INVENTORY_BLOCKED',409);
  const start=Date.parse(startAt),end=Date.parse(endAt),trusted=rows.filter(r=>r.trusted);const points=[...new Set([start,end,...trusted.flatMap(r=>[Math.max(start,new Date(r.start_at).getTime()),Math.min(end,new Date(r.end_at).getTime())])])].sort((a,b)=>a-b);let capacity=Number.MAX_SAFE_INTEGER;
  for(let i=0;i<points.length-1;i++){const cover=trusted.filter(r=>new Date(r.start_at).getTime()<=points[i]&&new Date(r.end_at).getTime()>=points[i+1]);invariant(cover.length,'尚无覆盖整个时段的可信档期，只能询价，不能建立容量占位。','INQUIRY_ONLY',409);capacity=Math.min(capacity,...cover.map(r=>Number(r.capacity)));}
  return capacity;
}
export async function handleResourceInventory(action:string,payload:Payload,ctx:CommandContext):Promise<any|undefined> {
  const {db,actor}=ctx;
  if(action==='resource.hold.create') {
    const p=z.object({resource_id:uuid,project_id:uuid,start_at:time,end_at:time,quantity,ttl_minutes:z.number().int().min(1).max(30).default(15),source:z.string().trim().min(1).max(1000)}).strict().parse(payload);
    const resource=(await db.query('SELECT r.*,p.evidence_valid_until FROM resources r LEFT JOIN resource_revisions p ON p.id=r.published_revision_id WHERE r.id=$1',[p.resource_id])).rows[0];invariant(resource,'资源不可访问。','NOT_FOUND',404);await assertSupplierPermission(db,actor,resource.supplier_id,'execute');await projectAccess(db,actor,p.project_id);
    invariant(resource.status==='published'&&(!resource.evidence_valid_until||new Date(resource.evidence_valid_until)>new Date()),'只有资料有效的已发布资源可以建立新占位。');invariant(new Date(p.end_at)>new Date(p.start_at)&&new Date(p.end_at)>new Date(),'请填写有效的未来服务时段。');
    const pool=(await db.query('SELECT * FROM inventory_pools WHERE id=$1 FOR UPDATE',[resource.inventory_pool_id])).rows[0];const capacity=Math.min(Number(pool.capacity),await trustedCapacity(db,pool.id,p.start_at,p.end_at));
    const confirmed=Number((await db.query("SELECT COALESCE(SUM(confirmed_quantity),0) AS n FROM reservations WHERE inventory_pool_id=$1 AND status IN ('confirmed','partial','expired') AND start_at<$3 AND end_at>$2",[pool.id,p.start_at,p.end_at])).rows[0].n);const held=await inventoryHoldUsage(db,pool.id,p.start_at,p.end_at);
    invariant(Math.round((confirmed+held+p.quantity)*10000)<=Math.round(capacity*10000),'共享库存已被已确认预订或其他有效占位使用。','INVENTORY_CONFLICT',409);
    const row=(await db.query('INSERT INTO resource_inventory_holds(id,resource_id,inventory_pool_id,project_id,quantity,start_at,end_at,expires_at,source,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,now()+($8::int*interval \'1 minute\'),$9,$10) RETURNING *',[randomUUID(),resource.id,pool.id,p.project_id,p.quantity,p.start_at,p.end_at,p.ttl_minutes,p.source,actor.id])).rows[0];await audit(db,actor,action,row.id,{project_id:p.project_id,expires_at:row.expires_at});return row;
  }
  if(action==='resource.hold.release') {
    const p=z.object({id:uuid,expected_revision:z.number().int(),reason:z.string().trim().min(1).max(1000)}).strict().parse(payload);const h=(await db.query('SELECT h.*,r.supplier_id FROM resource_inventory_holds h JOIN resources r ON r.id=h.resource_id WHERE h.id=$1 FOR UPDATE OF h',[p.id])).rows[0];invariant(h,'占位记录不存在。','NOT_FOUND',404);await assertSupplierPermission(db,actor,h.supplier_id,'execute');await projectAccess(db,actor,h.project_id);expectedRevision(h.revision,p.expected_revision);invariant(h.status==='active','该占位已经结束。');const row=(await db.query("UPDATE resource_inventory_holds SET status='released',ended_at=now(),end_reason=$2,revision=revision+1 WHERE id=$1 RETURNING *",[h.id,p.reason])).rows[0];await audit(db,actor,action,h.id,{reason:p.reason});return row;
  }
  if(action==='resource.availability.retire') {
    const p=z.object({id:uuid,expected_revision:z.number().int(),reason:z.string().trim().min(1).max(1000)}).strict().parse(payload);const row=(await db.query('SELECT a.*,r.supplier_id,r.id AS resource_id FROM availability a JOIN inventory_pools p ON p.id=a.inventory_pool_id JOIN resources r ON r.id=p.resource_id WHERE a.id=$1 FOR UPDATE OF a',[p.id])).rows[0];invariant(row,'档期记录不存在。','NOT_FOUND',404);await assertSupplierPermission(db,actor,row.supplier_id,'execute');expectedRevision(row.revision,p.expected_revision);invariant(row.status==='active','档期记录已经替换。');await db.query("UPDATE availability SET status='superseded',revision=revision+1 WHERE id=$1",[row.id]);await db.query('UPDATE resources SET revision=revision+1,updated_at=now() WHERE id=$1',[row.resource_id]);await audit(db,actor,action,row.id,{reason:p.reason});return {id:row.id,status:'superseded',revision:row.revision+1};
  }
  return undefined;
}
