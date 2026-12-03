import {randomUUID} from 'node:crypto';
import {ChatEngine} from './engine.js';
import {Providers} from './providers.js';
import {normalize} from './normalizers.js';
import {ensure} from './protocol.js';
export async function poll(engine:ChatEngine,providers:Providers,connectionId:string,maxPages=5) {
  ensure(Number.isInteger(maxPages)&&maxPages>=1&&maxPages<=10,'INVALID_BATCH_SIZE');
  const c=engine.connection(connectionId);ensure(c.collection_enabled,'COLLECTION_NOT_AUTHORIZED',403);
  const token=randomUUID(),now=engine.now();
  const acquired=await engine.db.query(`INSERT INTO cc_poll_leases(tenant_id,connection_id,owner,expires_at) VALUES($1,$2,$3,$4)
    ON CONFLICT(tenant_id,connection_id) DO UPDATE SET owner=$3,expires_at=$4 WHERE cc_poll_leases.expires_at<=$5 RETURNING owner`,[c.tenant_id,c.id,token,new Date(now+90_000).toISOString(),new Date(now).toISOString()]);
  ensure(acquired.rows.length,'COLLECTOR_BUSY',409);
  try{
    let total=0,has_more=false;
    for(let i=0;i<maxPages;i++){
      const row=(await engine.db.query('SELECT cursor_cipher FROM cc_cursors WHERE tenant_id=$1 AND connection_id=$2',[c.tenant_id,c.id])).rows[0];
      const aad=`${c.tenant_id}/${c.id}/cursor`,cursor=row?engine.vault.open<string>(row.cursor_cipher,aad):'';
      const page=await providers.pull(c,cursor);
      ensure(!page.has_more||page.cursor!==cursor,'NON_ADVANCING_CURSOR',502);
      for(const record of page.records){await engine.ingest(c.id,normalize(c,record));total++;}
      await engine.db.transaction(async tx=>{
        const lease=(await tx.query('SELECT owner,expires_at FROM cc_poll_leases WHERE tenant_id=$1 AND connection_id=$2 FOR UPDATE',[c.tenant_id,c.id])).rows[0];
        ensure(lease?.owner===token&&Date.parse(lease.expires_at)>engine.now(),'LEASE_LOST',409);
        await tx.query('INSERT INTO cc_cursors(tenant_id,connection_id,cursor_cipher) VALUES($1,$2,$3) ON CONFLICT(tenant_id,connection_id) DO UPDATE SET cursor_cipher=$3',[c.tenant_id,c.id,engine.vault.seal(page.cursor,aad)]);
        await tx.query('UPDATE cc_poll_leases SET expires_at=$3 WHERE tenant_id=$1 AND connection_id=$2',[c.tenant_id,c.id,new Date(engine.now()+90_000).toISOString()]);
      });has_more=page.has_more;if(!has_more)break;
    }return {stored_or_deduplicated:total,has_more};
  }finally{await engine.db.query('DELETE FROM cc_poll_leases WHERE tenant_id=$1 AND connection_id=$2 AND owner=$3',[c.tenant_id,c.id,token]);}
}
