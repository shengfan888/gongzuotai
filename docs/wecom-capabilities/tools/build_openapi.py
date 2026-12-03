"""Build the design-only OpenAPI document from the operation registry; no network I/O."""
import json
import sys
from pathlib import Path

BASE = Path(__file__).resolve().parents[1]

def obj(properties, required=None, output=False):
    return {'type':'object','properties':properties,'required':list(properties) if required is None else required,'additionalProperties':output}

def ref(name): return {'$ref':'#/components/schemas/'+name}
def text(n=256): return {'type':'string','minLength':1,'maxLength':n}
def response(name, description):
    return {'description':description,'content':{'application/json':{'schema':ref(name)}}}

def build_operation_map(spec,sources):
    by_id={s['id']:s for s in sources}
    names={'calendar':'日程','archive':'会话存档','customer_service':'微信客服','approval':'审批查询'}
    count=len(spec['operations']);queries=sum(o['mode']=='query' for o in spec['operations'])
    lines=['# 操作登记与开发映射','',f'由 spec.json 和 sources.json 生成；不手工修改此表。共 {count} 个目标操作（{queries} 查询、{count-queries} 命令），不是官方全部接口数量，也不是已部署数量。相邻未纳入首版的官方功能见 [完整四功能目录](../wecom-audit-2026-11-28/FOUR-FEATURES-AND-CLAWBOT.md)。','','所有操作当前均 design_only、模块默认关闭。query 进入 /v1/queries；command 进入 /v1/commands，包含只在本地安排同步的命令。D1/D2/D3 为开发批次。人员/任务表示可在相应 grant 下调用；仅任务表示禁止模型和普通人员直接提交。','','表中“正文已核”只说明设计依据；每项仍须真实范围验收。“参数待核”必须补齐所列官方正文、错误语义与输入输出映射后才能启用对应适配。使用官方正文中确定的路径，不凭文档编号或本地操作名拼上游 URL。','']
    for entry in spec['modules']:
        module=entry['id'];name=names.get(module,module)
        lines+=['## '+name,'','| operation | 用途 | 入口/阶段 | 权限 | 主体 | 依据与待办 |','|---|---|---|---|---|---|']
        for op in [o for o in spec['operations'] if o['module']==module]:
            links='、'.join('['+key+']('+by_id[key]['url']+')' for key in op['source_ids'])
            gate='参数待核' if op['requires_provider_contract_review'] else '正文已核'
            principal='仅任务' if op['principal']=='workload_only' else '人员/任务'
            lines.append('| `'+op['id']+'` | '+op['title']+' | '+op['mode']+' / '+op['phase']+' | '+op['permission']+' | '+principal+' | '+gate+'；'+links+' |')
        lines.append('')
    lines+=['## 共享 HTTP 入口与内部依赖','','除以上操作，capabilities、operations、events、media、callback、health 入口由 core 提供。各业务数据投影、回调消费者、Token 获取、素材上传下载、同意状态补采属于内部依赖，不自动成为公开的通用 API。请求只能调用登记 operation。','','素材发送必须先有本服务登记且通过权限/扫描的 media_ref；初版由受控工作台素材适配器或采集器导入。尚无公开任意文件上传、任意 URL 下载、客服账号创建或审批发起入口。补齐内部依赖的官方参数与实际授权同样属于上线门槛，不能只验主操作。','',f"输入输出 Schema、{len(spec['events'])} 类事件及 {len(spec['limits'])} 项数值策略见 [spec](contracts/spec.json)；HTTP 结构见 [OpenAPI](contracts/openapi.json)；运行验收见 [验收矩阵](ACCEPTANCE.md)。",'']
    return '\n'.join(lines)

def build(spec):
    ident={'type':'string','pattern':'^[a-z][a-z0-9_-]{0,95}$','not':{'pattern':'[^a-z0-9_-]'}}
    uuid={'type':'string','format':'uuid'}
    dt={'type':'string','format':'date-time'}
    states=list(spec['state_transitions'])
    schemas={}
    schemas['Scope']=obj({'scope_ref':ident,'authz_revision':text(128)},output=True)
    schemas['Error']=obj({'code':text(80),'message':text(1024),'retryable':{'type':'boolean'},'trace_id':uuid,'operation_id':uuid,'retry_after_seconds':{'type':'integer','minimum':0},'field_errors':{'type':'object','additionalProperties':{'type':'string'}}},['code','message','retryable','trace_id'],True)
    schemas['Freshness']=obj({'observed_at':dt,'source':{'enum':['provider','projection']},'coverage':{'enum':['verified_scope','partial','unknown']}},output=True)
    query_requests=[];command_requests=[];query_responses=[];operation_results=[]
    for op in spec['operations']:
        props={'contract_version':{'const':spec['contract_version']},'connection_id':ident,'operation':{'const':op['id']},'input':op['input_schema'],'client_reference':text(128)}
        request=obj(props,['contract_version','connection_id','operation','input'])
        if op['mode']=='query':
            query_requests.append(request)
            query_responses.append(obj({'contract_version':{'const':spec['contract_version']},'connection_id':ident,'operation':{'const':op['id']},'data':op['output_schema'],'freshness':ref('Freshness'),'scope':ref('Scope'),'trace_id':uuid},output=True))
        else:
            request['properties']['intent_ref']=ident
            request['required'].append('intent_ref')
            command_requests.append(request)
            result=obj({'contract_version':{'const':spec['contract_version']},'operation_id':uuid,'connection_id':ident,'operation':{'const':op['id']},'intent_ref':ident,'scope':ref('Scope'),'state':{'enum':states},'assurance':{'enum':['none','local_durable','provider_accepted','provider_confirmed']},'delivery_state':{'enum':['not_applicable','unknown','confirmed','failed']},'trace_id':uuid,'result':{'anyOf':[op['output_schema'],{'type':'null'}]},'error':{'anyOf':[ref('Error'),{'type':'null'}]}},output=True)
            result['allOf']=[{'if':{'properties':{'state':{'const':'succeeded'}},'required':['state']},'then':{'properties':{'result':op['output_schema']}}}]
            operation_results.append(result)
    schemas['QueryRequest']={'oneOf':query_requests}
    schemas['CommandRequest']={'oneOf':command_requests}
    schemas['QueryResponse']={'oneOf':query_responses}
    schemas['CommandAccepted']=obj({'contract_version':{'const':spec['contract_version']},'operation_id':uuid,'connection_id':ident,'operation':{'enum':[o['id'] for o in spec['operations'] if o['mode']=='command']},'intent_ref':ident,'scope':ref('Scope'),'state':{'const':'queued'},'assurance':{'const':'local_durable'},'delivery_state':{'const':'not_applicable'},'trace_id':uuid},output=True)
    schemas['OperationRecord']={'oneOf':operation_results}
    schemas['Event']=obj({'event_id':uuid,'schema_version':{'type':'string','pattern':'^1\\.[0-9]+$'},'type':{'type':'string','pattern':'^[a-z][a-z0-9_]*(\\.[a-z][a-z0-9_]*){1,7}$'},'tenant_id':ident,'connection_id':ident,'resource_ref':ident,'resource_revision':{'type':'integer','minimum':1},'occurred_at':dt,'recorded_at':dt,'trace_id':uuid,'payload':{'type':'object','maxProperties':32,'additionalProperties':True}},output=True)
    schemas['Event']['allOf']=[{'if':{'properties':{'type':{'const':event['type']}},'required':['type']},'then':{'properties':{'payload':event['payload_schema']}}} for event in spec['events']]
    schemas['EventPage']=obj({'items':{'type':'array','maxItems':100,'items':ref('Event')},'next_cursor':{'type':['string','null'],'maxLength':4096},'has_more':{'type':'boolean'}},output=True)
    capability=obj({'operation':text(160),'module':text(80),'module_version':text(20),'state':{'enum':['disabled','missing_configuration','unverified','ready','degraded','blocked']},'features':{'type':'array','items':text(128)},'scope':ref('Scope'),'checked_at':{'type':['string','null'],'format':'date-time'},'evidence_ref':{'type':['string','null'],'maxLength':256},'reasons':{'type':'array','items':text(256)}},output=True)
    capability['allOf']=[{'if':{'properties':{'state':{'const':'ready'}},'required':['state']},'then':{'properties':{'checked_at':dt,'evidence_ref':text(256)}}}]
    schemas['Capabilities']=obj({'connection_id':ident,'contract_versions':{'type':'array','items':text(20)},'capabilities':{'type':'array','items':capability},'limits':{'type':'array','items':obj({'key':text(160),'value':{'type':['integer','string','null']},'unit':text(80),'authority':{'enum':['provider','local_design','unverified']}},output=True)}},output=True)
    schemas['Health']=obj({'status':{'enum':['ok','unavailable']}},output=True)
    errors={str(n):response('Error','详见错误契约；不得仅凭HTTP错误自动重发外部动作。') for n in [400,401,403,404,409,422,429,502,503]}
    errors['429']['headers']={'Retry-After':{'required':True,'schema':{'type':'integer','minimum':0},'description':'距下次允许尝试的秒数；不是外部动作重试许可。'}}
    body=lambda name:{'required':True,'content':{'application/json':{'schema':ref(name)}}}
    query=lambda name,required,schema:{'name':name,'in':'query','required':required,'schema':schema}
    path=lambda name,schema:{'name':name,'in':'path','required':True,'schema':schema}
    paths={
      '/v1/capabilities':{'get':{'operationId':'getCapabilities','parameters':[query('connection_id',True,ident)],'responses':{'200':response('Capabilities','只显示获准范围内的能力'),**errors}}},
      '/v1/queries':{'post':{'operationId':'executeQuery','requestBody':body('QueryRequest'),'responses':{'200':response('QueryResponse','授权范围内的读取结果'),**errors}}},
      '/v1/commands':{'post':{'operationId':'acceptCommand','parameters':[{'name':'Idempotency-Key','in':'header','required':True,'schema':{'type':'string','minLength':8,'maxLength':128,'pattern':'^[A-Za-z0-9_-]{8,128}$','not':{'pattern':'[^A-Za-z0-9_-]'}}}],'requestBody':body('CommandRequest'),'responses':{'202':response('CommandAccepted','计划已持久接受；不是平台受理或送达'),**errors}}},
      '/v1/operations/{operation_id}':{'get':{'operationId':'getOperation','parameters':[path('operation_id',uuid)],'responses':{'200':response('OperationRecord','每次重新授权后返回操作及确认程度'),**errors}}},
      '/v1/events':{'get':{'operationId':'listEvents','parameters':[query('connection_id',True,ident),query('cursor',False,text(4096)),query('limit',False,{'type':'integer','minimum':1,'maximum':100,'default':100})],'responses':{'200':response('EventPage','至少一次投递；未知type可保存为unhandled'),**errors}}},
      '/v1/media/{media_ref}/content':{'get':{'operationId':'readMedia','parameters':[path('media_ref',ident),{'name':'Range','in':'header','required':False,'schema':{'type':'string','pattern':'^bytes=[0-9]+-[0-9]*$'}}],'responses':{'200':{'description':'获授权且通过素材处理的完整文件','content':{'application/octet-stream':{'schema':{'type':'string','format':'binary'}}}},'206':{'description':'同样鉴权的单段字节响应','headers':{'Content-Range':{'schema':{'type':'string'}}},'content':{'application/octet-stream':{'schema':{'type':'string','format':'binary'}}}},'416':{'description':'范围不可用'},**errors}}},
    }
    callback_params=[path('connection_id',ident),path('callback_id',ident),query('msg_signature',True,{'type':'string','pattern':'^[a-fA-F0-9]{40}$'}),query('timestamp',True,{'type':'string','pattern':'^[0-9]{10}$'}),query('nonce',True,text(128))]
    paths['/callbacks/wecom/{connection_id}/{callback_id}']={
      'get':{'operationId':'verifyWecomCallback','security':[],'parameters':callback_params+[query('echostr',True,text(262144))],'responses':{'200':{'description':'解密后的原样echostr，无JSON、BOM或附加换行','content':{'text/plain':{'schema':{'type':'string'}}}},'default':{'description':'未通过官方签名/配置验证，不回显敏感信息'}}},
      'post':{'operationId':'receiveWecomCallback','security':[],'parameters':callback_params,'requestBody':{'required':True,'content':{'application/xml':{'schema':{'type':'string','maxLength':262144}},'text/xml':{'schema':{'type':'string','maxLength':262144}}}},'responses':{'200':{'description':'验签并持久化成功后返回空正文','content':{'text/plain':{'schema':{'const':''}}}},'default':{'description':'未确认持久成功时返回错误，禁止假ACK'}}}
    }
    for name in ['live','ready']:
        paths['/health/'+name]={'get':{'operationId':'health'+name.title(),'security':[],'responses':{'200':response('Health','最小运行状态；不代表业务权限通过'),'503':response('Health','依赖不可用')}}}
    return {'openapi':'3.1.1','info':{'title':'企业微信独立能力项目','version':spec['contract_version'],'description':'目标开发契约，尚未部署。JSON Schema不能替代鉴权、业务状态与平台实测。'},'jsonSchemaDialect':'https://json-schema.org/draft/2020-12/schema','servers':[{'url':'https://capabilities.example.invalid','description':'文档占位地址，不是真实服务'}],'security':[{'ServiceBearer':[],'ActorAssertion':[]}],'paths':paths,'components':{'securitySchemes':{'ServiceBearer':{'type':'http','scheme':'bearer','description':'受控服务身份'},'ActorAssertion':{'type':'apiKey','in':'header','name':'X-Actor-Assertion','description':'受信发行方签名的短期人员或workload断言；每次仍检查当前授权'}},'schemas':schemas},'x-implementation-status':'design_only'}

if __name__=='__main__':
    sys.stdout.reconfigure(encoding='utf-8')
    spec=json.loads((BASE/'contracts/spec.json').read_text(encoding='utf-8'))
    target=BASE/'contracts/openapi.json'
    target.write_text(json.dumps(build(spec),ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
    sources=json.loads((BASE/'sources.json').read_text(encoding='utf-8'))['sources']
    (BASE/'OPERATION-MAP.md').write_text(build_operation_map(spec,sources),encoding='utf-8')
    print(target)
