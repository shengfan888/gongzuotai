import type { Actor,Payload } from './contracts';
import { privateRequirementKeys } from './scenario-dictionary';
import {redactRequirementContacts} from './project-contact-privacy';
export function canEditPrivateRequirements(actor:Actor,project:Payload){return actor.id===project.created_by||actor.id===project.owner_id||actor.permissions.includes('project.private_requirements');}
export function privateProjectProjection(actor:Actor,project:Payload):Payload{
 const allowed=canEditPrivateRequirements(actor,project);
 const requirements=redactRequirementContacts(project.requirements);if(!allowed)for(const key of privateRequirementKeys)delete requirements[key];
 const {contact,contact_phone,phone,phone_cipher,...safe}=project;
 return {...safe,requirements,can_edit_private_requirements:allowed};
}
