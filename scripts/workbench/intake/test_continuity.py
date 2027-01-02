import csv
import datetime as dt
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

if __package__:
    from . import capacity_feed as feed,continuity as c,model_guard as g,inference
    from .test_outcomes import Hub
else:
    import capacity_feed as feed,continuity as c,model_guard as g,inference
    from test_outcomes import Hub

NOW=1900000000

def settings():
    candidates=('preferred','alternate','reserve','small')
    return dict(profile='active',machines=['worker','desktop'],upgrade_machines=['worker','desktop'],
        promotions=True,promote=list(candidates[:3]),opportunity_tier='wb_mid',probes=True,
        models={key:dict(title=key,family=key,model=key,served=key,aliases=[key,'alias/'+key],
             provider=key,effort='max',probe=key,subscription=True) for key in candidates},
        tiers={k:dict(base=[dict(model='small',effort='medium')],rank=list(v))for k,v in
               [('wb_hard',candidates[:3]),('wb_mid',('small','reserve')),('light',('small',))]},
        pacing=dict(fresh=1800,paid_overage=False,interval=600,horizon_hours=48,reserve=.15,
                    forecast_weight=1.5,job_reserve=.025,short_job=.07,short_reserve=.20,finish_minutes=35),
        messages=dict(blocked='Affected {models}',held='Wait {tiers}',restored='Restored {models}',
                      critical='Wait for recovery',issue='Supply issue',safety='No replay',normal='Available',
                      reasons={k:k for k in ('balance','auth','rate','transient','quota','substitution')}))

def account(name='preferred',key='one',remaining=.67,hours=10):
    return dict(key=key,family=name,windows={
        'weekly':dict(left=remaining,at=NOW-5,reset=int(NOW+hours*3600)),
        'five_hour':dict(left=.94,at=NOW-5,reset=NOW+9000)})

def sample(stamp,asked='preferred',served='preferred',status=200,why='',changed=False):
    return dict(time=dt.datetime.fromtimestamp(stamp,dt.timezone.utc).isoformat(),request_id='r'+str(stamp),
                provider=served,served_model=served,requested_model='alias/'+asked,status=str(status),
                error='true'if status>=400 else'false',error_message=why,output_tokens='36',
                swapped='true'if changed else 'false')

class GuardTests(unittest.TestCase):
    def setUp(self):
        self.cfg=settings()
        self.state={}
    def read(self,*rows,now=NOW):
        c.events(self.state,rows,self.cfg,now)
    def plan(self,at=NOW):
        return c.snapshot(self.state,self.cfg,{},at)['routes']['worker']
    def score(self,*rows,spent=0):
        return c.calculate(self.state,self.cfg,rows,NOW,{'preferred':spent})

    def test_charge_and_pressure_are_not_the_same(self):
        self.assertEqual('balance',c.error_kind(429,'insufficient_quota'))
        self.assertEqual('rate',c.error_kind(429,'rate limit'))
        self.assertEqual('auth',c.error_kind(401,''))
        self.assertEqual('transient',c.error_kind(529,''))
        self.assertEqual(90,c.delay_hint('retry-after: 90'))
        self.assertEqual(4,c.delay_hint('retry-after: 3500 ms'))
        self.assertEqual(120,c.delay_hint('retry after 2m'))
        for code,msg in [(400,'invalid tool'),(403,'forbidden'),(429,'safety refusal'),(413,'context window'),(499,'')]:
            self.assertEqual('',c.error_kind(code,msg))

    def test_429_and_explicit_retry_boundary(self):
        self.read(sample(NOW,status=429,why='retry-after: 360'))
        self.assertEqual(c.circuit(self.state,'preferred')['retry'],NOW+360)
        self.assertEqual([x['model'] for x in self.plan()['wb_hard']['choices']],['alternate','reserve'])
        with patch.object(g,'recovery_check') as check:
            g.probes(self.state,self.cfg,NOW+359,{},lambda:None)
            check.assert_not_called()
            g.probes(self.state,self.cfg,NOW+360,{},lambda:None)
            g.probes(self.state,self.cfg,NOW+360,{},lambda:None)
            check.assert_called_once()
        self.assertEqual(self.plan(NOW+365)['wb_hard']['choices'][0]['model'],'alternate')

    def test_two_transients_and_no_amplification(self):
        event=sample(NOW,status=503)
        self.read(event,event)
        self.assertEqual(c.circuit(self.state,'preferred')['stage'],'ready')
        self.read(sample(NOW+3,status=503),now=NOW+4)
        self.assertEqual(self.plan(NOW+5)['wb_hard']['choices'][0]['model'],'alternate')
        self.assertEqual(c.circuit(self.state,'preferred')['failures'],2)

    def test_real_provider_match_required_across_restart(self):
        self.read(sample(NOW,status=429))
        self.read(sample(NOW+100,served='alternate',changed=True),now=NOW+100)
        h=c.circuit(self.state,'preferred')
        self.assertEqual(h['stage'],'blocked')
        self.assertEqual(h['hits'],0)
        self.read(sample(NOW+400),now=NOW+401)
        self.assertEqual(h['stage'],'verifying')
        self.state=json.loads(json.dumps(self.state))
        self.read(sample(NOW+400),sample(NOW+401,served='not-recorded'),now=NOW+402)
        self.assertEqual(self.plan(NOW+402)['wb_hard']['choices'][0]['model'],'alternate')
        self.read(sample(NOW+465),now=NOW+465)
        self.assertEqual(self.plan(NOW+465)['wb_hard']['choices'][0]['model'],'preferred')
        self.assertEqual(self.state['transitions'][-1]['event'],'restored')

    def test_all_unavailable_no_downgrade_and_idempotent_inbox(self):
        for key in ('preferred','alternate','reserve'):c.block(self.state,key,'balance',NOW)
        plan=c.snapshot(self.state,self.cfg,{},NOW)
        self.assertEqual(plan['routes']['worker']['wb_hard']['choices'],[])
        self.assertGreater(plan['routes']['worker']['wb_hard']['hold'],NOW)
        for _ in range(4):g.notices(self.state,self.cfg,plan,NOW)
        self.assertEqual(len(self.state['notifications']),1)
        hub=Hub()
        hub.lose='POST:tasks'
        with self.assertRaises(TimeoutError):g.flush_notices(self.state,hub,lambda:None)
        g.flush_notices(self.state,hub,lambda:None)
        self.assertFalse(self.state['notifications'])
        self.assertEqual(len(hub.created),1)
        self.assertEqual(hub.tasks['todo_0']['audience'],'human')
        self.assertTrue(all('messages' not in r[1] for r in hub.calls))

    def test_near_reset_only_promotes_real_eligible_work(self):
        s=self.score(account())
        self.assertGreater(s['preferred']['spare'],.39)
        plan=c.snapshot(self.state,self.cfg,s,NOW)
        a=plan['routes']['worker']
        self.assertEqual(a['wb_mid']['offer'],dict(model='preferred',effort='max'))
        self.assertNotIn('offer',a['wb_hard'])
        self.assertNotIn('offer',a['light'])
        self.assertEqual(a['wb_mid']['slot'],plan['routes']['desktop']['wb_mid']['slot'])
        self.cfg['pacing']['paid_overage']=True
        self.assertNotIn('offer',c.snapshot(self.state,self.cfg,s,NOW)['routes']['worker']['wb_mid'])

    def test_pressure_reorders_without_downgrading_or_forcing_a_hold(self):
        scarce=account(remaining=.08)
        self.assertEqual(c.pressure(self.cfg,[scarce,account(key='two')],NOW),[])
        self.state['low']=c.pressure(self.cfg,[scarce],NOW)
        self.assertEqual(self.plan()['wb_hard']['choices'][0]['model'],'alternate')
        self.assertEqual(self.plan()['wb_hard']['choices'][-1]['model'],'preferred')
        self.state['low']=['preferred','alternate','reserve']
        self.assertNotIn('hold',self.plan()['wb_hard'])
        self.assertEqual(self.plan()['wb_hard']['choices'][0]['model'],'preferred')
        self.assertFalse(c.pressure(self.cfg,[scarce],NOW+1900))

    def test_dont_spend_stale_short_weekly_or_specific_reserves(self):
        for w,changes in [('weekly',{'at':NOW-2000}),('weekly',{'reset':NOW-1}),
                           ('weekly',{'left':.12}),('five_hour',{'left':.18}),
                           ('weekly',{'reset':NOW+30}),('weekly',{'reset':NOW+50*3600}),
                           ('weekly',{'at':NOW+500})]:
            row=account();row['windows'][w].update(changes)
            self.assertFalse(self.score(row))
        self.assertFalse(self.score(account(remaining=.26),spent=2))
        self.cfg['models']['preferred']['dedicated']='scoped'
        self.assertFalse(self.score(account()))
        row=account();row['windows']['scoped']=dict(row['windows']['weekly'],left=.05)
        self.assertFalse(self.score(row))
        self.assertFalse(self.score())

    def test_accounts_do_not_add_percentages(self):
        self.assertFalse(self.score(account(key='a',remaining=.16),account(key='b',remaining=.16)))
        self.assertFalse(self.score(account(key='a',remaining=.91),account(key='b',remaining=.12)))
        score=self.score(account(key='one',remaining=.50,hours=8),account(key='two',remaining=.97,hours=26))
        self.assertAlmostEqual(score['preferred']['remaining'],.50)

    def test_recent_burn_overrides_slow_average(self):
        row=account()
        self.state['pace']={'one':[[NOW-3605,.85,row['windows']['weekly']['reset']]]}
        self.assertFalse(self.score(row))

    def test_eligible_subscription_reading_only(self):
        profile={'provider':dict(family='family',names={'weekly':'weekly'})}
        r={'provider':'provider','kind':'subscription','user':'private','readAt':'2026-11-15T13:00:00Z',
           'windows':[dict(name='weekly',remaining=79,resetsAt='2026-11-17T13:00:00Z'),dict(name='weekly',remaining=0,lane='images')]}
        rows=feed.local_windows([dict(r,kind='balance'),dict(r,error='no quota'),r],profile)
        self.assertEqual(len(rows),1)
        self.assertEqual(rows[0]['windows']['weekly']['left'],.79)
        self.assertNotIn('private',json.dumps(rows))

    def test_pool_account_binding_and_masking(self):
        row=dict(provider='pool',account_id='private-id',state='available',
                 windows=[dict(kind='weekly',scope='account',account_id='private-id',used_ratio=.4),
                          dict(kind='five_hour',scope='account',account_id='different',used_ratio=.5)])
        got=feed.mask_windows([row,dict(row,state='disabled')],dict(provider_kind='pool',family='test'))
        self.assertEqual(len(got),1)
        self.assertEqual(list(got[0]['windows']),['weekly'])
        self.assertNotIn('private-id',json.dumps(got))
        self.assertEqual(got[0]['windows']['weekly']['left'],.6)

    def test_expired_guard_never_disables_classification(self):
        with tempfile.TemporaryDirectory() as d:
            p=Path(d)/'status.json'
            self.assertFalse(inference.unavailable(p,'x'))
            p.write_text(json.dumps(dict(at=NOW,blocked_routes=['x'])))
            with patch.object(inference.time,'time',return_value=NOW+10):
                self.assertTrue(inference.unavailable(p,'x'))
            with patch.object(inference.time,'time',return_value=NOW+200):
                self.assertFalse(inference.unavailable(p,'x'))


    def test_alert_is_scoped_to_verified_self(self):
        from unittest.mock import MagicMock
        import hashlib
        options={'cli':'/tmp/client','binding':hashlib.sha256(b'app|ou_self').hexdigest()}
        event=dict(key='attempt',text='Supply status')
        for recipient in ('ou_self','ou_other'):
            data={'appId':'app','identities':{'user':{'openId':recipient},'bot':{'available':True}}}
            with patch.object(g.subprocess,'run',side_effect=[MagicMock(stdout=json.dumps(data)),
                      MagicMock(stdout='{"ok":true,"dry_run":true}')])as cli:
                if recipient!='ou_self':
                    with self.assertRaises(ValueError):g.private_alert(options,event,preview=True)
                    self.assertEqual(cli.call_count,1)
                    continue
                self.assertTrue(g.private_alert(options,event,preview=True))
                args=cli.call_args.args[0]
                self.assertIn('--dry-run',args)
                self.assertNotIn('--chat-id',args)
                self.assertIn('ou_self',args)
                self.assertIn('--idempotency-key',args)

    def test_no_private_duplicates_or_healthy_test_pings(self):
        self.cfg['personal_alert']={'footer':'status'}
        g.notices(self.state,self.cfg,c.snapshot(self.state,self.cfg,{},NOW),NOW)
        self.assertFalse(self.state.get('direct'))
        c.block(self.state,'preferred','rate',NOW)
        plan=c.snapshot(self.state,self.cfg,{},NOW)
        g.notices(self.state,self.cfg,plan,NOW)
        with patch.object(g,'private_alert',side_effect=[TimeoutError(),True]) as delivery:
            with self.assertRaises(TimeoutError):
                g.flush_direct(self.state,self.cfg,NOW,lambda:None)
            key=self.state['direct']['key']
            g.flush_direct(self.state,self.cfg,NOW+5,lambda:None)
            g.flush_direct(self.state,self.cfg,NOW+121,lambda:None)
            g.notices(self.state,self.cfg,plan,NOW+140)
            self.assertFalse(self.state.get('direct'))
            self.assertEqual(self.state['last_alert']['key'],key)
            self.assertEqual(delivery.call_count,2)
