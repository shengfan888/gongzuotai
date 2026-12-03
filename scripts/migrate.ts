import { getDatabase } from '../src/lib/db';
const db = await getDatabase();
console.log('Database migrations and permitted demo seed complete.');
await db.close();
