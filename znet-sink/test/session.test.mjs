import test from 'node:test';
import assert from 'node:assert/strict';
import {
  acquireSession, commitProjection, runSessionAsync, runSessionSync, sessionSummary, sessionError,
} from '../src/session.mjs';

const now = 2000;
const previous = {
  user_id:'u', device_id:'d', access_credential:'a1', renewal_credential:'r1',
  access_expires_at:now, renewal_expires_at:now+2000,
};
const next = {...previous, access_credential:'a2', renewal_credential:'r2', access_expires_at:now+900};

function fixture() {
  const vault = new Map([['session/current',JSON.stringify(previous)]]);
  const requests = [];
  const published = [];
  let prepared = 0;
  const io = {
    now, identity:{device_id:'d'}, keyId:'key', metadata:sessionSummary(previous),
    read:key => vault.get(key) ?? null,
    remove:key => vault.delete(key),
    replace(expected, value) {
      if (io.read('session/current') !== expected) return false;
      vault.set('session/current',value);
      return true;
    },
    publish:value => published.push(value),
    prepare(credential) {
      assert.equal(credential,'r1');
      return {keyId:'key',body:'sealed-'+(++prepared),handle:'one',expires:io.now+120};
    },
    send(request) { requests.push(request); return next; },
  };
  return {io,vault,requests,published,current:() => JSON.parse(vault.get('session/current'))};
}

test('lost rotation reply retries byte-identical envelope and keeps secrets out of state', async () => {
  for (const run of [runSessionSync,runSessionAsync]) {
    const {io,requests,current,published} = fixture();
    io.send = request => {
      requests.push(request);
      if (requests.length === 1) throw new Error('timeout');
      return next;
    };
    const auth = await run(acquireSession(io));
    assert.deepEqual(auth,{kind:'access',credential:'a2'});
    assert.deepEqual(requests.map(r=>r.body),['sealed-1','sealed-1']);
    assert.deepEqual(current(),next);
    assert.deepEqual(published,[sessionSummary(next)]);
  }
});

test('concurrent page and scheduled rotation reserve one request and cannot overwrite a winner', async () => {
  const {io,current,requests} = fixture();
  let release, started;
  const ready = new Promise(r=>{started=r;});
  const gate = new Promise(r=>{release=r;});
  const page = {...io, async prepare(credential) {
    const request = io.prepare(credential);
    started();
    await gate;
    return request;
  }};
  const pending = runSessionAsync(acquireSession(page));
  await ready;
  runSessionSync(acquireSession(io));
  release();
  await assert.rejects(pending,{connectCode:'session_changed'});
  assert.equal(requests.length,1);
  assert.deepEqual(current(),next);
  assert.equal(page.replace(page.snapshot,'invalid'),false);
  assert.deepEqual(current(),next);
});

test('interrupted vault commit can recover the same response without another rotation', () => {
  const {io,current,requests} = fixture();
  const replace = io.replace;
  io.replace = (expected,value) => {
    if (JSON.parse(value).access_credential === 'a2') throw new Error('write interrupted');
    return replace(expected,value);
  };
  assert.throws(()=>runSessionSync(acquireSession(io)),/interrupted/);
  assert.equal(current().pending.body,'sealed-1');
  io.replace = replace;
  runSessionSync(acquireSession(io));
  assert.deepEqual(requests[0],requests[1]);
  assert.deepEqual(current(),next);
});

test('legacy migration commits the pair before cleanup and repairs a failed summary write', () => {
  const {io,vault,current,published} = fixture();
  vault.clear();
  vault.set('session/access','a1');
  vault.set('session/renewal','r1');
  const publish = io.publish;
  io.publish = () => { throw new Error('storage failure'); };
  assert.equal(runSessionSync(acquireSession(io)).credential,'a2');
  assert.deepEqual(current(),next);
  assert.equal(vault.size,1);
  io.publish = publish;
  io.metadata = null;
  runSessionSync(acquireSession(io));
  assert.deepEqual(published,[sessionSummary(next)]);
});

test('renewal never adopts a different account or device or retries a definitive rejection', () => {
  for (const result of [{...next,user_id:'other'},{...next,device_id:'other'},null]) {
    const {io,current,published} = fixture();
    let calls=0;
    io.send = () => {
      calls++;
      if (!result) throw sessionError('authorization_revoked','revoked');
      return result;
    };
    assert.throws(()=>runSessionSync(acquireSession(io)),{connectCode:result?'invalid_session_response':'authorization_revoked'});
    assert.equal(calls,1);
    assert.equal(current().access_credential,'a1');
    assert.equal(published.length,0);
  }
});

test('a transport outage longer than one envelope does not invalidate an unspent credential', async () => {
  for (const run of [runSessionSync,runSessionAsync]) {
    const {io,current,requests} = fixture();
    const online = io.send;
    io.send = request => { requests.push(request); throw new Error('offline'); };
    await assert.rejects(async () => run(acquireSession(io)), /offline/);
    assert.equal(current().pending.body,'sealed-1');
    io.now += 121;
    io.send = online;
    assert.deepEqual(await run(acquireSession(io)),{kind:'access',credential:'a2'});
    assert.deepEqual(requests.map(r=>r.body),['sealed-1','sealed-1','sealed-2']);
    assert.deepEqual(current(),next);
  }
});

test('an active device login fences renewal and expired renewal never goes on the wire', () => {
  const {io,vault,requests} = fixture();
  vault.set('session/current',JSON.stringify({...previous,loginUntil:now+120}));
  assert.throws(()=>runSessionSync(acquireSession(io)),{connectCode:'session_changed'});
  io.now = previous.renewal_expires_at;
  assert.throws(()=>runSessionSync(acquireSession(io)),{connectCode:'reauthorization_required'});
  assert.equal(requests.length,0);
});

test('rate limiting after ambiguous delivery preserves original request and sender key', async () => {
  for (const run of [runSessionSync,runSessionAsync]) {
    const {io,current,requests} = fixture();
    io.prepare = () => ({body:'first',keyId:'key',senderKey:'pinned',expires:now+120});
    io.send = req => {
      requests.push(req);
      if (requests.length<3) throw Error('offline');
      if (requests.length===3) throw sessionError('rate_limited','wait');
      return next;
    };
    await assert.rejects(async()=>run(acquireSession(io)),/offline/);
    io.now+=60;
    await assert.rejects(async()=>run(acquireSession(io)),/wait/);
    assert.deepEqual(current().pending,requests[0]);
    io.keyId='rotated';
    io.now+=5;
    await run(acquireSession(io));
    assert.deepEqual(requests[3],requests[0]);
    assert.deepEqual(current(),next);
  }
});

test('restart or expired response uses a bound one-time receipt before the old credential', async () => {
  for (const run of [runSessionSync,runSessionAsync]) {
    const {io,vault,current} = fixture();
    vault.set('session/current', JSON.stringify({...previous,pending:{expires:now-1,tickets:[{token:'original',until:now+900}]}}));
    io.recover = token => {
      assert.equal(token,'original');
      return {operation:'authorization.resume',body:'resume',ticket:{token:'new',until:now+900}};
    };
    io.send = req => {
      assert.equal(req.operation,'authorization.resume');
      assert.equal(current().pending.tickets[0].token,'new');
      return next;
    };
    await run(acquireSession(io));
    assert.deepEqual(current(),next);
  }
});

test('recovery with no committed receipt returns to the original renewal on a later run', () => {
  const {io,vault,current} = fixture();
  vault.set('session/current',JSON.stringify({...previous,pending:{tickets:[{token:'unspent',until:now+3600}]}}));
  io.recover = () => ({operation:'authorization.resume',body:'recover',ticket:{token:'next',until:now+3600}});
  const send=io.send;
  io.send = () => {throw sessionError('not_found','not committed');};
  assert.throws(()=>runSessionSync(acquireSession(io)),{connectCode:'session_changed'});
  assert.equal(current().renewal_credential,'r1');
  io.send=send;
  runSessionSync(acquireSession(io));
  assert.deepEqual(current(),next);
});

test('lost ephemeral handle leaves a recovery receipt, never an invalidated session', () => {
  const {io,vault,current} = fixture();
  const tickets=[{token:'t1',until:now+900}];
  vault.set('session/current',JSON.stringify({...previous,pending:{keyId:'key',expires:now+119,body:'wire',tickets}}));
  io.send=()=>{throw Object.assign(new Error('handle expired'),{code:'not_found'});};
  assert.throws(()=>runSessionSync(acquireSession(io)),{connectCode:'session_changed'});
  assert.deepEqual(current().pending,{tickets});
});

test('late managed apply cannot publish over a newer selection or release its claim', async () => {
  for (const run of [runSessionSync,runSessionAsync]) {
    const binding = {id:'1',remote_subscription_id:'old',revision:'r1'};
    let raw=JSON.stringify(binding);
    const io={id:'job',now,expected:raw,encode:JSON.stringify,cas(expected,updates){
      if(expected!==raw)return false;
      raw=updates['subscription/binding'];return true;
    },apply(){
      assert.equal(JSON.parse(raw).writing.id,'job');
      raw='new selection';return {id:'1',name:'old'};
    }};
    await assert.rejects(async()=>run(commitProjection(io,binding,{subscription_id:'old',revision:'r2'},'old',null)),{connectCode:'session_changed'});
    assert.equal(raw,'new selection');
  }
});

test('host revision drift drops only the applied marker, transport errors preserve it', () => {
  for (const code of ['not_found','busy','transport','permission_denied']) {
    const binding={id:'1',revision:'r1',remote_subscription_id:'s'};
    let raw=JSON.stringify(binding),marker='r1';
    const io={id:'job',now,expected:raw,encode:JSON.stringify,cas(expected,updates){
      assert.equal(expected,raw); raw=updates['subscription/binding'];
      if ('subscription/applied_revision' in updates) marker=updates['subscription/applied_revision'];
      return true;
    },apply(){throw Object.assign(new Error(code),{code});}};
    assert.throws(()=>runSessionSync(commitProjection(io,binding,{not_modified:true,revision:'r1'},'s','r1')),{code});
    assert.equal(marker,['busy','not_found'].includes(code)?null:'r1');
    assert.deepEqual(JSON.parse(raw),binding);
  }
});

test('stale background identity cannot invalidate a newer device registration', async () => {
  const {io,vault,current,requests} = fixture();
  const replacement = {...next,device_id:'new-device'};
  vault.set('session/current',JSON.stringify(replacement));
  await assert.rejects(runSessionAsync(acquireSession(io)),{connectCode:'session_changed'});
  assert.deepEqual(current(),replacement);
  assert.deepEqual(requests,[]);
});

test('repeated loss across restart never evicts either possible live recovery token', async () => {
  for (const committed of [true,false]) {
    const {io,vault,current} = fixture();
    const original = {token:'original',until:now+86400};
    vault.set('session/current', JSON.stringify({...previous,pending:{tickets:[original]}}));
    io.recover = (token,candidate) => ({
      operation:'authorization.resume',body:'resume',expires:io.now+120,keyId:io.keyId,
      ticket:candidate || {token:token+'-next',until:io.now+86400},
    });
    io.send = () => { throw new Error('lost'); };
    for (let i = 0; i < 12; i++) {
      await assert.rejects(runSessionAsync(acquireSession(io)), /lost/);
      assert.deepEqual(current().pending.tickets.map(t=>t.token),['original-next','original']);
      io.now += 121;
    }
    io.send = request => {
      const token = request.tickets[1].token;
      if (committed && token === 'original') throw sessionError('not_found','already rotated');
      assert.equal(token,committed?'original-next':'original');
      return {...next,access_expires_at:io.now+900,renewal_expires_at:io.now+3600};
    };
    if (committed) assert.throws(()=>runSessionSync(acquireSession(io)),{connectCode:'session_changed'});
    assert.equal(runSessionSync(acquireSession(io)).credential,'a2');
  }
});

test('a live binding reservation blocks a second apply and a crashed one expires', async () => {
  const previous = {id:'one',remote_subscription_id:'one',writing:{id:'old',until:1000}};
  const projected = {subscription_id:'two',revision:'new'};
  let raw = JSON.stringify(previous);
  let applied = 0;
  let published;
  const io = {
    id:'next', now:999, expected:raw, userId:'u', encode:JSON.stringify,
    cas(expected,updates) {
      assert.equal(expected,raw);
      raw = updates['subscription/binding'];
      published = updates;
      return true;
    },
    apply() { applied++; return {id:'two',name:'Two'}; },
  };
  await assert.rejects(runSessionAsync(commitProjection(io,previous,projected,'two',null)),{connectCode:'session_changed'});
  assert.equal(applied,0);
  assert.equal(raw,io.expected);
  io.now = 1001;
  runSessionSync(commitProjection(io,previous,projected,'two',null));
  assert.equal(applied,1);
  assert.equal(JSON.parse(raw).writing,undefined);
  assert.equal(JSON.parse(raw).remote_subscription_id,'two');
  for (const key of ['usage','usage_checked_at','usage_error']) {
    assert.equal(published['subscription/'+key],null);
  }
});

test('invalid rotation response retains the original account and recovers with its ticket', async () => {
  for (const run of [runSessionSync, runSessionAsync]) {
    const {io,current} = fixture();
    io.prepare = () => ({body:'sealed',expires:now+30,keyId:'key',ticket:{token:'receipt',until:now+3600}});
    io.send = () => ({...next,renewal_credential:''});
    await assert.rejects(async () => run(acquireSession(io)), {connectCode:'invalid_session_response'});
    assert.equal(current().renewal_credential, 'r1');
    assert.equal(current().pending.body, undefined);
    io.recover = token => {
      assert.equal(token, 'receipt');
      return {operation:'authorization.resume',body:'resume',expires:now+30,keyId:'key'};
    };
    io.send = request => {
      assert.equal(request.operation, 'authorization.resume');
      return next;
    };
    assert.equal((await run(acquireSession(io))).credential,'a2');
    assert.deepEqual(current(),next);
  }
});
