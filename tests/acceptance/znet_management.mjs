import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';

const playwrightEntry = process.env.ZNET_PLAYWRIGHT_ENTRY;
const managementPage = process.env.CONNECT_MANAGEMENT_PAGE;
const managementStyle = process.env.CONNECT_MANAGEMENT_STYLE;
const managementScript = process.env.CONNECT_MANAGEMENT_SCRIPT;
const browserExecutable = process.env.ZNET_ACCEPTANCE_BROWSER;
if (!playwrightEntry || !managementPage || !managementStyle || !managementScript || !browserExecutable) {
  throw new Error('management acceptance requires Playwright, page, and browser paths');
}

const {chromium} = await import(pathToFileURL(playwrightEntry).href);
const origin = 'https://panel.example.com';
const identityPublic = Buffer.alloc(32, 1);
const hpkePublic = Buffer.alloc(32, 2);
const now = Math.floor(Date.now() / 1000);
const rawSubscription = JSON.stringify({outbounds: [{tag: 'direct', protocol: {type: 'direct'}}]});
const fixture = {
  origin,
  now,
  rawSubscription,
  capabilities: {
    protocol_version: 1,
    provider_id: origin,
    exchange_path: '/.well-known/zerodenet-connect/v1/exchange',
    operations: [
      'authorization.password', 'authorization.renew', 'account.me', 'subscriptions.list',
      'subscriptions.get-content', 'subscriptions.usage', 'messages.list', 'messages.get', 'messages.mark-read',
    ],
    identity_public_key: identityPublic.toString('base64url'),
    identity_key_id: 'identity-1',
    identity_fingerprint: createHash('sha256').update(identityPublic).digest('base64url'),
    provider_key_statement: {
      protocol_version: 1,
      provider_id: origin,
      identity_key_id: 'identity-1',
      key_id: 'hpke-1',
      hpke_public_key: hpkePublic.toString('base64url'),
      not_before: now - 30,
      not_after: now + 3600,
      signature: Buffer.alloc(64, 3).toString('base64url'),
    },
  },
};

const browser = await chromium.launch({headless: true, executablePath: browserExecutable});
try {
  const context = await browser.newContext();
  await context.addInitScript(value => {
    const state = new Map();
    const cache = new Map();
    const secrets = new Map();
    const tasks = new Map();
    const calls = [];
    let configuration = {};
    let lastRequest = null;
    let messageRead = false;
    let markReadCount = 0;
    let position = null;
    let failNextStateWrite = false;
    let failNextSessionStateWrite = false;
    let failNextSubscriptionList = false;
    let failMessages = false;
    let mismatchedKey = false;
    let failNextSubscriptionRemoval = false;
    let failNextNotification = false;
    let communicationEnabled = true;
    let missingDeviceKey = false;
    let dropLogin = 0;
    let dropPassword = 0;
    let failTask = false;
    let malformedPassword = false;
    globalThis.__failTask = () => { failTask = true; };
    globalThis.__failPassword = malformed => {
      malformedPassword = malformed;
      dropPassword = malformed ? 0 : 2;
    };
    let receipt = null;
    let recoveredLogin = false;
    let configurationSaves = 0;
    let rejectConcurrentStateReads = false;
    let activeStateReads = 0;
    const managedUsage = new Map();
    const bytes = (length, fill) => new Uint8Array(length).fill(fill);
    const standardBase64 = input => {
      let binary = '';
      for (const byte of input) binary += String.fromCharCode(byte);
      return btoa(binary);
    };
    const fromBase64 = input => Uint8Array.from(atob(input), char => char.charCodeAt(0));
    const base64Url = input => standardBase64(input).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');
    const responseBody = operation => {
      if (operation === 'authorization.password' || operation === 'authorization.password-resumable') {
        if (lastRequest.authorization.credential !== 'correct horse' || lastRequest.body.account !== 'user@example.com') {
          throw new Error('management page sent unexpected credentials');
        }
        if (malformedPassword) { malformedPassword = false; return {user_id:'other'}; }
        return {
          user_id: '42', device_id: lastRequest.device_id,
          access_credential: 'access-token', access_expires_at: value.now + 3600,
          renewal_credential: 'renewal-token', renewal_expires_at: value.now + 7200,
        };
      }
      if (operation === 'authorization.resume') {
        if (!receipt || receipt !== lastRequest.authorization.credential) throw Error('incorrect recovery receipt');
        recoveredLogin = true;
        receipt = null;
        return {user_id:'42',device_id:lastRequest.device_id,access_credential:'restored',renewal_credential:'next',access_expires_at:value.now+3600,renewal_expires_at:value.now+7200};
      }
      if (operation === 'authorization.renew') {
        return {
          user_id: '42', device_id: lastRequest.device_id,
          access_credential: 'access-token-2', access_expires_at: value.now + 3600,
          renewal_credential: 'renewal-token-2', renewal_expires_at: value.now + 7200,
        };
      }
      if (operation === 'account.me') return {user_id: '42', email: 'user@example.com'};
      if (operation === 'subscriptions.usage') return {
        subscription_id: lastRequest.body.subscription_id,
        used_bytes: 375, total_bytes: 1000, expire_at_unix_ms: 1800000000000,
      };
      if (operation === 'subscriptions.list') {
        return {subscriptions: [
          {subscription_id: '7', display_name: 'Pro', format: 'znet-sink', revision: 'r1'},
          {subscription_id: '8', display_name: 'Family', format: 'znet-sink', revision: 'r2'},
        ]};
      }
      if (operation === 'subscriptions.get-content') {
        return {
          subscription_id: lastRequest.body.subscription_id,
          display_name: lastRequest.body.subscription_id === '8' ? 'Family' : 'Pro',
          format: 'znet-sink', revision: lastRequest.body.subscription_id === '8' ? 'r2' : 'r1',
          content_sha256: 'fixture', content: value.rawSubscription, not_modified: false,
        };
      }
      if (operation === 'messages.list') {
        if (lastRequest.body.cursor === 'older') return {messages: [
          {message_id:'8', title:'服务维护通知', published_at:value.now - 86400, read_at:value.now},
          {message_id:'7', title:'历史公告', published_at:value.now - 172800, read_at:value.now},
        ], next_cursor:null};
        return {messages: [
          {message_id: '9', title: 'Acceptance notice', published_at: value.now, read_at: messageRead ? value.now : null},
          {message_id: '8', title: '服务维护通知', published_at: value.now - 86400, read_at: value.now},
        ], next_cursor: 'older'};
      }
      if (operation === 'messages.get') {
        if (lastRequest.body.message_id === '8') {
          return {message_id:'8', title:'服务维护通知', body:'维护已结束。', published_at:value.now - 86400, read_at:value.now};
        }
        return {message_id: '9', title: 'Acceptance notice', body: [
          'Installed management flow works. 请检查 `path` 字段。',
          '**处理方法：**',
          '1. 检查客户端版本。\n2. 更新订阅。\n3. 再次确认。',
          '<img src=x> [外部](https://example.invalid/) ' + 'A'.repeat(80),
          '这是一段较长的公告正文。'.repeat(50),
        ].join('\n\n'), published_at: value.now, read_at: messageRead ? value.now : null};
      }
      if (operation === 'messages.mark-read') {
        markReadCount++;
        messageRead = true;
        return {message_id: '9', read_at: value.now};
      }
      throw new Error(`unexpected Connect operation ${operation}`);
    };
    const capabilityCall = async (_component, _capability, _scope, method, args) => {
      calls.push({method, args: structuredClone(args)});
      if (method === 'configured_request') {
        if (args.url === `${value.origin}/.well-known/zerodenet-connect/v1/capabilities`) {
          if (!communicationEnabled) return {status: 503, headers: {}, body: JSON.stringify({error: 'communication_disabled'})};
          return {status: 200, headers: {'content-type': 'application/json'}, body: JSON.stringify(value.capabilities)};
        }
        if (args.url !== `${value.origin}/.well-known/zerodenet-connect/v1/exchange`) throw new Error(`unexpected URL ${args.url}`);
        if (lastRequest?.operation === 'authorization.password' && dropPassword > 0) {
          dropPassword--;
          throw new Error('password transport unavailable');
        }
        if (lastRequest?.operation === 'authorization.password-resumable' && dropLogin>0) {
          if (!lastRequest.body.recovery_token || (receipt && receipt !== lastRequest.body.recovery_token)) throw Error('unstable login receipt');
          receipt = lastRequest.body.recovery_token;
          dropLogin--;
          throw Error('login committed but response lost');
        }
        if (lastRequest?.operation === 'messages.list' && failMessages) {
          failMessages = false;
          throw new Error('fixture message network error');
        }
        if (lastRequest?.operation === 'subscriptions.list' && failNextSubscriptionList) {
          failNextSubscriptionList = false;
          throw new Error('fixture network request failed');
        }
        const envelope = JSON.parse(args.body);
        if (!lastRequest || envelope.request_id !== lastRequest.request_id) throw new Error('request correlation mismatch');
        return {status: 200, headers: {'content-type': 'application/json'}, body: JSON.stringify({
          protocol_version: 1, suite: envelope.suite, key_id: envelope.key_id,
          request_id: envelope.request_id, encapsulation: base64Url(bytes(32, 8)), ciphertext: base64Url(bytes(48, 9)),
        })};
      }
      if (method === 'crypto_digest') {
        const digest = await crypto.subtle.digest('SHA-256', fromBase64(args.dataBase64));
        return {digestBase64: standardBase64(new Uint8Array(digest))};
      }
      if (method === 'crypto_verify') return {valid: true};
      if (method === 'crypto_key_generate' && missingDeviceKey) {
        if (args.existingOnly) return null;
        missingDeviceKey = false;
      }
      if (method === 'crypto_key_generate') return {algorithm: 'ed25519', publicKeyBase64: standardBase64(bytes(32, 4))};
      if (method === 'crypto_hpke_key_generate') return {privateKeyHandle: 'response-key', publicKeyBase64: standardBase64(bytes(32, 5))};
      if (method === 'crypto_sign') return {signatureBase64: standardBase64(bytes(64, 6))};
      if (method === 'crypto_hpke_seal') {
        lastRequest = JSON.parse(new TextDecoder().decode(fromBase64(args.plaintextBase64)));
        return {encapsulationBase64: standardBase64(bytes(32, 7)), ciphertextBase64: standardBase64(bytes(48, 7))};
      }
      if (method === 'crypto_hpke_open') {
        if (mismatchedKey && lastRequest.operation === 'authorization.password-resumable') {
          mismatchedKey = false;
          if (lastRequest.body.expected_user_id !== '42') throw Error('missing same-account check');
          return {plaintextBase64:standardBase64(new TextEncoder().encode(JSON.stringify({
            protocol_version:1,operation:lastRequest.operation,request_id:lastRequest.request_id,
            issued_at:value.now,expires_at:value.now+60,status:'error',error:{code:'reauthorization_required'},
          })))};
        }
        const body = responseBody(lastRequest.operation);
        return {plaintextBase64: standardBase64(new TextEncoder().encode(JSON.stringify({
          protocol_version: 1, operation: lastRequest.operation, request_id: lastRequest.request_id,
          issued_at: value.now, expires_at: value.now + 60, status: 'ok', body,
        })))};
      }
      if (method === 'persistent_secret_get') {
        const secret = secrets.get(args.key);
        return secret == null ? null : {valueBase64: standardBase64(new TextEncoder().encode(secret))};
      }
      if (method === 'storage_get') {
        return state.has(args.key) ? standardBase64(new TextEncoder().encode(JSON.stringify(state.get(args.key)))) : null;
      }
      if (method === 'storage_compare_exchange') {
        if (args.key === 'sources/pending' && failNextStateWrite) {
          failNextStateWrite = false;
          throw new Error('fixture state write failed');
        }
        const current = state.get(args.key);
        const raw = current == null ? null : standardBase64(new TextEncoder().encode(JSON.stringify(current)));
        if (args.expected !== raw) return false;
        for (const [key,value] of Object.entries(args.updates)) {
          if (value === null) state.delete(key);
          else state.set(key, JSON.parse(new TextDecoder().decode(fromBase64(value))));
        }
        return true;
      }
      if (method === 'persistent_secret_compare_exchange') {
        const current = standardBase64(new TextEncoder().encode(secrets.get(args.key) || ''));
        if (current !== args.expectedBase64) return false;
        secrets.set(args.key, new TextDecoder().decode(fromBase64(args.valueBase64)));
        return true;
      }
      if (method === 'persistent_secret_put') {
        secrets.set(args.key, new TextDecoder().decode(fromBase64(args.valueBase64)));
        return true;
      }
      if (method === 'persistent_secret_delete') return secrets.delete(args.key);
      if (method === 'subscription_apply') {
        // Updating an existing managed profile preserves its quota.
        return {id: `connect:panel-example:${args.remoteSubscriptionId}`, name: `${args.sourceName} / ${args.subscriptionName}`};
      }
      if (method === 'subscription_metadata_update') {
        managedUsage.set(args.remoteSubscriptionId, structuredClone(args.usage));
        return {id: `connect:panel-example:${args.remoteSubscriptionId}`, ...args.usage};
      }
      if (method === 'schedule_list') return [...tasks.values()];
      if (method === 'schedule_put') {
        if (failTask) { failTask = false; throw Error('schedule unavailable'); }
        const task = {taskId: args.taskId, action: args.action, intervalSeconds: args.intervalSeconds};
        tasks.set(args.taskId, task);
        return task;
      }
      if (method === 'schedule_delete') return tasks.delete(args.taskId);
      if (method === 'subscription_remove') {
        if (failNextSubscriptionRemoval) {
          failNextSubscriptionRemoval = false;
          throw new Error('fixture removal failed');
        }
        return true;
      }
      if (method === 'notification_post') {
        if (failNextNotification) {
          failNextNotification = false;
          throw new Error('系统通知未获允许');
        }
        return true;
      }
      if (method === 'log_write') return true;
      throw new Error(`unexpected host SDK method ${method}`);
    };
    globalThis.znetPlugin = {
      navigation: {initial: () => null},
      configuration: {
        get: async () => structuredClone(configuration),
        save: async (_component, next) => { configurationSaves++; configuration = structuredClone(next); return structuredClone(configuration); },
      },
      storage: {
        getJson: async (_component, _area, key) => {
          activeStateReads++;
          try {
            if (rejectConcurrentStateReads) {
              await Promise.resolve();
              if (activeStateReads > 1) throw new Error('concurrent host state reads are not supported by this fixture');
            }
            return structuredClone((_area==='cache'?cache:state).get(key) ?? null);
          } finally { activeStateReads--; }
        },
        putJson: async (_component, _area, key, next) => {
          if (key.endsWith('/session/metadata') && failNextSessionStateWrite) {
            failNextSessionStateWrite = false;
            throw new Error('fixture session state write failed');
          }
          (_area==='cache'?cache:state).set(key, structuredClone(next)); return true;
        },
        delete: async (_component, _area, key) => (_area==='cache'?cache:state).delete(key),
      },
      capabilities: {call: capabilityCall},
      logs: {write: (component, level, message, fields) =>
        capabilityCall(component, 'plugin.logs.write', 'self', 'log_write', {level, message, fields})},
    };
    globalThis.__enableResume = snapshot => {
      if (snapshot) {
        configuration = snapshot.configuration;
        for (const [key, item] of Object.entries(snapshot.state)) state.set(key, item);
        for (const [key, item] of Object.entries(snapshot.cache)) cache.set(key, item);
        for (const [key, item] of Object.entries(snapshot.secrets)) secrets.set(key, item);
        for (const [key, item] of Object.entries(snapshot.tasks)) tasks.set(key, item);
        messageRead = snapshot.messageRead;
        znetPlugin.navigation.initial = () => ({...snapshot.position, resumed: true});
      }
      znetPlugin.navigation.remember = async (route, reference) => {
        position = route ? {route, reference} : null;
      };
    };
    globalThis.__restoreAndRetireOnSave = snapshot => {
      configuration = structuredClone(snapshot.configuration);
      for (const [key, item] of Object.entries(snapshot.state)) state.set(key, structuredClone(item));
      const save = znetPlugin.configuration.save;
      znetPlugin.configuration.save = async (...args) => {
        await save(...args);
        return new Promise(() => {});
      };
    };
    globalThis.__connectAcceptanceSnapshot = () => ({
      configuration: structuredClone(configuration),
      configurationSaves,
      state: Object.fromEntries([...state.entries()].map(([key, item]) => [key, structuredClone(item)])),
      secrets: Object.fromEntries(secrets),
      tasks: Object.fromEntries(tasks),
      calls: structuredClone(calls),
      managedUsage: Object.fromEntries(managedUsage),
      messageRead, recoveredLogin, markReadCount, position, cache: Object.fromEntries(cache),
    });
    globalThis.__connectAcceptanceFailNextStateWrite = () => { failNextStateWrite = true; };
    globalThis.__connectAcceptanceFailNextSessionStateWrite = () => { failNextSessionStateWrite = true; };
    globalThis.__connectAcceptanceFailNextSubscriptionList = () => { failNextSubscriptionList = true; };
    globalThis.__connectAcceptanceFailNextSubscriptionRemoval = () => { failNextSubscriptionRemoval = true; };
    globalThis.__connectAcceptanceFailNextNotification = () => { failNextNotification = true; };
    globalThis.__lostDevice = () => {
      missingDeviceKey = true;
      dropLogin = 2;
      value.capabilities.operations.push('authorization.password-resumable','authorization.resume');
    };
    globalThis.__regeneratedKey = () => { mismatchedKey = true; };
    globalThis.__failMessages = () => {
      failMessages = true;
      for (const task of tasks.values()) task.lastAttempt = {state:'unconfirmed'};
    };
    globalThis.__disableUsage = () => {
      value.capabilities.operations = value.capabilities.operations.filter(op => op !== 'subscriptions.usage');
      for (const task of tasks.values()) task.lastAttempt={state:'unconfirmed'};
    };
    globalThis.__connectExpire = id => {
      const key = `source/${id}/session/current`;
      const stored = JSON.parse(secrets.get(key));
      stored.renewal_expires_at = 1;
      secrets.set(key, JSON.stringify(stored));
      for (const task of tasks.values()) task.lastAttempt = {state:'unconfirmed'};
    };
    globalThis.__connectAcceptanceResetMessageSummary = sourceId => {
      state.set(`source/${sourceId}/messages/summary`, {items: []});
    };
    globalThis.__connectAcceptanceSetCommunication = enabled => { communicationEnabled = enabled; };
    globalThis.__connectAcceptanceRejectConcurrentStateReads = () => { rejectConcurrentStateReads = true; };
  }, fixture);

  // A configuration commit revokes the calling document in ZNet Sink. Its
  // promise never settles, and only host storage survives the new document.
  const signedScript = await readFile(managementScript);
  async function verifyConfigurationReload() {
    async function mountManagement(persisted = {configuration: {provider_origins: '[]'}, state: {}}, failWrite = false) {
      const view = await context.newPage();
      view.setDefaultTimeout(5000);
      await view.goto(pathToFileURL(managementPage).href);
      await view.evaluate(snapshot => globalThis.__restoreAndRetireOnSave(snapshot), persisted);
      if (failWrite) await view.evaluate(() => globalThis.__connectAcceptanceFailNextStateWrite());
      await view.addStyleTag({path: managementStyle});
      await view.addScriptTag({url: `data:text/javascript;base64,${signedScript.toString('base64')}`});
      return view;
    }
    async function retire(view) {
      await view.waitForFunction(() => globalThis.__connectAcceptanceSnapshot().configurationSaves === 1);
      const snapshot = await view.evaluate(() => globalThis.__connectAcceptanceSnapshot());
      await view.close();
      return snapshot;
    }
    const adding = await mountManagement();
    await adding.locator('#addSource').click();
    await adding.locator('#sourceName').fill('测试来源');
    await adding.locator('#providerOrigin').fill(origin);
    await adding.locator('[data-sync-interval="1800"]').click();
    await adding.locator('#save').click();
    const committed = await retire(adding);
    assert.deepEqual(JSON.parse(committed.configuration.provider_origins), [origin]);
    const reopened = await mountManagement(committed);
    await reopened.waitForFunction(() => {
      const snapshot = globalThis.__connectAcceptanceSnapshot();
      return snapshot.configurationSaves || snapshot.state['sources/index']?.length;
    });
    const resumed = await reopened.evaluate(() => globalThis.__connectAcceptanceSnapshot());
    assert.equal(resumed.configurationSaves, 0, 'reopening must not overwrite the committed origins with an empty list');
    assert.equal(resumed.state['sources/index'].length, 1);
    const added = resumed.state['sources/index'][0];
    assert.equal(added.name, '测试来源');
    assert.equal(added.origin, origin);
    assert.equal(added.sync_interval_seconds, 1800);
    assert.equal(resumed.state['sources/pending'], undefined);
    await reopened.locator('#continueAccount').waitFor({state: 'visible'});
    await reopened.close();

    // Re-opening again must not recreate the source or start another save.
    const editing = await mountManagement(resumed);
    await editing.getByRole('button', {name: '管理来源', exact: true}).click();
    await editing.locator('#providerOrigin').fill('https://other.example.com');
    await editing.locator('#save').click();
    const edited = await retire(editing);
    const confirmEdit = await mountManagement(edited);
    await confirmEdit.locator('#sourceList').getByText('https://other.example.com', {exact: false}).waitFor();
    const changed = await confirmEdit.evaluate(() => globalThis.__connectAcceptanceSnapshot());
    assert.equal(changed.configurationSaves, 0);
    assert.deepEqual(changed.state['sources/index'], [{...added, origin: 'https://other.example.com'}]);
    await confirmEdit.close();

    // A page closed before configuration commit must retain the original index.
    const cancelled = await mountManagement({...edited, configuration: resumed.configuration});
    await cancelled.locator('#notice').getByText('上次来源变更未生效', {exact: false}).waitFor();
    const rejected = await cancelled.evaluate(() => globalThis.__connectAcceptanceSnapshot());
    assert.equal(rejected.configurationSaves, 0);
    assert.deepEqual(rejected.state['sources/index'], [added]);
    assert.equal(rejected.state['sources/pending'], undefined);
    await cancelled.close();

    // Losing the final write is recoverable without resubmitting configuration.
    const interrupted = await mountManagement(committed, true);
    await interrupted.locator('#notice').getByText('fixture state write failed', {exact: false}).waitFor();
    const failedCommit = await interrupted.evaluate(() => globalThis.__connectAcceptanceSnapshot());
    assert.deepEqual(failedCommit.state, committed.state);
    assert.equal(failedCommit.configurationSaves, 0);
    await interrupted.close();
    const recovered = await mountManagement(failedCommit);
    await recovered.locator('#continueAccount').waitFor({state: 'visible'});
    const restored = await recovered.evaluate(() => globalThis.__connectAcceptanceSnapshot());
    assert.deepEqual(restored.state['sources/index'], [added]);
    assert.equal(restored.state['sources/pending'], undefined);
    await recovered.locator('#backServiceSources').click();
    await recovered.getByRole('button', {name: '移除来源 测试来源'}).click();
    await recovered.locator('#confirm').click();
    const empty = await mountManagement(await retire(recovered));
    await empty.locator('#welcome').getByText('连接你的订阅服务').waitFor();
    const cleared = await empty.evaluate(() => globalThis.__connectAcceptanceSnapshot());
    assert.deepEqual(cleared.state['sources/index'], []);
    assert.deepEqual(JSON.parse(cleared.configuration.provider_origins), []);
    assert.equal(cleared.state['sources/pending'], undefined);
    assert.equal(cleared.configurationSaves, 0);
    await empty.close();
  }
  await verifyConfigurationReload();

  const page = await context.newPage();
  await page.goto(pathToFileURL(managementPage).href);
  await page.addStyleTag({path: managementStyle});
  await page.addScriptTag({url: `data:text/javascript;base64,${signedScript.toString('base64')}`});
  await page.locator('#view-sources').waitFor({state: 'visible'});
  await page.locator('#addSource').click();
  await page.locator('#sourceName').fill('Acceptance ZBoard');
  await page.locator('#providerOrigin').fill(origin);
  await page.locator('#networkPath').click();
  await page.locator('[data-znet-select-option][data-value="core"]').click();
  await page.locator('[data-sync-interval="1800"]').click();
  assert.equal(await page.locator('#networkPathValue').textContent(), '通过代理内核');
  await page.evaluate(() => globalThis.__connectAcceptanceFailNextStateWrite());
  await page.locator('#save').click();
  await page.locator('#notice').getByText('来源未保存，原配置未更改', {exact: false}).waitFor();
  const failedSave = await page.evaluate(() => globalThis.__connectAcceptanceSnapshot());
  assert.deepEqual(failedSave.configuration, {});
  assert.equal(failedSave.configurationSaves, 0);
  assert.equal(failedSave.state['sources/index'], undefined);
  assert.equal(failedSave.state['sources/pending'], undefined);
  assert.equal(await page.locator('#view-source').isVisible(), true);
  await page.evaluate(() => {
    const save = znetPlugin.configuration.save;
    znetPlugin.configuration.save = async () => {
      znetPlugin.configuration.save = save;
      throw new Error('configuration rejected');
    };
  });
  await page.locator('#save').click();
  await page.locator('#notice').getByText('保存来源配置失败', {exact: false}).waitFor();
  const refused = await page.evaluate(() => globalThis.__connectAcceptanceSnapshot());
  assert.equal(refused.configurationSaves, 0);
  assert.equal(refused.state['sources/pending'], undefined);
  assert.equal(refused.state['sources/index'], undefined);
  await page.locator('#save').click();
  await page.locator('#continueAccount').waitFor({state: 'visible'});
  assert.equal(await page.locator('#serviceTitle').textContent(), '服务已确认');
  await page.locator('#continueAccount').click();
  await page.locator('#account').fill('user@example.com');
  await page.locator('#password').fill('correct horse');
  await page.evaluate(() => globalThis.__connectAcceptanceFailNextSessionStateWrite());
  await page.evaluate(() => globalThis.__connectAcceptanceFailNextSubscriptionList());
  await page.locator('#login').click();
  await page.locator('#view-subscriptions').waitFor({state: 'visible'});
  assert.equal(await page.locator('#password').inputValue(), '');
  assert.match(await page.locator('#notice').textContent(), /设备已授权.*提交加密请求.*通过代理内核/u);
  const authorized = await page.evaluate(() => globalThis.__connectAcceptanceSnapshot());
  const pendingSource = authorized.state['sources/index'][0];
  assert.equal(authorized.secrets[`source/${pendingSource.id}/session/access`], undefined);
  assert.equal(authorized.secrets[`source/${pendingSource.id}/session/renewal`], undefined);
  assert.ok(authorized.state[`source/${pendingSource.id}/session/metadata`]);
  await page.locator('#retrySubscriptions').click();
  assert.match(await page.locator('#subscriptionList').textContent(), /Pro/u);
  await page.locator('#bindSubscription').click();
  await page.locator('#view-complete').waitFor({state: 'visible'});
  assert.equal(await page.locator('#completeName').textContent(), 'Acceptance ZBoard / Pro');
  assert.equal(await page.locator('#completeAccount').textContent(), 'user@example.com');
  assert.deepEqual((await page.evaluate(() => globalThis.__connectAcceptanceSnapshot())).managedUsage['7'],
    {usedBytes: 375, totalBytes: 1000, expireAtUnixMs: 1800000000000});
  await page.evaluate(sourceId => {
    globalThis.__connectAcceptanceResetMessageSummary(sourceId);
    globalThis.__connectAcceptanceFailNextNotification();
  }, pendingSource.id);
  await page.locator('#syncNow').click();
  await page.locator('#notice').getByText('新消息已同步，但系统提醒未送达', {exact: false}).waitFor();
  const failedNotification = await page.evaluate(() => globalThis.__connectAcceptanceSnapshot());
  assert.equal(failedNotification.state[`source/${pendingSource.id}/messages/summary`].items[0].message_id, '9');
  assert.ok(failedNotification.calls.some(call => call.method === 'log_write' &&
    call.args.message === 'Connect 消息已同步，通知未送达'));
  const notificationCount = failedNotification.calls.filter(call => call.method === 'notification_post').length;
  await page.locator('#syncNow').click();
  await page.locator('#notice[data-znet-notice="success"]').waitFor();
  const repeated = await page.evaluate(() => globalThis.__connectAcceptanceSnapshot());
  assert.equal(repeated.calls.filter(call => call.method === 'notification_post').length, notificationCount);
  assert.deepEqual((await page.evaluate(() => globalThis.__connectAcceptanceSnapshot())).managedUsage['7'],
    {usedBytes: 375, totalBytes: 1000, expireAtUnixMs: 1800000000000});
  await page.locator('#changeSubscription').click();
  await page.locator('#view-subscriptions').waitFor({state: 'visible'});
  assert.match(await page.locator('#subscriptionList').textContent(), /Pro（当前）/u);
  await page.locator('input[name="connect-subscription"][value="8"]').check();
  await page.evaluate(() => globalThis.__connectAcceptanceFailNextSubscriptionRemoval());
  await page.locator('#bindSubscription').click();
  await page.locator('#view-complete').waitFor({state: 'visible'});
  assert.equal(await page.locator('#completeName').textContent(), 'Acceptance ZBoard / Family');
  const switched = await page.evaluate(() => globalThis.__connectAcceptanceSnapshot());
  assert.equal(switched.state[`source/${pendingSource.id}/subscription/binding`].remote_subscription_id, '8');
  assert.equal(switched.state[`source/${pendingSource.id}/subscription/pending_removal`].id, 'connect:panel-example:7');
  assert.match(await page.locator('#notice').textContent(), /旧订阅移除失败/u);
  await page.locator('#backCompleteSources').click();
  await page.locator('#sourceList button', {hasText: '查看连接'}).click();
  await page.locator('#view-complete').waitFor({state: 'visible'});
  const retried = await page.evaluate(() => globalThis.__connectAcceptanceSnapshot());
  assert.equal(retried.state[`source/${pendingSource.id}/subscription/pending_removal`], undefined);
  assert.ok(retried.calls.some(call => call.method === 'subscription_remove' && call.args.subscriptionId === 'connect:panel-example:7'));
  assert.match(await page.locator('#messageList').textContent(), /Acceptance notice/u);
  assert.equal(await page.locator('#remaining').textContent(), '625');
  assert.equal(await page.locator('#quota').evaluate(node => node.value), .375);
  assert.equal(await page.locator('#unreadCount').textContent(), '1');
  await page.locator('#allMessages').click();
  await page.locator('#moreMessages').click();
  await page.locator('#inboxList').getByText('历史公告').waitFor();
  assert.equal(await page.locator('#inboxList button').count(), 3);
  assert.equal(await page.locator('#moreMessages').isVisible(), false);
  assert.equal((await page.evaluate(() => globalThis.__connectAcceptanceSnapshot())).markReadCount, 0);
  await page.locator('#unread').click();
  await page.locator('#inboxList button').waitFor();
  await page.locator('#home').click();
  const viewport = page.viewportSize();
  await page.setViewportSize({width: 832, height: 377});
  const openNotice = () => page.locator('#messageList button', {hasText: 'Acceptance notice'}).click();
  const dialog = page.locator('#messageDialog');
  const article = page.locator('#messageDetailBody');
  await page.evaluate(() => globalThis.__enableResume());
  await openNotice();
  await dialog.waitFor({state: 'visible'});
  const checkLayout = () => dialog.evaluate(node => {
    const rect = id => document.getElementById(id).getBoundingClientRect();
    const body = document.getElementById('messageDetailBody');
    const bounds = node.getBoundingClientRect();
    return {
      fits: bounds.top >= 0 && bounds.bottom <= innerHeight && bounds.width <= innerWidth,
      title: rect('messageDetailTitle').top >= bounds.top && rect('messageDetailTitle').bottom <= rect(body.id).top,
      close: rect('closeMessage').bottom <= bounds.bottom && rect('closeMessage').bottom <= rect(body.id).top,
      scrollable: body.scrollHeight > body.clientHeight && body.clientHeight > 80 && body.scrollWidth <= body.clientWidth,
      atStart: body.scrollTop === 0 && node.scrollTop === 0,
    };
  });
  const expected = {fits:true, title:true, close:true, scrollable:true, atStart:true};
  assert.deepEqual(await checkLayout(), expected);
  assert.equal(await article.locator('strong').textContent(), '处理方法：');
  assert.equal(await article.locator('code').textContent(), 'path');
  assert.equal(await article.locator('ol li').count(), 3);
  assert.match(await article.textContent(), /<img src=x>/);
  assert.equal(await article.locator('img,script,a').count(), 0);
  await article.evaluate(node => { node.scrollTop = node.scrollHeight; });
  assert.deepEqual(await checkLayout(), {...expected, atStart:false});
  await page.waitForFunction(() => globalThis.__connectAcceptanceSnapshot().messageRead);
  const reading = await page.evaluate(() => globalThis.__connectAcceptanceSnapshot());
  assert.deepEqual(reading.position, {route: 'overview.' + pendingSource.id, reference: '9'});
  assert.equal(reading.markReadCount, 1);
  // A stale summary and pending maintenance must not cause a second write on resume.
  reading.cache['source/' + pendingSource.id + '/messages/page'].items[0].read_at = null;
  reading.state['source/' + pendingSource.id + '/subscription/pending_removal'] = {id:'old'};
  reading.tasks = {};
  const restored = await context.newPage();
  await restored.goto(pathToFileURL(managementPage).href);
  await restored.evaluate(snapshot => globalThis.__enableResume(snapshot), reading);
  await restored.addStyleTag({path: managementStyle});
  await restored.addScriptTag({url: `data:text/javascript;base64,${signedScript.toString('base64')}`});
  await restored.locator('#messageDialog').waitFor({state: 'visible'});
  assert.equal(await restored.locator('#messageDetailTitle').textContent(), 'Acceptance notice');
  const afterResume = await restored.evaluate(() => globalThis.__connectAcceptanceSnapshot());
  assert.equal(afterResume.markReadCount, 0);
  assert.equal(afterResume.calls.some(call => ['subscription_remove', 'schedule_put', 'subscription_apply'].includes(call.method)), false);
  await restored.close();

  // Cold visits and delayed notifications must recheck the vault. A restored
  // view can read the current state, but cannot replay authorization or writes.
  const previousVisit = await page.evaluate(() => globalThis.__connectAcceptanceSnapshot());
  const mountVisit = async initial => {
    const view = await context.newPage();
    await view.goto(pathToFileURL(managementPage).href);
    await view.evaluate(async ({snapshot, initial}) => {
      globalThis.__enableResume(snapshot);
      const id = snapshot.state['sources/index'][0].id;
      await znetPlugin.storage.putJson(null, 'state', `source/${id}/session/metadata`, '{broken');
      znetPlugin.navigation.initial = () => initial;
    }, {snapshot:previousVisit, initial});
    await view.addStyleTag({path: managementStyle});
    await view.addScriptTag({url: `data:text/javascript;base64,${signedScript.toString('base64')}`});
    return view;
  };
  for (const [route,target] of [['subscriptions.'+pendingSource.id,'subscriptions'],
    ['authorization.'+pendingSource.id,'account'],['add','source']]) {
    const view = await mountVisit({route,resumed:true});
    await view.locator('#view-'+target).waitFor();
    await view.locator('#workspaceMain:not([aria-busy])').waitFor();
    assert.equal(await view.locator('#password').inputValue(),'');
    const resumed = await view.evaluate(() => globalThis.__connectAcceptanceSnapshot());
    assert.equal(resumed.calls.some(c => ['subscription_apply','schedule_put','subscription_remove'].includes(c.method)),false);
    await view.close();
  }
  const delayed = await mountVisit({route:'authorization.'+pendingSource.id});
  await delayed.locator('#view-complete').waitFor();
  await delayed.locator('#workspaceMain:not([aria-busy])').waitFor();
  assert.equal((await delayed.evaluate(() => globalThis.__connectAcceptanceSnapshot())).state[`source/${pendingSource.id}/session/metadata`].user_id,'42');
  await delayed.close();
  const cold = await mountVisit(null);
  await cold.locator('#view-complete').waitFor();
  await cold.locator('#workspaceMain:not([aria-busy])').waitFor();
  assert.equal(await cold.locator('#messageDialog').isVisible(), false);
  await cold.locator('#manageSource').click();
  await cold.locator('#sourceName').fill('未保存的修改');
  await cold.locator('[data-open-diagnostics]').click();
  await cold.locator('#diagnose').click();
  await cold.locator('#checks [data-state="ready"]').first().waitFor();
  await cold.locator('#closeDiagnostics').click();
  assert.equal(await cold.locator('#sourceName').inputValue(), '未保存的修改');
  await cold.locator('#home').click();
  await cold.locator('#manageSource').click();
  assert.equal(await cold.locator('#sourceName').inputValue(), 'Acceptance ZBoard');
  // Losing derived public state must not stop reconciliation of all tasks.
  await cold.evaluate(async id => {
    await znetPlugin.storage.delete(null,'state',`source/${id}/session/metadata`);
    globalThis.__failTask();
  },pendingSource.id);
  await cold.locator('[data-sync-interval="21600"]').click();
  await cold.locator('#save').click();
  await cold.locator('#view-sources').waitFor();
  const partial = await cold.evaluate(() => globalThis.__connectAcceptanceSnapshot());
  assert.equal(Object.values(partial.tasks).filter(t => t.intervalSeconds === 21600).length,2);
  assert.match(await cold.locator('#notice').textContent(), /后台同步任务未更新/u);
  await cold.locator('#sourceList button',{hasText:'查看连接'}).click();
  await cold.locator('#view-complete').waitFor();
  const repaired = await cold.evaluate(() => globalThis.__connectAcceptanceSnapshot());
  assert.equal(Object.values(repaired.tasks).filter(t => t.intervalSeconds === 21600).length,3);
  await cold.locator('#backCompleteSources').click();
  await cold.locator('#reauthorize').click();
  for (const malformed of [false,true]) {
    await cold.evaluate(bad => globalThis.__failPassword(bad),malformed);
    await cold.locator('#account').fill('user@example.com');
    await cold.locator('#password').fill('correct horse');
    await cold.locator('#login').click();
    await cold.locator('#workspaceMain:not([aria-busy])').waitFor();
    const failed = await cold.evaluate(() => globalThis.__connectAcceptanceSnapshot());
    const key = `source/${pendingSource.id}/session/current`;
    assert.equal(failed.secrets[key],repaired.secrets[key]);
    assert.equal(failed.position.route,'authorization.'+pendingSource.id);
    assert.equal(await cold.locator('#view-account').isVisible(),true);
  }
  await cold.close();
  await page.bringToFront();
  await page.locator('#closeMessage').click();
  await dialog.waitFor({state: 'hidden'});
  await page.setViewportSize({width: 338, height: 377});
  await openNotice();
  await dialog.waitFor({state: 'visible'});
  assert.deepEqual(await checkLayout(), expected);
  await page.keyboard.press('Escape');
  await dialog.waitFor({state: 'hidden'});
  await page.waitForFunction(() => globalThis.__connectAcceptanceSnapshot().position?.reference === undefined);
  assert.equal(await page.evaluate(() => globalThis.__connectAcceptanceSnapshot().position.route), 'overview.' + pendingSource.id);
  await page.setViewportSize(viewport);
  await page.locator('#inbox').click();
  await page.locator('#unread').click();
  await page.locator('#inboxList').getByText('没有未读消息').waitFor();
  await page.locator('#all').click();
  await page.locator('#inboxList button').first().click();
  await page.locator('#next').click();
  await page.locator('#messageDetailTitle').getByText('服务维护通知').waitFor();
  assert.equal(await page.locator('#next').isDisabled(), false);
  await page.locator('#previous').click();
  await page.locator('#messageDetailTitle').getByText('Acceptance notice').waitFor();
  await page.locator('#closeMessage').click();
  await page.locator('#view-inbox').waitFor();
  assert.equal((await page.evaluate(() => globalThis.__connectAcceptanceSnapshot())).markReadCount, 1);

  await page.locator('#backCompleteSources').click();
  assert.equal(await page.evaluate(() => globalThis.__connectAcceptanceSnapshot().position.route), 'sources');
  await page.evaluate(() => globalThis.__connectAcceptanceRejectConcurrentStateReads());
  await page.locator('#sourceList button', {hasText: '查看连接'}).click();
  await page.locator('#view-complete').waitFor({state: 'visible'});
  let scheduled = await page.evaluate(() => globalThis.__connectAcceptanceSnapshot());
  const configurationSavesBeforeIntervalEdit = scheduled.configurationSaves;
  assert.equal(scheduled.calls.filter(call => call.method === 'schedule_put').length, 3);
  assert.deepEqual(Object.values(scheduled.tasks).map(task => task.intervalSeconds), [1800, 1800, 1800]);
  await page.locator('#manageSource').click();
  await page.locator('[data-sync-interval="21600"]').click();
  await page.locator('#save').click();
  await page.locator('#view-sources').waitFor({state: 'visible'});
  scheduled = await page.evaluate(() => globalThis.__connectAcceptanceSnapshot());
  assert.deepEqual(Object.values(scheduled.tasks).map(task => task.intervalSeconds), [21600, 21600, 21600]);
  assert.equal(scheduled.calls.filter(call => call.method === 'schedule_put').length, 6);
  assert.equal(scheduled.configurationSaves, configurationSavesBeforeIntervalEdit);
  assert.match(await page.locator('#notice').textContent(), /来源设置已保存，自动同步：每 6 小时/u);
  await page.locator('#sourceList button', {hasText: '管理来源'}).click();
  await page.locator('#view-source').waitFor({state: 'visible'});
  await page.locator('#autoSync').click();
  assert.equal(await page.locator('#syncIntervals').isVisible(), false);
  await page.locator('#save').click();
  scheduled = await page.evaluate(() => globalThis.__connectAcceptanceSnapshot());
  assert.deepEqual(scheduled.tasks, {});
  assert.ok(scheduled.calls.some(call => call.method === 'schedule_delete'));
  assert.equal(scheduled.configurationSaves, configurationSavesBeforeIntervalEdit);
  await page.locator('#sourceList button', {hasText: '管理来源'}).click();
  assert.equal(await page.locator('#autoSync').getAttribute('aria-checked'), 'false');
  await page.locator('#autoSync').click();
  await page.locator('[data-sync-interval="3600"]').click();
  await page.locator('#save').click();
  scheduled = await page.evaluate(() => globalThis.__connectAcceptanceSnapshot());
  assert.deepEqual(Object.values(scheduled.tasks).map(task => task.intervalSeconds), [3600, 3600, 3600]);
  assert.equal(scheduled.configurationSaves, configurationSavesBeforeIntervalEdit);

  await page.evaluate(id => globalThis.__connectExpire(id), pendingSource.id);
  await page.locator('#sourceList button', {hasText:'查看连接'}).click();
  await page.locator('#view-account').waitFor({state:'visible'});
  await page.locator('#account').fill('user@example.com');
  await page.locator('#password').fill('correct horse');
  await page.locator('#login').click();
  await page.locator('#view-subscriptions').waitFor({state:'visible'});
  const beforeConfirm = await page.evaluate(() => globalThis.__connectAcceptanceSnapshot());
  assert.ok(Object.values(beforeConfirm.tasks).every(t => t.lastAttempt?.state === 'unconfirmed'));
  await page.locator('#bindSubscription').click();
  await page.locator('#view-complete').waitFor({state:'visible'});
  const recovered = await page.evaluate(() => globalThis.__connectAcceptanceSnapshot());
  assert.equal(recovered.state[`source/${pendingSource.id}/subscription/binding`].remote_subscription_id, '8');
  assert.equal(Object.values(recovered.tasks).filter(t=>!t.lastAttempt).length, 3);
  await page.evaluate(() => globalThis.__lostDevice());
  await page.locator('#backCompleteSources').click();
  await page.locator('#reauthorize').click();
  await page.locator('#account').fill('user@example.com');
  await page.locator('#password').fill('correct horse');
  await page.locator('#login').click();
  await page.locator('#confirm').click();
  await page.locator('#view-subscriptions').waitFor({state:'visible',timeout:8000});
  const reissued=await page.evaluate(()=>globalThis.__connectAcceptanceSnapshot());
  assert.equal(reissued.recoveredLogin,true);
  const root = `source/${pendingSource.id}/`;
  assert.notEqual(reissued.state[root+'device/identity'].device_id,recovered.state[root+'device/identity'].device_id);
  assert.equal(reissued.state[root+'subscription/binding'].remote_subscription_id,'8');
  assert.ok(!JSON.stringify(reissued.secrets).includes('correct horse'));
  await page.locator('#bindSubscription').click();
  await page.locator('#view-complete').waitFor({state:'visible'});
  await page.evaluate(() => globalThis.__regeneratedKey());
  await page.locator('#backCompleteSources').click();
  await page.locator('#reauthorize').click();
  await page.locator('#account').fill('user@example.com');
  await page.locator('#password').fill('correct horse');
  await page.locator('#login').click();
  await page.locator('#confirm').click();
  await page.locator('#view-subscriptions').waitFor({state:'visible',timeout:8000});
  const regenerated = await page.evaluate(()=>globalThis.__connectAcceptanceSnapshot());
  assert.notEqual(regenerated.state[root+'device/identity'].device_id,reissued.state[root+'device/identity'].device_id);
  assert.equal(regenerated.state[root+'subscription/binding'].remote_subscription_id,'8');
  await page.locator('#bindSubscription').click();
  await page.locator('#view-complete').waitFor({state:'visible'});
  await page.evaluate(() => globalThis.__failMessages());
  await page.locator('#syncNow').click();
  await page.locator('#notice').getByText('消息同步失败',{exact:false}).waitFor();
  const failedMessages = await page.evaluate(() => globalThis.__connectAcceptanceSnapshot());
  assert.deepEqual(Object.values(failedMessages.tasks).filter(t=>t.lastAttempt).map(t=>t.action.split('.')[0]),['messages']);
  await page.evaluate(() => globalThis.__disableUsage());
  await page.locator('#syncNow').click();
  await page.locator('#notice').getByText('流量信息更新失败',{exact:false}).waitFor();
  const separate = await page.evaluate(() => globalThis.__connectAcceptanceSnapshot());
  assert.deepEqual(Object.values(separate.tasks).filter(t=>t.lastAttempt).map(t=>t.action.split('.')[0]),['usage']);
  await page.locator('#backCompleteSources').click();
  await page.evaluate(() => globalThis.__connectAcceptanceSetCommunication(false));
  await page.locator('#sourceList button', {hasText: '查看连接'}).click();
  await page.locator('#view-service').waitFor({state: 'visible'});
  assert.equal(await page.locator('#serviceTitle').textContent(), 'ZBoard 尚未启用 Connect');
  await page.evaluate(async id => {
    globalThis.__connectAcceptanceSetCommunication(true);
    await znetPlugin.storage.putJson(null,'cache',`source/${id}/messages/page`,{items:[null]});
  }, pendingSource.id);
  await page.locator('#refresh').click();
  await page.locator('#view-complete').waitFor();
  await page.locator('#workspaceMain:not([aria-busy])').waitFor();

  const snapshot = await page.evaluate(() => globalThis.__connectAcceptanceSnapshot());
  assert.deepEqual(JSON.parse(snapshot.configuration.provider_origins), [origin]);
  const source = snapshot.state['sources/index'][0];
  assert.equal(source.network_path, 'core');
  assert.ok(snapshot.calls.some(call => call.method === 'configured_request' &&
    call.args.url.endsWith('/exchange') && call.args.route === 'core'));
  assert.equal(snapshot.state[`source/${source.id}/subscription/binding`].id, 'connect:panel-example:8');
  assert.equal(snapshot.state[`source/${source.id}/messages/summary`].unread, 0);
  assert.ok(!JSON.stringify(snapshot.state[`source/${source.id}/messages/summary`]).includes('title'));
  assert.equal(snapshot.messageRead, true);
  assert.equal(Object.values(snapshot.secrets).includes('correct horse'), false);
  const applied = snapshot.calls.find(call => call.method === 'subscription_apply');
  assert.ok(applied);
  assert.equal(applied.args.format, 'znet-sink');
  assert.equal(Buffer.from(applied.args.content, 'base64').toString('utf8'), rawSubscription);
  assert.ok(snapshot.calls.some(call => call.method === 'schedule_put'));
  assert.ok(snapshot.calls.some(call => call.method === 'notification_post'));
  const logEntries = snapshot.calls.filter(call => call.method === 'log_write');
  assert.ok(logEntries.some(call => call.args.message === 'Connect 手动同步完成' &&
    call.args.fields.action === 'syncNow'));
  assert.ok(logEntries.some(call => call.args.message === 'Connect 订阅关联需关注' &&
    call.args.fields.action === 'bindSubscription'));
  assert.equal(JSON.stringify(logEntries).includes('correct horse'), false);
  assert.equal(JSON.stringify(logEntries).includes('user@example.com'), false);

  await page.locator('#backCompleteSources').click();
  await page.locator('#addSource').click();
  await page.locator('#sourceName').fill('Other ZBoard');
  await page.locator('#providerOrigin').fill('https://other.example.com');
  await page.locator('#save').click();
  await page.locator('#switchSource').click();
  await page.locator('#sourceOptions button').filter({hasText:'Acceptance ZBoard'}).click();
  await page.locator('#view-complete').waitFor();
  await page.locator('#switchSource').click();
  await page.locator('#sourceOptions button').filter({hasText:'Other ZBoard'}).click();
  await page.locator('#view-service').waitFor();
  assert.equal(await page.locator('#sections').isVisible(), false);
  assert.equal(await page.locator('#completeAccount').textContent(), '—');
  await page.locator('#backServiceSources').click();
  await page.locator('#sourceList button[aria-label="移除来源 Acceptance ZBoard"]').click();
  await page.locator('#cancel').click();
  await page.locator('#workspaceMain:not([aria-busy])').waitFor();
  assert.equal((await page.evaluate(() => globalThis.__connectAcceptanceSnapshot())).state['sources/index'].length, 2);
  await page.locator('#sourceList button[aria-label="移除来源 Acceptance ZBoard"]').click();
  await page.locator('#confirm').click();
  await page.locator('#workspaceMain:not([aria-busy])').waitFor();
  const removed = await page.evaluate(() => globalThis.__connectAcceptanceSnapshot());
  assert.equal(removed.state['sources/index'].length, 1);
  assert.equal(removed.state['sources/index'][0].name, 'Other ZBoard');
  assert.deepEqual(JSON.parse(removed.configuration.provider_origins), ['https://other.example.com']);
  assert.deepEqual(removed.tasks, {});
  assert.equal(removed.state[`source/${source.id}/subscription/binding`], undefined);
  assert.ok(removed.calls.some(call => call.method === 'subscription_remove' &&
    call.args.subscriptionId === 'connect:panel-example:8' && call.args.removeAssociatedConfig === true));
  const stickyNotice = await page.locator('[data-znet-workspace-main]').evaluate(container => {
    container.style.height = '240px';
    container.style.overflow = 'auto';
    document.getElementById('sourceList').style.minHeight = '900px';
    container.scrollTop = container.scrollHeight;
    const bounds = container.getBoundingClientRect();
    const notice = document.getElementById('notice');
    return {position: getComputedStyle(notice).position, top: notice.getBoundingClientRect().top, containerTop: bounds.top};
  });
  assert.equal(stickyNotice.position, 'sticky');
  assert.ok(stickyNotice.top >= stickyNotice.containerTop && stickyNotice.top < stickyNotice.containerTop + 20);
  console.log('ZNet Sink installed management-page flow passed.');
} finally {
  await browser.close();
}
