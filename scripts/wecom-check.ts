import { wecomReadiness } from '../src/lib/wecom/config';
// Reads process environment only. No database migration, Token request or message send.
console.log(JSON.stringify(wecomReadiness(), null, 2));
