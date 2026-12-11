# Connect 概览小组件与 ZBoard 联动设计说明

本文档说明 `org.zerodenet.connect.znet-sink` 接入 ZNet Sink 声明式概览小组件（`znet-sink.ui.widget.v1`）后的边界，以及后续在 ZBoard 侧联动时的非破坏性演进设计（供 ZBoard 对话直接对齐）。

## 1. 客户端现阶段（无需等待 ZBoard 改造）

- `Connect` 新增声明式小组件 `connect-overview`（`action: widget.overview`），纯本地只读读取插件已持久化的状态：
  - `source/<id>/subscription/binding`
  - `source/<id>/subscription/usage`（在现有 `subscriptions.usage` 同步成功时顺带写入，零额外网络请求）
  - `source/<id>/subscription/usage_error` / `subscription/usage_checked_at`
  - `source/<id>/messages/summary`
- **零新增敏感权限**：仅依赖既有 `plugin.storage.read`，新增声明 UI surface `znet-sink.ui.widget.v1`。
- **零协议破坏**：完全兼容现有 `org.zerodenet.connect.zboard` v0.0.1 / v0.0.2 服务端。

## 2. 后续 ZBoard 侧可选增强（全部向后兼容）

在 ZBoard 单独推进时，可按需补齐以下 3 项非破坏性能力：

1. **可选扩展 `subscriptions.usage` 投影字段（加法扩展）**：
   - 现有必选字段保持不变：`subscription_id`、`used_bytes`、`total_bytes`、`expire_at_unix_ms`。
   - 可选新增只读字段：
     - `plan_name?: string`（当前套餐名称，如 `全球高速 Pro`）
     - `reset_at_unix_ms?: integer`（下次周期流量重置时间戳）
   - 客户端 `Connect` 小组件已预留对 `plan_name` 与 `reset_at_unix_ms` 的容错读取：ZBoard 返回即自动展示，旧版 ZBoard 不返回时自动隐藏。
2. **ZBoard 账户页对称声明式卡片（`zboard.ui.slot.v1`）**：
   - ZBoard 已有 `zboard.ui.slot.v1` 能力，后续可让 `org.zerodenet.connect.zboard` 在用户控制台首页提供对称概览槽位（展示「已授权设备数 / 最近同步时间 / 一键前往设备授权管理」），与 ZNet Sink 客户端概览小组件形成两端对称体验。
3. **市场目录与宿主版本基线同步（`zerodenet/plugins`）**：
   - 公开发布包含 `widgets` 的新版本 `.zspkg` 前：
     1. 将 `znet-sink/package/manifest.template.json` 的 `requires_host` 提升到包含 `znet-sink.ui.widget.v1` 支持的 ZNet Sink 正式版本基线；
     2. 在 `zerodenet/plugins` 注册表中为 `org.zerodenet.connect.znet-sink` 追加 `"znet-sink.ui.widget.v1"` surface。
   - 在正式发版前，可通过 ZNet Sink 的「从本地安装 `.zspkg`」直接安装并实机验收。
