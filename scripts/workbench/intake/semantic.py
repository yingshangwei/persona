"""Durable classification of owner instructions and assistant completions.

Each conversation is a context boundary. It holds many independent work items;
no classifier response can create a worker, end work or answer an approval.
"""
from __future__ import annotations
import collections
import datetime as dt
import json
from pathlib import Path
import re
import subprocess
import time
import uuid

if __package__:
    from . import inference,lead_consult
else:
    import inference,lead_consult

def identity(*fields):
    return uuid.uuid5(uuid.NAMESPACE_URL,json.dumps(fields,ensure_ascii=True)).hex

def event_key(manager,source,role,item):
    return identity('semantic:v1',manager,source,role,item)

def owner_rows(hub,since):
    # Use owner provenance instead of an arbitrary role=user message in a
    # transcript, which could be a tool, background ping or injected context.
    sql="""SELECT json_build_object('machine',machine_id,'session',session_id,
        'item',coalesce(nullif(item_id,''),'input-'||id::text),'input',id::text,
        'ts',at,'source',source,'text',CASE WHEN length(text)>6400 THEN left(text,4400)||E'\n…\n'||right(text,1900) ELSE text END)
        FROM owner_utterances WHERE source in ('owner_typed','owner_app')
        AND at>=:'since' AND length(trim(text))>0
        AND text !~ '^[[:space:]]*(<|# AGENTS[.]md|This is an automated|Another language model started|Internal workbench routing check)'
        ORDER BY at,id"""
    p=subprocess.run(['psql','-XAtq','-v','ON_ERROR_STOP=1','-v','since='+since.isoformat()],
        input=sql,env=hub.env,capture_output=True,check=True,timeout=15,text=True)
    return [json.loads(line)for line in p.stdout.splitlines()]

def add_job(thread,job,subject,at,parent=None,origin=None):
    if job not in thread['jobs']:
        thread['jobs'][job]={'title':subject[:96],'at':at,'status':'open','count':0}
        if parent:thread['jobs'][job]['parent']=parent
        if origin:thread['jobs'][job]['origin']=origin
    return thread['jobs'][job]

def new_thread():
    return dict(jobs={},recent=[],owner={})

def metrics(state):
    return state.setdefault('metrics',{})

def increment(state,key):
    m=metrics(state)
    m[key]=m.get(key,0)+1

def observed(state,name,started,success):
    elapsed=round((time.monotonic()-started)*1000)
    increment(state,name+'_ok' if success else name+'_failed')
    samples=state.setdefault('durations',{}).setdefault(name,[])
    samples.append(elapsed)
    del samples[:-100]

def bootstrap(hub,state,tracked,save,opts,gateway,*,only=None):
    """Index history in batches without generating approvals or replaying old work."""
    cutoff=dt.datetime.fromisoformat(opts['since'].replace('Z','+00:00'))
    scope=hub.manager
    if state.setdefault('manager',scope)!=scope:raise ValueError('owner changed')
    if state.setdefault('since',opts['since'])!=opts['since']:raise ValueError('invalid epoch')
    threads=state.setdefault('threads',{})
    groups=collections.defaultdict(list)
    for row in owner_rows(hub,dt.datetime.fromisoformat(hub.cfg['since'].replace('Z','+00:00'))):
        source=row['machine']+'/'+row['session']
        if (source not in tracked or source in hub.cfg.get('exclude',[]) or row['machine'] not in hub.cfg['machines'] or
            (only and source not in only) or dt.datetime.fromisoformat(row['ts'].replace('Z','+00:00'))>=cutoff):continue
        text=inference.clean(row['text'],550)
        if text and text!=inference.MASKED:groups[source].append(dict(row,text=text))
    result=collections.Counter()
    for source,events in groups.items():
        if source in threads:continue
        batch=events[-min(48,opts.get('history',20)):]
        subjects={}
        if len(batch)==1:labels=[1]
        else:
            started=time.monotonic()
            try:
                raw=gateway.infer('fallback',inference.HISTORY,[[i,x['text']] for i,x in enumerate(batch,1)])
                labels=inference.validate_groups(raw,len(batch))
                if isinstance(raw.get('subjects'),dict):
                    subjects=raw['subjects']
                observed(state,'history',started,True)
            except Exception:
                observed(state,'history',started,False)
                result['deferred']+=1
                save()
                continue
        thread=new_thread()
        for row,label in zip(batch,labels):
            first=batch[label-1]
            job=identity('job',scope,source,first['item'],0)
            name=inference.clean(subjects.get(str(label)),80)
            if not name or len(name)>60 or inference.MASKED in name:name=first['text']
            w=add_job(thread,job,name,first['ts'],tracked[source].get('tid'),first['item'])
            w.update(status='history',at=row['ts'],count=w['count']+1,latest=row['text'][:180])
            thread['owner'][row['input']]=[job]
            thread['recent'].append(['user',row['text'][:240],[job]])
        thread['recent']=thread['recent'][-6:]
        thread['dirty']=True
        threads[source]=thread
        result.update(sessions=1,messages=len(batch),jobs=len(thread['jobs']))
        save()
    return dict(result)

def context(text,thread,parents,role):
    # The classifier sees short opaque aliases, never writable identifiers.
    jobs=thread['jobs']
    def relevance(k):
        title=jobs[k]['title']
        words=set(re.findall(r'[A-Za-z0-9]{3,}',title.lower()))
        chars=set(re.findall(r'[\u3400-\u9fff]',title))
        return (sum(w in text.lower() for w in words)*4+min(len(chars & set(text)),8),jobs[k]['at'])
    order=sorted(jobs,key=lambda k:jobs[k]['at'],reverse=True)
    candidates=list(dict.fromkeys(order[:5]+sorted(jobs,key=relevance,reverse=True)[:5]))
    keys={'W'+str(i):k for i,k in enumerate(candidates,1)}
    reverse={v:k for k,v in keys.items()}
    tasks={key:[jobs[j]['title'],jobs[j].get('latest',''),jobs[j]['status']]for key,j in keys.items()}
    recent=[[r,excerpt,[reverse[k] for k in assigned if k in reverse]] for r,excerpt,assigned in thread['recent'][-6:]]
    data={'role':role,'scope':[inference.clean(t['title'],80) for t in list(parents.values())[:5]],
          'tasks':tasks,'recent':recent,'text':text}
    return data,keys

def receipt_parts(body,events):
    """The classifier supplies boundaries and labels, not replacement prose."""
    outputs=[e for e in events if e[0] in ('REVIEW','DECIDE')]
    if len(outputs)==1:
        yield outputs[0],body
        return
    for e in outputs:
        evidence=e[2]
        at=body.find(evidence)
        if at<0 or body.count(evidence)!=1:
            yield e,evidence
            continue
        left=body.rfind('\n',0,at)+1
        right=body.find('\n',at+len(evidence))
        span=body[left:right if right>=0 else len(body)].strip()
        yield e,evidence if any(other is not e and other[2] in span for other in outputs) else span

def is_unresolved(events,data):
    if any(e[0]=='LEAD' for e in events):return True
    if len(data['tasks'])>1 and any(k=='-' and op not in ('NEW','PROGRESS') for op,k,_ in events):
        return True
    for op,k,quote in events:
        if op=='REPEAT' and data['tasks'].get(k,[None,None,None])[-1] not in ('delivered','decision','recorded'):
            return True
    return False

class Engine:
    def __init__(self,hub,opts,state,save,module,*,write=False,gateway=None,trigger='timer'):
        if opts['mode'] not in ('live','shadow'):raise ValueError('invalid mode')
        self.hub=hub
        self.opts=opts
        self.live=opts['mode']=='live' and write
        self.write=write
        self.module=module
        self.since=module.stamp(opts['since'])
        self.save=save
        self.state=state
        if state.setdefault('manager',hub.manager)!=hub.manager:raise ValueError('wrong owner')
        if state.setdefault('since',opts['since'])!=opts['since']:raise ValueError('wrong epoch')
        self.threads=state.setdefault('threads',{})
        self.events=state.setdefault('events',{})
        self.queue=state.setdefault('waiting',{})
        self.gateway=gateway or inference.Gateway(opts)
        self.owners=collections.defaultdict(list)
        self.managed={}
        self.stats=collections.Counter()
        self.trigger=trigger
        self.budget=min(32,opts.get('per_pass',8))
        self.started=time.monotonic()
        self.history_ready=False

    def prepare(self,tracked):
        if not self.write and not self.opts.get('observe'):return
        cutoff=self.since
        if 'owner_watermark' in self.state:
            cutoff=max(cutoff,self.module.stamp(self.state['owner_watermark'])-dt.timedelta(hours=2))
        managed=self.state.setdefault('managed',{})
        new_app=collections.defaultdict(list)
        for r in owner_rows(self.hub,cutoff):
            key=r['machine']+'/'+r['session']
            if key in self.hub.cfg.get('exclude',[]) or r['machine'] not in self.hub.cfg['machines']:continue
            event=event_key(self.hub.manager,key,'user',r['item'])
            if event not in self.events:
                msg={'role':'user','kind':'text','ts':r['ts'],'id':r['item'],'input':r['input'],'text':r['text']}
                if key in tracked:self.owners[key].append(msg)
                elif r.get('source')=='owner_app':new_app[key].append(msg)
        if new_app or managed:
            info=self.hub.api('assistant')
            allowed=set(info.get('leaders')or[])|{info.get('main')}
            for s in info.get('conversations')or[]:
                mid,sid=s.get('machine_id'),s.get('session_id')
                if (sid not in allowed or s.get('assistant') is not True or
                    s.get('manager',self.hub.manager)!=self.hub.manager or
                    mid not in self.hub.cfg['machines'] or not self.module.safe(mid) or
                    not self.module.safe(sid) or s.get('archived') or s.get('deleted')):continue
                key=mid+'/'+sid
                if key in tracked or key in self.hub.cfg.get('exclude',[]):continue
                if key in new_app or key in managed:
                    self.owners[key].extend(new_app[key])
                    self.managed[key]=s
        self.history_ready=True

    def app_turns(self,journal,submit,active):
        # A managed session also receives scheduled reports, background relays
        # and our own consultations. Only exact, verified owner item IDs can
        # start a workbench turn. Never claim an assistant as a worker.
        for key,s in self.managed.items():
            if self.budget<=0:break
            progress=self.state['managed'].setdefault(key,{})
            try:
                changed=s.get('updated_at')
                if (not self.needs(key) and progress.get('updated')==changed and
                    progress.get('rev')==s.get('rev') and
                    time.time()-progress.get('checked',0)<(28 if progress.get('open') else 300)):continue
                ids=progress.setdefault('ids',[])
                known=set(ids)|{x['id']for x in self.owners[key]}
                page=self.hub.api('sessions/'+key+'/items?limit=160&lazy_images=1')
                items=page['items'];before=None
                missing=known.difference(row.get('id')for row in items)
                new={x['id']for x in self.owners[key]}
                for _ in range(10):
                    if not page.get('has_more') or not items or not missing.intersection(new):break
                    cursor=min(x['seq']for x in items)
                    if before is not None and cursor>=before:break
                    before=cursor
                    page=self.hub.api('sessions/'+key+'/items?limit=160&lazy_images=1&before_seq='+str(cursor))
                    items=page['items']+items
                    missing.difference_update(row.get('id')for row in page['items'])
                opened=bool(progress.get('open') and progress.get('seq',0)>=items[0]['seq']-1) if items else False
                selected=[]
                confirmed=set()
                for item in items:
                    if item.get('role')=='user' and item.get('kind')=='text':
                        opened=(item.get('id') in known and not item.get('injected') and
                                not str(item.get('text','')).startswith('Internal workbench routing check'))
                        if opened:confirmed.add(item['id'])
                    if opened:
                        if item.get('kind')=='text' and item.get('role')=='assistant' and 'WBCLASS-' in (item.get('text') or ''):continue
                        if item.get('kind')=='text' and item.get('role')=='assistant' and self.native_receipt(item):
                            self.stats['existing_review']+=1
                            continue
                        selected.append(item)
                        if item.get('kind') in ('turn_duration','error','interrupted'):opened=False
                self.owners[key]=[msg for msg in self.owners[key] if msg['id']in confirmed]
                if new-confirmed:self.stats['unconfirmed_owner']+=len(new-confirmed)
                # Keep an independent record of the owner's request, but
                # do not double a native interactive approval in this inbox.
                if s.get('pending_interactions'):selected=[]
                if self.process(key,{},selected,journal,submit,active):
                    ids.extend(x['id']for x in self.owners[key]if x['id'] not in ids)
                    del ids[:-64]
                    progress.update(open=opened,updated=changed,rev=s.get('rev'),checked=time.time(),
                                    seq=items[-1]['seq']if items else 0)
                    self.save()
            except Exception as exc:
                self.stats['app_'+type(exc).__name__]+=1

    def native_receipt(self,item):
        # A leader's pointer to the one existing native review must not
        # become a second approval. Keep independent questions distinct.
        text=item.get('text') or ''
        if not re.search(r'待验收|pending review|awaiting your review|等待验收|验收列表',text,re.I):return False
        if re.search(r'[?？]|请(?:你)?(?:确认是否|决定|选择)|要不要|另一个决定',text):return False
        ids=set(re.findall(r'(?<![\w-])todo_[a-zA-Z0-9_-]{1,150}',text))
        if len(ids)!=1:return False
        tid=next(iter(ids))
        try:t=self.hub.api('tasks/'+tid)['task']
        except Exception:return False
        return (t.get('id')==tid and t.get('manager')==self.hub.manager and
                t.get('phase')=='pending_review' and (t.get('supervision')or{}).get('state')=='user_check')

    def needs(self,key):
        return bool(self.owners.get(key) or self.threads.get(key,{}).get('dirty') or
                    any(v.get('source')==key for v in self.queue.values()))

    def decide(self,request):
        for name in ('primary','fallback'):
            if self.opts.get('continuity_health') and inference.unavailable(self.opts['continuity_health'],self.opts.get(name)):
                self.stats[name+'_blocked']+=1
                continue
            start=time.monotonic()
            try:
                data=self.gateway.infer(name,inference.CONTRACT,request)
                events=inference.validate(data,request)
                observed(self.state,name,start,True)
                self.stats[name]+=1
                return events,name
            except Exception:
                observed(self.state,name,start,False)
                self.stats[name+'_failed']+=1
        return None,'unavailable'

    def consult(self,event,key,parents,request,mapping):
        pending=self.queue.setdefault(event,{'source':key,'time':time.time(),'requested':False})
        if not self.live or not self.opts.get('delegate'):
            self.queue.pop(event,None)
            self.stats['would_consult']+=1
            return None,'uncertain'
        # Never send a second message on an uncertain acknowledgement.
        if not pending.get('sent') and not pending.get('requested'):
            pending.update(request=request,mapping=mapping.copy())
            self.save()
            try:
                if lead_consult.dispatch(self.hub,key,parents,self.opts,request,event,pending,self.save):
                    self.stats['consulted']+=1
            except Exception:
                self.stats['lead_error']+=1
        if pending.get('sent'):
            try:
                answer=lead_consult.read(self.hub,pending,pending['request'])
                if answer and not is_unresolved(answer,pending['request']):
                    mapping.clear()
                    mapping.update(pending['mapping'])
                    self.queue.pop(event,None)
                    self.stats['resolved']+=1
                    return answer,'lead_'+pending['level']
                if answer:
                    self.queue.pop(event,None)
                    return None,'uncertain'
            except Exception:
                self.stats['lead_error']+=1
        if time.time()-pending['time']>self.opts.get('lead_wait',180):
            self.queue.pop(event,None)
            self.stats['lead_timeout']+=1
            return None,'uncertain'
        self.stats['waiting']+=1
        return None,'waiting'

    def work_link(self,key,parents,thread):
        if not self.live or not thread.get('dirty'):return
        mid,sid=key.split('/',1)
        for tid in parents:
            rows=[]
            for job,j in sorted(thread['jobs'].items(),key=lambda pair:pair[1]['at'],reverse=True):
                if j.get('parent')!=tid:continue
                rows.append(dict(id=job,title=j['title'],status=j['status'],at=j['at'],count=j['count'],
                                 latest=j.get('latest',''),origin=j.get('origin','')))
            if not rows:continue
            detail=self.hub.api('tasks/'+tid)
            t=detail['task']
            if t.get('manager')!=self.hub.manager or t['id']!=tid or t.get('done_at') or t.get('cancelled_at'):continue
            # Only annotate a still-linked intake container. Respect a removed context link.
            links=detail.get('links')or[]
            if not any(l.get('kind')=='owner_thread' and l.get('role')=='context' and
                       l.get('external_ref')=='owner_thread:'+mid+':'+sid for l in links):continue
            ref='workbench-jobs/v1/'+identity(self.hub.manager,key)
            old=next((l for l in links if l.get('external_ref')==ref and l.get('kind')=='owner_jobs'),None)
            if old and (old.get('source_extension') or old.get('role')!='context'):raise ValueError('link conflict')
            data=dict(version=1,machine=mid,session=sid,jobs=rows[:16],total=len(rows))
            if old and old.get('meta')==data:continue
            saved_refs=thread.setdefault('linked',{})
            if not old and saved_refs.get(tid):continue
            link=dict(kind='owner_jobs',role='context',label=self.opts['jobs_label'],external_ref=ref,meta=data)
            if old:link['id']=old['id']
            op=identity(tid,ref,json.dumps(data,ensure_ascii=True))
            saved=self.hub.api('tasks/'+tid+'/links','PUT' if old else 'POST',link,str(uuid.UUID(op)))['link']
            if saved.get('external_ref')!=ref or saved.get('meta')!=data:raise ValueError('unverified job link')
            saved_refs[tid]=True
        thread.pop('dirty',None)
        self.save()


    def existing(self,key,item,journal):
        mid,sid=key.split('/',1)
        return any(self.module.REF+identity(self.hub.manager,'item',mid,sid,item,slot) in journal
                   for slot in ['body','question','0']+['section-'+str(i) for i in range(24)])

    def reviewed_jobs(self,key,thread,active):
        for w in thread['jobs'].values():
            pending=w.get('receipts',{})
            if not pending and w.get('receipt'):pending={w['receipt']:w['status']}
            if not pending or w.get('status') not in ('delivered','decision'):continue
            left={tid:kind for tid,kind in pending.items()if tid in active}
            status='decision' if 'decision' in left.values() else 'delivered' if left else 'recorded'
            if status!=w['status'] or left!=pending:
                w.update(status=status,receipts=left)
                w.pop('receipt',None)
                thread['dirty']=True

    def card(self,key,row,job,work,kind,body,slot,parents,route):
        mid,sid=key.split('/',1)
        labels=self.hub.cfg['reviews']
        notes=self.module.excerpt(body,1100) or labels['hidden']
        subject=work.get('title') or self.module.excerpt(body,68).split('\n')[0].strip(' *#-')
        title=labels['decision' if kind=='decision' else 'review']+' · '+(subject or labels['hidden'])
        out=dict(key=identity(self.hub.manager,'item',mid,sid,row['id'],slot),kind=kind,at=row['ts'],
                 title=title[:95],notes=notes,content='excerpt',machine=mid,session=sid,item=row['id'],
                 classification=route)
        if job:
            out['work']=job
            out['subject']=work['title']
            if work.get('origin'):out['request_item']=work['origin']
        parent=work.get('parent') if job else None
        if not parent and len(parents)==1:parent=next(iter(parents))
        if parent in parents:out.update(parent=parent,attach=True)
        return out

    def route(self,key,row,thread,parents,journal):
        event=event_key(self.hub.manager,key,row['role'],row['id'])
        role=row['role']
        if event in self.events:
            return self.events[event].get('pending',[])
        if self.live and role=='assistant' and self.existing(key,row['id'],journal):
            self.stats['known']+=1
            return []
        if self.budget<=0 or time.monotonic()-self.started>48:
            self.stats['deferred']+=1
            return None
        raw=row.get('text','')
        text=inference.clean(raw)
        if not text or text==inference.MASKED or self.module.TEST_ONLY.match(text):
            self.events[event]=dict(at=row['ts'],status='ignored')
            self.save()
            return []
        self.budget-=1
        request,keys=context(text,thread,parents,role)
        if event in self.queue:
            events,route=self.consult(event,key,parents,request,keys)
        else:
            events,route=self.decide(request)
            if events and is_unresolved(events,request):
                events,route=self.consult(event,key,parents,request,keys)
        if route=='waiting':
            self.queue[event].update(item=row['id'],role=role)
            self.save()
            return None
        if events is None:
            # Never invent a binding on failure. Preserve visible intake and
            # keep the old review path working when both providers are down.
            if role=='user':
                events=[['UNRESOLVED','-',text[:64]]]
            elif route=='unavailable':
                events=[]
            else:
                events=[['REVIEW','-',text[:64]]]
        assigned=[]
        job_for={}
        for ev in events:
            op,k,quote=ev
            job=keys.get(k)
            if op in ('NEW','UNRESOLVED'):
                job=identity('job',self.hub.manager,key,row['id'],len(assigned))
                subject=text if len(events)==1 else quote
                add_job(thread,job,subject,row['ts'],next(iter(parents)) if len(parents)==1 else None,row['id'])
            if job and job in thread['jobs']:
                w=thread['jobs'][job]
                w['at']=row['ts']
                if role=='user':
                    w.update(count=w['count']+1,latest=text[:180],status='unresolved' if op=='UNRESOLVED' else 'open')
                elif op in ('REVIEW','DECIDE'):
                    w['status']='delivered' if op=='REVIEW' else 'decision'
                elif op=='PROGRESS' and w.get('status') not in ('delivered','decision'):w['status']='active'
                assigned.append(job)
                job_for[k]=job
                thread['dirty']=True
        if role=='user':
            thread['owner'][row['input']]=assigned
            if len(thread['owner'])>128:thread['owner'].pop(next(iter(thread['owner'])))
        else:
            self.stats['replies']+=1
        cards=[]
        if role=='assistant' and not events:
            fallback=next(iter(parents.values()),{}).get('title') or self.opts['jobs_label']
            cards=list(self.module.direct_results(self.hub.manager,key,fallback,
                       [dict(row,phase='final')],self.hub.cfg['reviews'],parents,journal=journal))
            for card in cards:card['classification']='rules_fallback'
        elif role=='assistant':
            n=collections.Counter()
            for ev,body in receipt_parts(raw,events):
                op,k,quote=ev
                job=job_for.get(k)
                work=thread['jobs'].get(job,{})
                slot='body' if op=='REVIEW' else 'question'
                slotkey=slot if not n[slot] else slot+'-'+str(n[slot])
                n[slot]+=1
                cards.append(self.card(key,row,job,work,'delivery' if op=='REVIEW' else 'decision',body,
                                       slotkey,parents,route))
        thread['recent'].append([role,text[:240],assigned])
        thread['recent']=thread['recent'][-6:]
        record=dict(at=row['ts'],handled=dt.datetime.now(dt.timezone.utc).isoformat(),route=route,role=role,
                    actions=[e[0]for e in events],jobs=assigned,trigger=self.trigger,source=key)
        if self.live and cards:record['pending']=cards
        self.events[event]=record
        for e in events:increment(self.state,e[0])
        increment(self.state,'route_'+route)
        self.stats['events']+=1
        if not self.live:
            baseline=list(self.module.direct_results(self.hub.manager,key,'',
                        [dict(row,phase='final')],self.hub.cfg['reviews'],parents)) if role=='assistant' else []
            record['baseline']=[r['kind']for r in baseline]
            record['proposed']=[c['kind']for c in cards]
        self.save()
        return cards

    def process(self,key,parents,items,journal,submit,active):
        if not self.history_ready:return False
        thread=self.threads.setdefault(key,new_thread())
        self.reviewed_jobs(key,thread,active)
        # A result staged before an interrupted write is resumed even when
        # its item has already rolled out of the transcript window.
        for record in self.events.values():
            if record.get('source')==key and record.get('pending') and self.live:
                self.commit(record,thread,journal,submit)
        batch=list(self.owners.get(key,[]))
        # A busy conversation can roll past a deferred reply while a project
        # lead is considering it. Re-read that exact item, not a later answer.
        waiting={v.get('item') for v in self.queue.values()if v.get('source')==key and v.get('role')=='assistant'}
        seen_ids={v.get('id') for v in items}
        for item in waiting-seen_ids:
            if not item:continue
            from urllib.parse import quote
            try:
                reply=self.hub.api('sessions/'+key+'/items/'+quote(item,safe='')+'/full?strict=1')
                if reply.get('id')==item and reply.get('kind')=='text' and reply.get('role')=='assistant':
                    batch.append(reply)
            except Exception:
                self.stats['deferred_read_error']+=1
        for row in self.module.final_items(items):
            if not row.get('id') or not row.get('ts') or self.module.stamp(row['ts'])<self.since:continue
            if not isinstance(row.get('text'),str) or not row['text'].strip():continue
            if event_key(self.hub.manager,key,'assistant',row['id']) not in self.events:
                batch.append(row)
        complete=True
        batch.sort(key=lambda r:(self.module.stamp(r['ts']),0 if r['role']=='user' else 1))
        for row in batch:
            event=event_key(self.hub.manager,key,row['role'],row['id'])
            if event in self.events:continue
            if self.route(key,row,thread,parents,journal) is None:
                complete=False
                if self.budget<=0:break
                continue
            if self.live and event in self.events:
                self.commit(self.events[event],thread,journal,submit)
        if self.live and parents:self.work_link(key,parents,thread)
        elif not parents:thread.pop('dirty',None)
        return complete

    def commit(self,record,thread,journal,submit):
        for card in record.get('pending',[]):
            submit(card,'turns')
            receipt=journal.get(self.module.REF+card['key'],{})
            if not receipt.get('complete'):raise ValueError('receipt not durable')
            work=thread['jobs'].get(card.get('work'))
            if work and receipt.get('id'):
                opened=work.setdefault('receipts',{})
                opened[receipt['id']]='decision' if card['kind']=='decision' else 'delivered'
                work['status']='decision' if 'decision' in opened.values() else 'delivered'
                thread['dirty']=True
        if record.pop('pending',None):self.save()

    def summary(self):
        return dict(mode=self.opts['mode'],trigger=self.trigger,counts=dict(self.stats),pending=len(self.queue),
                    tracked=len(self.threads),jobs=sum(len(t['jobs'])for t in self.threads.values()),
                    total=dict(metrics(self.state)))
