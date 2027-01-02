import copy
import json
import unittest
from unittest.mock import patch,MagicMock
if __package__:
    from . import outcomes, semantic, inference, lead_consult, event_service
    from .test_outcomes import Hub,SOURCE,SESSION,WHEN,TRACKED,events
else:
    import outcomes, semantic, inference, lead_consult, event_service
    from test_outcomes import Hub,SOURCE,SESSION,WHEN,TRACKED,events

def owner(text,i=1):
    return dict(machine='host',session='first',input=str(i),item='request-'+str(i),text=text,ts=WHEN)
def actions(*a):return {'events':[list(e)for e in a]}

class Fake:
    def __init__(self,*answers):
        self.answers=list(answers)
        self.used=[]
    def infer(self,name,prompt,payload):
        self.used.append((name,copy.deepcopy(payload)))
        result=self.answers.pop(0)
        if isinstance(result,Exception):raise result
        return result

class SemanticTests(unittest.TestCase):
    def setUp(self):
        self.hub=Hub()
        self.state={}
        self.opts=dict(mode='live',since='2027-01-01T08:55:00Z',jobs_label='Jobs',delegate=True)
        self.store={}
        self.rows=[]
        self.gw=Fake()

    def run_pass(self):
        engine=semantic.Engine(self.hub,self.opts,self.state,lambda:None,outcomes,gateway=self.gw,write=True)
        self.store['cursors']={}
        with patch.object(semantic,'owner_rows',return_value=self.rows),patch.object(outcomes,'native_rows',return_value=[]):
            result=outcomes.scan(self.hub,TRACKED,self.store,lambda:None,write=True,engine=engine)
        self.assertEqual(result['errors'],[])
        return result

    def test_followup_not_a_new_job_and_reply_is_routed_by_reference(self):
        self.rows=[owner('Prepare report'),owner('Revise chart',2),owner('Use weeks in report',3)]
        self.gw=Fake(actions(('NEW','-','report')),actions(('NEW','-','chart')),
                     actions(('FOLLOW','W1','weeks')),actions(('REVIEW','W2','Chart completed')))
        self.hub.rows=events(1,'Chart completed')
        self.assertEqual(self.run_pass()['published'],1)
        jobs=self.state['threads'][SESSION]['jobs']
        self.assertEqual([j['count']for j in jobs.values()],[2,1])
        self.assertEqual(self.hub.links['todo_0'][0]['meta']['request_item'],'request-2')
        self.assertEqual(self.run_pass()['published'],0)
        self.assertEqual(len(self.gw.used),4)
        self.assertFalse(any('messages'in x[1]for x in self.hub.calls))

    def test_primary_timeout_falls_back_once(self):
        self.gw=Fake(TimeoutError(),actions(('REVIEW','-','analysis')))
        self.hub.rows=events(1,'analysis done')
        self.assertEqual(self.run_pass()['published'],1)
        self.assertEqual([x[0] for x in self.gw.used],['primary','fallback'])
        self.assertEqual(self.hub.links['todo_0'][0]['meta']['classification'],'fallback')
        self.assertEqual(self.run_pass()['published'],0)
        self.assertEqual(len(self.gw.used),2)

    def test_progress_is_recorded_without_a_card(self):
        self.gw=Fake(actions(('PROGRESS','-','Running')))
        self.hub.rows=events(1,'Running')
        self.assertEqual(self.run_pass()['published'],0)
        self.assertEqual(self.state['metrics']['PROGRESS'],1)

    def test_ambiguous_item_does_not_hold_the_next_job_and_consults_once(self):
        self.rows=[owner('Make plan')]
        self.gw=Fake(actions(('NEW','-','plan')),actions(('LEAD','-','')),actions(('REVIEW','W1','Plan delivered')))
        self.hub.rows=events(1,'Something is done')+events(3,'Plan delivered')
        def send(h,source,parents,opts,req,key,stamp,save):
            stamp.update(sent=1000,level='project')
            return True
        with patch.object(lead_consult,'dispatch',side_effect=send) as delegated,patch.object(lead_consult,'read',return_value=None):
            self.assertEqual(self.run_pass()['published'],1)
            self.assertEqual(len(self.state['waiting']),1)
            self.assertEqual(self.run_pass()['published'],0)
            self.assertEqual(delegated.call_count,1)
        with patch.object(lead_consult,'read',return_value=[['PROGRESS','W1','Something']]):
            self.assertEqual(self.run_pass()['published'],0)
        self.assertFalse(self.state['waiting'])
        self.assertEqual(self.state['metrics']['route_lead_project'],1)
        self.assertEqual(len(self.gw.used),3)

    def test_never_grants_approval_or_uses_a_generated_task_id(self):
        self.gw=Fake(actions(('APPROVE','-','Rollout')),actions(('REVIEW','todo_foreign','Rollout')))
        self.hub.rows=events(1,'[delivery] Rollout assessment')
        self.assertEqual(self.run_pass()['published'],1)
        self.assertEqual(self.hub.links['todo_0'][0]['meta']['classification'],'rules_fallback')
        self.assertTrue(all(x[0]=='GET' or x[1] in ('tasks','tasks/todo_0','tasks/todo_0/links')for x in self.hub.calls))

    def test_bad_evidence_and_wrong_speaker_cannot_create_actions(self):
        for bad in [actions(('DECIDE','-','none')),actions(('NEW','W1','ask')),actions(('REVIEW','W1','ask')),
                    actions(('FOLLOW','W2','ask')),actions(('LEAD','-','ask')),{'events':[]},
                    actions(('FOLLOW','W1','missing')),actions(('FOLLOW','W1','ask'),('FOLLOW','W1','ask'))]:
            with self.assertRaises(ValueError):
                inference.validate(bad,{'role':'user','tasks':{'W1':'task'},'text':'ask'})
        with self.assertRaises(ValueError):inference.parse('{"events":[],"events":[]}')

    def test_same_job_can_have_a_review_and_an_independent_choice(self):
        self.rows=[owner('Review my patch')]
        self.gw=Fake(actions(('NEW','-','patch')),actions(('REVIEW','W1','Verified'),('DECIDE','W1','publish?')))
        self.hub.rows=events(1,'Verified\nCan we publish?')
        self.assertEqual(self.run_pass()['published'],2)
        self.assertEqual(self.hub.tasks['todo_0']['notes'],'Verified')
        self.assertEqual(self.hub.tasks['todo_1']['notes'],'Can we publish?')
        self.assertEqual(self.hub.tasks['todo_1']['waiting_kind'],'owner_decision')

    def test_shadow_never_sends_to_a_leader(self):
        self.opts['mode']='shadow'
        self.gw=Fake(actions(('LEAD','-','')))
        self.hub.rows=events(1,'Are we done?')
        with patch.object(lead_consult,'dispatch') as send:
            self.run_pass()
        send.assert_not_called()
        self.assertEqual(self.hub.created,{})

    def test_owner_text_is_not_a_control_and_secrets_are_not_submitted(self):
        self.rows=[owner('Check this\npassword=bad\nhttps://example.test/location\n~~~\nsecret\n~~~')]
        self.gw=Fake(actions(('NEW','-','Check')))
        self.run_pass()
        data=json.dumps([self.gw.used,self.state])
        for value in ['password','example.test','secret']:self.assertNotIn(value,data)
        self.assertFalse(self.hub.created)

    def test_history_indexing_does_not_create_tasks(self):
        self.opts['since']='2027-01-02T00:00:00Z'
        self.hub.cfg['since']='2026-12-31T00:00:00Z'
        tool=Fake({'groups':[1,2,1]})
        with patch.object(semantic,'owner_rows',return_value=[owner('A'),owner('B',2),owner('A again',3)]):
            result=semantic.bootstrap(self.hub,self.state,TRACKED,lambda:None,self.opts,tool)
            self.assertEqual(result['jobs'],2)
            self.assertFalse(semantic.bootstrap(self.hub,self.state,TRACKED,lambda:None,self.opts,tool))
        self.assertFalse(self.hub.created)
        self.assertEqual(tool.used[0][0],'fallback')
        for invalid in [[2],[1,1,2],[True]]:
            with self.assertRaises(ValueError):inference.validate_groups({'groups':invalid},len(invalid))

    def test_retired_card_does_not_reopen_on_reconnect(self):
        self.gw=Fake(actions(('REVIEW','-','Published')))
        self.hub.rows=events(1,'Published')
        self.run_pass()
        self.hub.tasks['todo_0']['done_at']=WHEN
        self.state.clear()
        self.assertEqual(self.run_pass()['published'],0)
        self.assertEqual(len(self.gw.used),1)

    def test_pending_link_recovers_without_a_second_classification(self):
        self.hub.lose='POST:tasks/todo_0/links'
        self.gw=Fake(actions(('REVIEW','-','Delivery')))
        self.hub.rows=events(1,'Delivery')
        with self.assertRaises(AssertionError):self.run_pass()
        self.run_pass()
        self.assertEqual(len(self.gw.used),1)
        self.assertEqual(len(self.hub.created),1)

    def test_other_scope_and_unrelated_events_are_ignored(self):
        self.assertIsNone(event_service.reason({'type':'sessions','machine_id':'outside'},['host']))
        self.assertIsNone(event_service.reason({'type':'items','items':[dict(kind='tool_result')]},['host']))
        self.assertEqual(event_service.reason({'type':'session','session':SOURCE},['host']),'session')
        self.assertEqual(event_service.reason({'type':'revs','machine_id':'host'},['host']),'session')

    def test_lead_must_be_registered_available_and_not_the_source(self):
        h=MagicMock(manager='assistant',cfg={'machines':['host']})
        people=[dict(machine_id='host',session_id=s,assistant=True,status='idle',title=s) for s in ('main','lead','other')]
        info=dict(main='main',leaders=['lead'],conversations=people)
        h.api.side_effect=lambda path:info if path=='assistant' else {'machines':[dict(id='host',online=True)]}
        parents={'todo_1':dict(direction_id='lead')}
        self.assertEqual(lead_consult.target(h,SESSION,parents,{}),('host','lead','project'))
        self.assertEqual(lead_consult.target(h,SESSION,{'todo_2':{}},{}),('host','main','global'))
        people[1]['status']='working'
        self.assertIsNone(lead_consult.target(h,SESSION,parents,{}))
        people[1]['status']='idle'
        self.assertIsNone(lead_consult.target(h,'host/lead',parents,{}))
        people[1]['capabilities']={'stop_cause':'user'}
        self.assertIsNone(lead_consult.target(h,SESSION,parents,{}))

    def test_verified_persona_input_excludes_internal_leader_turns(self):
        self.gw=Fake(actions(('NEW','-','draft')),actions(('REVIEW','W1','Published')))
        self.rows=[dict(owner('Review draft'),session='lead',source='owner_app')]
        app=dict(machine_id='host',session_id='lead',assistant=True,updated_at=WHEN)
        turns=[dict(seq=0,ts=WHEN,id='request-1',role='user',kind='text',text='Review draft')]
        turns+=events(1,'Published')
        turns+=[dict(seq=3,ts=WHEN,id='other',role='user',kind='text',text='Internal workbench routing check')]
        turns+=events(4,'WBCLASS-test Private data')+events(6,'Other automated report')
        original=self.hub.api
        def api(path,*args,**kwargs):
            if path=='assistant':return dict(main='main',leaders=['lead'],conversations=[app])
            if path.startswith('sessions/host/lead/'):return {'items':turns}
            return original(path,*args,**kwargs)
        self.hub.api=api
        self.assertEqual(self.run_pass()['published'],1)
        self.assertEqual(self.hub.links['todo_0'][0]['meta']['session'],'lead')
        self.assertNotIn('part_of',self.hub.tasks['todo_0'])
        self.assertEqual(self.run_pass()['published'],0)
        self.assertEqual(len(self.gw.used),2)

    def test_native_owner_prompt_wins_over_managed_receipt(self):
        self.gw=Fake(actions(('NEW','-','check')))
        self.rows=[dict(owner('check'),session='main',source='owner_app')]
        app=dict(machine_id='host',session_id='main',assistant=True,pending_interactions=1)
        rows=[dict(seq=0,ts=WHEN,id='request-1',role='user',kind='text',text='check')]+events(1,'Approve?')
        orig=self.hub.api
        def api(path,*args,**kwargs):
            if path=='assistant':return dict(main='main',leaders=[],conversations=[app])
            if path.startswith('sessions/host/main/'):return {'items':rows}
            return orig(path,*args,**kwargs)
        self.hub.api=api
        self.assertEqual(self.run_pass()['published'],0)
        self.assertEqual(len(self.gw.used),1)

    def test_recording_one_receipt_never_retires_the_other(self):
        self.gw=Fake(actions(('NEW','-','Report')),actions(('REVIEW','W1','Done'),('DECIDE','W1','Approve?')))
        self.rows=[owner('Report')]
        self.hub.rows=events(1,'Done\nApprove?')
        self.assertEqual(self.run_pass()['published'],2)
        j=next(iter(self.state['threads'][SESSION]['jobs'].values()))
        self.assertEqual(j['status'],'decision')
        self.hub.tasks['todo_1']['done_at']=WHEN
        self.assertEqual(self.run_pass()['published'],0)
        self.assertEqual(j['status'],'delivered')
        self.hub.tasks['todo_0']['done_at']=WHEN
        self.run_pass()
        self.assertEqual(j['status'],'recorded')

    def test_native_review_pointer_does_not_generate_a_second_receipt(self):
        self.hub.tasks['todo_existing']=dict(id='todo_existing',manager='assistant',
            phase='pending_review',supervision={'state':'user_check'})
        runner=semantic.Engine(self.hub,self.opts,{},lambda:None,outcomes)
        msg='[Review](https://example.test/tasks/todo_existing) is pending review'
        self.assertTrue(runner.native_receipt(dict(text=msg)))
        self.assertFalse(runner.native_receipt(dict(text=msg+' Approve release?')))
        self.assertFalse(runner.native_receipt(dict(text=msg+' and todo_another')))
        self.hub.tasks['todo_existing']['manager']='different'
        self.assertFalse(runner.native_receipt(dict(text=msg)))
