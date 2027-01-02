"""Subscription evidence. No account mutations, third-party data or manual quota refresh."""
from __future__ import annotations
import base64
import datetime as dt
import hashlib
import http.client
import http.cookies
import ipaddress
import json
from pathlib import Path
import socket
import urllib.parse

def connect(host):
    raw=urllib.parse.urlsplit(host)
    if raw.scheme!='https' or raw.username or raw.password or raw.port or raw.query or raw.fragment:
        raise ValueError('expected HTTPS origin')
    ip=ipaddress.IPv4Address(raw.hostname)
    dest=ipaddress.IPv6Address(int(ipaddress.IPv6Address('64:ff9b::'))+int(ip))
    class Stream(http.client.HTTPSConnection):
        def connect(self):
            sock=socket.create_connection((str(dest),443),timeout=9)
            self.sock=self._context.wrap_socket(sock,server_hostname=self.host)
    return lambda:Stream(str(ip),timeout=12)
def report(host,key,service):
    from jwcrypto import jwk,jwe
    open_connection=connect(host)
    base=urllib.parse.urlsplit(host)
    origin=base.scheme+'://'+base.netloc
    cookie=http.cookies.SimpleCookie()
    def fetch(step,data=None):
        method='GET' if data is None else 'POST'
        headers={'Content-Type':'application/json','Accept':'application/json','Origin':origin,
                 'x-usage-client':'1','x-usage-origin':origin,'Referer':host+'/key-usage'}
        if cookie:headers['Cookie']='; '.join(k+'='+x.coded_value for k,x in cookie.items())
        stream=open_connection()
        try:
            stream.request(method,base.path+'/usage-session/'+step,None if data is None else json.dumps(data),headers)
            response=stream.getresponse()
            if response.status//100!=2:raise ValueError('report '+step+' rejected '+str(response.status))
            for name,v in response.getheaders():
                if name.lower()=='set-cookie':cookie.load(v)
            raw=response.read(1048577)
            if len(raw)>1048576:raise ValueError('overlong report')
            return json.loads(raw) if raw else {}
        finally:stream.close()
    challenge=fetch('challenge',{})
    der=base64.urlsafe_b64decode(challenge['public_key']+'===')
    pub=jwk.JWK.from_pem(b'-----BEGIN PUBLIC KEY-----\n'+base64.b64encode(der)+b'\n-----END PUBLIC KEY-----\n')
    if pub.get('kty')!='RSA' or len(base64.urlsafe_b64decode(pub.get('n')+'==='))<256:raise ValueError('invalid server key')
    payload=json.dumps({'key':key,'challenge':challenge['challenge'],'origin':origin}).encode()
    token=jwe.JWE(payload,protected={'alg':'RSA-OAEP-256','enc':'A256GCM'})
    token.add_recipient(pub)
    try:
        fetch('login',{'challenge':challenge['challenge'],'jwe':token.serialize(compact=True)})
        data=fetch('report?timezone=UTC')
        if not service or data.get('service')!=service or data.get('protocol')!=service+'-self-usage':
            raise ValueError('protocol mismatch')
        return data
    finally:
        if cookie:
            try:fetch('logout',{})
            except Exception:pass


def timestamp(x):
    if not x or not isinstance(x,str):return 0
    try:
        at=dt.datetime.fromisoformat(x.replace('Z','+00:00'))
        return int(at.timestamp()) if at.tzinfo is not None else 0
    except (TypeError,ValueError,OverflowError):return 0

def fingerprint(*values):
    return hashlib.sha256(json.dumps(values,sort_keys=True).encode()).hexdigest()[:20]

def mask_windows(accounts,options):
    """Fold a self-usage reply to anonymous window readings only."""
    result=[]
    for a in accounts:
        if a.get('provider')!=options['provider_kind'] or a.get('state')!='available':continue
        if not a.get('account_id'):continue
        windows={}
        for w in a.get('windows')or[]:
            if w.get('account_id') not in (None,'',a['account_id']):continue
            kind=w.get('kind')
            if kind not in ('weekly','five_hour','weekly_fable','weekly_opus'):continue
            used=w.get('used_ratio')
            if type(used) not in (float,int) or not 0<=used<=1:continue
            if kind in ('weekly','five_hour') and w.get('scope')!='account':continue
            windows[kind]=dict(left=round(1-used,5),reset=timestamp(w.get('resets_at')),at=timestamp(w.get('checked_at')))
        ceiling=a.get('key_ceiling_percent')
        if ceiling and type(ceiling) in (float,int) and 0<ceiling<=100:
            for value in windows.values():value['left']=min(value['left'],ceiling/100)
        result.append(dict(family=options['family'],key=fingerprint(a['account_id']),windows=windows))
    return result

def pool(options):
    """Use the ordinary usage-session login against the pinned existing upstream.
    The provider secret is read only inside this process and never serialized to disk."""
    table=json.loads(Path(options['provider_config']).expanduser().read_text())
    chosen=[p for p in table['providers'] if p['id']==options['provider']]
    if len(chosen)!=1:raise ValueError('unknown pool')
    provider=chosen[0]
    if provider.get('anthropic')!=options['endpoint'] or not provider.get('key'):
        raise ValueError('provider changed')
    if any(not a.get('off')for a in provider.get('keys',[])):raise ValueError('pool scope changed')
    if fingerprint(provider['key'])!=options['key_binding']:raise ValueError('provider binding changed')
    result=report(options['origin'],provider['key'],options.get('service',provider['id']))
    if result.get('account_scope')!='accounts' or result.get('account_quota_shared') is not True:
        raise ValueError('non-pooled report')
    return mask_windows(result.get('accounts') or [],options)

def local_windows(rows,profiles):
    """Keep the windows belonging to the selected model family and subscription."""
    values=[]
    for account in rows:
        spec=profiles.get(account.get('provider'))
        if not spec or account.get('error') or account.get('kind')!='subscription':continue
        key=fingerprint(account.get('provider'),account.get('user') or account.get('name'))
        windows={}
        for w in account.get('windows')or[]:
            if w.get('lane') not in (None,'','text'):continue
            k=spec['names'].get(w.get('name'))
            if not k:continue
            n=w.get('remaining')
            if type(n) not in (float,int) or not 0<=n<=100:continue
            windows[k]=dict(left=n/100,reset=timestamp(w.get('resetsAt')),at=timestamp(account.get('readAt')))
        if windows:values.append(dict(family=spec['family'],key=key,windows=windows))
    return values
