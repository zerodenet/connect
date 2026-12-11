import test from 'node:test';
import assert from 'node:assert/strict';
import connectComponent from '../src/foundation.mjs';

const runComponent = (pluginInput) => {
  const previousInput = globalThis.pluginInput;
  const previousSdk = globalThis.hostSdkCall;
  try {
    globalThis.pluginInput = pluginInput;
    globalThis.hostSdkCall = () => {
      throw new Error('widget.overview must stay pure and read-only without host SDK IO');
    };
    return connectComponent();
  } finally {
    globalThis.pluginInput = previousInput;
    globalThis.hostSdkCall = previousSdk;
  }
};

const encodeState = (value) => Buffer.from(JSON.stringify(value), 'utf8').toString('base64');

test('widget.overview reports unconfigured state with management deep-link', () => {
  const result = runComponent({
    configuration: {provider_origins: '[]'},
    state: {},
    invocation: {action: 'widget.overview', payload: {widgetId: 'connect-overview'}, now_unix_ms: 1_800_000_000_000},
  });
  assert.equal(result.znet_plugin_result, 1);
  assert.equal(result.value.title, 'Connect 订阅');
  assert.equal(result.value.statusLabel, '未配置');
  assert.equal(result.value.statusTone, 'neutral');
  assert.deepEqual(result.value.action, {label: '前往配置', pageId: 'manage', route: 'sources'});
});

test('widget.overview renders quota progress, expiry, and unread message deep-link from cached state', () => {
  const now = Date.UTC(2026, 11, 11, 12, 0, 0);
  const expire = now + 15 * 86_400_000;
  const gib = 1024 ** 3;
  const result = runComponent({
    configuration: {provider_origins: '["https://panel.example.com"]'},
    state: {
      'sources/index': encodeState([{id: 'src-1', name: '主力面板', origin: 'https://panel.example.com', network_path: 'direct'}]),
      'source/src-1/session/metadata': encodeState({user_id: 'u1', device_id: 'd1'}),
      'source/src-1/subscription/binding': encodeState({id: 'managed-1', name: 'Pro 套餐', remote_subscription_id: 'sub-1', revision: 'rev-1'}),
      'source/src-1/subscription/usage': encodeState({
        used_bytes: 35 * gib,
        total_bytes: 100 * gib,
        expire_at_unix_ms: expire,
        checked_at: now - 60_000,
        plan_name: '全球高速 Pro',
      }),
      'source/src-1/messages/summary': encodeState({
        checked_at: now - 30_000,
        unread: 2,
        items: [
          {message_id: 'msg-9', title: '线路维护通知', read_at: null},
          {message_id: 'msg-8', title: '账单提醒', read_at: null},
        ],
      }),
    },
    invocation: {action: 'widget.overview', payload: {widgetId: 'connect-overview'}, now_unix_ms: now},
  });

  const data = result.value;
  assert.equal(data.statusLabel, '正常');
  assert.equal(data.statusTone, 'success');
  assert.equal(data.subtitle, '主力面板 · Pro 套餐');
  assert.equal(data.progress.percent, 35);
  assert.equal(data.progress.detail, '35.0 GiB / 100 GiB');
  assert.equal(data.metrics[0].label, '剩余流量');
  assert.equal(data.metrics[0].value, '65.0 GiB');
  assert.equal(data.metrics[1].label, '未读消息');
  assert.equal(data.metrics[1].value, '2 条');
  assert.equal(data.rows[0].label, '当前套餐');
  assert.equal(data.rows[0].value, '全球高速 Pro');
  assert.match(data.rows[1].value, /剩 15 天/);
  assert.equal(data.updatedAtUnixMs, now - 30_000);
  assert.deepEqual(data.action, {
    label: '查看消息',
    pageId: 'manage',
    route: 'messages.src-1',
    reference: 'msg-9',
  });
});

test('widget.overview flags tight quota and expired subscriptions with appropriate tones', () => {
  const now = Date.UTC(2026, 11, 11, 12, 0, 0);
  const gib = 1024 ** 3;
  const expired = runComponent({
    configuration: {},
    state: {
      'sources/index': encodeState([{id: 'src-1', name: 'Panel', origin: 'https://panel.example.com'}]),
      'source/src-1/subscription/binding': encodeState({id: 'm1', name: 'Sub', remote_subscription_id: 'sub-1'}),
      'source/src-1/subscription/usage': encodeState({
        used_bytes: 90 * gib,
        total_bytes: 100 * gib,
        expire_at_unix_ms: now - 3600_000,
        checked_at: now - 1000,
      }),
    },
    invocation: {action: 'widget.overview', payload: {widgetId: 'connect-overview'}, now_unix_ms: now},
  });
  assert.equal(expired.value.statusLabel, '已到期');
  assert.equal(expired.value.statusTone, 'danger');
  assert.deepEqual(expired.value.action, {label: '管理', pageId: 'manage', route: 'overview.src-1'});
});
