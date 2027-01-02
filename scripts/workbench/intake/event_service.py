#!/usr/bin/env python3
"""Run the installed intake on Hub invalidations and reconcile on a 30s heartbeat."""
import argparse
import datetime as dt
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import threading
import time
import urllib.parse

here=Path(__file__).resolve().parent
sys.path.insert(0,str(here))
import bridge

def reason(event,machines):
    tag=event.get('type')
    if tag=='hello':return 'reconnect'
    if tag in ('todos','assistant','assistant_conversations'):return 'tasks'
    if tag=='session':return 'session' if (event.get('session')or{}).get('machine_id') in machines else None
    if tag in ('sessions','sessions_list','sessions_delta','revs','items'):
        if event.get('machine_id') and event['machine_id'] not in machines:return None
        if tag=='items' and not any(it.get('kind') in ('text','turn_duration') for it in event.get('items',[])):
            return None
        return 'session'
    return None

def listen(hub,record,wake,done):
    sys.path.insert(0,str(here/'vendor'))
    wait=1
    while not done.is_set():
        ws=None
        try:
            import websocket
            url=urllib.parse.urlsplit(hub.url)
            if url.hostname!='127.0.0.1':raise ValueError('unexpected address')
            ws=websocket.create_connection('ws://'+url.netloc+'/api/v1/ws',
                header=['Authorization: Bearer '+hub.token],timeout=10,
                suppress_origin=True,http_no_proxy=['127.0.0.1'])
            record['connected']=True
            record['connections']+=1
            record.pop('error',None)
            wait=1
            while not done.is_set():
                try:raw=ws.recv()
                except websocket.WebSocketTimeoutException:
                    ws.ping()
                    continue
                if not raw:break
                kind=reason(json.loads(raw),hub.cfg['machines'])
                if kind:
                    record['last_signal']=time.time()
                    record['signals']+=1
                    wake.set()
        except Exception as exc:
            record['error']=type(exc).__name__
        finally:
            if ws:
                try:ws.shutdown()
                except Exception:pass
            record['connected']=False
        done.wait(wait)
        wait=min(20,wait*2)

def main():
    parser=argparse.ArgumentParser()
    parser.add_argument('config',type=Path)
    args=parser.parse_args()
    os.umask(0o077)
    file=args.config.resolve()
    config=json.loads(file.read_text())
    hub=bridge.Hub(config)
    wake,stop=threading.Event(),threading.Event()
    def finish(*args):
        stop.set()
        wake.set()
    signal.signal(signal.SIGTERM,finish)
    signal.signal(signal.SIGINT,finish)
    status=dict(connected=False,signals=0,connections=0,passes=0,event_passes=0,errors=0)
    worker=threading.Thread(target=listen,args=(hub,status,wake,stop),daemon=True)
    worker.start()
    if (file.parent/'continuity-config.json').is_file():
        import model_guard
        guard=threading.Thread(target=model_guard.run,args=(file,stop),daemon=True)
        guard.start()
    deadline=last=0
    while not stop.is_set():
        remaining=max(0,deadline-time.monotonic())
        if wake.wait(remaining) and not stop.is_set():
            # Collapse adjacent token-level updates without letting a busy
            # terminal postpone another session's delivery indefinitely.
            stop.wait(max(.45,last+1.8-time.monotonic()))
        if stop.is_set():break
        wake.clear()
        last=time.monotonic()
        trigger='timer' if last>=deadline else 'event'
        if trigger=='timer':deadline=last+30
        else:status['event_passes']+=1
        try:
            result=subprocess.run([sys.executable,'-IB',str(here/'bridge.py'),str(file),'--apply','--trigger',trigger],
                timeout=100,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
            status['last_exit']=result.returncode
        except (OSError,subprocess.TimeoutExpired):
            status['last_exit']=-1
        if status['last_exit']:status['errors']+=1
        status['passes']+=1
        status['last_trigger']=trigger
        status['checked_at']=dt.datetime.now(dt.timezone.utc).isoformat()
        bridge.save(file.parent/'events-health.json',status.copy())

if __name__=='__main__':main()
