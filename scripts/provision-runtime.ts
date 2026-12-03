import { Client } from 'pg';
import { createDatabase } from '../src/lib/db';

// Run only in the owner migration job. The application receives a different URL.
async function provision(){
  const password=process.env.RUNTIME_DATABASE_PASSWORD;
  if(!process.env.DATABASE_URL||!password||password.length<32)throw new Error('Migration owner DATABASE_URL and a 32+ character RUNTIME_DATABASE_PASSWORD are required.');
  const db=await createDatabase();await db.close();
  const client=new Client({connectionString:process.env.DATABASE_URL});await client.connect();
  try{
    await client.query('BEGIN');
    const role=(await client.query("SELECT rolname FROM pg_roles WHERE rolname='shengfan_runtime'")).rows[0];
    const statement=(await client.query(`SELECT format('${role?'ALTER':'CREATE'} ROLE shengfan_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS PASSWORD %L',$1::text) AS statement`,[password])).rows[0].statement;
    await client.query(statement);
    const database=(await client.query('SELECT format(\'GRANT CONNECT ON DATABASE %I TO shengfan_runtime\',current_database()) AS statement')).rows[0].statement;
    await client.query(database);
    await client.query('GRANT USAGE ON SCHEMA public TO shengfan_runtime');
    await client.query('GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO shengfan_runtime');
    await client.query('GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA public TO shengfan_runtime');
    await client.query('ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT,INSERT,UPDATE,DELETE ON TABLES TO shengfan_runtime');
    await client.query('ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE,SELECT ON SEQUENCES TO shengfan_runtime');
    await client.query('COMMIT');console.log('Migrations applied; restricted runtime role provisioned.');
  }catch{await client.query('ROLLBACK').catch(()=>{});throw new Error('Database provisioning failed; inspect the database connection and migration prerequisites without exposing credentials.');}
  finally{await client.end();}
}
provision().catch(error=>{console.error(error instanceof Error?error.message:'Database provisioning failed.');process.exitCode=1;});
