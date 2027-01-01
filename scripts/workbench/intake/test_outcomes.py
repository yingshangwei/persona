import copy
import datetime as dt
import json
import unittest
from unittest.mock import patch

if __package__:
    from . import outcomes as o
else:
    import outcomes as o

WHEN='2027-01-01T09:00:00Z'
LABELS=dict(since='2027-01-01T08:55:00Z',decision='Decision',review='Review',label='Evidence',native_note='See details',hidden='Hidden')
SESSION='host/first'
SOURCE=dict(machine_id='host',session_id='first')
TRACKED={SESSION:dict(tid='todo_parent',rev='original-question',claimed=True)}

def events(number,text,at=WHEN):
    return [dict(seq=number,id='message-'+str(number),ts=at,role='assistant',kind='text',text=text),
            dict(seq=number+1,id='end-'+str(number),ts=at,role='system',kind='turn_duration')]

class Hub:
    manager='assistant'
    def __init__(self):
        self.cfg=dict(machines=['host'],reviews=LABELS)
        self.sessions=[dict(**SOURCE,status='working',manager=self.manager,updated_at=WHEN)]
        self.tasks={'todo_parent':dict(id='todo_parent',title='Parent',phase='working',manager=self.manager,agents=[SOURCE])}
        self.links={}
        self.created={}
        self.rows=[]
        self.calls=[]
        self.lose=None
    def api(self,path,method='GET',body=None,key=None):
        self.calls.append((method,path,copy.deepcopy(body)))
        if method=='GET':
            if path=='tasks/agent-binding/capabilities': return dict(manager=self.manager,owner_result_receipts=True)
            if path=='sessions':return dict(sessions=self.sessions)
            if path=='todos':return dict(todos=list(self.tasks.values()))
            if path.startswith('sessions/'+SESSION+'/items?'):
                before=int(path.split('&before_seq=')[-1]) if 'before_seq=' in path else 10**12
                stream=[r for r in self.rows if r['seq']<before]
                return {'items':stream[-3:],'has_more':len(stream)>3}
            if path.startswith('tasks/'):
                tid=path.split('/')[1]
                return dict(task=self.tasks[tid],links=self.links.get(tid,[]))
        if path=='tasks' and method=='POST':
            if key not in self.created:
                tid='todo_'+str(len(self.created))
                self.created[key]=tid
                self.tasks[tid]=dict(body,id=tid,manager=self.manager,agents=[])
            result={'task':self.tasks[self.created[key]]}
        elif method=='POST' and path.endswith('/links'):
            tid=path.split('/')[1]
            assert tid!='todo_parent' and tid in self.tasks
            assert tid not in self.links
            self.links[tid]=[body]
            result=dict(link=body)
        elif method=='PATCH' and path.startswith('tasks/'):
            assert set(body)=={'part_of'}
            self.tasks[path.split('/')[1]].update(body)
            result={}
        else:raise AssertionError('unexpected operation')
        if self.lose==method+':'+path:
            self.lose=None
            raise TimeoutError
        return result

class OutcomeTests(unittest.TestCase):
    def setUp(self):
        self.hub=Hub();self.state={}
        self.clock=dt.datetime(2027,1,1,9,30,tzinfo=o.UTC)
    def scan(self,seeds=(),rows=(),write=True):
        with patch.object(o,'native_rows',return_value=rows):
            return o.scan(self.hub,TRACKED,self.state,lambda:None,seeds,write=write,now=self.clock)
    def test_active_parent_two_out_of_order_results_without_new_user_message(self):
        self.hub.rows=events(1,'[result] B completed before A')
        self.assertEqual(1,self.scan()['published'])
        self.hub.rows+=events(3,'[result] A completed later')
        self.hub.sessions[0]['updated_at']='2027-01-01T09:01:00Z'
        self.assertEqual(1,self.scan()['published'])
        self.assertEqual('working',self.hub.tasks['todo_parent']['phase'])
        self.assertEqual(2,len(self.hub.created))
        for id in self.hub.created.values():
            self.assertEqual('todo_parent',self.hub.tasks[id]['part_of'])
            self.assertEqual('human',self.hub.tasks[id]['audience'])
            self.assertEqual([],self.hub.tasks[id]['agents'])
            self.assertEqual('owner_action',self.hub.tasks[id]['waiting_kind'])
        self.assertEqual(0,self.scan()['published'])
    def test_multiple_products_in_one_response_and_independent_owner_choice(self):
        self.hub.rows=events(1,'[result] One\nDone\n[delivery] Two\nDone\n[decision] Pick one')
        self.assertEqual(3,self.scan()['published'])
        self.assertEqual(1,sum(t.get('waiting_kind')=='owner_decision' for t in self.hub.tasks.values()))
    def test_session_end_never_closes_source_or_creates_a_delivery(self):
        self.hub.sessions[0]['status']='done'
        self.hub.rows=events(1,'Still running. Waiting for more data.')
        self.assertEqual(0,self.scan()['published'])
        self.assertFalse(any(m!='GET' for m,_,_ in self.hub.calls))
    def test_commentary_tool_and_partial_text_not_promoted(self):
        self.hub.rows=events(1,'The previous run completed. Now checking.')[:1]
        self.hub.rows+=[dict(kind='tool_use',seq=2,role='assistant',ts=WHEN),dict(seq=3,role='system',kind='turn_duration',ts=WHEN)]
        self.hub.rows+=events(4,'waiting for follow-up')+events(6,'BOTMUX_NO_REPLY')
        self.assertEqual(0,self.scan()['published'])
    def test_gap_overlap_and_manual_close(self):
        self.hub.rows=events(2,'First analysis completed')+events(4,'Second check verified')+events(6,'Another job finished')
        self.assertEqual(3,self.scan()['published'])
        self.hub.tasks['todo_1']['done_at']=WHEN
        self.state['cursors'].clear()
        self.assertEqual(0,self.scan()['published'])
        self.assertEqual(3,len(self.hub.created))
    def test_create_reply_lost(self):
        self.hub.rows=events(1,'The report is completed')
        self.hub.lose='POST:tasks'
        self.assertTrue(self.scan()['errors'])
        self.assertEqual(1,self.scan()['published'])
        self.assertEqual(1,len(self.hub.created))
        self.assertEqual(1,len(self.hub.links))
    def test_link_reply_lost(self):
        self.hub.rows=events(1,'The report is completed')
        self.hub.lose='POST:tasks/todo_0/links'
        self.assertTrue(self.scan()['errors'])
        self.assertEqual(1,self.scan()['published'])
        self.assertEqual(1,len(self.hub.links))
        self.assertEqual(0,self.scan()['published'])
    def test_native_finished_review_no_new_action_or_assignment(self):
        self.hub.tasks['todo_sub']=dict(id='todo_sub',manager='assistant',title='Deliverable',phase='done',done_at=WHEN,agents=[SOURCE])
        row=dict(id='todo_sub',title='Deliverable',at=WHEN,epoch=1)
        self.assertEqual(1,self.scan(rows=[row])['published'])
        self.assertEqual(0,self.scan(rows=[row])['published'])
        self.assertEqual('todo_sub',self.hub.links['todo_0'][0]['meta']['parent'])
        self.assertNotIn('part_of',self.hub.tasks['todo_0'])
        self.assertEqual('done',self.hub.tasks['todo_sub']['phase'])
    def test_unlinked_and_wrong_scope_not_recovered(self):
        self.hub.rows=events(1,'The report is complete and verified')
        self.hub.tasks['todo_parent']['agents']=[]
        self.assertEqual(0,self.scan()['published'])
        self.hub.tasks['todo_parent']['agents']=[SOURCE]
        self.hub.sessions[0]['manager']='other'
        self.assertEqual(0,self.scan()['published'])
    def test_dry_run_keeps_server_unchanged_and_drops_sensitive_text(self):
        self.hub.rows=events(1,'[result] Completed\npassword: example\nhttps://example.test/path')
        self.assertEqual(1,self.scan(write=False)['turns'])
        self.assertFalse(self.hub.created)
        self.state.clear()
        self.scan()
        for term in ['password','example.test']:
            self.assertNotIn(term,json.dumps([self.hub.tasks,self.hub.links,self.state]))
    def test_marker_before_end_is_not_duplicated(self):
        pair=events(3,'[result] Build shipped')
        self.hub.rows=pair[:1]
        self.assertEqual(1,self.scan()['published'])
        self.hub.rows=pair
        self.clock+=dt.timedelta(minutes=10)
        self.assertEqual(0,self.scan()['published'])
    def test_excludes_older_outputs_and_already_open_native_asks(self):
        self.hub.rows=events(2,'The report is finished','2026-01-01T01:00:00Z')
        self.hub.tasks['todo_sub']=dict(id='todo_sub',manager='assistant',title='Deliverable',phase='done',done_at=WHEN,agents=[],ask={'outcome':'decide'})
        self.assertEqual(0,self.scan(rows=[dict(id='todo_sub',title='X',at=WHEN,epoch=1)])['published'])
