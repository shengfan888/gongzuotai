import { Actor, invariant, Sql } from './contracts';

export type SupplierCapability='read'|'catalog'|'manage'|'execute'|'finance';
export const supplierRoleCapabilities:Record<string,SupplierCapability[]>={
 owner:['read','catalog','manage','execute','finance'], editor:['read','catalog'], executor:['read','execute'], finance:['read','finance'],
};

/** Supplier privileges come from current membership, never a role label or organization id alone. */
export async function assertSupplierPermission(db:Sql,actor:Actor,supplierId:string,capability:SupplierCapability='read') {
  if(actor.role==='ops')return {role:'ops',capabilities:['read','catalog','manage','execute','finance'] as SupplierCapability[]};
  const member=(await db.query("SELECT role,revision FROM supplier_members WHERE supplier_id=$1 AND user_id=$2 AND status='active'",[supplierId,actor.id])).rows[0];
  invariant(member&&supplierRoleCapabilities[member.role]?.includes(capability),'没有该供应商的相应岗位权限。','FORBIDDEN',403);
  return {...member,capabilities:supplierRoleCapabilities[member.role]};
}

export async function supplierMemberships(db:Sql,actor:Actor):Promise<Array<Record<string,any>&{capabilities:SupplierCapability[]}>> {
  return (await db.query("SELECT m.supplier_id,m.user_id,m.role,m.revision,o.name FROM supplier_members m JOIN organizations o ON o.id=m.supplier_id WHERE m.user_id=$1 AND m.status='active' ORDER BY o.name",[actor.id])).rows.map(m=>({...m,capabilities:supplierRoleCapabilities[m.role]??[]}));
}
