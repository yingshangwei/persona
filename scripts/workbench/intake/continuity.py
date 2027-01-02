"""Pure workbench policy. Decisions do not require a working language model."""
from __future__ import annotations
import collections
import datetime as dt
import hashlib
import math
import re

WEEK=7*24*3600
SHORT=5*3600

def error_kind(status,message):
    """Only supply failures can change routes. Authentication and balance are
    distinct from temporary pressure. Never work around a policy or input error."""
    text=message.lower()[:4096]
    if re.search(r'\b(content[_ -]?policy|safety|moderation|model refusal|invalid_request|context_length|context window|prompt is too long|invalid tool|bad schema|permission denied|forbidden|policy violation)\b|上下文过长|内容审核|安全策略',text):return ''
    if re.search(r'insufficient[_ ]quota|billing|insufficient[_ ](balance|credit|funds)|credit balance|payment required|quota exhausted|额度耗尽|余额不足|余额用尽',text) or status==402:return 'balance'
    if status==401 or re.search(r'invalid[_ -]?(api[_ -]?)?key|authentication_error|expired credential|token expired|auth_permanent',text):return 'auth'
    if status in (400,403,405,409,413,422,499):return ''
    if status==429 or re.search(r'rate[_ -]?limit|too many requests|usage limit|resource_exhausted|限流|频率限制',text):return 'rate'
    if status in (408,500,502,503,504,529) or re.search(r'overload|timed? ?out|connection reset|no available upstream|model_unavailable|no available capacity',text):return 'transient'
    return ''

def delay_hint(text):
    m=re.search(r'(?i)retry[-_ ]?after(?:_seconds)?["\s:=]+(\d+(?:\.\d+)?)\s*(ms|s|m|h)?\b',text[:2048])
    if not m:return 0
    return min(WEEK,math.ceil(float(m[1])*{None:1,'ms':.001,'s':1,'m':60,'h':3600}[m[2].lower()if m[2]else None]))

def action(state,now,model,event,why):
    trail=state.setdefault('transitions',[])
    trail.append(dict(at=int(now),model=model,event=event,reason=why))
    del trail[:-160]

def circuit(state,model):
    return state.setdefault('health',{}).setdefault(model,dict(stage='ready',failures=0,hits=0,retry=0))

def block(state,name,reason,now,hint=0):
    c=circuit(state,name)
    if c['stage']=='blocked' and now<c['retry']:
        if hint:c['retry']=max(c['retry'],int(now+hint))
        return
    last=c.get('last_bad',0)
    if c['stage']=='ready' and now-last>150:c['failures']=0
    c.update(failures=c['failures']+1,last_bad=now,hits=0)
    if reason=='transient' and c['failures']<2 and c['stage']=='ready':return
    initial={'auth':1800,'balance':900,'rate':90,'transient':45,'substitution':120,'quota':300}[reason]
    backoff=min(3600,initial*2**min(5,max(0,c['failures']-1)))
    c.update(stage='blocked',retry=int(now+max(backoff,hint)),why=reason)
    action(state,now,name,'blocked',reason)

def succeeded(state,name,now):
    c=circuit(state,name)
    if now<=c.get('last_bad',0):return
    if c['stage']=='ready':
        c.update(failures=0,hits=0,last_good=now)
        return
    if c.get('last_good',0)>=now:return
    c.update(hits=c['hits']+1,last_good=now)
    if c['hits']>=2:
        action(state,now,name,'restored','two verified completions')
        c.update(stage='ready',hits=0,failures=0,retry=0,why='')
    else:
        c.update(stage='verifying',retry=int(now+60))
        action(state,now,name,'verifying','first verified completion')

def events(state,rows,cfg,now):
    """Use the actual served model, not an echoed requested alias. Deduplicate
    observations across overlapping windows and a process restart."""
    seen=state.setdefault('seen',{})
    cutoff=state.setdefault('since',int(now)-300)
    catalog=cfg['models']
    served={(m['provider'],m['served']):name for name,m in catalog.items()}
    requested={alias:name for name,m in catalog.items()for alias in m.get('aliases',[])}
    for row in sorted(rows,key=lambda r:r.get('time','')):
        try:
            when=dt.datetime.fromisoformat(row['time'].replace('Z','+00:00')).timestamp()
            status=int(row.get('status')or 0)
        except (TypeError,KeyError,ValueError):continue
        if not cutoff<=when<=now+5:continue
        rid=row.get('request_id')or row.get('response_id') or str((row.get('time'),row.get('session'),row.get('duration_ms')))
        uid=hashlib.sha256((str(rid)+'|'+row.get('requested_model','')+'|'+row.get('time','')).encode()).hexdigest()[:28]
        if uid in seen:continue
        target=requested.get(row.get('requested_model'))
        actual=served.get((row.get('provider'),row.get('served_model')))
        if not target and not actual:continue
        seen[uid]=int(now)
        state['last_observation']=int(now)
        message=' '.join(str(row.get(k,'')or '') for k in ('error_type','error_message','error'))
        failed=status>=400 or row.get('error')=='true'
        changed=actual and target and actual!=target and not failed
        if changed:
            block(state,target,'substitution',when)
            action(state,when,target,'served_by',actual)
        if failed:
            why=error_kind(status,message)
            # An exhausted group does not establish that every provider failed.
            if why and (actual or target):block(state,actual or target,why,when,delay_hint(message))
        elif actual and 200<=status<300 and str(row.get('output_tokens','0')).isdigit() and int(row['output_tokens'])>0:
            succeeded(state,actual,when)
    state['seen']={k:t for k,t in seen.items()if now-t<7200}

def valid(w,now,duration,max_age):
    if not w or not 0<=w.get('left',-1)<=1 or not -30<=now-w.get('at',0)<=max_age:return False
    delta=w.get('reset',0)-now
    # An unused short window can legitimately be unstarted.
    return (duration==SHORT and not w.get('reset') and w['left']==1) or 0<delta<=duration+600

def eligible(account,model,policy,state,now,spent):
    win=account['windows']
    weekly=win.get('weekly')
    if not valid(weekly,now,WEEK,policy['fresh']):return None
    hours=(weekly['reset']-now)/3600
    if not policy['finish_minutes']/60<=hours<=policy['horizon_hours']:return None
    floor=policy['reserve']
    # Conservative defaults until enough samples for the current window exist.
    per_job=policy['job_reserve']
    short=win.get('five_hour')
    if short or model.get('short_required'):
        if not valid(short,now,SHORT,policy['fresh']):return None
        if short['left']-policy['short_job']*(1+spent)<policy['short_reserve']:return None
    extra=model.get('dedicated')
    if extra:
        specific=win.get(extra)
        if not valid(specific,now,WEEK,policy['fresh']):return None
        if specific['left']-per_job*(1+spent)<floor:return None
    history=state.get('pace',{}).get(account['key'],[])
    old=[v for v in history if v[2]==weekly['reset'] and 1800<=weekly['at']-v[0]<=86400]
    baseline=max(0.0,1-weekly['left'])/max(6,(WEEK-hours*3600)/3600)
    rate=baseline
    if old:
        sample=min(old,key=lambda s:abs(weekly['at']-s[0]-6*3600))
        rate=max(baseline,(sample[1]-weekly['left'])*3600/(weekly['at']-sample[0]))
    # Until activity is measurable, assume at least a full week's linear share.
    forecast=max(1/168,rate)*hours
    spare=weekly['left']-floor-policy['forecast_weight']*forecast-per_job*(1+spent)
    if spare<=0:return None
    return dict(score=round(spare*24/max(hours,1),5),hours=round(hours,2),
                remaining=round(weekly['left'],5),forecast=round(forecast,5),spare=round(spare,5),
                valid_until=min(weekly['reset']-policy['finish_minutes']*60,weekly['at']+policy['fresh'],
                       short['at']+policy['fresh'] if short else weekly['reset'],
                       win[extra]['at']+policy['fresh'] if extra else weekly['reset']))

def calculate(state,cfg,accounts,now,spent):
    """A promotion buys at most one real assignment. Never add percentages
    from two subscriptions, assume a missing balance or select an account."""
    policy=cfg['pacing'];st=state.setdefault('pace',{})
    for a in accounts:
        w=a['windows'].get('weekly')
        if not valid(w,now,WEEK,policy['fresh']):continue
        history=st.setdefault(a['key'],[])
        if not history or w['at']>history[-1][0]:history.append([w['at'],w['left'],w['reset']])
        st[a['key']]=[s for s in history if 0<=now-s[0]<86400][-180:]
    scores={}
    for name in cfg['promote']:
        model=cfg['models'][name];family=model['family']
        if not model.get('subscription') or circuit(state,name)['stage']!='ready':continue
        pool=[a for a in accounts if a['family']==family and a.get('windows',{}).get('weekly')]
        if not pool:continue
        # Disregard unusable windows and decline a bonus if any recent reading
        # is near its floor. Upstream retains exclusive control of routing.
        fresh=[a for a in pool if valid(a['windows'].get('weekly'),now,WEEK,policy['fresh'])]
        if not fresh:continue
        if any(a['windows']['weekly']['left']<=policy['reserve']+policy['job_reserve'] for a in fresh):continue
        short=[a['windows']['five_hour'] for a in fresh if 'five_hour'in a['windows']]
        if any(valid(w,now,SHORT,policy['fresh']) and w['left']<=policy['short_reserve']+policy['short_job'] for w in short):continue
        use=min(pool,key=lambda a:a['windows']['weekly']['reset'] or float('inf'))
        best=eligible(use,model,policy,state,now,spent.get(family,0))
        if best:
            best['score']=round(best['score']*model.get('weight',1),5)
            scores[name]=best
    return scores

def pressure(cfg,accounts,now):
    """Prefer another qualified family only when every visible seat is tight.
    Missing data cannot close a route. Upstream still chooses a seat."""
    policy=cfg['pacing']
    low=[]
    for name,model in cfg['models'].items():
        pool=[a['windows'] for a in accounts if a['family']==model['family']]
        def tight(windows):
            weekly=windows.get('weekly')
            if not valid(weekly,now,WEEK,policy['fresh']):return False
            if weekly['left']<=policy['reserve']:return True
            short=windows.get('five_hour')
            if valid(short,now,SHORT,policy['fresh']) and short['left']<=policy['short_reserve']:return True
            other=windows.get(model.get('dedicated'))
            return bool(valid(other,now,WEEK,policy['fresh']) and other['left']<=policy['reserve'])
        if pool and all(tight(w)for w in pool):low.append(name)
    return low

def snapshot(state,cfg,scores,now):
    stamp=int(now)
    ttl=cfg.get('ttl',100)
    out=dict(version=1,profile=cfg['profile'],generated=stamp,expires=stamp+ttl,routes={})
    catalog=cfg['models']
    def make(name):
        row=catalog[name]
        return {'model':row['model'],'effort':row['effort']}
    for machine in cfg['machines']:
        plan={}
        for tier,lines in cfg['tiers'].items():
            priority=lines['rank']
            healthy=[k for k in priority if circuit(state,k)['stage']=='ready']
            healthy.sort(key=lambda name:name in state.get('low',[]))
            base=lines['base']
            row=dict(base=base,choices=[dict(make(k),effort=lines.get('efforts',{}).get(k,catalog[k]['effort'])) for k in healthy])
            if not healthy:
                retry=min(circuit(state,k)['retry']for k in priority)
                row['hold']=max(stamp+45,min(stamp+900,int(retry)))
            if (tier==cfg['opportunity_tier'] and machine in cfg.get('upgrade_machines',[])
                and scores and healthy and cfg.get('promotions') and cfg['pacing'].get('paid_overage') is False):
                winner=max(scores,key=lambda k:scores[k]['score'])
                evidence=scores[winner]
                gap=cfg['pacing']['interval']
                slot=(stamp//gap)*gap
                limit=min(slot+gap,int(evidence['valid_until']))
                if stamp<limit:
                    row.update(offer=make(winner),slot=slot,until=limit)
            plan[tier]=row
        out['routes'][machine]=plan
    return out
