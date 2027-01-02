"""The intake service's model observer. It never replays a task or changes accounts."""
from __future__ import annotations

import collections
import csv
import datetime as dt
import fcntl
import hashlib
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import time

if __package__:
    from . import bridge,capacity_feed,continuity,inference,outcomes
else:
    import bridge,capacity_feed,continuity,inference,outcomes

def gateway_data(settings,op):
    exe=str(Path(settings['cli']).expanduser())
    if not os.path.isabs(exe):raise ValueError('CLI must be installed locally')
    if op=='usage':argv=['usage','--csv','--last','20m']
    elif op=='quota':argv=['quota','--json']
    else:raise ValueError('unknown operation')
    result=subprocess.run([exe,*argv],capture_output=True,check=True,timeout=22,text=True)
    if op=='quota':
        return capacity_feed.local_windows(json.loads(result.stdout),settings['subscriptions'])
    return list(csv.DictReader(io.StringIO(result.stdout)))

def slot_costs(home,settings,now):
    directory=home/'workbench-offers'
    names={m['model']:m['family']for m in settings['models'].values()}
    spent=collections.Counter()
    if directory.exists():
        for p in directory.iterdir():
            if not p.name.isdecimal() or not p.is_file() or p.is_symlink():continue
            if int(p.name)<now-3600:continue
            try:spent[names[json.loads(p.read_text())['model']]]+=1
            except (KeyError,ValueError,OSError):spent['unknown']+=1
    return spent

def recovery_check(settings,alias,client):
    # A direct-only probe is data-free, never an agent turn. Counting success
    # requires a served-model match in subsequent gateway telemetry.
    target=settings['models'][alias]
    probe=target.get('probe')
    if not probe:return False
    options=dict(client)
    options.update(primary=probe,timeout=15)
    try:
        value=inference.Gateway(options).infer('primary','Health check. Return only the JSON object {"ready":true}.',{'probe':True})
        return value=={'ready':True}
    except Exception:return False

def probes(state,cfg,now,client,save):
    if not cfg.get('probes'):return
    if now-state.get('last_probe',0)<60:return
    for name in cfg['models']:
        c=state.get('health',{}).get(name)
        if not c or c['stage']=='ready' or now<c['retry']:continue
        if not cfg['models'][name].get('probe'):continue
        state['last_probe']=now
        c['retry']=now+120
        c['probe_at']=now
        continuity.action(state,now,name,'probe','isolated')
        save()
        ok=recovery_check(cfg,name,client)
        # The response's public model name can be an alias. No release here.
        c['probe_returned']=ok
        if not ok:c['retry']=now+min(3600,120*2**min(4,c['failures']))
        return

def enqueue_notice(state,settings,tag,title,body,now):
    queue=state.setdefault('notifications',{})
    stamp=dt.datetime.fromtimestamp(now,dt.timezone.utc).isoformat()
    key=outcomes.identity('availability',tag,stamp)
    queue.setdefault(key,dict(key=key,title=title,notes=body,at=stamp,kind='delivery',content='task_summary'))

def notices(state,settings,plan,now):
    new=sorted(n for n,c in state['health'].items()if c['stage']!='ready')
    old=state.setdefault('notified',[])
    state.setdefault('held',[])
    state.setdefault('notifications',{})
    messages=settings['messages']
    held=sorted({name for tiers in plan['routes'].values()for name,value in tiers.items()if value.get('hold')})
    if new!=old or held!=state.get('held',[]):
        changed=set(new)-set(old)
        recovered=set(old)-set(new)
        def label(names):
            return ', '.join(settings['models'][name]['title'] for name in sorted(names))
        text=[]
        if new:
            text.append(messages['blocked'].format(models=label(new)))
            for n in new:
                h=state['health'][n]
                text.append('- '+settings['models'][n]['title']+' · '+messages['reasons'][h['why']])
        if held:text.append(messages['held'].format(tiers=', '.join(held)))
        if recovered:text.append(messages['restored'].format(models=label(recovered)))
        if text:
            title=messages['critical'] if held else messages['issue'] if changed or new else messages['normal']
            enqueue_notice(state,settings,'health',title,'\n\n'.join(text+[messages['safety']]),now)
            # Only the owner's pre-bound private inbox can receive a supply alert.
            # A healthy turn is not an excuse to send unrelated status reports.
            direct=settings.get('personal_alert')
            if direct and (changed or held!=state.get('held',[])):
                if held or changed:
                    ident=outcomes.identity('incident',settings['profile'],int(now),held,new)
                    state['direct']={'key':ident,'at':now,'next':now,'attempts':0,
                                     'text':title+'\n\n'+'\n'.join(text)+'\n\n'+direct['footer']}
                else:
                    state.pop('direct',None)
        state.update(notified=new,held=held)

def private_alert(config,incident,*,preview=False):
    cli=str(Path(config['cli']).expanduser())
    if not os.path.isabs(cli):raise ValueError('no client')
    def invoke(args):
        p=subprocess.run([cli,*args],capture_output=True,text=True,check=True,timeout=16)
        return json.loads(p.stdout)
    who=invoke(['auth','status','--json'])
    owner=who['identities']['user']['openId']
    binding=hashlib.sha256((who['appId']+'|'+owner).encode()).hexdigest()
    if (not owner.startswith('ou_') or not who['identities']['bot'].get('available')
        or binding!=config['binding']):raise ValueError('owner binding mismatch')
    args=['im','+messages-send','--as','bot','--user-id',owner,'--text',incident['text'],
          '--idempotency-key',incident['key'],'--format','json']
    result=invoke(args+(['--dry-run']if preview else[]))
    if result.get('ok') is not True and not preview:raise ValueError('unconfirmed notice')
    return result.get('ok') is True

def flush_direct(state,settings,now,save):
    event=state.get('direct')
    if not event:return
    if not state.get('notified') or now-event['at']>=3600:
        state.pop('direct',None)
        return
    if event['next']>now or event['attempts']>=4:return
    event['attempts']+=1
    event['next']=now+60*2**event['attempts']
    save()
    private_alert(settings['personal_alert'],event)
    state['last_alert']=dict(key=event['key'],at=now)
    state.pop('direct',None)
    save()

def flush_notices(state,hub,save):
    # Separate outbox and operation IDs: an outage of the Hub must not lose a notice.
    journal=state.setdefault('notices',{})
    pending=state.setdefault('notifications',{})
    for key,item in list(pending.items())[:4]:
        outcomes.publish(hub,item,journal,save)
        ref=outcomes.REF+key
        if journal.get(ref,{}).get('complete'):
            pending.pop(key,None)
            save()

def safe_sources(state,settings,now):
    cache=state.setdefault('feeds',{})
    for feed in ('subscriptions','pool'):
        old=cache.get(feed,{})
        if now-old.get('attempt',0)<settings.get('feed_interval',300):continue
        try:
            if feed=='pool':
                rows=capacity_feed.pool(settings['pool'])
            else:
                rows=gateway_data(settings,'quota')
            if not rows:raise ValueError('no usable observations')
            cache[feed]=dict(attempt=now,at=now,rows=rows)
        except Exception as exc:
            cache[feed]=dict(attempt=now,error=type(exc).__name__,rows=[])
    return [row for source in cache.values()for row in source.get('rows',[])]

def apply(state,settings,cfg,home,hub,save,*,publish=True,now=None):
    now=int(now or time.time())
    if state.setdefault('manager',hub.manager)!=hub.manager:raise ValueError('manager mismatch')
    if state.setdefault('profile',settings['profile'])!=settings['profile']:raise ValueError('profile changed')
    failed={}
    try:
        rows=gateway_data(settings,'usage')
        continuity.events(state,rows,settings,now)
        state['last_read']=now
    except Exception as e:failed['usage']=type(e).__name__
    readings=safe_sources(state,settings,now)
    for name,meta in state.get('feeds',{}).items():
        if meta.get('error'):failed[name]=meta['error']
    spent=slot_costs(home,settings,now)
    state['low']=continuity.pressure(settings,readings,now)
    score=continuity.calculate(state,settings,readings,now,spent)
    if failed.get('usage') or spent.get('unknown'):score={}
    # One file, one writer. Losing telemetry disables opportunistic promotion.
    plan=continuity.snapshot(state,settings,score,now)
    notices(state,settings,plan,now)
    state.update(updated=now,scores=score,errors=failed,spent=dict(spent))
    save()
    if publish:
        bridge.save(home/'workbench-routing.json',plan)
        try:flush_direct(state,settings,now,save)
        except Exception as exc:failed['private_notice']=type(exc).__name__
        try:flush_notices(state,hub,save)
        except Exception as exc:failed['notice']=type(exc).__name__
        probes(state,settings,now,cfg['semantic'],save)
        save()
    return plan

def tick(file,*,publish=True):
    root=file.parent
    config=json.loads(file.read_text())
    settings=json.loads((root/'continuity-config.json').read_text())
    if not settings.get('enabled'):return
    with (root/'continuity.lock').open('a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        path=root/'continuity-state.json'
        state=json.loads(path.read_text()) if path.exists() else {}
        hub=bridge.Hub(config)
        home=Path(config['home']).expanduser()
        if not home.is_absolute():raise ValueError('invalid home')
        def save():
            if publish:bridge.save(path,state)
        plan=apply(state,settings,config,home,hub,save,publish=publish)
        status=dict(at=state['updated'],errors=state['errors'],pending=len(state['notifications'])+int(bool(state.get('direct'))),
                    blocked_routes=[m for name in state['notified'] for m in settings['models'][name].get('aliases',[])],
                    blocked=state['notified'],held=state['held'],offers=state['scores'],low=state.get('low',[]),
                    loaded={k:len(v['rows']) for k,v in state['feeds'].items()})
        if publish:bridge.save(root/'continuity-health.json',status)
        return status,plan

def run(file,stop):
    sys.path.append(str(file.parent/'quota-libs'))
    while not stop.is_set():
        try:tick(file)
        except Exception as exc:
            try:bridge.save(file.parent/'continuity-health.json',dict(at=int(time.time()),error=type(exc).__name__))
            except OSError:pass
        stop.wait(30)
