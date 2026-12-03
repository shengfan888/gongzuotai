import {invariant} from './contracts';

const contactKeys=new Set(['phone','phonenumber','contactphone','contactphonenumber','mobile','mobilenumber','mobilephone','telephone','tel','联系电话','联系人电话','手机号','手机号码','电话号码']);
const contactKey=(key:string)=>contactKeys.has(key.toLowerCase().replace(/[\s_-]/g,''));
// Detect explicitly labelled contact data, rather than guessing that every business number is a phone.
const labelledPhone=/(?:联系电话|联系人电话|手机号码|手机号|电话号码|电话|手机|\bphone\b|\bmobile\b|\btel\b)\s*[：:=]?\s*\+?\d[\d ()-]{5,20}\d/gi;

export function assertNoRequirementContact(value:unknown):void{
 if(Array.isArray(value)){for(const item of value)assertNoRequirementContact(item);return;}
 if(value&&typeof value==='object'){for(const [key,item] of Object.entries(value)){invariant(!contactKey(key),'联系电话请填写在独立联系信息中，不能放入普通需求字段。','CONTACT_IN_REQUIREMENTS',422);assertNoRequirementContact(item);}return;}
 if(typeof value==='string'){labelledPhone.lastIndex=0;invariant(!labelledPhone.test(value),'联系电话请填写在独立联系信息中，不能放入普通需求文字。','CONTACT_IN_REQUIREMENTS',422);}
}

export function redactRequirementContacts(value:unknown):any{
 if(Array.isArray(value))return value.map(redactRequirementContacts);
 if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).filter(([key])=>!contactKey(key)).map(([key,item])=>[key,redactRequirementContacts(item)]));
 if(typeof value==='string'){labelledPhone.lastIndex=0;return value.replace(labelledPhone,'[联系方式请通过受限联系人入口查看]');}
 return value;
}
