import {sessionUsable} from './session.mjs';
/**
 * Pure, host-rendered declarative overview widget builder for Connect.
 *
 * Reads only Connect's own persisted non-secret state (never invokes network
 * calls, never touches secrets, and returns strictly bounded plain text).
 */

const DAY_MS = 86_400_000;

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  const digits = idx === 0 ? 0 : value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(digits)} ${units[idx]}`;
}

function formatUtcDate(unixMs) {
  if (!Number.isFinite(unixMs) || unixMs <= 0) return '—';
  // Pure arithmetic civil-from-days (Howard Hinnant), safe inside deterministic QuickJS without Date.
  const z = Math.floor(unixMs / DAY_MS) + 719468;
  const era = Math.floor((z >= 0 ? z : z - 146096) / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const y = yoe + era * 400;
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const day = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const month = mp + (mp < 10 ? 3 : -9);
  const year = y + (month <= 2 ? 1 : 0);
  const pad2 = (n) => (n < 10 ? `0${n}` : `${n}`);
  return `${year}-${pad2(month)}-${pad2(day)}`;
}

function validUsage(usage) {
  return Boolean(
    usage &&
      typeof usage === 'object' &&
      Number.isSafeInteger(usage.used_bytes) &&
      usage.used_bytes >= 0 &&
      Number.isSafeInteger(usage.total_bytes) &&
      usage.total_bytes > 0 &&
      Number.isSafeInteger(usage.expire_at_unix_ms) &&
      usage.expire_at_unix_ms > 0,
  );
}

export function buildOverviewWidget({sources, parseStored, sourceStateKey, nowUnixMs}) {
  const now = Number.isFinite(nowUnixMs) && nowUnixMs > 0 ? nowUnixMs : 0;
  const list = Array.isArray(sources) ? sources : [];

  if (list.length === 0) {
    return {
      title: 'Connect 订阅',
      subtitle: '尚未添加 ZBoard 服务来源',
      statusLabel: '未配置',
      statusTone: 'neutral',
      rows: [
        {label: '下一步', value: '添加 HTTPS 服务地址并完成设备授权'},
      ],
      action: {
        label: '前往配置',
        pageId: 'manage',
        route: 'sources',
      },
    };
  }

  const enriched = list.map((source) => {
    const read = (suffix) => parseStored(sourceStateKey(source, suffix));
    return {
      source,
      session: read('session/metadata'),
      binding: read('subscription/binding'),
      usage: read('subscription/usage'),
      usageCheckedAt: read('subscription/usage_checked_at'),
      usageError: read('subscription/usage_error'),
      messages: read('messages/summary'),
    };
  });

  const active = enriched.filter(item => sessionUsable(item.session, Math.floor(now / 1000)));
  let totalUnread = 0;
  let latestUnread = null;
  for (const item of active) {
    const unread = Number.isSafeInteger(item.messages?.unread) ? item.messages.unread : 0;
    totalUnread += unread;
    if (!latestUnread && unread > 0 && Array.isArray(item.messages?.items)) {
      const firstUnread = item.messages.items.find((msg) => msg && msg.read_at == null && typeof msg.message_id === 'string');
      if (firstUnread) {
        latestUnread = {sourceId: item.source.id, messageId: firstUnread.message_id};
      }
    }
  }

  const primary =
    active.find((item) => item.binding?.remote_subscription_id && validUsage(item.usage)) ??
    active.find((item) => item.binding?.remote_subscription_id) ??
    active[0] ??
    enriched.find(item => item.binding?.remote_subscription_id) ??
    enriched[0];

  const hasSession = active.includes(primary);
  if (!hasSession || !primary.binding?.remote_subscription_id) {
    const verify = !hasSession && Boolean(primary.binding?.remote_subscription_id);
    return {
      title: 'Connect 订阅',
      subtitle: primary.source.name || primary.source.origin,
      statusLabel: hasSession ? '待选订阅' : verify ? '待核验' : '待授权',
      statusTone: 'warning',
      metrics: [
        {label: '已配来源', value: `${list.length} 个`},
        {label: '未读消息', value: `${totalUnread} 条`, tone: totalUnread > 0 ? 'warning' : 'neutral'},
      ],
      rows: [
        {label: '当前阶段', value: hasSession ? '设备已授权，请选择托管订阅' : verify ? '请打开连接核验设备授权' : '请验证服务身份并完成授权'},
      ],
      action: {
        label: hasSession ? '选择订阅' : verify ? '查看连接' : '前往授权',
        pageId: 'manage',
        route: hasSession || verify ? `overview.${primary.source.id}` : `authorization.${primary.source.id}`,
      },
    };
  }

  const usage = validUsage(primary.usage) ? primary.usage : null;
  const expired = Boolean(usage && now > 0 && usage.expire_at_unix_ms <= now);
  const ratio = usage ? usage.used_bytes / usage.total_bytes : null;
  const exhausted = Boolean(usage && usage.used_bytes >= usage.total_bytes);
  const tight = Boolean(ratio !== null && ratio >= 0.85 && !exhausted);

  let statusLabel = '待同步';
  let statusTone = 'neutral';
  if (expired) {
    statusLabel = '已到期';
    statusTone = 'danger';
  } else if (exhausted) {
    statusLabel = '流量用尽';
    statusTone = 'danger';
  } else if (tight) {
    statusLabel = '额度紧张';
    statusTone = 'warning';
  } else if (primary.usageError?.message) {
    statusLabel = '用量未同步';
    statusTone = 'warning';
  } else if (usage) {
    statusLabel = '正常';
    statusTone = 'success';
  }

  const remainingBytes = usage ? Math.max(0, usage.total_bytes - usage.used_bytes) : null;
  const remainingTone = !usage
    ? 'neutral'
    : exhausted
      ? 'danger'
      : tight
        ? 'warning'
        : 'success';

  const metrics = [
    {
      label: '剩余流量',
      value: remainingBytes === null ? '待同步' : formatBytes(remainingBytes),
      tone: remainingTone,
    },
    {
      label: '未读消息',
      value: `${totalUnread} 条`,
      tone: totalUnread > 0 ? 'warning' : 'neutral',
    },
  ];
  if (list.length > 1) {
    metrics.push({label: '来源数', value: `${list.length} 个`, tone: 'neutral'});
  }

  const progress = usage
    ? {
        label: '流量额度',
        percent: Math.min(100, Math.max(0, Math.round((usage.used_bytes / usage.total_bytes) * 1000) / 10)),
        detail: `${formatBytes(usage.used_bytes)} / ${formatBytes(usage.total_bytes)}`,
        tone: exhausted ? 'danger' : tight ? 'warning' : 'success',
      }
    : undefined;

  const rows = [];
  if (usage) {
    const daysLeft = now > 0 ? Math.ceil((usage.expire_at_unix_ms - now) / DAY_MS) : null;
    const expiryValue = expired
      ? `${formatUtcDate(usage.expire_at_unix_ms)} · 已到期`
      : daysLeft !== null
        ? `${formatUtcDate(usage.expire_at_unix_ms)} · 剩 ${daysLeft} 天`
        : formatUtcDate(usage.expire_at_unix_ms);
    rows.push({
      label: '到期时间',
      value: expiryValue,
      tone: expired ? 'danger' : daysLeft !== null && daysLeft <= 7 ? 'warning' : 'neutral',
    });
  } else {
    rows.push({label: '已关联订阅', value: primary.binding.name || primary.binding.remote_subscription_id});
  }

  if (typeof primary.usageError?.message === 'string' && primary.usageError.message.trim()) {
    rows.push({
      label: '同步提示',
      value: primary.usageError.message.trim().slice(0, 96),
      tone: 'warning',
    });
  }

  const timestamps = [
    usage?.checked_at,
    primary.usageCheckedAt,
    primary.messages?.checked_at,
  ].filter((ts) => Number.isSafeInteger(ts) && ts > 0);
  const updatedAtUnixMs = timestamps.length > 0 ? Math.max(...timestamps) : undefined;

  const action = latestUnread
    ? {
        label: '查看消息',
        pageId: 'manage',
        route: `messages.${latestUnread.sourceId}`,
        reference: latestUnread.messageId,
      }
    : {
        label: '管理',
        pageId: 'manage',
        route: `overview.${primary.source.id}`,
      };

  const subtitleParts = [primary.source.name];
  if (primary.binding.name && primary.binding.name !== primary.source.name) {
    subtitleParts.push(primary.binding.name);
  }

  return {
    title: 'Connect 订阅',
    subtitle: subtitleParts.filter(Boolean).join(' · '),
    statusLabel,
    statusTone,
    metrics,
    ...(progress ? {progress} : {}),
    rows,
    ...(updatedAtUnixMs ? {updatedAtUnixMs} : {}),
    action,
  };
}
