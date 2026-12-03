# Supplier, resource and participation API

All commands POST /api/v1/commands {action,payload}; Idempotency-Key required. Dates ISO strings, IDs UUIDs, money integer fen. Success returns created/updated object. Every edit uses expected_revision from that object. Root wraps one transaction.

## Resources workspace

分类导航计数与快速选择统一契约见 [API-resource-catalog.md](API-resource-catalog.md)。资源列表新增明确 `view=public|management`：public 始终仅返回已批准的生效公开快照；management 仅运营全域或当前供应商成员授权范围，不再混入其他方公开资源。既有 `id` / `id_in` / 分类与城市筛选继续复用；管理记录的 `selectable` 与 `booking_mode` 区分可询价和不可用，不能将暂停/归档记录当作可售。

readResources(db, actor|null) returns resources[], suppliers[], supplierInvitations[], supplierApplications[], resourceCategories[], importJobs[]. Public/client resources expose only approved public resource revision, safe SKU descriptions, price state `needs_inquiry`, and demo flag, never supplier purchase prices. Ops/own supplier resources include `draft` object, `skus` [{id,resource_id,name,unit,capacity,inventory_pool_id,revision,prices:[],availability:[]}], review notes. resources main fields id,supplier_id,name,category,city,address,description,capacity,status(unpublished/published/paused/archived),revision,is_demo,draft_revision_id,published_revision_id. Supplier rows {id,name,status,review_state,revision,service_regions,categories}. Applications {id,supplier_id,legal_name,display_name,entity_type,registration_identifier,registered_region,contact_name,service_regions,business_categories,review_state,step,revision,review_notes,confirmed_by}. Invitations list never returns raw tokens; create command returns token+path ONCE.

Commands:
- supplier.invite: {name,target_phone,allowed_categories?:string[],service_regions?:string[],expires_days?:number} ops; returns {id,token,path,expires_at,status:'pending',delivery:'manual'} (copy/send by human).
- supplier.invite.revoke: {id} ops.
- supplier.invite.claim: {token} logged-in verified matching phone.
- supplier.application.save: {supplier_id?,expected_revision?,legal_name?,display_name?,entity_type?:'company'|'individual',registration_identifier?,registered_region?,contact_name?,service_regions?:string[],business_categories?:string[],step?:1..6}. Own supplier or ops. Creates draft if absent, saves partial fields.
- supplier.application.confirm: {supplier_id,expected_revision} supplier verifies critical data (ops may only confirm demo data).
- supplier.application.submit: {supplier_id,expected_revision}. Requires all mandatory fields and supplier confirmation.
- supplier.application.review: {supplier_id,expected_revision,decision:'approved'|'changes_requested'|'rejected',notes?:Record<string,string>} ops; review of submitted/under_review only.
- supplier.pause: {supplier_id,reason} ops; preserves historic records.
- resource.save: {id?,supplier_id?,expected_revision?,name,category,city,address?,description?,capacity?:number|null,attributes?:object,media_ids?:string[]}. Category enum from resourceCategories. Own supplier or ops. Edits create/update a draft, published snapshot untouched. attributes holds type-specific fields, included_items/excluded_items etc. Category changes require category_change_confirmed:true and preserve prior attrs in history.
- resource.submit: {id,expected_revision} validates category required fields, media slots, supplier confirmation and at least one SKU. Ops demo records may use documented example photo waiver; real resources require authorized media evidence.
- resource.review: {id,expected_revision,decision:'approved'|'changes_requested'|'rejected',notes?:Record<string,string>} ops.
- resource.publish: {id,expected_revision} ops; requires supplier approved, revision approved, evidence current.
- resource.pause: {id,expected_revision,reason} own supplier/ops.
- resource.confirm: {id,expected_revision} own supplier acknowledges draft facts; ops may only acknowledge demo records.
- resource.sku.save: {id?,resource_id,name,unit:'person'|'table'|'room_night'|'vehicle_day'|'hour'|'event'|'item'|'fixed',capacity?:number|null,expected_revision?,included_items?:string[],excluded_items?:string[]}.
- resource.price.save: {sku_id,amount_minor:number|null,currency?:'CNY',unit,valid_from,valid_until,minimum_quantity?:number,conditions?:object}. Immutable rate record; null means inquiry.
- resource.availability.save: {resource_id,start_at,end_at,capacity,source?:string,trusted?:boolean}. trusted requires ops and source evidence; supplier declaration remains untrusted.
- resource.media.attach: {resource_id,asset_id,slot,usage_scope:'public'|'project'|'review',is_example?:boolean,rights_confirmed:boolean}. Root file upload returns asset_id first.
- resource.import.preview: {supplier_id?,rows:[{external_key,name,category,city,address?,description?,capacity?,attributes?}]} returns job with row errors; never publishes.
- resource.import.commit: {id,expected_revision} commits valid rows as resource drafts, existing external key conflicts stay flagged/skipped.
- supplier.help: {supplier_id?,resource_id?,message} creates tracked help request.

## Participant workspace

readParticipation(db, actor, projectId?) returns participations[], people[], feedback[], complaints[], activityInvitations[], participationCounts (when project selected). participation {id,project_id,person_id,name,age_band,relationship,registered_by,account_user_id,registration_state,attendance_state,checked_in_at,revision}; only ops and project owner/customer authorized organizer sees necessary roster; individual sees own/proxy entries, suppliers see none. Counts {target_headcount,registered_headcount,attended_headcount}; feedback from anonymous projection never has account/person/participation IDs. people contains only self-owned profiles. No identity mapping returned in any workspace.

- participation.invite: {project_id,expires_days?:number} project manager/client; returns token+path ONCE; list omits token.
- participation.join: {token,name,age_band?:'adult'|'child'|'senior',relationship?:'self'|'child'|'family',guardian_consent?:boolean,person_id?:string}. Creates project-linked participation and limited participant membership. Child needs guardian consent.
- participation.register: {project_id,name,age_band?:...,relationship?:...,guardian_consent?:boolean,person_id?:string}. Requires current project read access; registers only self-owned or authorized proxy profiles. Imported organizer rosters use the separate pending claim flow below.
- participation.cancel: {id,expected_revision,reason}. Own/proxy or project manager; preserves procurement implications; promotes earliest waitlist when slot released.
- participation.checkin.code: {project_id} organizer; returns {code,expires_at}, 5-minute verified activity code.
- participation.checkin: {id,code?:string,manual_reason?:string}. Self/proxy needs code; ops/project organizer can manual with reason; repeated action returns existing result.
- feedback.submit: {participation_id,type:'internal_survey'|'service_review',visibility_mode:'named'|'organizer_anonymous',rating:1..5,body}. Requires valid own/proxy participation. One current response per participation/type; revision updates preserve history. Anonymous association stored separately.
- feedback.reply: {id,body} ops/authorized organizer; does not expose identity.
- feedback.moderate: {id,state:'visible'|'hidden',reason,policy_basis} ops; negative sentiment alone not valid policy basis, private surveys cannot become public reviews.
- complaint.create: {project_id,subject,body,urgent?:boolean} authorized project participant/client; service issue ticket.
- complaint.respond: {id,status:'triaged'|'responded'|'resolved'|'reopened',response,expected_revision} ops; complainant may reopen their own resolved complaint.

Categories: venue,hotel,dining,vehicle,equipment,staff,photography,gift,experience,vip,assistance. Category records provide Chinese label, required_fields, photo_slots for mobile guided entry.

## Extension 006: roles, imports, help and maintenance

Supplier authorization always checks active `supplier_members`. An account's current supplier role label or org ID does not grant membership. Roles: owner = read/catalog/manage/execute/finance; editor = read/catalog; executor = read/execute; finance = read/finance. Ops can assist and review, but live supplier confirmations still require the supplier. Core resource editing/import/help needs catalog; price.save needs finance; availability.save needs execute; application.confirm and member administration need manage. The commerce module applies its own catalog/execute/finance checks. SKU, rate, availability and media mutations increment resource revision, so reload the resource before confirming/reviewing it.

- `supplier.member.assign`: `{supplier_id,user_id,role:'owner'|'editor'|'executor'|'finance',expected_revision?}`. Exact verified existing account ID; existing membership requires its revision. A new membership starts at revision 1.
- `supplier.member.revoke`: `{supplier_id,user_id,expected_revision}`. Cannot remove the last active owner. Membership revocation applies on the next read/mutation.
- `supplierMemberships[]`: `{supplier_id,user_id,name,role,revision,capabilities:string[]}` for the current account. Here name is supplier display name.
- `supplierMembers[]`: `{supplier_id,user_id,name,role,status:'active'|'revoked',revision}` visible only to owner/ops; name is member display name.
- Resource DTO adds `supplier_capabilities`, `last_supplier_confirmed_at`, `next_review_at`. Private `skus[].prices` is empty without finance; ordinary editor has no rate/settlement access. Applications, imports and help records require catalog.

`resource.save` additionally accepts `evidence_valid_until?: ISO|null`. An approved proof expiry cannot be edited in place; changing it creates a new draft, then normal confirmation/review/publish is required.

`resource.import.preview` keeps its existing input and now returns `rows[]`:

```json
{"row":1,"data":{"external_key":"V001","name":"新名称","category":"venue","city":"北京","attributes":{}},"errors":[],"conflict":{"resource_id":"uuid","expected_resource_revision":2,"merge_allowed":true,"current":{"name":"原名称","category":"venue","city":"北京","attributes":{}},"fields":[{"field":"name","before":"原名称","incoming":"新名称"}]}}
```

`conflict` is null for a new external key. Without an explicit selection, new valid rows create drafts and conflicts skip. The UI should offer skip/create for a new row and skip/merge for a mergeable conflict. Only unpublished drafts in draft/changes_requested/rejected state, without any published version and with the same category, can merge.

- `resource.import.commit`: `{id,expected_revision,selections?:[{row,action:'skip'|'create'|'merge',fields?:string[],expected_resource_revision?:number}]}`. Merge requires a nonempty selection from `conflict.fields[].field` and current resource revision. Allowed fields: name/city/address/description/capacity and individual `attributes.<key>` values. The category, system fields and unselected values remain unchanged. A concurrent conflict rejects atomically and asks for another preview.
- `resource.import.rollback`: `{id,expected_revision}`. Only exactly unchanged drafts created/updated by that job can roll back. Both revision and stored content fingerprint are checked. A created draft archives; a merged draft restores pre-import values and advances revision. Modified, reviewed, published or otherwise advanced records are retained. Job states: preview/committed/rollback_partial/rolled_back; `results[]` has row/resource_id/status (draft_created/draft_merged/skipped/rolled_back/retained), fields?, reason?, errors?.

Help commands:

- `supplier.help.assign`: `{id,owner_id,expected_revision}` ops, assigns active ops staff.
- `supplier.help.reply`: `{id,body,expected_revision}` own catalog member or assigned ops.
- `supplier.help.close`: `{id,resolution,expected_revision}` own catalog member or assigned ops; does not confirm supplier facts or resource approval.
- `supplier.help.reopen`: `{id,body,expected_revision}` own catalog member/ops.
- `supplierHelp[]` retains id/supplier_id/resource_id/message/created_by/created_at and adds owner_id,revision,last_response,resolution,closed_at,updated_at; status open/assigned/responded/closed.
- `supplierHelpEvents[]`: `{id,request_id,actor_id,action,body,created_at}` scoped to accessible help requests.

Maintenance commands:

- `resource.reconfirm`: `{id,expected_revision,note}` catalog member confirms current facts for another 90 days. This updates the next review date only; no extension of approved qualifications or rate validity.
- `resource.maintenance.resolve`: `{id,expected_revision,note}` catalog member for review/proof tasks, finance member for price tasks, or ops. The underlying issue must first be fixed through its normal workflow; this action cannot waive expiry.
- `resource.maintenance.retry`: `{id,expected_revision,note}` ops; requeues failed/manual_required reminder preparation.
- `resourceMaintenanceTasks[]`: `{id,resource_id,supplier_id,reason,due_at,status,notification_state,attempts,next_attempt_at,last_error,details,resolution,revision,created_at,updated_at}`. reason review_due/evidence_expiring/evidence_expired/price_expiring/price_expired; status open/done; notification_state pending/running/manual_required/failed. Price tasks require finance. Affected project IDs in details are ops-only.

Root worker calls `maintainResources(db:Database,limit=30)`: deduped 7-day expiry reminders and periodic checks; abandoned running work requeues after 5 minutes; failure retries with bounded exponential backoff. An expired proof pauses new resource use. Existing orders/reservations remain intact for explicit review. Queue preparation produces `manual_required` follow-up, never an invented successful external delivery.

## Extension 006: imported rosters and verified claim

- `participation.import.preview`: `{project_id,rows:[{name,phone,age_band?:'adult'|'child'|'senior',relationship?:'self'|'child'|'family'}]}` project organizer/ops. Returns a job with `{row,name,phone_mask,age_band,relationship,errors}` rows. Phone numbers are stored only as HMAC lookup hashes plus masks. No lookup result about whether an account exists is returned.
- `participation.import.commit`: `{id,expected_revision}` creates `pending_claim` results, no accounts, no effective registrations, no capacity consumption. Duplicates/errors skip. Job status preview/committed.
- `participation.claim`: `{id,guardian_consent?:boolean}` exact record ID only, no input phone. The current account must have an active, verified phone identity matching the imported record. A guardian explicitly confirms children. Successful claim creates/reuses self profile or creates an authorized proxy profile, then follows normal capacity/waitlist rules. Repeat claim by the same account returns the same participation ID.
- `participation.pending.cancel`: `{id,reason}` organizer removes a pending record. Already claimed registrations use normal cancellation.
- `participationImportJobs[]`: `{id,project_id,created_by,status,revision,rows,results,created_at}` organizer only; hashes omitted from every DTO.
- `pendingRegistrations[]`: `{id,project_id,project_name,import_job_id,row_number,phone_mask,name,age_band,relationship,status:'pending'|'claimed'|'cancelled',participation_id,can_claim,created_at}`. Organizers see their project list; a verified account sees only records whose target matches its verified identity. `can_claim` is true only for its own pending records. Workspace without project_id includes these invitations before the user has project membership.

Imported names never overwrite another account's person profile. Typing a phone in preview does not authenticate a person or expose their history. Anonymous feedback projection remains unchanged and never contains the identity link table.


016/022 补齐接口及新增集合见 [API-resources-completion.md](./API-resources-completion.md)；原始任务逐项覆盖、验证结果与真实边界见 [D09-D13-D24-D26-completion.md](./D09-D13-D24-D26-completion.md)。
