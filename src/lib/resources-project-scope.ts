import type { Actor } from './contracts';

/** Mirror projectAccess's restricted-project boundary in collection queries. */
export function resourceProjectScope(actor:Actor,projectAlias:string,userParameter:string) {
 const elevated=actor.permissions.includes('project.restricted.read')||(actor.role==='finance'&&actor.permissions.includes('project.finance'));
 return `(${projectAlias}.visibility<>'restricted' OR ${projectAlias}.created_by=${userParameter} OR ${projectAlias}.owner_id=${userParameter} OR ${elevated?'true':'false'} OR EXISTS(SELECT 1 FROM project_members scope_member WHERE scope_member.project_id=${projectAlias}.id AND scope_member.user_id=${userParameter} AND scope_member.status='active' AND (scope_member.expires_at IS NULL OR scope_member.expires_at>now())))`;
}
