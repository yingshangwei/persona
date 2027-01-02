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
    def test_preserve_readable_markdown_and_hide_internal_metadata(self):
        table='**Summary**\n\n| Mode | Choice |\n|---|---|\n| One | Two |\n\n- A\n  - B'
        source=table+'\n<oai-mem-citation>\nhidden\n</oai-mem-citation>\n~~~\nhidden\n~~~'
        self.assertEqual(o.excerpt(source,1100),table)
        self.assertNotIn('One',o.excerpt(table,table.index('Two')))
    def test_source_labels_distinguish_capture_from_backfill(self):
        self.hub.rows=events(1,'[delivery] Review this response')
        self.assertEqual(1,self.scan()['published'])
        self.assertEqual('excerpt',self.hub.links['todo_0'][0]['meta']['content'])
        seed=dict(key='2'*32,kind='delivery',at=WHEN,title='Imported',notes='Summary')
        self.assertEqual(1,self.scan(seeds=[seed])['published'])
        self.assertEqual('curated',self.hub.links['todo_1'][0]['meta']['content'])
    def setUp(self):
        self.hub=Hub();self.state={}
        self.clock=dt.datetime(2027,1,1,9,30,tzinfo=o.UTC)
    def scan(self,seeds=(),rows=(),write=True):
        with patch.object(o,'native_rows',return_value=rows):
            return o.scan(self.hub,TRACKED,self.state,lambda:None,seeds,write=write,now=self.clock)
    def test_two_live_jobs_finish_reverse_order_without_cross_claim(self):
        self.hub.tasks['todo_other']=dict(id='todo_other',manager='assistant',agents=[SOURCE],title='Other',phase='working')
        shared={SESSION:dict(sources=['todo_parent','todo_other'],rev='r1')}
        self.hub.rows=events(1,'[delivery] todo_other Results of second job')[:1]
        with patch.object(o,'native_rows',return_value=[]):
            run=lambda:o.scan(self.hub,shared,self.state,lambda:None,write=True,now=self.clock)
            self.assertEqual(run()['published'],1)
            self.hub.rows+=events(3,'[delivery] todo_parent First job finished\n[decision] Choose a date')
            self.hub.sessions[0]['updated_at']='2027-01-01T09:02:00Z'
            self.assertEqual(run()['published'],2)
            self.assertEqual(run()['published'],0)
        self.assertEqual([self.hub.tasks['todo_'+str(i)].get('part_of') for i in range(3)],
                         ['todo_other','todo_parent',None])
        self.assertEqual(self.hub.links['todo_2'][0]['meta']['session'],'first')
        self.assertTrue(all(self.hub.tasks[t]['phase']=='working' for t in ('todo_parent','todo_other')))
    def test_explicit_reference_cannot_attach_to_unrelated_task(self):
        self.hub.rows=events(1,'[result] todo_foreign Test report')
        self.assertEqual(1,self.scan()['published'])
        self.assertNotIn('part_of',self.hub.tasks['todo_0'])
        self.assertNotIn('parent',self.hub.links['todo_0'][0]['meta'])
    def test_list_can_contain_two_deliverables_a_question_and_one_pending_job(self):
        self.hub.rows=events(1,'Work report\n- Report B completed\n- Report A still running\n- Patch C verified\n- Please confirm the date')
        self.assertEqual(self.scan()['published'],3)
        self.assertEqual([self.hub.tasks['todo_'+str(i)]['waiting_kind'] for i in range(3)],
                         ['owner_action','owner_action','owner_decision'])
        self.assertTrue(all('running' not in self.hub.tasks[id]['notes'] for id in self.hub.created.values()))
    def test_new_short_result_while_another_job_remains_in_progress(self):
        self.hub.rows=events(3,'- B 已完成，见附表\n- A 还在跑，核实后再同步。')
        self.assertEqual(self.scan()['published'],1)
        self.assertEqual('B 已完成，见附表',self.hub.tasks['todo_0']['notes'])
    def test_progress_with_false_positives_is_not_a_delivery(self):
        self.hub.rows=events(1,'Work not completed. Still checking.')+events(3,'已提交查询，还在等数据。')
        self.assertEqual(self.scan()['published'],0)
    def test_distinct_decision_after_a_delivery(self):
        self.hub.rows=events(1,'报告已完成，数据已核对。'+'\n\n**需要你确认** 下一步是否发布。')
        self.assertEqual(self.scan()['published'],2)
        self.assertEqual(['owner_action','owner_decision'],[self.hub.tasks['todo_'+str(n)]['waiting_kind'] for n in range(2)])
        self.assertNotIn('发布',self.hub.tasks['todo_0']['notes'])
    def test_finished_study_can_note_missing_field_test(self):
        self.hub.rows=events(1,'最终建议优先用已安装的工具。'+('我核对了代码和本机设置，暂时还没有完成特定设备上的实测。'*3))
        self.assertEqual(self.scan()['published'],1)
    def test_fenced_examples_never_emit_declared_receipts(self):
        self.hub.rows=events(1,'~~~\n[delivery] example\n[decision] example\n~~~')
        self.assertEqual(self.scan()['published'],0)
    def test_status_only_during_review(self):
        self.hub.rows=events(1,'还在复判，最终结论回来后再汇报。'+'还在检查另一份材料。'*10)
        self.assertEqual(self.scan()['published'],0)
    def test_counts_in_an_explanation_do_not_request_a_second_decision(self):
        self.hub.rows=events(1,'功能对比已完成。\n- 在列表里，你关注的是 8 份成果和需要你决定的 10 件事情。')
        self.assertEqual(self.scan()['published'],1)
        self.assertEqual(self.hub.tasks['todo_0']['waiting_kind'],'owner_action')
        for text in ['需要你决定的 2 件事如下','列表里显示需要你决定的 2 件事，请回复是否同意。','请你确认是否保留原列？']:
            self.assertTrue(any(o.prompts(text)))
    def test_title_fallback_never_exposes_hidden_secrets(self):
        self.hub.tasks['todo_parent']['title']='secret hidden'
        self.hub.rows=events(3,'[delivery] password=example')
        self.assertEqual(self.scan()['published'],1)
        self.assertNotIn('secret',self.hub.tasks['todo_0']['title'])
        self.assertEqual(self.hub.tasks['todo_0']['notes'],LABELS['hidden'])
    def test_later_turn_is_a_fresh_version_even_if_older_receipt_was_read(self):
        self.hub.rows=events(1,'[delivery] Updated report')
        self.scan()
        self.hub.tasks['todo_0']['done_at']=WHEN
        self.hub.rows+=events(3,'[delivery] Updated report')
        self.clock+=dt.timedelta(minutes=8)
        self.assertEqual(self.scan()['published'],1)
        self.assertEqual(self.hub.tasks['todo_0']['done_at'],WHEN)
        self.assertFalse(self.hub.tasks['todo_1'].get('done_at'))
    def test_legacy_native_rows_with_null_types_are_included(self):
        self.hub.env={}
        with patch.object(o.subprocess,'run') as run:
            run.return_value.stdout=''
            o.native_rows(self.hub,self.clock)
            self.assertIn("coalesce(t.item_type,'task') <> 'personal'",run.call_args.kwargs['input'])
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
    def test_explanation_of_routing_is_one_whole_review(self):
        body=('下面是识别分类的说明，所有例子都只是文字。\n\n'
              '- 出现“已完成”“已上线”，通常识别成交付。\n'
              '- 出现“需要你确认”“请你决定”，通常识别为决策。\n'
              '- 出现“还在跑”会过滤部分进度汇报。\n\n'
              '## 其余问题\n对比表和结论应该留在同一张审阅卡里。')
        for example in (body,body.replace('“','').replace('”',''),body.replace('“','"').replace('”','"')):
            records=list(o.direct_results('assistant',SESSION,'Title',events(1,example),LABELS))
            self.assertEqual(len(records),1)
            self.assertEqual(records[0]['kind'],'delivery')
            self.assertEqual(records[0]['notes'],example)
    def test_example_in_many_formats_cannot_trigger_an_action(self):
        for quote in ['> 请你确认是否上线。','| 请你决定 | 等待回复 |',
                      '“请你决定是否发布”','「需要你确认」只是按钮文案。',
                      chr(96)+'请你确认是否发布'+chr(96),'例如：\n[decision] Please confirm the date',
                      'For example:\n[delivery] A\n[decision] B',
                      '如果需要你确认，界面会提示。','- **无需你决定**。']:
            body='说明文档已完成。\n\n'+quote+'\n\n结束语。'
            records=list(o.direct_results('assistant',SESSION,'Title',events(1,body),LABELS))
            self.assertEqual([(v['kind'],v['notes']) for v in records],[('delivery',body)],quote)
    def test_regular_list_and_conclusion_are_not_truncated_to_status_bullets(self):
        body='分析已完成。\n- 数据已验证\n- 文档已生成\n- 另一份材料还在跑\n\n最终建议优先看表格。'
        self.hub.rows=events(1,body)
        self.assertEqual(self.scan()['published'],1)
        self.assertEqual(self.hub.tasks['todo_0']['notes'],body)
    def test_multiple_explicit_jobs_can_finish_in_one_list(self):
        body='- 任务 B 已完成\n- 任务 A 还在跑\n- 任务 C 已验证'
        self.hub.rows=events(1,body)
        self.assertEqual(self.scan()['published'],2)
        self.assertEqual([self.hub.tasks['todo_'+str(n)]['notes']for n in range(2)],
                         ['任务 B 已完成','任务 C 已验证'])
    def test_example_and_a_real_request_have_separate_boundaries(self):
        text='报告已完成。\n示例：“请你决定是否切流”没有要求执行。\n\n请你确认是否增加对照组？'
        self.hub.rows=events(1,text)
        self.assertEqual(self.scan()['published'],2)
        self.assertIn('示例',self.hub.tasks['todo_0']['notes'])
        self.assertEqual(self.hub.tasks['todo_1']['notes'],'请你确认是否增加对照组？')
    def test_legacy_section_overlap_does_not_create_another_review(self):
        legacy=o.REF+o.identity(self.hub.manager,'item','host','first','message-1','section-0')
        self.state['journal']={legacy:dict(id='todo_old',complete=True,at=WHEN)}
        self.hub.rows=events(1,'A report was completed.\n- Notes\n- Findings')
        self.assertEqual(self.scan()['published'],0)
        self.hub.rows+=events(3,'[delivery] New delivery')
        self.clock+=dt.timedelta(minutes=8)
        self.assertEqual(self.scan()['published'],1)
    def test_same_item_explicit_live_marker_can_be_extended(self):
        self.hub.rows=events(1,'[delivery] Report A')[:1]
        self.assertEqual(self.scan()['published'],1)
        self.hub.rows=events(1,'[delivery] Report A\n[delivery] Report B')
        self.clock+=dt.timedelta(minutes=8)
        self.assertEqual(self.scan()['published'],1)
        self.assertEqual(len(self.hub.created),2)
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
        self.assertEqual('task_summary',self.hub.links['todo_0'][0]['meta']['content'])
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
    def test_revision_without_timestamp_change_is_not_skipped(self):
        self.hub.sessions[0]['rev']=7
        self.hub.rows=events(1,'[delivery] First')
        self.assertEqual(self.scan()['published'],1)
        self.hub.sessions[0]['rev']=8
        self.hub.rows+=events(3,'[delivery] Second')
        self.assertEqual(self.scan()['published'],1)
        self.assertEqual(self.scan()['published'],0)
    def test_excludes_older_outputs_and_already_open_native_asks(self):
        self.hub.rows=events(2,'The report is finished','2026-01-01T01:00:00Z')
        self.hub.tasks['todo_sub']=dict(id='todo_sub',manager='assistant',title='Deliverable',phase='done',done_at=WHEN,agents=[],ask={'outcome':'decide'})
        self.assertEqual(0,self.scan(rows=[dict(id='todo_sub',title='X',at=WHEN,epoch=1)])['published'])
