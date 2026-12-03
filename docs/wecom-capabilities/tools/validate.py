"""Validate documentation contracts and examples. Never calls a business service."""
import argparse
import copy
import hashlib
import json
import re
import sys
from datetime import datetime, timezone
from pathlib import Path

from jsonschema import Draft202012Validator, FormatChecker
from openapi_spec_validator import validate as validate_openapi
from build_openapi import build, build_operation_map

BASE=Path(__file__).resolve().parents[1]
REPO=BASE.parents[1]
FORBIDDEN_KEYS={'access_token','corpsecret','app_secret','private_key','encodingaeskey','bot_token','authorization','password'}
def load(path):return json.loads(path.read_text(encoding='utf-8-sig'))
def require(ok,message):
    if not ok:raise ValueError(message)
def walk(value):
    if isinstance(value,dict):
        yield value
        for v in value.values():yield from walk(v)
    elif isinstance(value,list):
        for v in value:yield from walk(v)
def safe_payload(value):
    for item in walk(value):
        require(not ({str(k).lower() for k in item}&FORBIDDEN_KEYS),'private credential key in public data')
def stamp(value):return datetime.fromisoformat(value.replace('Z','+00:00'))
def semantic_request(op,value):
    inp=value['input']
    for rule in op['semantic_rules']:
        if rule=='end_after_start':require(stamp(inp['end_at'])>stamp(inp['start_at']),'end must be after start')
        elif rule=='window_31d':require((stamp(inp['end_at'])-stamp(inp['start_at'])).total_seconds()<=31*86400,'window > 31 days')
        elif rule=='utf8_2048':
            if inp['message']['kind']=='text':require(len(inp['message']['text'].encode('utf-8'))<=2048,'text > 2048 UTF-8 bytes')
        elif rule=='patch_time_pair':
            p=inp['patch'];require(('start_at' in p)==('end_at' in p),'time patch requires both endpoints')
            if 'start_at' in p:require(stamp(p['end_at'])>stamp(p['start_at']),'invalid patch interval')
        elif rule=='timezone_valid':
            # Contract v1 explicitly advertises this supported subset; runtime can add negotiated zones.
            require(inp['business_timezone'] in ['Asia/Shanghai','America/New_York','UTC'],'timezone outside v1 declared subset')
        elif rule=='calendar_admin_scope':require(set(inp.get('admin_userids',[]))<=set(inp['subscriber_userids']),'calendar admin outside notification scope')
        else:raise ValueError('unknown semantic rule '+rule)
def semantic_output(value):
    safe_payload(value)
    for item in walk(value):
        if 'seq' in item:require(isinstance(item['seq'],str) and item['seq'].isdigit() and int(item['seq'])<=18446744073709551615,'invalid uint64 sequence')
        if 'outcome' in item and 'partial_failures' in item:require((item['outcome']=='partial')==bool(item['partial_failures']),'partial failure outcome mismatch')
def rewrite_refs(value):
    if isinstance(value,dict):return {k:(v.replace('#/components/schemas/','#/$defs/') if k=='$ref' else rewrite_refs(v)) for k,v in value.items()}
    if isinstance(value,list):return [rewrite_refs(v) for v in value]
    return value

def main():
    parser=argparse.ArgumentParser();parser.add_argument('--report',type=Path);args=parser.parse_args()
    spec=load(BASE/'contracts/spec.json');api=load(BASE/'contracts/openapi.json');examples=load(BASE/'contracts/examples.json')['examples'];sources=load(BASE/'sources.json')['sources']
    checks=[]
    def passed(name,**details):checks.append({'name':name,'status':'passed',**details})
    require(api==build(spec),'OpenAPI differs from spec; run build_openapi.py')
    require((BASE/'OPERATION-MAP.md').read_text(encoding='utf-8')==build_operation_map(spec,sources),'operation table differs from registry; run build_openapi.py')
    validate_openapi(api)
    passed('openapi_standard_and_reproducibility',paths=len(api['paths']),http_operations=sum(k in ['get','post','put','delete','patch'] for path in api['paths'].values() for k in path))
    ids=[o['id'] for o in spec['operations']];require(len(ids)==len(set(ids)),'duplicate operation ID')
    ops={o['id']:o for o in spec['operations']};source_ids={s['id'] for s in sources};module_ids={m['id'] for m in spec['modules']}
    acceptance=(BASE/'ACCEPTANCE.md').read_text(encoding='utf-8');case_ids=re.findall(r'^\| ([A-Z]+-\d{2}) \|',acceptance,re.M)
    require(len(case_ids)==len(set(case_ids)),'duplicate acceptance ID')
    for op in ops.values():
        require(op['module'] in module_ids,'unregistered module')
        require(op['permission'] in spec['permissions'],'unregistered permission')
        require(op['implementation']=='design_only','design operation incorrectly marked implemented')
        require(set(op['source_ids'])<=source_ids,'missing source')
        require(set(op['acceptance_ids'])<=set(case_ids),'missing acceptance case: '+op['id'])
        Draft202012Validator.check_schema(op['input_schema']);Draft202012Validator.check_schema(op['output_schema'])
        require(op['input_schema'].get('additionalProperties') is False,'write/read input must reject unknown fields')
        unreviewed=any(s['evidence']=='official_catalog_only' for s in sources if s['id'] in op['source_ids'])
        require(not unreviewed or op['requires_provider_contract_review'],'catalog-only operation missing gate')
    require(all(not m['enabled_by_default'] for m in spec['modules']),'module enabled by default')
    event_types=[e['type'] for e in spec['events']];require(len(event_types)==len(set(event_types)),'duplicate event type')
    for event in spec['events']:
        Draft202012Validator.check_schema(event['payload_schema'])
        require(set(event['source_ids'])<=source_ids,'event source missing')
        catalog=any(s['evidence']=='official_catalog_only' for s in sources if s['id'] in event['source_ids'])
        require(not catalog or event['requires_provider_contract_review'],'event callback review gate missing')
    passed('operation_permission_source_and_acceptance_coverage',operations=len(ops),acceptance_cases=len(case_ids))
    defs=rewrite_refs(api['components']['schemas'])
    def check_schema(name,value):Draft202012Validator({'$ref':'#/$defs/'+name,'$defs':defs},format_checker=FormatChecker()).validate(value)
    exids=[x['id'] for x in examples];require(len(exids)==len(set(exids)),'duplicate example ID')
    actual=[]
    for ex in examples:
        error=None
        try:
            if ex['kind']=='request':
                check_schema('QueryRequest' if ex['mode']=='query' else 'CommandRequest',ex['value'])
                op=ops[ex['value']['operation']];require(op['mode']==ex['mode'],'wrong operation entrypoint');semantic_request(op,ex['value'])
            elif ex['kind']=='output':
                Draft202012Validator(ops[ex['operation']]['output_schema'],format_checker=FormatChecker()).validate(ex['value']);semantic_output(ex['value'])
            elif ex['kind']=='event':check_schema('Event',ex['value']);semantic_output(ex['value']['payload'])
            elif ex['kind']=='envelope':check_schema(ex['schema'],ex['value']);semantic_output(ex['value'])
            elif ex['kind']=='operation_record':
                check_schema('OperationRecord',ex['value']);semantic_output(ex['value'])
                v=ex['value'];op=ops[v['operation']]
                if op['risk']=='external_message':require(v['delivery_state']!='confirmed','no verified positive delivery receipt for v1 sender')
                if v['state']=='unknown':require(v['assurance']=='none' and v['result'] is None,'unknown result cannot claim confirmation')
                if v['state'] in ['queued','running']:require(v['assurance']=='local_durable' and v['result'] is None and v['error'] is None and v['delivery_state']=='not_applicable','not yet submitted states cannot claim provider result')
                if v['state']=='failed':require(v['error'] is not None and v['result'] is None,'failed state requires explicit error')
                if v['state']=='succeeded':require(v['error'] is None,'successful result cannot contain execution error')
            elif ex['kind']=='transition':require(ex['to'] in spec['state_transitions'].get(ex['from'],[]),'illegal transition')
            elif ex['kind']=='idempotency_header':Draft202012Validator(api['paths']['/v1/commands']['post']['parameters'][0]['schema']).validate(ex['value'])
            else:raise RuntimeError('unsupported fixture kind')
        except (ValueError,KeyError) as e:error=str(e)
        except Exception as e:
            if type(e).__name__=='ValidationError':error=str(e)
            else:raise
        good=(error is None)
        require(good==ex['valid'],f"fixture {ex['id']} expected {ex['valid']} got {good}: {error}")
        actual.append({'id':ex['id'],'expected_valid':ex['valid'],'passed':True})
    for op in ops:
        require(any(e['kind']=='request' and e['valid'] and e['value']['operation']==op for e in examples),'missing valid request')
        require(any(e['kind']=='output' and e['valid'] and e['operation']==op for e in examples),'missing valid output')
        require(any(e['kind']=='request' and not e['valid'] and e['value']['operation']==op for e in examples),'missing negative request')
    for event_type in event_types:
        require(any(e['kind']=='event' and e['valid'] and e['value']['type']==event_type for e in examples),'missing event positive fixture')
        require(any(e['kind']=='event' and not e['valid'] and e['value']['type']==event_type for e in examples),'missing event negative fixture')
    passed('positive_negative_and_semantic_fixtures',total=len(actual),positive=sum(e['valid'] for e in examples),negative=sum(not e['valid'] for e in examples))
    # Internal refs and path parameters must resolve without network fetching.
    for item in walk(api):
        if '$ref' in item:
            require(item['$ref'].startswith('#/'),'unexpected external schema ref')
            node=api
            for token in item['$ref'][2:].split('/'):node=node[token.replace('~1','/').replace('~0','~')]
    for route,path in api['paths'].items():
        for method,operation in path.items():
            if method not in ['get','post']:continue
            params={p['name'] for p in operation.get('parameters',[]) if p['in']=='path' and p.get('required')}
            require(params==set(re.findall(r'{([^}]+)}',route)),'path parameter mismatch')
            if route.startswith('/v1'):require(operation.get('security',api['security'])==[{'ServiceBearer':[],'ActorAssertion':[]}],'service/actor security lost')
    passed('references_paths_and_security')
    limits={x['key']:x for x in spec['limits']};require(len(limits)==len(spec['limits']),'duplicate limit')
    expected={'archive.pull_window_days':5,'kf.pull_window_days':3,'kf.reply_window_hours':48,'kf.reply_budget':5,'kf.text_bytes':2048,'approval.window_days':31,'approval.page_max':100,'calendar.attendees':1000}
    for key,value in expected.items():require(limits[key]['value']==value,'limit changed without verified update: '+key)
    for limit in limits.values():require((limit['authority']=='local_design' and limit['source_id'] is None) or limit['source_id'] in source_ids,'limit source missing')
    require(ops['wecom.approval.records.list']['input_schema']['properties']['limit']['maximum']==limits['approval.page_max']['value'],'approval page schema mismatch')
    require(ops['wecom.calendar.schedules.create']['input_schema']['properties']['attendee_userids']['maxItems']==limits['calendar.attendees']['value'],'calendar attendee schema mismatch')
    passed('numeric_limits_and_authority',limits=len(limits))
    official_catalog=load(REPO/'docs/wecom-audit-2026-11-28/official-catalog.json')['entries'];official_ids={str(x['category_id']) for x in official_catalog}
    links=0;official=0
    for p in BASE.rglob('*.md'):
        content=p.read_text(encoding='utf-8');require(content.count('```')%2==0,'unclosed code fence '+str(p))
        for target in re.findall(r'\]\(([^)]+)\)',content):
            if target.startswith(('http://','https://','#','mailto:')):continue
            links+=1;require((p.parent/target.split('#')[0]).exists(),'broken local link '+str(p)+' -> '+target)
        for cat in re.findall(r'developer\.work\.weixin\.qq\.com/document/path/(\d+)',content):official+=1;require(cat in official_ids,'unknown official document ID '+cat)
    for source in sources:
        m=re.search(r'/document/path/(\d+)',source['url'])
        if m:require(m.group(1) in official_ids,'unknown source document ID')
    passed('local_links_fences_and_official_catalog',local_links=links,official_document_links=official)
    baseline=['src/lib/wecom/config.ts','src/lib/wecom/client.ts','src/lib/wecom/callback.ts','src/lib/wecom/service.ts','src/lib/wecom/archive.ts','migrations/030_wecom.sql','src/lib/contracts.ts','src/lib/dispatch.ts']
    facts={'single_global_application':'process.env.WECOM_CORP_ID' in (REPO/'src/lib/wecom/config.ts').read_text(encoding='utf-8'),'workbench_user_fk':'REFERENCES users(id)' in (REPO/'migrations/030_wecom.sql').read_text(encoding='utf-8'),'callback_unprocessed':"received_unprocessed" in (REPO/'src/lib/wecom/callback.ts').read_text(encoding='utf-8'),'archive_cipher_only':"encrypted_only" in (REPO/'src/lib/wecom/archive.ts').read_text(encoding='utf-8'),'permission_is_separate':"integration.wecom.manage" in (REPO/'src/lib/wecom/service.ts').read_text(encoding='utf-8')}
    require(all(facts.values()),'implementation baseline changed; review docs')
    passed('current_implementation_baseline',facts=facts)
    hashes={str(p.relative_to(REPO)).replace('\\','/'):hashlib.sha256(p.read_bytes()).hexdigest() for p in BASE.rglob('*') if p.is_file() and p.suffix in ['.md','.json','.py','.txt'] and p.name not in ['validation-results.json','REVIEW.md']}
    report={'validated_at':datetime.now(timezone.utc).isoformat(),'status':'documentation_checks_passed','application_tests_run':False,'live_business_api_calls':0,'deployed':False,'checks':checks,'fixtures':actual,'artifact_sha256':hashes,'baseline_sha256':{p:hashlib.sha256((REPO/p).read_bytes()).hexdigest() for p in baseline},'limits':'Schemas, examples, links and documented invariants only; no JWT cryptographic, provider, UI, concurrency or deployment execution tests.'}
    if args.report:
        args.report.parent.mkdir(parents=True,exist_ok=True);args.report.write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
    print(json.dumps({'status':report['status'],'checks':checks},ensure_ascii=False,indent=2))

if __name__=='__main__':
    try:main()
    except Exception as error:
        print('DOCUMENT VALIDATION FAILED: '+str(error),file=sys.stderr);sys.exit(1)
