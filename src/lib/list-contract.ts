export type ListFilters=Record<string,string|number|boolean|undefined>;
export type ListRequest={entity?:string;project_id?:string;cursor?:string;limit?:number;filters?:ListFilters};
export type ListPage={total:number;limit:number;has_more:boolean;next_cursor:string|null;start:number;end:number};
export const listGroups:Record<string,string[]>={
 financeLedger:['finance_accounts','finance_flows','finance_allocations','finance_schedules','finance_imports','finance_mappings','finance_flow_refunds','finance_ledger_targets'],
 projects:['projects','plans','project_users','project_parties'],
 resources:['resources','suppliers','supplierApplications','supplierInvitations','importJobs','supplierHelp','supplierMembers','supplierHelpEvents','resourceMaintenanceTasks','supplierJoinRequests','resourceHolds','supplierRecognitionJobs'],
 commerce:['quotes','internal_costs','contracts','sales_orders','supplier_requests','purchase_orders','reservations','payments','refunds','settlements','releases','collaboration_requests','change_requests','tasks','deliverables','reservation_issues','payment_exceptions','invoice_requests','payout_accounts','party_views','change_actions','commercial_balances','provider_orders','provider_operations','provider_attempts','gateway_intents','gateway_events','gateway_exceptions'],
 participation:['participations','people','feedback','complaints','activityInvitations','participationImportJobs','pendingRegistrations','feedbackImprovements','complaintEvents','cancellationReviews'],
 content:['publications','discussionThreads','discussionMessages','polls','privacyRequests','contentReports','savedItems','referralLinks'],
 reports:['reports','reportExports','reportHistory','reportPurchases','reportEntitlements','reportCatalog','reportTemplateEditions','expertOrders','expertScopes','expertAssignments','expertDeliveries','expertMaterialRequests','expertPaymentReviews'],
 cms:['cms_public','cms_entries','cms_review_queue','cms_versions'],
 organizations:['customer_organizations','organization_members','organization_invitations','my_organization_invitations'],
 serviceCases:['serviceCases','serviceCaseEvents','serviceCaseVersions'],
 delivery:['activityDeliveries','activityDeliveryRecipients'],
 memberships:['projectInvitations','projectMembers'],readiness:['projectTimeline','executionLogs'],operations:['recoveryRequests','operationsQueue','operationsFailures'],
 auxiliary:['assets','available_users','supplierPrices','resourceAvailability','templates','quoteHistory','orderHistory'],
};
export const listEntities=Object.values(listGroups).flat();
