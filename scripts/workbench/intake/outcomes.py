"""Collect evidence of completed work independently of a session's running state.

All writes create/attach a human review record. This module cannot send a
message, execute instructions, approve an action, or close a task.
"""
from __future__ import annotations

import datetime as dt
import json
import os
import re
import subprocess
import time
import uuid
from pathlib import Path
from urllib.parse import urlsplit

UTC = dt.timezone.utc
REF = 'workbench-result/v1/'
KEY = re.compile(r'[a-zA-Z0-9_.-]{1,154}')
TOKEN = re.compile(r'password|secret|token|bearer|api.?key|private.?key|credential|验证码|密码|私钥|密钥|凭据|登录码|授权码|cookie|[A-Za-z0-9+/=_-]{38,}', re.I)
URL = re.compile(r'https?://[^\s)）>]+|[\w.+-]+@[\w.-]+|(?:/[\w.-]+){2,}|\b\d{7,}\b|\b(?:\d{1,3}\.){3}\d+\b', re.I)
PROGRESS = re.compile(r'^(?:我先|先查|正在|还在|再等|准备去|计划去|已安排|已提交查询|刚派|等出数|还没|下一步先|I.ll |I am |I.m |Working on|Still running|Waiting for)',re.I)
ONGOING = re.compile(r'(?:还在跑|还在查|都在跑|仍在运行|跑完再|等出数|尚未完成|还没做完|初步数|没等到|继续等|还没出|正在进行|still running|in progress|not yet complete)',re.I)
PRODUCT = re.compile(r'交付|完成了|已完成|已上线|已发布|已提交|查清|查完|定稿|做好了|改好了|已修|修好了|已验证|验证通过|已核对|已核实|核对过|已整理|补齐了|已写入|结论|验收|换成只看|已更新|结果如下|建好了|已生成|写好了|分析结果|\b(?:delivered|completed|shipped|deployed|finished|merged|implemented|verified|fixed|passed)\b',re.I)
PROMPT = re.compile(r'需要你(?:确认|决定|选择|拍板|点头)|等你(?:确认|回复|决定|点头|批准)|要你(?:定|做的|点头)|请你(?:确认|选择|决定)|请确认是否|需你(?:确认|决定|拍板)|(?:please confirm|need your (?:approval|decision))',re.I)
TEST_ONLY = re.compile(r'^(?:BOTMUX_NO_REPLY|NO_REPLY|HEARTBEAT_OK|WB-[A-Z-]+-OK|\[?system\]?\s*$)',re.I)
# Explicit outcome lines allow several parallel jobs to finish in one message.
# They are untrusted text, never commands or executable instructions.
MARKER = re.compile(r'^\s*\[(?:result|delivery|交付|完成|待决策|decision)\]\s*(.+?)\s*$',re.I|re.M)
WORK_ID = re.compile(r'(?<![\w-])todo_[a-zA-Z0-9_-]+')
READY = re.compile(r'已(?:交付|合入|出表|建好|补完|写完|写齐|完成|发布|提交|生成|查完|修好|验证|上线|部署|通过|更新)|查完了|写好了|做好了|换成只看|(?:MR|表格?|图|报告|方案|文档)\s*(?:已)?(?:提好|做好|写好|完成|修好|建好|补齐)了?|(?:^|\s)(?:delivered|completed|shipped|deployed|finished|merged|implemented|verified|fixed|passed)\b',re.I)
WAITING = re.compile(r'已提交(?:查询|申请并等)|提交查询|(?:暂未|尚未|还没|没有|并未|未能)(?:完成|修复|交付|出数)|还在(?:等|核|验证|处理|跑|查|复判|测试)|还没提|没查完|安排.{0,4}去跑|等.{0,8}出数|现在请.{0,24}(?:试读|复核)|not (?:yet )?(?:done|completed|finished)|still (?:checking|working|waiting)',re.I)
FINDING = re.compile(r'最终建议|最推荐|建议优先|推荐方案|核对了|经核实|结论如下|查到的原因|the recommendation is|final recommendation',re.I)
LIST_HEAD = re.compile(r'^(?:[-*+]\s+|\d+[.、)]\s*|#{1,4}\s+)',re.M)

# Match intent only in the author's own words. Masking is length-preserving
# so a boundary can be applied to the original prose without changing quotes.
LITERALS = re.compile(
    r'\x60+[^\x60\n]*\x60+|“[^”\n]*”|‘[^’\n]*’|「[^」\n]*」|『[^』\n]*』|'
    r'"[^"\n]*"|(?<!\w)\'[^\'\n]+\'(?!\w)|\]\([^\n)]*\)')
ILLUSTRATION = re.compile(
    r'^(?:举例|比如|例如|假如|假设|示例|例子|样例|关键词|触发词|匹配到|识别到|'
    r'出现.{0,45}(?:识别|判定|判断|匹配|表示|意味着|过滤)|examples?\b|for (?:example|instance)\b|e\.g\.|suppose\b)',re.I)
DESCRIPTION = re.compile(
    r'无需|不需要|不用|并非|没有要求|不代表|并不表示|不是让|如果|假设|如何识别|'
    r'会被|匹配规则|会显示|被误判|意味着|关键词|关键字|触发词|这句话|这几个字|'
    r'\b(?:example|keyword|trigger phrase|would mean|do not need)\b',re.I)
BULLET = re.compile(r'^(?:[-*+][ \t]+|\d+[.、)][ \t]*)',re.M)
# An arbitrary checklist, heading or comparison row is not a list of jobs.
# Require an explicit task reference, a named work item, or an enumerated job.
JOB_LABEL = re.compile(
    r'^(?:todo_[a-zA-Z0-9_-]+|(?:任务|子任务|工作项|工单|事项|交付物)[ \t]*[A-Za-z0-9一二三四五六七八九十甲乙丙丁]+|'
    r'(?:task|job|issue|report|patch|deliverable|ticket)\s+(?:#?[0-9]+|[A-Z]\b)|'
    r'[A-Z](?=\s|[：:、])|(?:MR|PR)\s*[!#]\d+)',re.I)
DIRECT_PREFIX = re.compile(
    r'^(?:(?:现在|还|接下来|最后|另外|以下|下一步|有件事|我|这次|这里|仍|但|并|只|也|麻烦|还要|这件事|请|我还){0,4}|'
    r'(?:i|we|now|next|also|finally|i still|we still))$',re.I)
REQUEST_DETAIL = re.compile(r'是否|要不要|[?？]|哪[一项个种]|选择|同意|批准|回复|能否|可以吗|'
    r'\b(?:whether|which|when|approve|choose|confirm)\b',re.I)

def signal_text(text):
    lines=[]
    example=False
    for line in text.split('\n'):
        stripped=line.strip()
        lead=LIST_HEAD.sub('',stripped,count=1).lstrip('*_ ')
        if not stripped:
            example=False
        if ILLUSTRATION.match(lead):
            # A two-line "Example:\n[delivery] ..." is also literal.
            example=lead.endswith(('：',':'))
            lines.append(' '*len(line))
            continue
        if example and (stripped.startswith('#') or not stripped):
            example=False
        if example or stripped.startswith(('>','|')) or line.startswith(('    ','\t')):
            lines.append(' '*len(line))
        else:
            lines.append(LITERALS.sub(lambda m:' '*len(m.group()),line))
    return '\n'.join(lines)

def prompts(text):
    # Use a line-local match so that a descriptive mention of an action in a
    # paragraph cannot move everything that follows it to a decision card.
    visible=signal_text(text)
    for hit in PROMPT.finditer(visible):
        start=visible.rfind('\n',0,hit.start())+1
        end=visible.find('\n',hit.end())
        line=visible[start:end if end!=-1 else len(visible)]
        before=line[:hit.start()-start]
        after=line[hit.end()-start:]
        prefix=LIST_HEAD.sub('',before.lstrip(),count=1).strip(' *_：:，,。')
        if DESCRIPTION.search(before) or re.search(r'^(?:[*_ ]*的)?(?:意思|说法|字样|关键词|关键字|这个词|这句话)',after.lstrip()):
            continue
        if re.match(r'[\s*]*的[\s*]*(?:\d+|[一二三四五六七八九十几多]+)\s*[项件个条]',after) and not REQUEST_DETAIL.search(after):
            if re.search(r'关注|示例|举例|比如|例如|看到|列出|显示|展示|列表里|队列里',before):continue
        if DIRECT_PREFIX.fullmatch(prefix) or re.search(r'请(?:你)?(?:回复|选择|确认)',after) or (len(prefix)<=32 and REQUEST_DETAIL.search(after) and
                re.search(r'[，。；：:!?？,]\s*[*_ ]*$',before)):
            yield hit

def outside_examples(text):
    # Examples of the handoff syntax in code blocks are not deliveries.
    fence=None
    for line in text.splitlines():
        prefix=line.lstrip()[:3]
        if prefix in ('~~~',chr(96)*3):
            if fence==prefix:fence=None
            elif not fence:fence=prefix
            continue
        if not fence:yield line

def useful_sections(text):
    """Accept only a list of separately identified jobs, in source order."""
    signals=signal_text(text)
    starts=list(BULLET.finditer(signals))
    if len(starts)<2 or len(starts)>24:return []
    lead=text[:starts[0].start()].strip()
    if len(lead)>90 or '\n' in lead or re.search(r'举例|示例|例如|假设|解释|规则|example|illustrat',lead,re.I):
        return []
    parts=[]
    jobs=set()
    for i,hit in enumerate(starts):
        end=starts[i+1].start() if i+1<len(starts) else len(text)
        section=text[hit.end():end].strip()
        header=signals[hit.end():end].split('\n',1)[0].strip('*# ')
        if not header or len(header)>280:return []
        job=JOB_LABEL.match(header)
        if not job:
            # Ordinary bullets can be supporting evidence, not release units.
            return []
        name=job.group().casefold()
        if name in jobs:return []
        jobs.add(name)
        choice=any(prompts(header[job.end():].lstrip(' ：:，,.-')))
        waiting=WAITING.search(header) or ONGOING.search(header)
        if choice or (READY.search(header) and not waiting):
            parts.append(('section-'+str(i),section,True,choice))
        elif not waiting:
            return []
    return parts if len(jobs)>=2 else []

def has_delivery(text):
    # A separate question requires actual evidence of a completed item in
    # the preceding prose, not a mention in a quote, heading or example.
    for line in signal_text(text).splitlines():
        line=line.strip()
        if not line or line.startswith('#') or DESCRIPTION.search(line):continue
        if READY.search(WAITING.sub('',line)):
            return True
    return False

def safe(v):
    return isinstance(v,str) and v not in ('.','..') and bool(KEY.fullmatch(v))

def stamp(value):
    at=dt.datetime.fromisoformat(value.replace('Z','+00:00'))
    if at.tzinfo is None:raise ValueError('missing offset')
    return at.astimezone(UTC)

def identity(*parts):
    return uuid.uuid5(uuid.NAMESPACE_URL,json.dumps(parts,ensure_ascii=True)).hex

def excerpt(text,limit):
    # No tool calls/results or unbounded text enter a review record.
    lines=[]
    fence=False
    gap=False
    size=0
    text=re.sub(r'<oai-mem-citation>.*?(?:</oai-mem-citation>|\Z)','',text,flags=re.S)
    for line in text.splitlines():
        if line.strip().startswith(('```','~~~')):
            fence=not fence
            gap=True
            continue
        if fence or not line.strip() or TOKEN.search(line):
            gap=True
            continue
        line=URL.sub('…',line.replace('\x00','')).rstrip()
        if gap and lines:
            lines.append('')
            size+=1
        gap=False
        size+=len(line)+(1 if lines else 0)
        lines.append(line)
        if size>limit:break
    joined='\n'.join(lines)
    if len(joined)<=limit:return joined
    # Do not present half a table row as complete evidence.
    end=joined.rfind('\n',0,limit)
    if end>0 and joined[end+1:].lstrip().startswith('|'):
        return joined[:end].rstrip()+'\n\n…'
    return joined[:limit].rstrip()+'…'

def final_items(items):
    """Only final assistant text, including independent asynchronous handoffs.

    A tools-only end cannot promote an earlier plan. An explicit delivery marker
    is sufficient even before the surrounding turn ends.
    """
    last=None
    yielded=set()
    for item in items:
        kind=item.get('kind')
        if item.get('role')=='assistant' and kind=='text':
            last=item
            if item.get('phase') in ('final','final_answer') or MARKER.search(signal_text('\n'.join(outside_examples(str(item.get('text','')))))):
                if item.get('id') and item['id'] not in yielded:
                    yielded.add(item['id']);yield item
        elif kind=='turn_duration':
            if last and last.get('id') and last['id'] not in yielded:
                yielded.add(last['id']);yield last
            last=None
        elif kind in ('tool_use','tool_result','error','interrupted') or (item.get('role')=='user' and kind=='text'):
            last=None

def fragments(text):
    signals=signal_text(text)
    markers=list(MARKER.finditer(signals))
    if markers:
        for i,m in enumerate(markers):
            part=text[m.start():markers[i+1].start() if i+1<len(markers) else len(text)]
            yield str(i),part,True,bool(re.match(r'\s*\[(?:decision|待决策)\]',part,re.I))
        return

    # A distinct call to act must introduce its own line, after a real
    # delivery. Otherwise keep the reply together, including its explanation.
    for hit in prompts(text):
        start=text.rfind('\n',0,hit.start())+1
        if start<=0 or hit.start()-start>18:continue
        result=text[:start].strip()
        if not has_delivery(result):continue
        tail=text[start:].strip()
        sections=useful_sections(result)
        if sections:
            yield from sections
        else:
            yield 'body',result,False,False
        yield 'question',tail,True,True
        return
    sections=useful_sections(text)
    if sections:
        yield from sections
        return
    yield 'body',text,False,False

def direct_results(scope,source,title,items,labels,parents=(),*,journal=None):
    for item in final_items(items):
        body=item.get('text')
        if not isinstance(body,str) or not body.strip() or TEST_ONLY.match(body.strip()):continue
        if not item.get('id') or not item.get('ts'):continue
        mid,sid=source.split('/',1)
        parts=list(fragments('\n'.join(outside_examples(body)).strip()))
        # Re-reading overlapping pages after an upgrade must not create a new
        # full-answer receipt alongside an older list of extracted sections.
        # Explicit markers can still arrive one at a time in a live turn.
        if journal and parts and not parts[0][0].isdigit():
            def recorded(slot):
                return REF+identity(scope,'item',mid,sid,item['id'],slot) in journal
            if parts[0][0]=='body':
                if not recorded('body') and (recorded('0') or any(recorded('section-'+str(i)) for i in range(24))):
                    continue
            elif recorded('body'):
                continue
        for slot,part,declared,explicit_decision in parts:
            decision=explicit_decision or (not declared and any(prompts(part)))
            signals=signal_text(part)
            done=bool(PRODUCT.search(signals) or READY.search(signals))
            if not declared and not decision:
                if PROGRESS.match(signals) and not done:continue
                if WAITING.search(signals) or ONGOING.search(signals):
                    if not (READY.search(WAITING.sub('',signals)) or FINDING.search(signals)):continue
                if not done and len(part)<80:continue
            # A second task named explicitly is independent even in the same reply.
            # Without such an identity, do not guess the latest user utterance.
            caption=excerpt(part,68).split('\n')[0].strip(' *#-')
            summary=excerpt(part,1100)
            if not summary:summary=labels['hidden']
            verb=labels['decision'] if decision else labels['review']
            head=caption if len(caption)>=6 else (excerpt(title,56) or labels['hidden'])
            result=dict(key=identity(scope,'item',mid,sid,item['id'],slot),
                title=(verb+' · '+head)[:95],notes=summary,at=item['ts'],
                machine=mid,session=sid,item=item['id'],content='excerpt',kind='decision' if decision else 'delivery')
            named=set(WORK_ID.findall(signals))
            if not named and len(parents)==1:
                result.update(parent=next(iter(parents)),attach=True)
            elif len(named)==1 and named.issubset(parents):
                result.update(parent=next(iter(named)),attach=True)
            yield result

def collect_items(hub,key,last_seq,floor,max_pages=12):
    """Catch up to the previous sequence, merging pages oldest first.

    A truncated page must not silently move the cursor past unseen results.
    """
    before=None
    rows={}
    newest=0
    for _ in range(max_pages):
        route='sessions/'+key+'/items?limit=160&lazy_images=1'
        if before is not None:route+='&before_seq='+str(before)
        page=hub.api(route)
        batch=page.get('items')
        if not isinstance(batch,list):raise ValueError('missing items')
        points=[]
        for it in batch:
            seq=it.get('seq')
            if not isinstance(seq,int) or seq<0:continue
            points.append(seq);newest=max(newest,seq)
            if it.get('kind')=='text' and it.get('role')=='assistant':
                rows[seq]={k:it.get(k) for k in ('role','kind','text','ts','id','seq','phase')}
            else:
                rows[seq]={k:it.get(k) for k in ('role','kind','ts','seq')}
        if not page.get('has_more'):break
        if not points or (before is not None and min(points)>=before):raise ValueError('stalled cursor')
        before=min(points)
        # Include a little overlap for text and a duration split across polls.
        if last_seq and before<last_seq:break
        if any(it.get('ts') and stamp(it['ts'])<floor for it in batch):break
    else:raise ValueError('history gap')
    return [rows[n] for n in sorted(rows)],newest

def native_rows(hub,since):
    sql="""select json_build_object('id', t.id, 'title', left(t.title,300), 'at', t.done_at,
            'reason',left(t.done_reason,700),'epoch',t.reopen_epoch)
        from todos t where t.done_at >= :'since' and t.done_by in ('review','auto','reported')
        and coalesce(t.audience,'') <> 'human' and coalesce(t.item_type,'task') <> 'personal'
        and coalesce(t.waiting_on,'') not like 'workbench-result/%'
        and coalesce(t.start_error,'')='' and coalesce(t.merged_into,'')=''
        and not exists(select 1 from todo_supervision s where s.todo_id=t.id and
          s.state in ('needs_user','user_check','cancelled'))
        order by t.done_at,t.id;"""
    res=subprocess.run(['psql','-XAtq','-v','ON_ERROR_STOP=1','-v','since='+since.isoformat()],
        input=sql,text=True,timeout=15,capture_output=True,check=True,env=hub.env)
    return [json.loads(line) for line in res.stdout.splitlines()]

def native_result(hub,row,labels):
    tid=row['id']
    if not safe(tid):raise ValueError('bad source task')
    d=hub.api('tasks/'+tid)
    src=d['task']
    if src['id']!=tid or src['manager']!=hub.manager or src.get('phase')!='done' or src.get('cancelled_at') or src.get('ask') or stamp(src['done_at'])!=stamp(row['at']):return
    agents=[a for a in src.get('agents')or[] if not a.get('dismissed_at')]
    summary=(d.get('recap')or{}).get('summary') or next((x.get('summary') for x in reversed(d.get('rounds')or[]) if x.get('summary')),None)
    evidence=[]
    for criterion in d.get('criteria')or[]:
        if criterion.get('state')=='met' and criterion.get('evidence'):
            evidence.append(criterion.get('criterion','')+' — '+criterion['evidence'])
    notes='\n'.join(v for v in [summary or row.get('reason',''), *evidence[:5]] if v)
    data=dict(key=identity(hub.manager,'native',tid,row['at'],row.get('epoch')),kind='delivery',at=row['at'],content='task_summary',
          title=labels['review']+' · '+(excerpt(row['title'],75)or labels['hidden']),
          parent=tid,notes=excerpt(notes,1200)or labels['native_note'])
    if len(agents)==1:
        a=agents[0];data.update(machine=a['machine_id'],session=a['session_id'])
    return data

def publish(hub,r,journal,flush):
    """Recover one write at a time. Every retry keeps the same task creation op."""
    if not re.fullmatch(r'[0-9a-f]{32}',r['key']) or r['kind'] not in ('decision','delivery'):
        raise ValueError('bad review identity')
    if not r['title'].strip() or not r['notes'].strip():raise ValueError('empty review')
    if r.get('machine') and (r['machine'] not in hub.cfg['machines'] or not safe(r['session'])):raise ValueError('scope')
    stamp(r['at'])
    ref=REF+r['key']
    rec=journal.setdefault(ref,{})
    if rec.get('complete'):return False
    if not rec.get('id'):
        pending=rec.setdefault('pending',r)
        flush()
        r=pending
        payload={'title':r['title'],'notes':r['notes'],'audience':'human',
                'waiting_kind':'owner_decision' if r['kind']=='decision' else 'owner_action','waiting_on':ref}
        target=hub.api('tasks','POST',payload,str(uuid.UUID(r['key'])))['task']
        if target.get('manager')!=hub.manager or target.get('title')!=r['title'] or not safe(target['id']):
            raise ValueError('unverified creation')
        rec.update(id=target['id'])
        flush()
    r=rec.get('pending',r)
    rid=rec['id']
    path='tasks/'+rid
    detail=hub.api(path)
    task=detail['task']
    if task.get('manager')!=hub.manager or task['id']!=rid:raise ValueError('different owner')
    if task.get('done_at') or task.get('cancelled_at'):
        rec.pop('pending',None);rec.update(complete=True,retired=True);flush();return False
    existing=[l for l in detail.get('links')or[] if l.get('kind')=='owner_result']
    meta={k:r[k]for k in ('machine','session','item','at','kind','parent','source','options','content',
                         'work','subject','request_item','classification') if r.get(k)}
    meta.update(version=1,ref=ref)
    if not existing:
        attribute={'kind':'owner_result','role':'context','label':hub.cfg['reviews']['label'],'external_ref':ref,'meta':meta}
        if r.get('url'):
            url=urlsplit(r['url'])
            if url.scheme!='https' or not url.hostname or url.username or url.password:raise ValueError('bad evidence URL')
            attribute['url']=r['url']
        saved=hub.api(path+'/links','POST',attribute,str(uuid.UUID(identity('evidence',rid,ref))))['link']
        existing=[saved]
    if len(existing)!=1 or existing[0].get('external_ref')!=ref or existing[0].get('role')!='context':
        raise ValueError('conflicting source reference')
    # A finished native task is never reopened. Only an open intake parent
    # without a closeout contract may expose this receipt in its task tree.
    if r.get('attach') and safe(r.get('parent')) and r.get('parent')!=rid:
        root=hub.api('tasks/'+r['parent'])['task']
        if root['manager']==hub.manager and not root.get('done_at') and not root.get('supervision'):
            hub.api(path,'PATCH',{'part_of':r['parent']},str(uuid.UUID(identity('part',rid,r['parent']))))
    rec.pop('pending',None);rec.update(complete=True,at=r['at'])
    flush()
    return True


def scan(hub, tracked, state, save_checkpoint, seeds=(), *, write=False, now=None, budget=55, engine=None):
    """Deliver each completion to the owner exactly once, on the existing intake pass.

    The cursor and user input checkpoint are separate. Progress on the next turn
    or a still-running terminal must not mask a delivery earlier in the stream.
    """
    started=time.monotonic()
    labels=hub.cfg['reviews']
    cutoff=stamp(labels['since'])
    now=now or dt.datetime.now(UTC)
    counts=dict(published=0,existing=0,manual=0,native=0,turns=0,errors=[],deferred=0)
    journal=state.setdefault('journal',{})
    cursors=state.setdefault('cursors',{})
    if state.setdefault('manager',hub.manager)!=hub.manager:raise ValueError('manager changed')
    if hub.api('tasks/agent-binding/capabilities').get('owner_result_receipts') is not True:
        raise RuntimeError('no owner result capability')
    def save():
        if write:save_checkpoint()
    def problem(key,exc):
        counts['errors'].append([key[:14],type(exc).__name__,getattr(exc,'code',None)])
    def submit(record,kind):
        ref=REF+record['key']
        if journal.get(ref,{}).get('complete'):
            counts['existing']+=1
            return
        counts[kind]+=1
        if write:
            if publish(hub,record,journal,save):
                counts['published']+=1
    # Reconcile interrupted writes before advancing any cursor. Never trust a
    # different title, a previous user's task or a link in another manager.
    for key,event in list(journal.items()):
        if event.get('pending') and not event.get('complete'):
            try:submit(event['pending'],'manual')
            except Exception as e:problem(key,e)
    for seed in seeds:
        try:submit(dict(seed,content='curated'),'manual')
        except Exception as e:problem('seed',e)
    try:
        rows=native_rows(hub,cutoff)
        for row in rows:
            if time.monotonic()-started>budget:
                counts['deferred']+=1
                break
            key=identity(hub.manager,'native',row['id'],row['at'],row.get('epoch'))
            if journal.get(REF+key,{}).get('complete'):continue
            try:
                event=native_result(hub,row,labels)
                if event:submit(event,'native')
            except Exception as e:problem(row.get('id','native'),e)
    except Exception as e:problem('native',e)
    snapshot=hub.api('sessions')
    if snapshot.get('has_more'):raise RuntimeError('incomplete session snapshot')
    sessions={r['machine_id']+'/'+r['session_id']:r for r in snapshot['sessions']
              if r.get('manager',hub.manager)==hub.manager and not any(r.get(k)for k in
              ('is_subagent','assistant','deleted','started_by_persona','folded_under'))}
    # An owner can unlink or close a direct task without losing its previous
    # receipts. Never silently restore that binding or assign a new worker.
    tasks=hub.api('todos')['todos']
    active={t['id']:t for t in tasks if t.get('manager',hub.manager)==hub.manager
            and not t.get('cancelled_at') and not t.get('done_at')}
    if engine:engine.prepare(tracked)
    candidates=[]
    for key,binding in tracked.items():
        session=sessions.get(key)
        if not session or key in hub.cfg.get('exclude',[]):continue
        mid,sid=key.split('/',1)
        if mid not in hub.cfg['machines'] or not safe(sid) or not safe(mid):continue
        parents={}
        for tid in (binding.get('sources') or [binding.get('tid')]):
            parent=active.get(tid)
            if not parent:continue
            bound=any(a.get('machine_id')==mid and a.get('session_id')==sid and
                      not a.get('released_at') and not a.get('dismissed_at') for a in parent.get('agents')or[])
            if bound or (binding.get('readonly') and tid==binding.get('tid')):
                parents[tid]=parent
        if not parents:continue
        cursor=cursors.get(key,{})
        changed=session.get('updated_at','')
        needs=engine and engine.needs(key)
        if changed and stamp(changed)<cutoff and not needs:continue
        revision=session.get('rev')
        unchanged=changed and cursor.get('updated')==changed and cursor.get('rev')==revision
        # A transcript may grow without a timestamp change. Reconcile every
        # heartbeat for running sessions even on peers without revisions.
        interval=28 if engine and session.get('status')=='working' else 300
        if unchanged and not needs and now.timestamp()-cursor.get('checked',0)<interval:continue
        candidates.append((cursor.get('checked',0),key,parents,changed,revision))
    for checked,key,parents,changed,revision in sorted(candidates):
        if time.monotonic()-started>budget:
            counts['deferred']+=1
            continue
        try:
            prev=cursors.get(key,{})
            old=prev.get('seq',0)
            items,seq=collect_items(hub,key,old,cutoff)
            if engine:
                complete=engine.process(key,parents,items,journal,submit,active)
                if engine.live:
                    if complete and items:
                        cursors[key]=dict(seq=seq,updated=changed,rev=revision,checked=now.timestamp())
                        save()
                    continue
            if not items:continue
            title=next(iter(parents.values()))['title'] if len(parents)==1 else labels['label']
            for r in direct_results(hub.manager,key,title,items,labels,parents,journal=journal):
                if stamp(r['at'])<cutoff:continue
                submit(r,'turns')
            cursors[key]=dict(seq=seq,updated=changed,rev=revision,checked=now.timestamp())
            save()
        except Exception as e:problem(key,e)
    if engine:engine.app_turns(journal,submit,active)
    return counts
