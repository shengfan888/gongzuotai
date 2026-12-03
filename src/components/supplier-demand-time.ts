/** Sourcing form values always mean Beijing time, regardless of the browser zone. */
export function sourcingTimeToInstant(value:string):string {
 if(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/.test(value))throw new Error('请输入有效的北京时间。');
 const instant=new Date(value+'+08:00');
 if(Number.isNaN(instant.getTime()))throw new Error('请输入有效的北京时间。');
 return instant.toISOString();
}

export function sourcingTimeInput(value:unknown):string {
 if(!value)return '';
 const instant=new Date(String(value));if(Number.isNaN(instant.getTime()))return '';
 const parts=Object.fromEntries(new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(instant).map(part=>[part.type,part.value]));
 return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}

export function sourcingTimeLabel(value:unknown):string {
 const input=sourcingTimeInput(value);
 return input?input.replace(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/,'$1年$2月$3日 $4:$5')+'（北京时间）':'时间待定';
}
