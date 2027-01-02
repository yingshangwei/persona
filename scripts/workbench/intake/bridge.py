#!/usr/bin/env python3
"""Mirror owner requests into tasks. The only optional send is a scoped leader consultation."""
import argparse
import datetime as dt
import fcntl
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request
import uuid

UTC = dt.timezone.utc
SAFE_ID = re.compile(r'^[A-Za-z0-9_.-]{1,154}$')
SENSITIVE = re.compile(r'password|secret|token|bearer|api.?key|private.?key|credential|验证码|密码|私钥|密钥|凭据|登录码|授权码|cookie|[A-Za-z0-9+/=_-]{38,}',re.I)
def clipped(text):
    text = ' '.join((text or '').split())
    if SENSITIVE.search(text):
        return ''
    return re.sub(r'https?://\S+|\S+@\S+|(?:/[^ /]+){2,}|\b\d{6,}\b|\b(?:\d{1,3}\.){3}\d+\b','…',text)[:150]

def stamp(value):
    return dt.datetime.fromisoformat(value.replace('Z','+00:00')).astimezone(UTC)

def save(path, data):
    with tempfile.NamedTemporaryFile(mode='w',dir=path.parent,delete=False) as f:
        json.dump(data,f,ensure_ascii=False)
        f.flush()
        os.fsync(f.fileno())
    os.replace(f.name,path)

def op(*fields):
    return str(uuid.uuid5(uuid.NAMESPACE_URL,json.dumps(fields,ensure_ascii=True)))

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self,*args):
        return None

class Hub:
    def __init__(self,cfg):
        self.cfg=cfg
        self.manager=cfg['manager']
        if not SAFE_ID.fullmatch(self.manager) or self.manager in ('.','..'):
            raise ValueError('manager')
        p=Path(cfg['home']).expanduser()
        raw=json.loads((p/'hub.json').read_text())
        self.token=raw['token']
        self.url='http://127.0.0.1:'+str(int(raw['listen'].split(':')[-1]))+'/api/v1/'
        self.client=urllib.request.build_opener(urllib.request.ProxyHandler({}),NoRedirect)
        dburl=urllib.parse.urlparse(raw['database_url'])
        if dburl.hostname not in ('localhost','127.0.0.1','::1'):
            raise ValueError('local database required')
        db=json.loads((p/'managers'/self.manager/'manager.json').read_text())['database_name']
        if db==dburl.path.lstrip('/'):
            raise ValueError('separate manager database required')
        self.env=dict(os.environ,PGHOST=dburl.hostname,PGPORT=str(dburl.port or 5432),
            PGUSER=urllib.parse.unquote(dburl.username or ''),PGPASSWORD=urllib.parse.unquote(dburl.password or ''),
            PGDATABASE=db,PGCONNECT_TIMEOUT='6',PGOPTIONS='-c default_transaction_read_only=on -c statement_timeout=12000')
    def api(self,path,method='GET',body=None,key=None):
        headers={'Authorization':'Bearer '+self.token,'X-Persona-Manager':self.manager,'Content-Type':'application/json'}
        if key: headers['X-Persona-Op-Id']=key
        # The only allowed edit attaches an independent, human-only result
        # to its originating task. Never write to an Agent's transcript.
        if method=='PATCH':
            if not (isinstance(body,dict) and set(body)=={'part_of'} and
                    re.fullmatch(r'tasks/todo_[a-zA-Z0-9_-]+',path) and
                    re.fullmatch(r'todo_[a-zA-Z0-9_-]+',str(body['part_of']))):
                raise ValueError('not a result attachment')
        elif method not in ('GET','POST','PUT'):
            raise ValueError('not an intake method')
        elif method!='GET' and not re.fullmatch(r'tasks(?:/[\w.-]+/(?:links|agents/[\w.-]+/[\w.-]+/claim))?',path):
            raise ValueError('not an intake write')
        req=urllib.request.Request(self.url+path,headers=headers,method=method,
            data=None if body is None else json.dumps(body).encode())
        with self.client.open(req,timeout=15) as res:
            return json.loads(res.read() or b'{}')
    def recent(self):
        since=stamp(self.cfg['since']).isoformat()
        sql="""WITH e AS (
          SELECT machine_id,session_id,at,id,CASE WHEN text ~ '^[[:space:]]*<' THEN '' ELSE left(text,600) END AS snippet,
            row_number() OVER (PARTITION BY machine_id,session_id ORDER BY at DESC,id DESC) AS rn,
            count(*) OVER (PARTITION BY machine_id,session_id) AS n
          FROM owner_utterances WHERE source IN ('owner_typed','owner_app') AND at >= :'since'
          AND length(trim(text)) > 0 AND text !~ '^(# AGENTS[.]md|This is an automated|Another language model started)'
        ) SELECT json_build_object('mid',machine_id,'sid',session_id,'id',id::text,'at',at,'snippet',snippet,'n',n)
          FROM e WHERE rn<=12 ORDER BY at DESC,id DESC;"""
        result=subprocess.run(['psql','-XAtq','-v','ON_ERROR_STOP=1','-v','since='+since],
            input=sql,text=True,timeout=20,capture_output=True,env=self.env,check=True)
        grouped={}
        for raw in result.stdout.splitlines():
            r=json.loads(raw)
            k=(r['mid'],r['sid'])
            if r['mid'] not in self.cfg['machines'] or not all(SAFE_ID.fullmatch(x) and x not in ('.','..') for x in k):
                continue
            if not r['snippet'] and '/'.join(k) not in self.cfg.get('titles',{}):
                continue
            data=grouped.setdefault(k,{'machine':r['mid'],'session':r['sid'],'count':r['n'],'version':1,'events':[]})
            data['events'].append({'id':r['id'],'at':r['at'],'excerpt':clipped(r['snippet']) or self.cfg['hidden']})
        return grouped

def eligible(s,manager):
    return s.get('manager',manager)==manager and s.get('agent') in ('claude','codex','agy','opencode','pi') and not any(
        s.get(x) for x in ('assistant','deleted','archived','is_subagent','parent_session_id','folded_under',
                            'starting','awaiting_first_message','start_error','started_by_persona'))

def reference_only(session):
    # Older peers can mark a session offline without a read-only reason.
    return bool(session.get('read_only_reason') or session.get('status') == 'offline'
                or session.get('state') == 'offline')

def index(todos,manager):
    links={}; used=set()
    for t in todos:
        if t.get('manager',manager)!=manager:continue
        for a in t.get('agents') or []:
            k=a.get('machine_id'),a.get('session_id')
            used.add(k)
            if not (a.get('released_at') or a.get('dismissed_at') or t.get('done_at') or t.get('cancelled_at')):
                links.setdefault(k,set()).add(t['id'])
    return links,used

def sync(hub,state,path,write=False):
    cfg=hub.cfg
    scope=cfg['manager']
    caps=hub.api('tasks/agent-binding/capabilities')
    if caps.get('manager')!=scope or caps.get('bind_if_unlinked') is not True:
        raise RuntimeError('capability not confirmed')
    raw=hub.api('sessions')
    if raw.get('has_more'):raise RuntimeError('partial inventory')
    sessions={(s['machine_id'],s['session_id']):s for s in raw['sessions'] if eligible(s,scope)}
    links,used=index(hub.api('todos')['todos'],scope)
    stats=dict(seen=0,unchanged=0,adopted=0,created=0,claimed=0,tracked=0,reference=0,skipped=0,errors=[])
    for k,data in hub.recent().items():
        mid,sid=k
        name=mid+'/'+sid
        s=sessions.get(k)
        if not s or name in cfg.get('exclude',[]) or (name not in cfg.get('titles',{}) and re.match(r'^(botmux |\[automated\])',s.get('title') or '',re.I)):
            stats['skipped']+=1
            continue
        stats['seen']+=1
        newest=data['events'][0]
        rev=newest['id']
        bound=links.get(k,set())
        prior=state.get(name,{})
        if len(bound)>1:
            # The session can carry several jobs. Never guess which one owns
            # a question. The outcome reader can route an explicit reference
            # to one of these live jobs without rebinding the conversation.
            if not all(SAFE_ID.fullmatch(x) and x not in ('.','..') for x in bound):
                stats['errors'].append([sid[:8],'invalid_owner']);continue
            shared={'sources':sorted(bound),'rev':rev,'count':data['count']}
            if prior==shared:
                stats['unchanged']+=1
            elif write:
                state[name]=shared
                save(path,state)
                stats['reference']+=1
            continue
        tid=next(iter(bound),None)
        if tid and prior.get('tid')==tid and prior.get('rev')==rev and prior.get('claimed'):
            stats['unchanged']+=1;continue
        if not tid and (prior.get('claimed') or prior.get('sources') or k in used):
            # A manual unlink, retirement or closure is authoritative.
            stats['skipped']+=1;continue
        readonly = reference_only(s)
        if not write:
            print('plan',mid,sid[:10],data['count'],'existing' if tid or prior.get('tid') else 'new','reference' if readonly else 'claim')
            continue
        try:
            if not tid:
                tid=prior.get('tid')
                if prior.get('readonly') and readonly and prior.get('rev')==rev:
                    stats['unchanged']+=1;continue
            if not tid:
                # The immutable operation and payload survive a crash or lost acknowledgement.
                if not prior:
                    title=cfg.get('titles',{}).get(name) or clipped(s.get('title'))[:70] or cfg['fallback']+' '+sid[:8]
                    prior=state[name]={'op':op('intake',scope,mid,sid,rev),'title':title}
                    save(path,state)
                t=hub.api('tasks','POST',{'title':prior['title'],'notes':cfg['notes']},prior['op'])['task']
                if t['manager']!=scope or t.get('done_at') or t['title']!=prior['title']:raise ValueError('create mismatch')
                tid=t['id'];prior['tid']=tid;save(path,state)
                stats['created']+=1
            if not SAFE_ID.fullmatch(tid):raise ValueError('invalid task')
            base='tasks/'+tid
            detail=hub.api(base)
            task=detail['task']
            if task['id']!=tid or task['manager']!=scope or task.get('done_at') or task.get('cancelled_at'):
                stats['skipped']+=1;continue
            ref='owner_thread:'+mid+':'+sid
            old=next((x for x in detail.get('links')or[] if x.get('kind')=='owner_thread' and x.get('external_ref')==ref),None)
            if old and old.get('role')!='context':raise ValueError('reference role changed')
            # A fully checkpointed context disappeared. Honor removal before
            # updating the link or claiming a formerly read-only conversation.
            if not old and prior.get('tid')==tid and prior.get('rev') is not None:
                stats['skipped']+=1;continue
            if not bound and not readonly:
                res=hub.api(base+'/agents/'+mid+'/'+sid+'/claim','PUT',{},op('claim',scope,tid,mid,sid))
                if not res.get('ok'):raise RuntimeError('claim not acknowledged')
                verify=hub.api(base)['task']
                active,_=index([verify],scope)
                if active.get(k)!={tid}:raise RuntimeError('claim not visible')
                bound={tid};stats['claimed']+=1
            payload={'kind':'owner_thread','external_ref':ref,'role':'context','label':cfg['label']+' · '+mid,'meta':data}
            if old:payload['id']=old['id']
            if not old or old.get('meta')!=data:
                saved=hub.api(base+'/links','PUT' if old else 'POST',payload,op('record',scope,tid,mid,sid,rev))['link']
                if saved['external_ref']!=ref or saved.get('meta')!=data:raise RuntimeError('reference not verified')
            if not prior:stats['adopted']+=1
            state[name]={'tid':tid,'rev':rev,'claimed':bool(bound),'readonly':not bool(bound),'count':data['count']}
            save(path,state)
            stats['tracked']+=1
            if not bound:stats['reference']+=1
        except (OSError,KeyError,RuntimeError,ValueError,TypeError) as ex:
            stats['errors'].append([sid[:8],type(ex).__name__,getattr(ex,'code',None)])
    return stats

def main():
    p=argparse.ArgumentParser()
    p.add_argument('config',type=Path);p.add_argument('--apply',action='store_true')
    p.add_argument('--trigger',choices=['timer','event','reconnect','startup'],default='timer')
    args=p.parse_args()
    os.umask(0o077)
    root=args.config.resolve().parent
    cfg=json.loads(args.config.read_text())
    with (root/'intake.lock').open('a') as fd:
        try:fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except BlockingIOError:return
        path=root/'checkpoint.json'
        state=json.loads(path.read_text()) if path.exists() else {}
        hub=Hub(cfg)
        stats=sync(hub,state,path,args.apply)
        if cfg.get('reviews',{}).get('enabled'):
            # Python -I deliberately omits the script directory from sys.path.
            # Only import the operator-installed sibling, never a user path.
            import importlib.util
            spec=importlib.util.spec_from_file_location('workbench_outcomes',Path(__file__).resolve().with_name('outcomes.py'))
            outcomes=importlib.util.module_from_spec(spec)
            spec.loader.exec_module(outcomes)
            receipts=root/'outcomes.json'
            review_state=json.loads(receipts.read_text()) if receipts.exists() else {}
            handoffs=root/'backfill.json'
            seeds=json.loads(handoffs.read_text()) if handoffs.exists() else []
            try:
                engine=None
                opts=cfg.get('semantic',{})
                if args.apply and opts.get('mode') in ('live','shadow'):
                    sys.path.insert(0,str(Path(__file__).resolve().parent))
                    import semantic
                    path_sem=root/('semantic.json' if opts['mode']=='live' else 'shadow.json')
                    semantic_state=json.loads(path_sem.read_text()) if path_sem.exists() else {}
                    engine=semantic.Engine(hub,opts,semantic_state,lambda:save(path_sem,semantic_state),
                                           outcomes,write=True,trigger=args.trigger)
                stats['reviews']=outcomes.scan(hub,state,review_state,lambda:save(receipts,review_state),
                                               seeds,write=args.apply,engine=engine)
                if engine:stats['semantic']=engine.summary()
                stats['errors'].extend(stats['reviews']['errors'])
            except Exception as exc:
                stats['errors'].append(['outcomes',type(exc).__name__,getattr(exc,'code',None)])
        stats['checked_at']=dt.datetime.now(UTC).isoformat()
        if args.apply:save(root/'health.json',stats)
        print(json.dumps(stats))
        if stats['errors']:sys.exit(2)
if __name__=='__main__': main()
