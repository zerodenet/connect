// Shared by the synchronous scheduled VM and the asynchronous signed page.
// Effects are yielded so both hosts run the same rotation and conflict rules.
export function sessionError(code, message) {
  const error = new Error(message);
  error.connectCode = code;
  return error;
}

// A gateway can return a JSON error before Connect authenticates a request.
// Only an opened business response can report a remote session decision.
export function httpFailure(status, code) {
  const allowed = ['communication_disabled', 'rate_limited', 'trust_mismatch', 'invalid_request'];
  return sessionError(allowed.includes(code) ? code : 'temporary_unavailable',
    `Connect 服务请求失败（HTTP ${status}）。`);
}

export function needsLogin(error) {
  return ['reauthorization_required', 'authorization_revoked'].includes(error?.connectCode);
}

export function sessionSummary(value) {
  const {user_id, device_id, access_expires_at, renewal_expires_at} = value;
  return {user_id, device_id, access_expires_at, renewal_expires_at};
}

export function sessionUsable(value, now) {
  return Boolean(value?.user_id && value.device_id &&
    Number.isSafeInteger(value.renewal_expires_at) && value.renewal_expires_at > now);
}

export function checkedSession(value, identity, now, expectedUser) {
  if (!sessionUsable(value, now) || value.device_id !== identity.device_id ||
      typeof value.user_id !== 'string' || (expectedUser && value.user_id !== expectedUser) ||
      !Number.isSafeInteger(value.access_expires_at) || value.access_expires_at <= now ||
      typeof value.access_credential !== 'string' || !value.access_credential ||
      typeof value.renewal_credential !== 'string' || !value.renewal_credential) {
    throw sessionError('invalid_session_response', '服务返回的设备会话不完整或账号不一致，请稍后重试。');
  }
  return {...sessionSummary(value), access_credential: value.access_credential, renewal_credential: value.renewal_credential};
}

export function sessionConflict() {
  return sessionError('session_changed', '设备会话正在更新，请稍后重试。');
}

// The encrypted record is the only authority. The public cache contains
// neither the recovery tickets nor the sealed request and key handle.
export function canRecover(record, now) {
  return Boolean(record?.pending?.tickets?.some(ticket => ticket.until > now));
}

export function recoveryTicket(token, now) {
  return {token, until:now + 86400};
}

export function* acquireSession(io, force = false) {
  const {identity, now, metadata} = io;
  let raw = io.snapshot = yield () => io.read('session/current');
  let current = raw ? JSON.parse(raw) : metadata;
  const legacy = !raw;
  const expired = () => sessionError('reauthorization_required', '设备授权已过期，请重新授权。');
  if (current?.loginUntil > now) throw sessionConflict();
  // A newer login may already have replaced the identity in the vault.
  if (current?.device_id && current.device_id !== identity.device_id) throw sessionConflict();
  if (!sessionUsable(current, now) && !canRecover(current, now)) throw expired();
  if (legacy) {
    current = {...current, access_credential: yield () => io.read('session/access'),
      renewal_credential: yield () => io.read('session/renewal')};
  }

  const replace = function* (next) {
    const encoded = JSON.stringify(next);
    if (!(yield () => io.replace(raw, encoded))) {
      if (next.pending || (yield () => io.read('session/current')) !== encoded) throw sessionConflict();
    }
    current = next;
    raw = io.snapshot = encoded;
  };
  let pending = current.pending;
  if (pending || force || !current.access_credential || current.access_expires_at <= now + 30) {
    if (!pending?.body || pending.expires <= now || (pending.keyId !== io.keyId && !pending.senderKey)) {
      // If a resume(A -> B) was ambiguous, retry that same transition with
      // a fresh envelope. Do not create an unbounded chain of candidates.
      const [candidate, original] = pending?.tickets || [];
      const retry = candidate?.until > now && original?.until > now;
      const recover = retry ? original : candidate?.until > now ? candidate : null;
      if (!recover && (!current.renewal_credential || !sessionUsable(current, now))) throw expired();
      if (recover && !io.recover) throw sessionConflict();
      pending = yield () => recover
        ? io.recover(recover.token, retry ? candidate : null)
        : io.prepare(current.renewal_credential);
      if (pending.ticket) {
        const {ticket, ...wire} = pending;
        pending = {...wire, retry, tickets:recover ? [ticket,recover] : [ticket]};
      }
      yield* replace({...current, pending});
    }
    let next;
    try {
      try { next = yield () => io.send(pending); }
      catch (error) {
        // Later rate limits cannot establish that a prior attempt never arrived.
        if (error.connectCode || error.code === 'permission_denied' || error.code === 'not_found') throw error;
        next = yield () => io.send(pending);
      }
    } catch (error) {
      if (pending.operation === 'authorization.resume' && error.connectCode === 'not_found') {
        // Only a previous ambiguous attempt could have consumed the old
        // ticket. In that case try its successor before any older credential.
        const tickets = pending.retry ? [pending.tickets[0]] : [];
        if (!tickets.length && (!current.renewal_credential || !sessionUsable(current,now))) throw expired();
        yield* replace({...current,pending:{tickets}});
        throw sessionConflict();
      }
      if (error.code === 'not_found' && pending.tickets?.length) {
        // Ephemeral response handle lost on restart. Try device-bound recovery
        // on the next invocation, without persisting any private response key.
        yield* replace({...current,pending:{tickets:pending.tickets}});
        throw sessionConflict();
      }
      throw error;
    }
    let verified;
    try { verified = checkedSession(next, identity, now, current.user_id); }
    catch (error) {
      // The server may have rotated credentials. Do not replay a response
      // known to be unusable, or discard the device-bound recovery tickets.
      if (pending.tickets?.length) yield* replace({...current,pending:{tickets:pending.tickets}});
      throw error;
    }
    yield* replace(verified);
  } else if (legacy) {
    if (!current.renewal_credential) throw expired();
    yield* replace(checkedSession(current, identity, now));
  }
  if (legacy) {
    for (const suffix of ['session/access', 'session/renewal']) {
      try { yield () => io.remove(suffix); } catch { /* Superseded legacy value. */ }
    }
  }
  if (legacy || JSON.stringify(sessionSummary(current)) !== JSON.stringify(metadata)) {
    // This is a derived display cache. Repair on the next read if unavailable.
    try { yield () => io.publish(sessionSummary(current)); } catch { /* vault is authoritative */ }
  }
  return {kind: 'access', credential: current.access_credential};
}

// Only the bounded unread index belongs in VM state. Titles live in cache.
export function messageIndex(items, at) {
  const unread = items.slice(0,20).filter(m => m.read_at == null);
  return {checked_at:at,unread:unread.length,items:unread.map(m => ({message_id:m.message_id}))};
}

export function runSessionSync(flow) {
  let step = flow.next();
  while (!step.done) {
    let value;
    try { value = step.value(); }
    catch (error) { step = flow.throw(error); continue; }
    step = flow.next(value);
  }
  return step.value;
}

export async function runSessionAsync(flow) {
  let step = flow.next();
  while (!step.done) {
    let value;
    try { value = await step.value(); }
    catch (error) { step = flow.throw(error); continue; }
    step = flow.next(value);
  }
  return step.value;
}

// Reserve only across the host write. A crashed owner expires. The exact
// reservation bytes must still match before publishing the new binding.
export function* commitProjection(io, previous, projected, subscriptionId, knownRevision) {
  const key = 'subscription/binding';
  if (previous?.writing?.until > io.now) throw sessionConflict();
  if (projected.subscription_id && projected.subscription_id !== subscriptionId) throw sessionConflict();
  const unchanged = projected.not_modified === true;
  if (unchanged && (!knownRevision || projected.revision !== knownRevision)) {
    throw new Error('Connect 服务返回的版本与已应用订阅不一致。');
  }
  const claim = io.encode({...previous, writing:{id:io.id,until:io.now+180000}});
  if (!(yield () => io.cas(io.expected,{[key]:claim}))) throw sessionConflict();
  let result;
  try {
    result = yield () => io.apply(unchanged);
  } catch (error) {
    const updates = {[key]:io.expected};
    // Only a confirmed missing or mismatched managed record needs a full pull.
    if (unchanged && ['not_found','busy','conflict'].includes(error.code)) {
      updates['subscription/applied_revision'] = null;
      error.fullPull = true;
    }
    if (!(yield () => io.cas(claim,updates))) throw sessionConflict();
    throw error;
  }
  const binding = unchanged ? previous : {
    id:result.id, name:result.name, remote_subscription_id:subscriptionId,
    revision:projected.revision, user_id:io.userId,
  };
  const updated = {...binding};
  delete updated.writing;
  if (!(yield () => io.cas(claim,{
    [key]:io.encode(updated),
    ...(previous?.remote_subscription_id && previous.remote_subscription_id !== subscriptionId
      ? {'subscription/usage':null, 'subscription/usage_checked_at':null, 'subscription/usage_error':null} : {}),
    'subscription/applied_revision':io.encode({remote_subscription_id:subscriptionId, revision:projected.revision}),
    'subscription/last_sync':io.encode(io.now),
  }))) throw sessionConflict();
  return {binding:updated,profile:result,notModified:unchanged};
}
