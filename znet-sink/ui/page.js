    (() => {
      /* shared-session */
      const component = 'provider-source';
      const initialNavigation = znetPlugin.navigation?.initial?.() || null;
      const views = ['sources', 'source', 'service', 'account', 'subscriptions', 'complete', 'inbox', 'article', 'diagnostics'];
      const headings = {
        source: ['添加来源', '输入服务商提供的 ZBoard 站点地址。'],
        service: ['确认服务', ''],
        account: ['授权此设备', '第 2 步，共 3 步 · 使用账号授权当前设备。'],
        subscriptions: ['选择订阅', ''],
      };
      const byId = id => document.getElementById(id);
      let latest = null;
      let currentView = 'sources';
      let diagnosticsReturnView = 'sources';
      let requestInFlight = false;
      let initializing = true;
      let activeAction = null;
      let statusGeneration = 0;
      let networkPath = 'direct';
      let syncIntervalSeconds = 900;
      let providerCapabilities = null;
      const usageUnavailableMessage = '此服务尚未开放订阅用量能力，客户端暂时无法显示流量和到期时间。请在服务端启用通用订阅用量能力后重试。';
      let availableSubscriptions = [];
      let selectedSubscriptionId = null;
      let messageItems = [];
      let nextCursor = null;
      let hasHistory = false;
      let sources = [];
      let activeSource = null;

      const networkPathOptions = () => [...document.querySelectorAll('[data-znet-select-option]')];
      const syncIntervalLabels = new Map([
        [0, '手动'], [900, '15 分钟'], [1800, '30 分钟'],
        [3600, '1 小时'], [21600, '6 小时'], [86400, '24 小时'],
      ]);
      const sourceSyncInterval = source => source?.sync_interval_seconds ?? 900;
      const syncIntervalLabel = source => {
        const interval = sourceSyncInterval(source);
        return interval === 0 ? '手动' : `每 ${syncIntervalLabels.get(interval)}`;
      };

      let lastInterval = 900;
      byId('autoSync').onclick = () => setSyncInterval(syncIntervalSeconds ? 0 : lastInterval);

      function setSyncInterval(value) {
        if (!syncIntervalLabels.has(value)) throw new Error('自动同步间隔无效。');
        syncIntervalSeconds = value;
        if (value) lastInterval = value;
        byId('autoSync').setAttribute('aria-checked', String(value > 0));
        byId('syncIntervals').hidden = value === 0;
        for (const option of document.querySelectorAll('[data-sync-interval]')) {
          option.setAttribute('aria-checked', String(Number(option.dataset.syncInterval) === value));
        }
      }

      function setNetworkPath(value) {
        const options = networkPathOptions();
        const selected = options.find(option => option.dataset.value === value) || options[0];
        networkPath = selected.dataset.value;
        byId('networkPathValue').textContent = selected.textContent;
        for (const option of options) option.setAttribute('aria-selected', String(option === selected));
      }

      function setNetworkPathOpen(open, focusSelected = false) {
        byId('networkPath').setAttribute('aria-expanded', String(open));
        byId('networkPathOptions').hidden = !open;
        if (open && focusSelected) {
          networkPathOptions().find(option => option.getAttribute('aria-selected') === 'true')?.focus();
        }
      }

      function focusNetworkPathOption(offset) {
        const options = networkPathOptions();
        const current = Math.max(0, options.indexOf(document.activeElement));
        options[(current + offset + options.length) % options.length].focus();
      }

      function notice(message, kind = '') {
        const node = byId('notice');
        node.hidden = !message;
        node.setAttribute('data-znet-notice', kind || 'info');
        node.setAttribute('role', kind === 'error' ? 'alert' : 'status');
        node.setAttribute('aria-live', kind === 'error' ? 'assertive' : 'polite');
        node.textContent = message || '';
        if (message && ['success', 'warning', 'error'].includes(kind)) {
          const action = activeAction || currentView;
          const labels = {
            save: '来源设置', login: '设备授权', bindSubscription: '订阅关联',
            syncNow: '手动同步', removeSource: '来源移除',
            retrySubscriptions: '订阅清单读取', changeSubscription: '订阅切换',
          };
          const level = kind === 'error' ? 'error' : kind === 'warning' ? 'warn' : 'info';
          const outcome = kind === 'success' ? '完成' : kind === 'warning' ? '需关注' : '失败';
          try {
            Promise.resolve(znetPlugin.logs?.write?.(component, level,
              `Connect ${labels[action] || '管理操作'}${outcome}`,
              {action, view: currentView, outcome: kind})).catch(() => {});
          } catch { /* Logging cannot interrupt an interactive operation. */ }
        }
      }

      function connectFailure(error) {
        const code = error?.connectCode || error?.code;
        const staged = detail => error?.connectStage ? `${error.connectStage}失败：${detail}` : detail;
        const protocolErrors = {
          invalid_credentials: '账号或密码不正确；请确认使用的是当前 ZBoard 账号。',
          reauthorization_required: '设备会话已过期，需要重新输入账号和密码授权。',
          authorization_revoked: '此设备授权已被服务端撤销，需要重新授权。',
          trust_mismatch: '服务身份与本机保存的信任记录不一致，请勿继续输入密码。',
          forbidden: '当前账号无权使用此订阅或读取该消息。',
          rate_limited: '服务请求过于频繁，请稍后再试。',
          temporary_unavailable: '服务暂时不可用，请稍后重试。',
        };
        if (protocolErrors[code]) return protocolErrors[code];
        if (code === 'communication_disabled') {
          return '来源已保存，但 ZBoard 尚未启用 Connect。请在 ZBoard 的“客户端通信”设置中启用后重试。';
        }
        if (code === 'permission_denied') {
          return staged('Connect 尚未获得客户端所需权限。请打开上方“权限”页，确认必需权限后启用。');
        }
        if (code === 'transport') {
          return staged('当前无法连接该服务。请检查网络、证书或连接方式后重试。');
        }
        if (/subscription response must be base64 encoded/u.test(error?.message || '')) {
          return `客户端未能解析服务返回的订阅内容，关联尚未完成。技术信息：${error.message}`;
        }
        return staged(error?.message || '无法验证服务');
      }

      async function atStage(stage, task) {
        try { return await task(); }
        catch (error) {
          if (error && !error.connectStage) error.connectStage = stage;
          throw error;
        }
      }

      async function settleHostOperations(operations) {
        const failures = [];
        for (const operation of operations) {
          try { await operation(); }
          catch (error) { failures.push(error); }
        }
        return failures;
      }

      // Optional host-local navigation, scoped to one open management page.
      // Never store form fields, credentials or the message body.
      function rememberView(messageId) {
        const navigation = znetPlugin.navigation;
        if (!navigation?.remember) return;
        if (currentView === 'sources') {
          void navigation.remember('sources').catch(() => {});
          return;
        }
        const source = activeSource;
        const inbox = currentView === 'inbox' || (currentView === 'article' && articleReturn === 'inbox');
        const prefix = {source:'edit.', account:'authorization.', subscriptions:'subscriptions.', service:'service.'}[currentView];
        const route = source ? (prefix || (inbox ? 'inbox.' : 'overview.')) + source.id
          : currentView === 'source' ? 'add' : null;
        void navigation.remember(route, messageId).catch(() => {});
      }

      let connected = false;
      let unreadOnly = false;
      let articleReturn = 'complete';
      let articleId = null;
      let articleSequence = [];
      const preferredSource = 'workspace/last-source';
      const localTime = date => date.toLocaleTimeString('zh-CN', {hour: '2-digit', minute: '2-digit'});
      function shortDate(value) {
        const date = new Date(value);
        return date.toDateString() === new Date().toDateString() ? localTime(date) :
          date.toLocaleDateString('zh-CN', {month: 'short', day: 'numeric',
            year: date.getFullYear() !== new Date().getFullYear() ? 'numeric' : undefined});
      }

      function closeSwitcher() {
        byId('switchSource').setAttribute('aria-expanded', 'false');
        byId('sourceOptions').hidden = true;
      }

      function showView(id, remember = true) {
        closeSwitcher();
        const previous = currentView;
        const changed = currentView !== id;
        if (changed && currentView === 'account') byId('password').value = '';
        currentView = id;
        if (remember) rememberView(id === 'article' ? articleId : undefined);
        for (const view of views) byId('view-' + view).hidden = view !== id;
        if (changed) byId('workspaceMain').scrollTop = 0;
        const setup = ['source', 'service', 'account', 'subscriptions'].includes(id);
        const settings = id === 'source' && activeSource;
        byId('setupHeader').hidden = !setup;
        if (setup) {
          byId('pageTitle').textContent = settings ? '同步设置' : headings[id][0];
          byId('pageDescription').textContent = settings ? activeSource.name : headings[id][1];
          byId('pageDescription').hidden = !byId('pageDescription').textContent;
        }
        byId('authOrigin').textContent = activeSource?.origin || '';
        setNetworkPathOpen(false);
        byId('save').textContent = activeSource ? '保存设置' : '保存并检查';
        byId('resetLocal').hidden = !activeSource;
        byId('identity').hidden = !connected;
        byId('switchSource').hidden = !activeSource;
        byId('currentSource').textContent = activeSource?.name || '';
        byId('sections').hidden = !connected;
        byId('steps').hidden = connected || !setup || !!settings;
        [...byId('steps').children].forEach((node, index) => {
          const step = id === 'subscriptions' ? 2 : id === 'account' ? 1 : 0;
          node.setAttribute('aria-current', step === index ? 'step' : 'false');
        });
        const active = {complete:'home', inbox:'inbox', article:'inbox', sources:'backCompleteSources', source:'manageSource'};
        for (const button of document.querySelectorAll('aside button')) {
          const selected = button.id ? button.id === active[id] : id === 'diagnostics';
          button.setAttribute('aria-current', selected ? 'page' : 'false');
        }
        if (settings && changed && previous !== 'diagnostics') fillSettings(activeSource);
        if (id === 'sources') renderSourceList();
      }

      function confirmChange(message) {
        const dialog = byId('confirmation');
        byId('question').textContent = message;
        dialog.returnValue = '';
        return new Promise(resolve => {
          dialog.addEventListener('close', () => resolve(dialog.returnValue === 'yes'), {once:true});
          dialog.showModal();
          byId('cancel').focus();
        });
      }
      byId('cancel').onclick = () => byId('confirmation').close();
      byId('confirm').onclick = () => byId('confirmation').close('yes');

      function resetWorkspace() {
        connected = false;
        latest = null;
        messageItems = [];
        articleSequence = [];
        articleId = null;
        unreadOnly = false;
        byId('account').value = '';
        byId('password').value = '';
        byId('checks').replaceChildren();
        byId('diagnostics').textContent = '尚未运行';
        byId('completeAccount').textContent = '—';
        byId('subscriptionList').replaceChildren();
        byId('bindSubscription').disabled = true;
        byId('messageDetailBody').replaceChildren();
        byId('messageDetailMeta').textContent = '';
        byId('messageDetailTitle').textContent = '';
        byId('continueAccount').hidden = true;
        byId('serviceTitle').textContent = '正在确认服务';
        byId('serviceDescription').textContent = '正在验证服务身份和通信能力。';
        byId('serviceResult').textContent = '正在检测…';
        byId('serviceSource').textContent = byId('servicePath').textContent = '—';
        setFirstPage([], null);
      }

      async function displayUsage() {
        const usage = await sourceStateGet('subscription/usage').catch(() => null);
        const valid = usage && Number.isSafeInteger(usage.used_bytes) && usage.used_bytes >= 0 &&
          Number.isSafeInteger(usage.total_bytes) && usage.total_bytes > 0;
        byId('usageFacts').hidden = !valid;
        byId('noUsage').hidden = !!valid;
        byId('expiry').hidden = !valid || !usage.expire_at_unix_ms;
        if (!valid) return;
        const scale = Math.min(4, Math.floor(Math.log(usage.total_bytes) / Math.log(1024)));
        const unit = ['B', 'KiB', 'MiB', 'GiB', 'TiB'][scale];
        const amount = bytes => (bytes / 1024 ** scale).toLocaleString('zh-CN', {maximumFractionDigits: 2});
        byId('remaining').textContent = amount(Math.max(0, usage.total_bytes - usage.used_bytes));
        byId('unit').textContent = unit;
        byId('used').textContent = '已用 ' + amount(usage.used_bytes) + ' ' + unit;
        byId('total').textContent = '共 ' + amount(usage.total_bytes) + ' ' + unit;
        byId('quota').value = Math.min(1, usage.used_bytes / usage.total_bytes);
        byId('expires').textContent = new Date(usage.expire_at_unix_ms).toLocaleDateString('zh-CN', {
          year:'numeric', month:'long', day:'numeric',
        }) + (usage.expire_at_unix_ms <= Date.now() ? ' 已到期' : ' 到期');
      }

      async function showOverview() {
        connected = true;
        byId('completeSyncInterval').textContent = syncIntervalLabel(activeSource);
        await displayUsage();
        showView('complete');
        await znetPlugin.storage.putJson(component, 'cache', preferredSource, activeSource.id).catch(() => {});
        await refreshAccountProfile();
      }

      function openSource(source) {
        return runRequest(null, async () => {
          selectSource(source);
          showView('service', false);
          notice('正在读取连接状态…');
          try {
            await openActiveSource();
            if (byId('notice').textContent === '正在读取连接状态…') notice('');
          } catch (error) {
            showView('sources');
            notice('打开连接详情失败：' + connectFailure(error), 'error');
          }
        });
      }

      byId('switchSource').onclick = () => {
        const list = byId('sourceOptions');
        if (!list.hidden) return closeSwitcher();
        list.replaceChildren();
        for (const source of sources) {
          const option = document.createElement('button');
          option.type = 'button';
          option.textContent = source.name;
          const meta = document.createElement('small');
          meta.textContent = source.origin;
          option.append(meta);
          option.setAttribute('aria-current', String(source.id === activeSource.id));
          option.onclick = () => {
            closeSwitcher();
            if (source.id !== activeSource.id) openSource(source);
          };
          list.append(option);
        }
        const add = document.createElement('button');
        add.type = 'button';
        add.textContent = '＋ 添加来源';
        add.onclick = () => byId('addSource').click();
        list.append(add);
        byId('switchSource').setAttribute('aria-expanded', 'true');
        list.hidden = false;
        list.firstElementChild.focus();
      };
      document.addEventListener('click', event => {
        if (!event.target.closest('#switchSource, #sourceOptions')) closeSwitcher();
      });
      document.addEventListener('keydown', event => {
        if (event.key !== 'Escape' || byId('confirmation').open) return;
        if (!byId('sourceOptions').hidden) {
          closeSwitcher();
          byId('switchSource').focus();
        } else if (currentView === 'article') byId('closeMessage').click();
      });
      byId('home').onclick = () => { notice(''); showView('complete'); };
      byId('inbox').onclick = byId('allMessages').onclick = () => {
        notice('');
        filterMessages(false);
        showView('inbox');
      };
      byId('all').onclick = () => filterMessages(false);
      byId('unread').onclick = () => filterMessages(true);
      byId('refreshMessages').onclick = () => runRequest('refreshMessages', async () => {
        notice('');
        try { await synchronizeMessages(false); }
        catch (error) { notice(connectFailure(error), 'error'); }
      });

      // Decorative contour lines are local geometry. No provider content enters the SVG.
      for (let j = 0; j < 38; j++) {
        const line = (d, opacity) => {
          const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
          path.setAttribute('d', d);
          path.setAttribute('opacity', opacity);
          byId('waves').append(path);
        };
        if (j < 34) line(`M224 ${120+j*2.5} Q300 ${128-j*.4} 363 ${84+j*2.3} T458 ${57+j*3.5} C509 ${75+j*3.7} 550 ${11+j*4.1} 630 ${20+j*3.65}`, .29-.13*j/33);
        line(`M273 ${173+j*.6} C332 ${150+j*1.6} 369 ${103+j*2.9} 420 ${117+j*1.6} S519 ${68+j*3.1} 554 ${67+j*2.5} S611 ${89+j*1.6} 654 ${57+j*2.1}`, .62-j*.011);
      }

      function checkState(id) {
        return latest?.checks?.find(check => check.id === id)?.state;
      }

      function render(value) {
        latest = value;
        const source = value.source;
        const ready = checkState('provider-capability') === 'ready';
        byId('serviceSource').textContent = source ? `${source.name} · ${source.origin}` : '尚未配置';
        byId('servicePath').textContent = source?.network_path === 'core' ? '通过代理内核' : '直接连接';
        if (!connected) byId('completeName').textContent = source?.name || '—';
        byId('continueAccount').hidden = !ready;
        const result = byId('serviceResult');
        result.replaceChildren();
        const title = document.createElement('strong');
        if (ready) {
          byId('serviceTitle').textContent = '服务已确认';
          byId('serviceDescription').textContent = '此服务支持 Connect，可以继续授权设备。';
          title.textContent = '可以继续';
          result.append(title, document.createTextNode('服务身份已确认，下一步将授权当前设备。'));
        } else {
          const gap = value.capability_gap;
          byId('serviceTitle').textContent = gap?.code === 'communication_disabled' ? 'ZBoard 尚未启用 Connect' : '此服务暂未开放 Connect';
          byId('serviceDescription').textContent = '来源已经保存，但当前还不能继续授权设备。';
          title.textContent = '来源已保存';
          result.append(title, document.createTextNode(gap?.message || '该服务尚未提供 Connect 接入能力。你可以修改地址或稍后重试。'));
        }
      }

      const textEncoder = new TextEncoder();
      const textDecoder = new TextDecoder();
      const standardBase64 = bytes => {
        let binary = '';
        for (let offset = 0; offset < bytes.length; offset += 0x8000) {
          binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
        }
        return btoa(binary);
      };
      const fromStandardBase64 = value => Uint8Array.from(atob(value), char => char.charCodeAt(0));
      const base64Url = bytes => standardBase64(bytes).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');
      const fromBase64Url = value => {
        const standard = value.replaceAll('-', '+').replaceAll('_', '/');
        return fromStandardBase64(standard + '='.repeat((4 - standard.length % 4) % 4));
      };
      const utf8Base64 = value => standardBase64(textEncoder.encode(value));
      const bytesToHex = bytes => [...bytes].map(value => value.toString(16).padStart(2, '0')).join('');
      const validIdentifier = value => typeof value === 'string' && /^[A-Za-z0-9._-]{1,64}$/u.test(value);
      const randomBytes = length => {
        const value = new Uint8Array(length);
        crypto.getRandomValues(value);
        return value;
      };
      const int64 = value => {
        const bytes = new Uint8Array(8);
        new DataView(bytes.buffer).setBigUint64(0, BigInt(value), false);
        return bytes;
      };
      const transcript = fields => {
        const size = fields.reduce((total, field) => total + 4 + field.length, 0);
        const output = new Uint8Array(size);
        const view = new DataView(output.buffer);
        let offset = 0;
        for (const field of fields) {
          view.setUint32(offset, field.length, false);
          offset += 4;
          output.set(field, offset);
          offset += field.length;
        }
        return output;
      };
      const sdk = (capability, scope, method, argumentsValue = {}, maxResultBytes = 8 * 1024 * 1024) =>
        znetPlugin.capabilities.call(component, capability, scope, method, argumentsValue, {timeout_ms: 120000, max_result_bytes: maxResultBytes});
      const digest = async bytes => fromStandardBase64((await sdk('crypto.device.use', 'self', 'crypto_digest', {dataBase64: standardBase64(bytes)})).digestBase64);
      const secretGet = async key => {
        const result = await sdk('secrets.persistent.read', 'self', 'persistent_secret_get', {key});
        return result ? textDecoder.decode(fromStandardBase64(result.valueBase64)) : null;
      };
      const secretPut = (key, value) => sdk('secrets.persistent.write', 'self', 'persistent_secret_put', {key, valueBase64: utf8Base64(value)});
      const secretDelete = key => sdk('secrets.persistent.write', 'self', 'persistent_secret_delete', {key});
      const stateGet = async key => {
        const raw = await znetPlugin.storage.getJson(component, 'state', key);
        if (raw == null) return null;
        return typeof raw === 'string' ? JSON.parse(raw) : raw;
      };
      const statePut = (key, value) => znetPlugin.storage.putJson(component, 'state', key, value);
      const sourceKey = suffix => {
        if (!activeSource?.id) throw new Error('请先选择来源。');
        return `source/${activeSource.id}/${suffix}`;
      };
      const sourceStateGet = suffix => stateGet(sourceKey(suffix));
      const sourceStatePut = (suffix, value) => statePut(sourceKey(suffix), value);
      const sourceSecretKey = suffix => sourceKey(suffix);
      const sourceTasks = source => [
        {taskId: `connect-sync-${source.id}`, action: `sync.${source.id}`},
        {taskId: `connect-usage-${source.id}`, action: `usage.${source.id}`},
        {taskId: `connect-messages-${source.id}`, action: `messages.${source.id}`},
      ];
      const ensureScheduledSync = async (confirmed = []) => {
        const intervalSeconds = sourceSyncInterval(activeSource);
        const tasks = await sdk('tasks.schedule', 'self', 'schedule_list', {}, 65536);
        let uncertain = false;
        let failure;
        for (const {taskId, action} of sourceTasks(activeSource)) {
          try {
            const existing = tasks.find(task => task.taskId === taskId);
            if (intervalSeconds === 0) {
              if (existing) await sdk('tasks.schedule', 'self', 'schedule_delete', {taskId}, 65536);
            } else if (existing?.lastAttempt?.state === 'unconfirmed' && !confirmed.includes(action.split('.')[0])) {
              uncertain = true;
            } else if (existing?.lastAttempt?.state === 'unconfirmed' ||
                       existing?.intervalSeconds !== intervalSeconds || existing.action !== action) {
              await sdk('tasks.schedule', 'self', 'schedule_put', {taskId, action, intervalSeconds}, 65536);
            }
          } catch (error) { failure ||= error; }
        }
        if (failure) throw failure;
        return uncertain;
      };

      function validateSources(nextSources) {
        if (!Array.isArray(nextSources)) throw new Error('Connect 来源列表格式无效。');
        if (nextSources.length > 16) throw new Error('Connect 最多支持 16 个来源。');
        const ids = new Set();
        const origins = new Set();
        for (const source of nextSources) {
          const origin = new URL(source.origin);
          if (!validIdentifier(source.id) || ids.has(source.id) || !source.name || source.name.length > 80 ||
              origin.protocol !== 'https:' || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash ||
              !['direct', 'core'].includes(source.network_path) || !syncIntervalLabels.has(sourceSyncInterval(source))) {
            throw new Error('Connect 来源记录无效。');
          }
          if (origins.has(source.origin)) throw new Error('同一服务地址已存在，请管理现有来源。');
          ids.add(source.id);
          origins.add(source.origin);
        }
        return [...origins];
      }

      const sourceIndex = 'sources/index';
      const pendingSources = 'sources/pending';
      const encodeState = value => value == null ? null : utf8Base64(JSON.stringify(value));
      async function updateSources(key, expected, updates) {
        const applied = await sdk('plugin.storage.write', 'self', 'storage_compare_exchange', {
          key, expected: encodeState(expected), updates,
        }, 65536);
        if (!applied) throw new Error('其他页面正在更新来源，请重新打开 Connect 管理页。');
      }

      // Saving host configuration can retire this document without a reply.
      // Only publish the staged index after the matching origins are committed.
      async function finishSources(pending, origins) {
        const stored = await stateGet(sourceIndex);
        if (JSON.stringify(stored) !== JSON.stringify(pending.before) ||
            origins !== JSON.stringify(validateSources(pending.next))) {
          await updateSources(pendingSources, pending, {[pendingSources]: null});
          throw new Error('上次来源变更未生效，已保留原列表，请重新保存。');
        }
        await updateSources(pendingSources, pending, {
          [sourceIndex]: encodeState(pending.next), [pendingSources]: null,
        });
        sources = pending.next;
        if (pending.legacy) {
          await sdk('tasks.schedule', 'self', 'schedule_delete', {taskId: 'connect-sync'}, 65536).catch(() => {});
        }
      }

      async function saveSources(nextSources, {resumeId, legacy = false} = {}) {
        const origins = JSON.stringify(validateSources(nextSources));
        const before = await stateGet(sourceIndex);
        if (JSON.stringify(before ?? []) !== JSON.stringify(sources)) {
          throw new Error('来源列表已变化，请重新打开 Connect 管理页。');
        }
        const current = await znetPlugin.configuration.get(component);
        if (!legacy && current.provider_origins === origins) {
          if (await stateGet(pendingSources)) throw new Error('来源保存尚未完成，请重新打开 Connect 管理页。');
          await updateSources(sourceIndex, before, {[sourceIndex]: encodeState(nextSources)});
          sources = nextSources;
          return;
        }
        const pending = {before, next: nextSources, resumeId, legacy};
        try {
          await updateSources(pendingSources, null, {[pendingSources]: encodeState(pending)});
        } catch (error) {
          throw new Error(`来源未保存，原配置未更改：${error.message || '插件状态写入失败'}`);
        }
        try {
          await atStage('保存来源配置', () => znetPlugin.configuration.save(component, {provider_origins: origins}));
        } catch (error) {
          await updateSources(pendingSources, pending, {[pendingSources]: null});
          throw error;
        }
        await finishSources(pending, origins);
      }

      function selectSource(source) {
        resetWorkspace();
        activeSource = source;
        providerCapabilities = null;
        availableSubscriptions = [];
        selectedSubscriptionId = null;
        messageItems = [];
        fillSettings(source);
      }

      function fillSettings(source) {
        byId('sourceName').value = source.name;
        byId('providerOrigin').value = source.origin;
        setNetworkPath(source.network_path || 'direct');
        lastInterval = sourceSyncInterval(source) || 900;
        setSyncInterval(sourceSyncInterval(source));
      }

      function renderSourceList() {
        const list = byId('sourceList');
        list.replaceChildren();
        byId('sourcesTitle').hidden = !sources.length;
        byId('welcome').hidden = !!sources.length;
        byId('view-sources').classList.toggle('empty', !sources.length);
        if (!sources.length) return;
        for (const source of sources) {
          const row = document.createElement('div');
          row.className = 'source-row';
          const mark = document.createElement('span');
          mark.textContent = [...source.name][0];
          const content = document.createElement('div');
          const title = document.createElement('strong');
          title.textContent = source.name + (connected && activeSource?.id === source.id ? ' · 当前' : '');
          const meta = document.createElement('small');
          meta.textContent = `${source.origin} · ${source.network_path === 'core' ? '通过内核' : '直连'} · ${syncIntervalLabel(source)}`;
          const actions = document.createElement('div');
          actions.setAttribute('data-znet-actions', '');
          const open = document.createElement('button');
          open.type = 'button';
          open.setAttribute('data-variant', 'outline');
          open.textContent = '管理来源';
          open.addEventListener('click', () => {
            if (requestInFlight) return;
            statusGeneration++;
            notice('');
            if (activeSource?.id !== source.id || !connected) selectSource(source);
            showView('source');
          });
          const view = document.createElement('button');
          view.type = 'button';
          view.setAttribute('data-variant', 'ghost');
          view.textContent = '查看连接';
          view.addEventListener('click', () => openSource(source));
          const remove = document.createElement('button');
          remove.type = 'button';
          remove.setAttribute('data-variant', 'ghost');
          remove.className = 'connect-danger-action';
          remove.textContent = '移除';
          remove.setAttribute('aria-label', `移除来源 ${source.name}`);
          remove.addEventListener('click', () => runRequest(null, () => removeSourceRecord(source)));
          actions.append(open, view);
          if (connected && activeSource?.id === source.id) remove.textContent = '移除来源';
          actions.append(remove);
          content.append(title, meta, actions);
          row.append(mark, content);
          list.append(row);
        }
      }

      async function configuredRequest(path, options = {}) {
        if (!activeSource) throw new Error('请先选择来源。');
        const origin = activeSource.origin;
        const route = activeSource.network_path || 'direct';
        const response = await atStage(
          `${options.method === 'POST' ? '提交加密请求' : '读取服务能力'}（${route === 'core' ? '通过代理内核' : '直接连接'}）`,
          () => sdk('network.configured.request', 'provider_origins', 'configured_request', {
            url: new URL(path, `${origin}/`).href,
            method: options.method || 'GET',
            headers: options.headers || {},
            ...(options.body == null ? {} : {body: options.body}),
            route,
          }),
        );
        let body;
        try { body = JSON.parse(response.body); }
        catch { throw new Error(`服务返回了无法识别的响应（HTTP ${response.status}）。`); }
        if (response.status < 200 || response.status >= 300) {
          throw httpFailure(response.status, body?.error);
        }
        return body;
      }

      async function verifyCapabilities(capabilities) {
        const origin = activeSource.origin;
        if (capabilities.protocol_version !== 1 || capabilities.provider_id !== origin ||
            capabilities.exchange_path !== '/.well-known/zerodenet-connect/v1/exchange') {
          throw new Error('服务返回的 Connect 身份或协议版本与当前来源不一致。');
        }
        const requiredOperations = [
          'authorization.password', 'authorization.renew', 'subscriptions.list',
          'subscriptions.get-content', 'messages.list',
        ];
        if (!Array.isArray(capabilities.operations) ||
            requiredOperations.some(operation => !capabilities.operations.includes(operation))) {
          throw new Error('服务没有声明客户端所需的 Connect 操作。');
        }
        const identityPublic = fromBase64Url(capabilities.identity_public_key);
        if (identityPublic.length !== 32 || !validIdentifier(capabilities.identity_key_id)) {
          throw new Error('服务身份公钥或标识无效。');
        }
        const fingerprint = base64Url(await digest(identityPublic));
        if (fingerprint !== capabilities.identity_fingerprint) throw new Error('服务身份指纹校验失败。');
        const statement = capabilities.provider_key_statement;
        const now = Math.floor(Date.now() / 1000);
        const statementPublic = fromBase64Url(statement.hpke_public_key);
        const statementSignature = fromBase64Url(statement.signature);
        if (statement.protocol_version !== 1 || statement.provider_id !== origin ||
            statement.identity_key_id !== capabilities.identity_key_id ||
            !validIdentifier(statement.key_id) || statementPublic.length !== 32 || statementSignature.length !== 64 ||
            statement.not_before <= 0 || statement.not_after <= statement.not_before ||
            statement.not_after - statement.not_before > 90 * 24 * 60 * 60 ||
            statement.not_before > now + 30 || statement.not_after < now - 30) {
          throw new Error('服务通信密钥声明无效或已经过期。');
        }
        const statementInput = transcript([
          textEncoder.encode('zerodenet-connect/v1/provider-key'),
          textEncoder.encode(statement.provider_id),
          textEncoder.encode(statement.identity_key_id),
          textEncoder.encode(statement.key_id),
          textEncoder.encode(statement.hpke_public_key),
          int64(statement.not_before),
          int64(statement.not_after),
        ]);
        const verified = await sdk('crypto.device.use', 'self', 'crypto_verify', {
          publicKeyBase64: standardBase64(identityPublic),
          dataBase64: standardBase64(statementInput),
          signatureBase64: standardBase64(statementSignature),
        });
        if (!verified.valid) throw new Error('服务通信密钥签名校验失败。');
        const pinned = await secretGet(sourceSecretKey('trust/provider'));
        const nextPin = JSON.stringify({provider_id: origin, identity_key_id: capabilities.identity_key_id, identity_public_key: capabilities.identity_public_key, identity_fingerprint: fingerprint});
        if (pinned && pinned !== nextPin) throw new Error('服务身份与本机已确认的身份不一致，请勿继续输入密码。');
        if (!pinned) await secretPut(sourceSecretKey('trust/provider'), nextPin);
        return capabilities;
      }

      async function loadCapabilities() {
        providerCapabilities = await atStage('验证服务身份', async () => verifyCapabilities(
          await configuredRequest('/.well-known/zerodenet-connect/v1/capabilities'),
        ));
        return providerCapabilities;
      }

      async function deviceIdentity(interactive = false) {
        const keyName = activeSource.device_key_name || `connect-device-${activeSource.id}`;
        let identity = await sourceStateGet('device/identity');
        let key = await sdk('crypto.device.use','self','crypto_key_generate',{keyName,existingOnly:true});
        const publicKey = key && base64Url(fromStandardBase64(key.publicKeyBase64));
        if (identity && (!key || (identity.public_key && identity.public_key !== publicKey))) {
          if (!interactive) {
            showView('account');
            throw sessionError('device_key_missing','本机设备密钥已丢失或变更，请登录并重新登记设备。');
          }
          if (!await confirmChange('本机密钥已丢失或变更。是否以新设备重新登记并保留原订阅？旧设备可在服务端撤销。')) throw sessionConflict();
          identity = null;
        }
        if (!identity && !interactive) throw sessionConflict();
        if (!key) key = await sdk('crypto.device.use','self','crypto_key_generate',{keyName});
        if (!identity || !identity.public_key) {
          identity = {...(identity || {device_id:`device-${bytesToHex(randomBytes(16))}`,source_id:activeSource.id}),
            public_key:base64Url(fromStandardBase64(key.publicKeyBase64))};
          await sourceStatePut('device/identity',identity);
        }
        return identity;
      }

      async function prepareExchange(operation, authorization, body) {
        const capabilities = providerCapabilities || await loadCapabilities();
        const identity = await atStage('准备设备身份', deviceIdentity);
        const responseKey = await atStage('生成会话密钥', () => sdk('crypto.device.use', 'self', 'crypto_hpke_key_generate', {lifetimeMs: 150000}));
        const requestId = base64Url(randomBytes(16));
        const issuedAt = Math.floor(Date.now() / 1000);
        const bodyRaw = JSON.stringify(body);
        const responsePublicKey = base64Url(fromStandardBase64(responseKey.publicKeyBase64));
        const credentialHash = await digest(textEncoder.encode(authorization.credential));
        const bodyHash = await digest(textEncoder.encode(bodyRaw));
        const proofInput = transcript([
          textEncoder.encode('zerodenet-connect/v1/device-proof'),
          textEncoder.encode(operation), textEncoder.encode(requestId), int64(issuedAt), int64(issuedAt + 120),
          textEncoder.encode(identity.source_id), textEncoder.encode(identity.device_id),
          textEncoder.encode(identity.public_key), textEncoder.encode(responsePublicKey),
          textEncoder.encode(authorization.kind), credentialHash, bodyHash,
        ]);
        const signature = await sdk('crypto.device.use', 'self', 'crypto_sign', {keyName: activeSource.device_key_name || `connect-device-${activeSource.id}`, dataBase64: standardBase64(proofInput)});
        const message = {
          protocol_version: 1, operation, request_id: requestId, issued_at: issuedAt, expires_at: issuedAt + 120,
          source_id: identity.source_id, device_id: identity.device_id, device_public_key: identity.public_key,
          response_public_key: responsePublicKey, authorization, body: JSON.parse(bodyRaw),
          device_proof: base64Url(fromStandardBase64(signature.signatureBase64)),
        };
        const keyId = capabilities.provider_key_statement.key_id;
        const requestInfo = textEncoder.encode(`zerodenet-connect/v1/request/${keyId}`);
        const requestAad = textEncoder.encode(`zerodenet-connect/v1/request\0${keyId}\0${requestId}`);
        const sealed = await atStage('加密请求', () => sdk('crypto.device.use', 'self', 'crypto_hpke_seal', {
          recipientPublicKeyBase64: standardBase64(fromBase64Url(capabilities.provider_key_statement.hpke_public_key)),
          infoBase64: standardBase64(requestInfo), aadBase64: standardBase64(requestAad),
          plaintextBase64: utf8Base64(JSON.stringify(message)),
        }));
        const envelope = {
          protocol_version: 1, suite: 'HPKE-0x0020-0x0001-0x0003', key_id: keyId, request_id: requestId,
          encapsulation: base64Url(fromStandardBase64(sealed.encapsulationBase64)),
          ciphertext: base64Url(fromStandardBase64(sealed.ciphertextBase64)),
        };
        return {operation, keyId, requestId, senderKey:capabilities.provider_key_statement.hpke_public_key, handle: responseKey.privateKeyHandle, expires: issuedAt + 120, body: JSON.stringify(envelope)};
      }

      async function sendExchange({operation, keyId, requestId, handle, body, senderKey}) {
        const capabilities = providerCapabilities;
        const envelope = JSON.parse(body);
        const responseEnvelope = await configuredRequest(capabilities.exchange_path, {
          method: 'POST', headers: {'content-type': 'application/json'}, body,
        });
        if (responseEnvelope.protocol_version !== 1 || responseEnvelope.suite !== envelope.suite ||
            responseEnvelope.key_id !== keyId || responseEnvelope.request_id !== requestId) {
          throw new Error('服务响应与当前请求不匹配。');
        }
        const responseInfo = textEncoder.encode(`zerodenet-connect/v1/response/${keyId}`);
        const responseAad = textEncoder.encode(`zerodenet-connect/v1/response\0${keyId}\0${requestId}`);
        const opened = await atStage('解密服务响应', () => sdk('crypto.device.use', 'self', 'crypto_hpke_open', {
          privateKeyHandle: handle,
          releaseOnSuccess: !operation.startsWith('authorization.'),
          senderPublicKeyBase64: standardBase64(fromBase64Url(senderKey || capabilities.provider_key_statement.hpke_public_key)),
          infoBase64: standardBase64(responseInfo), aadBase64: standardBase64(responseAad),
          encapsulationBase64: standardBase64(fromBase64Url(responseEnvelope.encapsulation)),
          ciphertextBase64: standardBase64(fromBase64Url(responseEnvelope.ciphertext)),
        }));
        const response = JSON.parse(textDecoder.decode(fromStandardBase64(opened.plaintextBase64)));
        const responseNow = Math.floor(Date.now() / 1000);
        if (response.protocol_version !== 1 || response.operation !== operation || response.request_id !== requestId ||
            response.issued_at <= 0 || response.expires_at <= response.issued_at ||
            response.expires_at - response.issued_at > 120 ||
            response.issued_at > responseNow + 30 || response.expires_at < responseNow - 30) {
          throw new Error('服务响应消息无效或已经过期。');
        }
        if (response.status === 'error') {
          const error = new Error(`Connect 请求失败：${response.error?.code || 'unknown'}`);
          error.connectCode = response.error?.code;
          error.authenticated = true;
          throw error;
        }
        if (response.status !== 'ok' || response.body == null) throw new Error('服务响应消息缺少结果。');
        return response.body;
      }

      function sessionIO(source, identity, metadata) {
        const key = suffix => `source/${source.id}/${suffix}`;
        const check = () => { if (source !== activeSource) throw sessionConflict(); };
        const operations = providerCapabilities.operations;
        const recoverable = operations.includes('authorization.resume');
        const prepareRecovery = async (operation,kind,credential,candidate) => {
          check();
          const token = candidate?.token || base64Url(randomBytes(32));
          const wire = await prepareExchange(operation,{kind,credential},{recovery_token:token});
          return {...wire,ticket:candidate || recoveryTicket(token, Math.floor(Date.now()/1000))};
        };
        return {
          identity, metadata, now: Math.floor(Date.now() / 1000),
          keyId: providerCapabilities.provider_key_statement.key_id,
          read: suffix => secretGet(key(suffix)),
          remove: suffix => secretDelete(key(suffix)),
          replace: (expected, value) => {
            check();
            return sdk('secrets.persistent.write', 'self', 'persistent_secret_compare_exchange', {
              key:key('session/current'), expectedBase64:utf8Base64(expected || ''), valueBase64:utf8Base64(value),
            });
          },
          publish: value => { check(); return statePut(key('session/metadata'), value); },
          recover: recoverable ? (credential,candidate) => prepareRecovery('authorization.resume','recovery',credential,candidate) : null,
          prepare: credential => {
            if (recoverable && operations.includes('authorization.renew-resumable')) {
              return prepareRecovery('authorization.renew-resumable','renewal',credential);
            }
            check();
            return prepareExchange('authorization.renew', {kind:'renewal', credential}, {});
          },
          send: pending => { check(); return sendExchange(pending); },
        };
      }

      const sessionOwners = new WeakMap();
      async function readSessionMetadata() {
        try { return await sourceStateGet('session/metadata'); }
        catch (error) {
          // Legacy credentials still require the metadata. Without an authoritative
          // vault record a read failure must not be mistaken for an expired session.
          if (await secretGet(sourceSecretKey('session/current'))) return null;
          throw error;
        }
      }
      async function requireLogin(io, error) {
        if (io?.snapshot !== undefined) {
          const invalid = JSON.stringify({invalid:true,device_id:io.identity.device_id,user_id:JSON.parse(io.snapshot || "null")?.user_id || io.metadata?.user_id});
          if (!await io.replace(io.snapshot, invalid)) throw sessionConflict();
          await znetPlugin.storage.delete(component, 'state', sourceKey('session/metadata'));
        }
        connected = false;
        showView('account');
        notice(connectFailure(error), 'warning');
        throw error;
      }

      async function accessAuthorization(force = false) {
        const source = activeSource;
        const identity = await sourceStateGet('device/identity');
        if (!providerCapabilities) await loadCapabilities();
        if (!identity) return requireLogin(null, sessionError('reauthorization_required', '请先授权当前设备。'));
        const io = sessionIO(source, identity, await readSessionMetadata());
        try {
          const auth = await runSessionAsync(acquireSession(io, force));
          sessionOwners.set(auth, io);
          return auth;
        } catch (error) {
          if (needsLogin(error)) return requireLogin(io, error);
          throw error;
        }
      }

      async function exchange(operation, authorization, body) {
        const io = sessionOwners.get(authorization);
        const execute = async auth => {
          const request = await prepareExchange(operation, auth, body);
          const result = await sendExchange(request);
          const owner = sessionOwners.get(auth);
          if (owner && await owner.read('session/current') !== owner.snapshot) throw sessionConflict();
          return result;
        };
        try { return await execute(authorization); }
        catch (error) {
          if (!io) throw error;
          if (needsLogin(error)) return requireLogin(io, error);
          if (error.connectCode !== 'unauthorized' || operation === 'messages.mark-read') throw error;
          const same = await io.read('session/current') === io.snapshot;
          const refreshed = await accessAuthorization(same);
          try {
            const result = await execute(refreshed);
            Object.assign(authorization, refreshed);
            sessionOwners.set(authorization, sessionOwners.get(refreshed));
            return result;
          } catch (next) {
            if (needsLogin(next)) return requireLogin(sessionOwners.get(refreshed), next);
            throw next;
          }
        }
      }

      async function saveSession(value, io, expected) {
        if (!await io.replace(expected, JSON.stringify(value))) throw sessionConflict();
        await io.publish(sessionSummary(value)).catch(() => {}); // Repaired on the next access.
        await settleHostOperations(['session/access','session/renewal'].map(key => () => io.remove(key)));
      }

      async function scheduleAfterLogin() {
        try {
          return await ensureScheduledSync() ? '上次后台任务未确认，需确认订阅后恢复' : null;
        }
        catch (error) { return `后台同步尚未启用：${connectFailure(error)}`; }
      }

      function renderSubscriptions(items, currentId = null) {
        availableSubscriptions = items;
        selectedSubscriptionId = items.find(item => item.subscription_id === currentId)?.subscription_id || items[0]?.subscription_id || null;
        byId('subscriptionHint').textContent = currentId
          ? '选择新的订阅。新订阅成功写入后，未被其他来源使用的旧订阅会从客户端移除。'
          : '选择要交给客户端托管的订阅，然后确认关联。';
        byId('bindSubscription').textContent = currentId ? '确认选择' : '确认关联';
        const list = byId('subscriptionList');
        list.replaceChildren();
        if (!items.length) {
          const strong = document.createElement('strong');
          strong.textContent = '没有可用订阅';
          list.append(strong, document.createTextNode('当前账号没有可投影到客户端的订阅。'));
        } else {
          for (const item of items) {
            const label = document.createElement('label');
            const input = document.createElement('input');
            input.type = 'radio'; input.name = 'connect-subscription'; input.value = item.subscription_id; input.checked = item.subscription_id === selectedSubscriptionId;
            input.style.width = 'auto'; input.style.height = 'auto';
            input.addEventListener('change', () => { selectedSubscriptionId = input.value; });
            const text = document.createElement('span');
            text.textContent = `${item.display_name}${item.subscription_id === currentId ? '（当前）' : ''}`;
            label.append(input, text); list.append(label);
          }
        }
        byId('bindSubscription').disabled = !selectedSubscriptionId;
      }

      async function listSubscriptions() {
        const authorization = await accessAuthorization();
        const result = await exchange('subscriptions.list', authorization, {});
        const binding = await sourceStateGet('subscription/binding');
        renderSubscriptions(result.subscriptions || [], binding?.remote_subscription_id);
        return result.subscriptions || [];
      }

      async function refreshAccountProfile() {
        const label = byId('completeAccount');
        label.textContent = '正在读取…';
        if (!providerCapabilities?.operations?.includes('account.me')) {
          label.textContent = '服务未提供账号信息';
          return;
        }
        try {
          const account = await exchange('account.me', await accessAuthorization(), {});
          if (typeof account.email !== 'string' || !account.email.trim()) throw new Error('账号信息无效');
          label.textContent = account.email;
        } catch (error) {
          label.textContent = `读取失败：${connectFailure(error)}`;
        }
      }

      function subscriptionContentForHost(projected) {
        if (typeof projected.content !== 'string' || !projected.content) {
          throw new Error('服务没有返回可用的订阅内容。');
        }
        // ZBoard's plugin projection returns rendered JSON, while the client's
        // znet-sink subscription format accepts the Base64 delivery form.
        if (projected.format === 'znet-sink' && projected.content.trimStart().startsWith('{')) {
          try { JSON.parse(projected.content); }
          catch { throw new Error('服务返回的 ZNet Sink 订阅不是有效 JSON。'); }
          return utf8Base64(projected.content);
        }
        return projected.content;
      }

      async function refreshSubscriptionUsage(subscriptionId, authorization, expected) {
        const key = sourceKey('subscription/binding');
        const publish = async values => {
          const updates = Object.fromEntries(Object.entries(values).map(([suffix,value]) =>
            [sourceKey('subscription/'+suffix),utf8Base64(JSON.stringify(value))]));
          if (!await sdk('plugin.storage.write','self','storage_compare_exchange',{key,expected,updates})) {
            throw sessionConflict();
          }
        };
        if (!providerCapabilities?.operations?.includes('subscriptions.usage')) {
          await publish({usage_error:{message: usageUnavailableMessage, checked_at: Date.now()}}).catch(() => {});
          return usageUnavailableMessage;
        }
        try {
          const usage = await exchange('subscriptions.usage', authorization, {subscription_id: subscriptionId});
          const valid = usage.subscription_id === subscriptionId &&
            ['used_bytes', 'total_bytes', 'expire_at_unix_ms'].every(key => Number.isSafeInteger(usage[key]) && usage[key] >= 0) &&
            usage.total_bytes > 0 && usage.expire_at_unix_ms > 0;
          if (!valid) throw new Error('服务返回的订阅用量信息无效。');
          await sdk('subscriptions.manage', 'self', 'subscription_metadata_update', {
            providerId: providerCapabilities.provider_id,
            remoteSubscriptionId: subscriptionId,
            usage: {usedBytes: usage.used_bytes, totalBytes: usage.total_bytes, expireAtUnixMs: usage.expire_at_unix_ms},
          });
          const checkedAt = Date.now();
          await publish({usage:{
            used_bytes: usage.used_bytes,
            total_bytes: usage.total_bytes,
            expire_at_unix_ms: usage.expire_at_unix_ms,
            checked_at: checkedAt,
          }, usage_checked_at:checkedAt, usage_error:null});
          return null;
        } catch (error) {
          if (needsLogin(error) || error.connectCode === 'session_changed') throw error;
          const message = error?.message === '插件宿主操作失败'
            ? '订阅配置已同步，但当前客户端未提供托管订阅用量写入能力。请升级到包含 subscription_metadata_update 的客户端版本后重试。'
            : connectFailure(error);
          await publish({usage_error:{message, checked_at: Date.now()}}).catch(() => {});
          return message;
        }
      }

      async function pullSubscription(subscriptionId, subscriptionName, {force = false} = {}) {
        const authorization = await accessAuthorization();
        const expected = await sdk('plugin.storage.read','self','storage_get',{area:'state',key:sourceKey('subscription/binding')});
        const raw = expected ? JSON.parse(textDecoder.decode(fromStandardBase64(expected))) : null;
        const existingBinding = typeof raw === 'string' ? JSON.parse(raw) : raw;
        const appliedRevision = await sourceStateGet('subscription/applied_revision');
        const alreadyManaged = existingBinding?.remote_subscription_id === subscriptionId;
        const knownRevision = !force && alreadyManaged && !existingBinding.writing &&
          appliedRevision?.remote_subscription_id === subscriptionId &&
          appliedRevision?.revision === existingBinding.revision
          ? appliedRevision.revision : null;
        // Existing plans may stop projecting configuration when expired or exhausted.
        // Refresh quota before that request so their final usage remains visible.
        const previousUsageError = alreadyManaged
          ? await refreshSubscriptionUsage(subscriptionId, authorization, expected) : null;
        const projected = await exchange('subscriptions.get-content', authorization, {
          subscription_id: subscriptionId,
          known_revision: knownRevision,
        });
        const owner = sessionOwners.get(authorization);
        const account = JSON.parse(owner.snapshot).user_id;
        if (existingBinding?.user_id && existingBinding.user_id !== account) throw sessionConflict();
        const encode = value => utf8Base64(JSON.stringify(value));
        const now = Date.now();
        const source = activeSource;
        const target = {providerId:providerCapabilities.provider_id,remoteSubscriptionId:subscriptionId,revision:projected.revision};
        let completed;
        try {
          completed = await runSessionAsync(commitProjection({
            now, expected, encode, id:base64Url(randomBytes(16)),userId:account,
            cas: (old,batch) => {
              if (activeSource !== source) throw sessionConflict();
              return sdk('plugin.storage.write','self','storage_compare_exchange',{
                key:sourceKey('subscription/binding'),expected:old,
                updates:Object.fromEntries(Object.entries(batch).map(([k,v])=>[sourceKey(k),v])),
              });
            },
            apply: async unchanged => {
              if (await owner.read('session/current') !== owner.snapshot) throw sessionConflict();
              if (unchanged) return sdk('subscriptions.manage','self','subscription_sync_complete',target);
              if (projected.subscription_id !== subscriptionId) throw sessionConflict();
              return sdk('subscriptions.manage','self','subscription_apply',{
                ...target,sourceName:source.name,subscriptionName:projected.display_name || subscriptionName,
                content:subscriptionContentForHost(projected),format:projected.format,
              });
            },
          },existingBinding,projected,subscriptionId,knownRevision));
        } catch (error) {
          if (error.fullPull && !force) return pullSubscription(subscriptionId,subscriptionName,{force:true});
          throw error;
        }
        byId('lastSync').textContent = shortDate(now);
        byId('completeName').textContent = completed.binding.name;
        const usageError = alreadyManaged ? previousUsageError : await refreshSubscriptionUsage(subscriptionId,authorization,encode(completed.binding));
        return {...completed,usageError};
      }

      async function removePendingSubscription() {
        const pending = await sourceStateGet('subscription/pending_removal');
        if (!pending?.id) return null;
        const current = await sourceStateGet('subscription/binding');
        if (current?.id === pending.id) {
          await znetPlugin.storage.delete(component, 'state', sourceKey('subscription/pending_removal'));
          return null;
        }
        const others = sources.filter(source => source.id !== activeSource.id && source.origin === activeSource.origin);
        for (const source of others) {
          const binding = await stateGet(`source/${source.id}/subscription/binding`);
          if (binding?.id === pending.id) {
            await znetPlugin.storage.delete(component, 'state', sourceKey('subscription/pending_removal'));
            return null;
          }
        }
        try {
          await sdk('subscriptions.manage', 'self', 'subscription_remove', {
            subscriptionId: pending.id, removeAssociatedConfig: true,
          });
        } catch (error) {
          if (error?.code !== 'not_found') throw error;
        }
        await znetPlugin.storage.delete(component, 'state', sourceKey('subscription/pending_removal'));
        return null;
      }

      async function selectSubscription(item) {
        await removePendingSubscription();
        const previous = await sourceStateGet('subscription/binding');
        const changing = previous?.id && previous.remote_subscription_id !== item.subscription_id;
        if (changing) await sourceStatePut('subscription/pending_removal', {id: previous.id});
        let result;
        try { result = await pullSubscription(item.subscription_id, item.display_name); }
        catch (error) {
          if (changing) {
            const current = await sourceStateGet('subscription/binding').catch(() => null);
            if (current?.id === previous.id) {
              await znetPlugin.storage.delete(component, 'state', sourceKey('subscription/pending_removal')).catch(() => {});
            }
          }
          throw error;
        }
        if (changing && previous.id !== result.binding?.id) {
          try { await removePendingSubscription(); }
          catch (error) { result.removalError = connectFailure(error); }
        } else if (changing) {
          await znetPlugin.storage.delete(component, 'state', sourceKey('subscription/pending_removal'));
        }
        return result;
      }

      function setFirstPage(items, cursor) {
        nextCursor = typeof cursor === 'string' && cursor ? cursor : null;
        hasHistory = false;
        renderMessages(items);
      }

      byId('moreMessages').onclick = () => runRequest('moreMessages', async () => {
        if (!nextCursor) return;
        notice('');
        try {
          const page = await exchange('messages.list', await accessAuthorization(), {cursor:nextCursor, limit:20});
          const ids = new Set(messageItems.map(item => item.message_id));
          const added = [];
          for (const item of page.messages.slice(0, 20)) {
            if (!item.message_id || ids.has(item.message_id)) continue;
            ids.add(item.message_id);
            added.push(item);
          }
          nextCursor = added.length && typeof page.next_cursor === 'string' && page.next_cursor !== nextCursor
            ? page.next_cursor : null;
          hasHistory = true;
          renderMessages([...messageItems, ...added]);
        } catch (error) { notice(connectFailure(error), 'error'); }
      });

      function filterMessages(unread) {
        unreadOnly = unread;
        renderMessages(messageItems);
      }

      function renderMessages(items) {
        messageItems = items;
        byId('moreMessages').hidden = !nextCursor;
        const unread = items.filter(item => item.read_at == null);
        byId('unreadCount').textContent = unread.length;
        byId('unreadCount').hidden = !unread.length;
        byId('unread').textContent = unread.length ? '未读 ' + unread.length : '未读';
        byId('all').setAttribute('aria-pressed', String(!unreadOnly));
        byId('unread').setAttribute('aria-pressed', String(unreadOnly));
        for (const id of ['messageList', 'inboxList']) {
          const list = byId(id);
          const filtered = id === 'inboxList' && unreadOnly;
          const visible = filtered ? unread : id === 'messageList' ? items.slice(0, 3) : items;
          list.replaceChildren();
          if (!visible.length) {
            const empty = document.createElement('p');
            empty.textContent = filtered ? '没有未读消息' : '暂无服务消息';
            list.append(empty);
          }
          for (const item of visible) {
            const row = document.createElement('button');
            row.type = 'button';
            row.className = 'message';
            row.dataset.unread = String(item.read_at == null);
            const title = document.createElement('span');
            title.textContent = item.title || '未命名消息';
            row.setAttribute('aria-label', (item.read_at == null ? '未读，' : '已读，') + title.textContent);
            const date = document.createElement('small');
            if (item.published_at) date.textContent = shortDate(item.published_at * 1000);
            row.append(byId('speaker').content.cloneNode(true), title, date);
            row.onclick = () => runRequest(null, () => openMessage(item.message_id));
            list.append(row);
          }
        }
      }

      function updateArticleControls() {
        const index = articleSequence.indexOf(articleId);
        byId('previous').disabled = index <= 0;
        byId('next').disabled = index < 0 || index + 1 >= articleSequence.length;
        byId('messageIndex').textContent = index < 0 ? '' : (index + 1) + ' / ' + articleSequence.length;
      }

      function stepArticle(offset) {
        const next = articleSequence[articleSequence.indexOf(articleId) + offset];
        if (next) return runRequest(null, () => openMessage(next));
      }
      byId('previous').onclick = () => stepArticle(-1);
      byId('next').onclick = () => stepArticle(1);
      byId('closeMessage').onclick = () => {
        showView(articleReturn);
        byId(articleReturn === 'inbox' ? 'all' : 'allMessages').focus({preventScroll:true});
      };

      // Provider text never becomes HTML, an active link or a remote resource.
      function renderMessageBody(value) {
        const body = byId('messageDetailBody');
        const text = String(value ?? '').replace(/\r\n?/gu, '\n');
        const fragment = document.createDocumentFragment();
        let list = null;
        let tokens = 0;
        for (const line of text.split('\n')) {
          if (!line.trim()) { list = null; continue; }
          const item = /^\s*(?:(\d{1,9})[.)]|[-*+])\s+(.+)$/u.exec(line);
          const heading = /^#{1,6}\s+(.+)$/u.exec(line);
          const block = document.createElement(item ? 'li' : heading ? 'h3' : 'p');
          if (item) {
            const kind = item[1] ? 'ol' : 'ul';
            if (list?.localName !== kind) {
              list = document.createElement(kind);
              if (item[1]) list.start = Number(item[1]);
              fragment.append(list);
            }
            list.append(block);
          } else {
            list = null;
            fragment.append(block);
          }
          const content = item?.[2] ?? heading?.[1] ?? line;
          let start = 0;
          for (const match of content.matchAll(/`([^`]+)`|\*\*([^*]+)\*\*/gu)) {
            const span = document.createElement(match[1] ? 'code' : 'strong');
            span.textContent = match[1] ?? match[2];
            block.append(content.slice(start, match.index), span);
            start = match.index + match[0].length;
            if (++tokens > 2048) break;
          }
          if (++tokens > 2048) { body.textContent = text; return; }
          block.append(content.slice(start));
        }
        body.replaceChildren(fragment);
      }

      async function openMessage(messageId, restoring = false) {
        notice('');
        try {
          const authorization = await accessAuthorization();
          const message = await exchange('messages.get', authorization, {message_id: messageId});
          if (!['complete', 'inbox', 'article'].includes(currentView)) return;
          if (currentView !== 'article') {
            articleReturn = currentView;
            articleSequence = messageItems.filter(item => currentView !== 'inbox' || !unreadOnly || item.read_at == null)
              .map(item => item.message_id);
          }
          articleId = messageId;
          updateArticleControls();
          byId('messageDetailTitle').textContent = message.title || '消息';
          renderMessageBody(message.body);
          byId('messageDetailMeta').textContent = message.published_at
            ? new Date(message.published_at * 1000).toLocaleString() : '';
          showView('article', false);
          byId('messageDetailBody').focus({preventScroll:true});
          byId('messageDetailBody').scrollTop = 0;
          byId('messageDialog').querySelector('.connect-message-dialog-header').scrollTop = 0;
          rememberView(messageId);
          const summary = messageItems.find(item => item.message_id === messageId);
          if (!restoring && summary?.read_at == null) {
            const receipt = await exchange('messages.mark-read', await accessAuthorization(), {message_id: messageId});
            if (summary) {
              summary.read_at = receipt.read_at;
              renderMessages(messageItems);
            }
            await synchronizeMessages(false, hasHistory);
          }
        } catch (error) {
          notice(error.message || '无法读取消息', 'error');
        }
      }

      async function synchronizeMessages(notify = true, keepHistory = false) {
        const authorization = await accessAuthorization();
        const page = await exchange('messages.list', authorization, {cursor: null, limit: 20});
        const items = (page.messages || []).slice(0,20);
        const unread = items.filter(message => message.read_at == null);
        const previous = await sourceStateGet('messages/summary');
        const previousUnread = new Set((previous?.items || []).filter(message => message.read_at == null).map(message => message.message_id));
        const newUnread = unread.filter(message => !previousUnread.has(message.message_id));
        let notificationFailed = false;
        if (notify && newUnread.length) {
          try {
            await sdk('notifications.post', 'self', 'notification_post', {
              kind: 'info', message: `Connect 有 ${newUnread.length} 条新消息`, duration_ms: 5000,
              action: {pageId: 'manage', route: `messages.${activeSource.id}`, reference: newUnread[0]?.message_id},
            }, 65536);
          } catch {
            notificationFailed = true;
          }
        }
        const at = Date.now();
        await znetPlugin.storage.putJson(component,'cache',sourceKey('messages/page'),{checked_at:at,items,next_cursor:page.next_cursor ?? null});
        await sourceStatePut('messages/summary',messageIndex(items,at));
        // Older pages exist only in this view. The scheduler and notifications
        // always compare the newest page, independent of reading history.
        if (keepHistory) {
          const ids = new Set(items.map(item => item.message_id));
          renderMessages([...items, ...messageItems.filter(item => !ids.has(item.message_id))]);
        } else setFirstPage(items, page.next_cursor);
        if (notificationFailed) {
          try {
            await znetPlugin.logs?.write?.(component, 'warn', 'Connect 消息已同步，通知未送达',
              {action: 'messages', outcome: 'notification_failed'});
          } catch { /* Logging must not change the message result. */ }
        }
        return {notificationFailed};
      }

      async function currentStatus() {
        const configured = Boolean(activeSource?.name && activeSource?.origin && activeSource?.network_path);
        let providerReady = false;
        let providerError = null;
        let providerErrorCode = null;
        if (configured) {
          try { await loadCapabilities(); providerReady = true; }
          catch (error) {
            providerError = connectFailure(error);
            providerErrorCode = error?.connectCode || error?.code || 'provider_unavailable';
          }
        }
        const stored = configured ? await secretGet(sourceSecretKey('session/current')) : null;
        const record = stored ? JSON.parse(stored) : configured ? await sourceStateGet('session/metadata') : null;
        const identity = configured ? await sourceStateGet('device/identity') : null;
        const now = Math.floor(Date.now()/1000);
        const session = record?.device_id === identity?.device_id && (canRecover(record,now) ||
          (sessionUsable(record, now) && (stored ? record.renewal_credential : await secretGet(sourceSecretKey('session/renewal')))));
        const candidate = configured ? await sourceStateGet('subscription/binding') : null;
        const binding = candidate?.remote_subscription_id ? candidate : null;
        const storedUsageError = configured && binding ? await sourceStateGet('subscription/usage_error') : null;
        const usageCapabilityRecovered = providerReady && binding &&
          providerCapabilities?.operations?.includes('subscriptions.usage') &&
          storedUsageError?.message === usageUnavailableMessage;
        const usageError = configured && binding
          ? !providerCapabilities?.operations?.includes('subscriptions.usage') && providerReady
            ? {message: usageUnavailableMessage}
            : usageCapabilityRecovered ? null : storedUsageError
          : null;
        const lastSync = configured && binding ? await sourceStateGet('subscription/last_sync') : null;
        const usageCheckedAt = configured && binding ? await sourceStateGet('subscription/usage_checked_at') : null;
        return {
          schema_version: 1, product_id: 'org.zerodenet.connect', adapter: 'znet-sink',
          phase: !configured ? 'needs-configuration' : !providerReady ? 'blocked' : !session ? 'needs-authorization' : binding ? 'ready' : 'needs-subscription',
          source: configured ? {name: activeSource.name, origin: activeSource.origin, network_path: activeSource.network_path} : null,
          last_sync: Number.isSafeInteger(lastSync) ? lastSync : null,
          checks: [
            {id:'source-configuration', label:'来源配置', state:configured?'ready':'action_required', detail:configured?`${activeSource.name} · ${activeSource.origin}`:'请先完成来源配置。'},
            {id:'provider-capability', label:'远端 Connect 服务', state:providerReady?'ready':configured?'blocked':'waiting', detail:providerReady?'服务身份和通信密钥已验证。':providerError || '保存后检查。'},
            {id:'service-identity', label:'服务身份与设备密钥', state:providerReady?'ready':'waiting', detail:providerReady?'身份已固定，设备私钥由客户端保管。':'等待服务验证。'},
            {id:'account-authorization', label:'账号授权', state:session?'ready':'waiting', detail:session?'当前设备已授权。':'密码仅用于一次授权。'},
            {id:'subscription-binding', label:'订阅关联', state:binding?'ready':'waiting', detail:binding
              ? `${binding.name}${usageError?.message ? ` · 流量信息：${usageError.message}` : ''}` : '授权后选择订阅。'},
            {id:'subscription-usage', label:'流量与到期时间', state:binding?(usageError?.message?'action_required':usageCapabilityRecovered?'waiting':usageCheckedAt?'ready':'waiting'):'waiting',
              detail:binding?(usageError?.message || (usageCapabilityRecovered ? '服务已开放订阅用量能力，请点击“立即同步”刷新流量和到期时间。' : usageCheckedAt ? '最近一次用量已写入客户端。' : '等待首次用量同步。')):'关联订阅后检查。'},
            {id:'messages', label:'消息', state:session?'ready':'waiting', detail:session?'消息投影已可用。':'授权后可用。'},
          ],
          capability_gap: providerError ? {
            code:providerErrorCode,
            owner:providerErrorCode === 'permission_denied' ? 'host' : 'provider',
            message:providerError,
          } : null,
        };
      }

      async function invoke(action, payload = null, reRegistered = false) {
        if (action === 'status.get' || action === 'diagnostics.run') return currentStatus();
        if (action === 'authorization.password') {
          await loadCapabilities();
          const identity = await deviceIdentity(true);
          const binding = await sourceStateGet('subscription/binding');
          const io = sessionIO(activeSource, identity, await readSessionMetadata());
          const expected = await io.read('session/current');
          let previous = expected ? JSON.parse(expected) : null;
          if (!previous && io.metadata && io.metadata.device_id === identity.device_id) {
            previous = {...io.metadata,access_credential:await io.read('session/access'),renewal_credential:await io.read('session/renewal')};
          }
          if (previous?.loginUntil > io.now) throw sessionConflict();
          const accountId = binding?.user_id || previous?.user_id || io.metadata?.user_id;
          if (accountId) io.metadata = {...io.metadata,user_id:accountId};
          const canResume = io.recover && providerCapabilities.operations.includes('authorization.password-resumable');
          const token = canResume ? base64Url(randomBytes(32)) : null;
          const pending = token ? {tickets:[recoveryTicket(token,io.now)]} : null;
          const recovery = {...(previous?.device_id===identity.device_id ? previous : {}),
            device_id:identity.device_id,user_id:accountId,pending};
          const reservation = JSON.stringify({...recovery,loginUntil:io.now+120,loginId:base64Url(randomBytes(16))});
          if (!await io.replace(expected, reservation)) throw sessionConflict();
          let result;
          let dispatched = false;
          try {
            const operation = token ? 'authorization.password-resumable' : 'authorization.password';
            const sealed = await prepareExchange(operation,{kind:'password',credential:payload.password},{
              account:payload.account,device_name:`ZNet Sink · ${navigator.platform || '本机'}`,
              ...(token ? {recovery_token:token,expected_user_id:accountId || ''} : {}),
            });
            dispatched = true;
            try { result = await atStage('授权设备', () => sendExchange(sealed)); }
            catch (error) {
              if (error.connectCode || error.code === 'permission_denied') throw error;
              result = await sendExchange(sealed);
            }
            result = checkedSession(result, identity, Math.floor(Date.now()/1000), accountId);
          } catch (error) {
            result = null;
            const definitive = !dispatched || error.authenticated;
            const restore = definitive || !token
              ? (expected || JSON.stringify(previous || {invalid:true,device_id:identity.device_id}))
              : JSON.stringify(recovery);
            if (!await io.replace(reservation,restore)) throw sessionConflict();
            // Older hosts could generate a new key under an old device ID.
            // Only the signed same-account password response permits a fresh ID.
            if (!reRegistered && token && accountId && error.authenticated &&
                error.connectCode === 'reauthorization_required' &&
                await confirmChange('服务端登记的设备密钥与本机不一致。是否以新设备重新登记并保留原订阅？')) {
              const key = sourceKey('device/identity');
              const encode = value => utf8Base64(JSON.stringify(value));
              const fresh = {...identity,device_id:'device-'+bytesToHex(randomBytes(16))};
              if (await io.read('session/current') !== restore ||
                  !await sdk('plugin.storage.write','self','storage_compare_exchange',{
                    key,expected:encode(identity),updates:{[key]:encode(fresh)},
                  })) throw sessionConflict();
              return invoke(action,payload,true);
            }
            if (definitive || !token) throw error;
            // The password and its sealed request never leave this invocation.
            await runSessionAsync(acquireSession(io));
          }
          if (result) await saveSession(result,io,reservation);
          const syncWarning = await scheduleAfterLogin();
          let subscriptionWarning = null;
          try { await atStage('读取订阅清单', listSubscriptions); }
          catch (error) {
            if (needsLogin(error)) throw error;
            subscriptionWarning = connectFailure(error);
          }
          const warnings = [syncWarning, subscriptionWarning].filter(Boolean);
          return {
            ok:true,
            message: warnings.length
              ? `设备已授权，但${warnings.join('；')}。可在下一步重试，不需要重新输入密码。`
              : '设备授权成功，请选择订阅。',
          };
        }
        throw new Error('当前 Connect 版本不支持此操作。');
      }

      async function clearActiveSourceRuntime(removeSubscription) {
        if (!activeSource) return;
        const binding = await sourceStateGet('subscription/binding');
        if (binding?.writing?.until > Date.now()) throw sessionConflict();
        if (removeSubscription) await removePendingSubscription();
        if (removeSubscription && binding?.id) {
          await sdk('subscriptions.manage', 'self', 'subscription_remove', {
            subscriptionId: binding.id,
            removeAssociatedConfig: true,
          });
        }
        const cleanupFailures = await settleHostOperations([
          () => secretDelete(sourceSecretKey('trust/provider')),
          () => secretDelete(sourceSecretKey('session/current')),
          () => secretDelete(sourceSecretKey('session/access')),
          () => secretDelete(sourceSecretKey('session/renewal')),
          () => secretDelete(`keys/${activeSource.device_key_name || `connect-device-${activeSource.id}`}`),
          ...sourceTasks(activeSource).map(({taskId}) => () => sdk('tasks.schedule', 'self', 'schedule_delete', {taskId}, 65536)),
          () => znetPlugin.storage.delete(component, 'state', sourceKey('device/identity')),
          () => znetPlugin.storage.delete(component, 'state', sourceKey('session/metadata')),
          () => znetPlugin.storage.delete(component, 'state', sourceKey('session/legacy_clean')),
          () => znetPlugin.storage.delete(component, 'state', sourceKey('subscription/binding')),
          () => znetPlugin.storage.delete(component, 'state', sourceKey('subscription/applied_revision')),
          () => znetPlugin.storage.delete(component, 'state', sourceKey('subscription/usage')),
          () => znetPlugin.storage.delete(component, 'state', sourceKey('subscription/last_sync')),
          () => znetPlugin.storage.delete(component, 'state', sourceKey('subscription/usage_error')),
          () => znetPlugin.storage.delete(component, 'state', sourceKey('subscription/usage_checked_at')),
          () => znetPlugin.storage.delete(component, 'state', sourceKey('subscription/pending_removal')),
          () => znetPlugin.storage.delete(component, 'state', sourceKey('messages/summary')),
          () => znetPlugin.storage.delete(component, 'cache', sourceKey('messages/page')),
        ]);
        if (cleanupFailures.length) throw cleanupFailures[0];
      }

      async function removeSourceRecord(source) {
        try {
          const binding = await stateGet(`source/${source.id}/subscription/binding`);
          const sameOrigin = sources.filter(item => item.id !== source.id && item.origin === source.origin);
          const sharedBindings = [];
          for (const item of sameOrigin) sharedBindings.push(await stateGet(`source/${item.id}/subscription/binding`));
          const sharedSubscription = binding?.id && sharedBindings.some(item => item?.id === binding.id);
          const consequence = sharedSubscription
            ? '该托管订阅仍由同地址的其他来源使用，不会删除订阅。'
            : '对应的客户端托管订阅及其关联配置也会一并移除。';
          if (!await confirmChange(`确定移除来源“${source.name}”吗？${consequence}`)) return;
          selectSource(source);
          showView('sources');
          await clearActiveSourceRuntime(!sharedSubscription);
          await saveSources(sources.filter(item => item.id !== source.id));
          activeSource = null;
          showView('sources');
          notice(sharedSubscription
            ? '来源和设备授权已移除；共享的托管订阅由其他来源保留。'
            : '来源、设备授权和托管订阅已移除。', 'success');
        } catch (error) {
          notice(`移除来源失败：${connectFailure(error)}；请重试。`, 'error');
        }
      }

      async function openActiveSource({restoring = false} = {}) {
        const value = await refreshStatus();
        if (value?.phase === 'ready') {
          const binding = await sourceStateGet('subscription/binding');
          const messageSummary = await znetPlugin.storage.getJson(component,'cache',sourceKey('messages/page')).catch(() => null);
          const messages = Array.isArray(messageSummary?.items)
            ? messageSummary.items.filter(item => typeof item?.message_id === 'string' && typeof item.title === 'string') : [];
          byId('completeName').textContent = binding?.name || activeSource.name;
          byId('completeSyncInterval').textContent = syncIntervalLabel(activeSource);
          byId('lastSync').textContent = value.last_sync ? shortDate(value.last_sync) : '暂无记录';
          setFirstPage(messages, typeof messageSummary?.next_cursor === 'string' ? messageSummary.next_cursor : null);
          if (!restoring) {
            const uncertain = await ensureScheduledSync().catch(error => notice(error.message || '无法启用后台同步', 'error'));
            if (uncertain) notice('上次后台操作未确认，请点击“立即同步”核对订阅并恢复自动同步。', 'warning');
          }
          await showOverview();
          if (currentView === 'account') return value;
          const usageCheck = value.checks.find(check => check.id === 'subscription-usage');
          if (usageCheck?.state === 'action_required') notice(usageCheck.detail, 'warning');
          if (!restoring) await removePendingSubscription().catch(error => notice(`旧订阅移除失败：${connectFailure(error)}`, 'warning'));
          return value;
        }
        if (value?.phase === 'needs-authorization' && await sourceStateGet('subscription/binding')) {
          showView('account');
          notice('设备授权已失效。重新授权后可继续使用原订阅。', 'warning');
          return value;
        }
        if (value?.phase === 'needs-subscription') {
          showView('subscriptions');
          try { await atStage('读取订阅清单', listSubscriptions); }
          catch (error) { notice(`${connectFailure(error)}；可直接重试，无需重新授权。`, 'error'); }
        } else if (value?.source) {
          showView('service');
        } else {
          showView('source');
        }
        return value;
      }

      // The SDK uses the active source for every step of a transaction.
      document.addEventListener('click', event => {
        if ((requestInFlight || initializing) && !event.target.closest('#confirmation')) {
          event.preventDefault();
          event.stopImmediatePropagation();
        }
      }, true);

      async function runRequest(buttonId, task) {
        if (requestInFlight) return;
        requestInFlight = true;
        byId('workspaceMain').setAttribute('aria-busy','true');
        activeAction = buttonId;
        const button = buttonId ? byId(buttonId) : null;
        if (button) { button.disabled = true; button.setAttribute('aria-busy', 'true'); }
        try { return await task(); }
        finally {
          requestInFlight = false;
          byId('workspaceMain').removeAttribute('aria-busy');
          activeAction = null;
          if (button) { button.disabled = false; button.removeAttribute('aria-busy'); }
        }
      }

      async function refreshStatus() {
        const generation = ++statusGeneration;
        try {
          const value = await invoke('status.get');
          if (generation !== statusGeneration) return null;
          render(value);
          return value;
        } catch (error) {
          if (generation !== statusGeneration) return null;
          notice(`${error.message || '无法检查服务'}；来源设置仍可修改。`, 'error');
          return null;
        }
      }

      byId('save').addEventListener('click', () => runRequest('save', async () => {
        notice(''); statusGeneration++;
        try {
          const editingExisting = Boolean(activeSource);
          const sourceName = byId('sourceName').value.trim();
          if (!sourceName) throw new Error('请输入名称。');
          const origin = new URL(byId('providerOrigin').value.trim());
          if (origin.protocol !== 'https:' || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) {
            throw new Error('服务地址必须是只包含主机和可选端口的 HTTPS 地址。');
          }
          if (activeSource && activeSource.origin !== origin.origin) {
            const binding = await sourceStateGet('subscription/binding');
            const session = await secretGet(sourceSecretKey('session/current')) || await sourceStateGet('session/metadata');
            const trust = await secretGet(sourceSecretKey('trust/provider'));
            if (binding || session || trust) {
              throw new Error('来源已有服务信任或设备授权。请先移除旧来源，再添加新地址，避免遗留托管订阅和密钥。');
            }
          }
          const source = {
            ...(activeSource || {}),
            id: activeSource?.id || `source-${bytesToHex(randomBytes(16))}`,
            name: sourceName,
            origin: origin.origin,
            network_path: networkPath,
            sync_interval_seconds: syncIntervalSeconds,
            device_key_name: activeSource?.device_key_name || `connect-device-${activeSource?.id || bytesToHex(randomBytes(12))}`,
          };
          const next = activeSource
            ? sources.map(item => item.id === activeSource.id ? source : item)
            : [...sources, source];
          const reconcileTasks = editingExisting && (syncIntervalSeconds === 0 ||
            await secretGet(sourceSecretKey('session/current')) || await sourceStateGet('session/metadata'));
          await saveSources(next, {resumeId: editingExisting ? undefined : source.id});
          activeSource = source;
          byId('completeSyncInterval').textContent = syncIntervalLabel(source);
          let scheduleError = null;
          if (reconcileTasks) {
            try {
              if (await ensureScheduledSync()) scheduleError = new Error('上次后台任务未确认，请点击“立即同步”恢复自动同步。');
            } catch (error) { scheduleError = error; }
          }
          latest = latest || {checks: []};
          latest.source = source;
          if (editingExisting) {
            showView('sources');
            notice(scheduleError
              ? `来源设置已保存，但后台同步任务未更新：${connectFailure(scheduleError)}`
              : `来源设置已保存，自动同步：${syncIntervalLabel(source)}。`, scheduleError ? 'error' : 'success');
            return;
          }
          showView('service');
          await refreshStatus();
        } catch (error) {
          notice(connectFailure(error), 'error');
        }
      }));

      byId('editSource').addEventListener('click', () => { notice(''); showView('source'); });
      byId('refresh').addEventListener('click', () => runRequest('refresh', async () => {
        notice('');
        try { await openActiveSource(); }
        catch (error) { notice(connectFailure(error), 'error'); }
      }));
      byId('continueAccount').addEventListener('click', () => showView('account'));
      byId('backServiceSources').addEventListener('click', () => { notice(''); showView('sources'); });
      byId('backService').addEventListener('click', () => showView('service'));
      byId('backAccount').addEventListener('click', () => runRequest('backAccount', async () => {
        const binding = await sourceStateGet('subscription/binding');
        if (binding?.remote_subscription_id && connected) showView('complete');
        else if (binding?.remote_subscription_id) await openActiveSource({restoring:true});
        else showView('account');
      }));
      byId('changeSubscription').addEventListener('click', () => runRequest('changeSubscription', async () => {
        notice('');
        try {
          await atStage('读取订阅清单', listSubscriptions);
          showView('subscriptions');
        } catch (error) { notice(connectFailure(error), 'error'); }
      }));
      byId('retrySubscriptions').addEventListener('click', () => runRequest('retrySubscriptions', async () => {
        notice('');
        try { await atStage('读取订阅清单', listSubscriptions); }
        catch (error) { notice(connectFailure(error), 'error'); }
      }));
      byId('manageSource').addEventListener('click', () => { notice(''); showView('source'); });
      byId('backSources').addEventListener('click', () => { notice(''); showView('sources'); });
      byId('backCompleteSources').addEventListener('click', () => { notice(''); showView('sources'); });
      function startAddingSource() {
        resetWorkspace();
        activeSource = null;
        providerCapabilities = null;
        byId('sourceName').value = '我的 ZBoard';
        byId('providerOrigin').value = '';
        setNetworkPath('direct');
        setSyncInterval(900);
        notice('');
        showView('source');
      }
      byId('addSource').addEventListener('click', startAddingSource);
      byId('reauthorize').addEventListener('click', () => {
        if (!requestInFlight) { notice('重新授权后请确认订阅。现有配置会保留。'); showView('account'); }
      });
      byId('syncNow').addEventListener('click', () => runRequest('syncNow', async () => {
        notice('');
        try {
          const binding = await sourceStateGet('subscription/binding');
          if (!binding?.remote_subscription_id) throw new Error('当前没有已关联的订阅。');
          await loadCapabilities();
          const result = await pullSubscription(binding.remote_subscription_id, binding.name, {force: true});
          await displayUsage();
          const warnings = [];
          const confirmTasks = async tasks => {
            try { await ensureScheduledSync(tasks); }
            catch (error) { warnings.push('自动同步恢复失败：'+connectFailure(error)); }
          };
          await confirmTasks(result.usageError ? ['sync'] : ['sync','usage']);
          if (result.usageError) warnings.push('流量信息更新失败：'+result.usageError);
          try {
            const messageResult = await synchronizeMessages();
            await confirmTasks(['messages']);
            if (messageResult.notificationFailed) warnings.push('新消息已同步，但系统提醒未送达，请查看客户端日志或系统通知设置。');
          } catch (error) {
            if (needsLogin(error)) throw error;
            warnings.push('消息同步失败：'+connectFailure(error));
          }
          notice(warnings.length ? '订阅配置已同步。'+warnings.join('；') : '订阅和消息已同步。',
            warnings.length ? 'warning' : 'success');
        } catch (error) {
          notice(connectFailure(error), 'error');
        }
      }));
      for (const option of document.querySelectorAll('[data-sync-interval]')) {
        option.addEventListener('click', () => setSyncInterval(Number(option.dataset.syncInterval)));
        option.addEventListener('keydown', event => {
          if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
          event.preventDefault();
          const options = [...document.querySelectorAll('[data-sync-interval]')];
          const next = options[(options.indexOf(option) + (['ArrowRight', 'ArrowDown'].includes(event.key) ? 1 : -1) + options.length) % options.length];
          next.click(); next.focus();
        });
      }

      byId('networkPath').addEventListener('click', () => {
        const open = byId('networkPath').getAttribute('aria-expanded') !== 'true';
        setNetworkPathOpen(open, open);
      });
      byId('networkPath').addEventListener('keydown', event => {
        if (!['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(event.key)) return;
        event.preventDefault();
        setNetworkPathOpen(true, true);
      });
      for (const option of networkPathOptions()) {
        option.addEventListener('click', () => {
          setNetworkPath(option.dataset.value);
          setNetworkPathOpen(false);
          byId('networkPath').focus();
        });
        option.addEventListener('keydown', event => {
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            focusNetworkPathOption(event.key === 'ArrowDown' ? 1 : -1);
          } else if (event.key === 'Home' || event.key === 'End') {
            event.preventDefault();
            const options = networkPathOptions();
            options[event.key === 'Home' ? 0 : options.length - 1].focus();
          } else if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            option.click();
          } else if (event.key === 'Escape') {
            event.preventDefault();
            setNetworkPathOpen(false);
            byId('networkPath').focus();
          } else if (event.key === 'Tab') {
            setNetworkPathOpen(false);
          }
        });
      }
      document.addEventListener('pointerdown', event => {
        if (!event.target.closest('[data-znet-select]')) setNetworkPathOpen(false);
      });

      byId('login').addEventListener('click', () => runRequest('login', async () => {
        notice('');
        const password = byId('password').value;
        try {
          const result = await invoke('authorization.password', {account: byId('account').value.trim(), password});
          notice(result.message, result.ok ? 'success' : 'error');
          if (result.ok) showView('subscriptions');
        } catch (error) {
          notice(connectFailure(error), 'error');
        } finally {
          byId('password').value = '';
        }
      }));

      byId('bindSubscription').addEventListener('click', () => runRequest('bindSubscription', async () => {
        notice('');
        try {
          const selected = availableSubscriptions.find(item => item.subscription_id === selectedSubscriptionId);
          if (!selected) throw new Error('请选择一个订阅。');
          const result = await selectSubscription(selected);
          let syncWarning;
          try {
            await ensureScheduledSync(result.usageError ? ['sync'] : ['sync','usage']);
            await synchronizeMessages();
            await ensureScheduledSync(['messages']);
          } catch (error) {
            if (needsLogin(error)) throw error;
            syncWarning = connectFailure(error);
          }
          notice(result.removalError
            ? `新订阅已关联，但旧订阅移除失败：${result.removalError}；下次打开连接时会重试。`
            : result.usageError
            ? `订阅已关联，但流量信息暂未更新：${result.usageError}`
            : syncWarning ? `订阅已关联，但后台同步仍需确认：${syncWarning}`
            : '订阅已交给客户端托管。', syncWarning || result.usageError || result.removalError ? 'warning' : 'success');
          await showOverview();
        } catch (error) {
          notice(connectFailure(error), 'error');
        }
      }));

      for (const button of document.querySelectorAll('[data-open-diagnostics]')) {
        button.addEventListener('click', () => { if (currentView !== 'diagnostics') diagnosticsReturnView = currentView; notice(''); showView('diagnostics'); });
      }
      byId('closeDiagnostics').addEventListener('click', () => showView(diagnosticsReturnView));
      byId('diagnose').addEventListener('click', () => runRequest('diagnose', async () => {
        try {
          const value = await invoke('diagnostics.run');
          byId('diagnostics').textContent = JSON.stringify(value, null, 2);
          byId('checks').replaceChildren(...value.checks.map(check => {
            const row = document.createElement('div');
            row.dataset.state = check.state;
            const title = document.createElement('strong');
            title.textContent = check.label + ' · ' + ({ready:'正常', blocked:'不可用', waiting:'待确认', action_required:'需处理'}[check.state] || '未知');
            const detail = document.createElement('small');
            detail.textContent = check.detail;
            row.append(title, detail);
            return row;
          }));
          render(value);
        } catch (error) {
          notice(error.message || '诊断失败', 'error');
        }
      }));
      byId('resetLocal').addEventListener('click', () => runRequest('resetLocal', async () => {
        if (!await confirmChange('确定清除本机的 Connect 信任、设备密钥和会话凭据吗？已生成的客户端订阅不会自动删除。')) return;
        await clearActiveSourceRuntime(false);
        resetWorkspace();
        providerCapabilities = null; availableSubscriptions = []; selectedSubscriptionId = null;
        notice('本机 Connect 关联已清除，可重新验证服务并授权设备。', 'success');
        showView('source');
      }));

      (async () => {
        let resumeId;
        let recovering = false;
        byId('addSource').disabled = true;
        try {
          const stored = (await stateGet(sourceIndex)) ?? [];
          validateSources(stored);
          sources = stored;
          const config = await znetPlugin.configuration.get(component);
          const pending = await stateGet(pendingSources);
          if (pending) {
            recovering = true;
            await finishSources(pending, config.provider_origins);
            recovering = false;
            resumeId = pending.resumeId;
            if (!resumeId) notice('来源列表已更新。', 'success');
          } else if (!sources.length && config.provider_origin) {
            const legacyIdentity = await stateGet('device/identity');
            const source = {
              id: legacyIdentity?.source_id || `source-${bytesToHex(randomBytes(16))}`,
              name: config.source_name || '我的 ZBoard',
              origin: new URL(config.provider_origin).origin,
              network_path: config.network_path || 'direct',
              device_key_name: 'connect-device',
            };
            activeSource = source;
            for (const key of ['device/identity', 'session/metadata', 'subscription/binding', 'messages/summary']) {
              const value = await stateGet(key);
              if (value != null) await sourceStatePut(key, value);
            }
            for (const key of ['trust/provider', 'session/access', 'session/renewal']) {
              const value = await secretGet(key);
              if (value != null) await secretPut(sourceSecretKey(key), value);
            }
            await saveSources([source], {legacy: true});
          } else if (sources.length && config.provider_origins !== JSON.stringify(validateSources(sources))) {
            await saveSources(sources);
          }
        } catch (error) {
          const reason = error.message || '无法读取已有设置';
          notice(recovering
            ? `恢复来源时出错：${reason} 请重新打开 Connect 管理页核对。`
            : `读取来源配置时出错：${reason}。请重新打开 Connect 管理页重试。`, 'error');
        }
        for (const source of sources) {
          const root = `source/${source.id}/messages/`;
          try {
            const old = await stateGet(root+'summary');
            if (old?.items?.some(item => 'title' in item)) {
              await znetPlugin.storage.putJson(component,'cache',root+'page',old);
              await sdk('plugin.storage.write','self','storage_compare_exchange',{
                key:root+'summary', expected:utf8Base64(JSON.stringify(old)),
                updates:{[root+'summary']:utf8Base64(JSON.stringify(messageIndex(old.items,old.checked_at)))},
              });
            }
          } catch { notice('部分旧消息暂未迁移，可在下次同步时刷新。','warning'); }
        }
        showView('sources', false);
        const resumed = resumeId && sources.find(source => source.id === resumeId);
        if (resumed) {
          selectSource(resumed);
          showView('service');
          await runRequest('refresh', refreshStatus);
        } else if (initialNavigation?.resumed) {
          const {route, reference} = initialNavigation;
          if (route === 'sources') { rememberView(); return; }
          if (route === 'add') { startAddingSource(); return; }
          const source = sources.find(item => ['overview.', 'edit.', 'inbox.', 'subscriptions.', 'authorization.', 'service.'].some(prefix => route === prefix + item.id));
          if (!source) { rememberView(); return; }
          await runRequest(null, async () => {
            selectSource(source);
            if (route.startsWith('edit.')) { showView('source'); return; }
            if (route.startsWith('service.') || route.startsWith('authorization.')) {
              showView('service', false);
              const status = await refreshStatus();
              showView(route.startsWith('authorization.') && status && status.phase !== 'blocked' ? 'account' : 'service');
              return;
            }
            await openActiveSource({restoring: true});
            if (currentView === 'complete' && route.startsWith('subscriptions.')) {
              showView('subscriptions');
              await atStage('读取订阅清单', listSubscriptions);
              return;
            }
            if (currentView === 'complete' && route.startsWith('inbox.')) showView('inbox');
            if (['complete','inbox'].includes(currentView) && reference &&
                (currentView === 'inbox' || messageItems.some(item => item.message_id === reference))) {
              await openMessage(reference, true);
            }
          }).catch(error => notice(error.message || '无法恢复来源', 'error'));
        } else if (initialNavigation?.route?.startsWith('messages.') && initialNavigation.reference) {
          const sourceId = initialNavigation.route.slice('messages.'.length);
          const source = sources.find(item => item.id === sourceId);
          if (source) {
            selectSource(source);
            await openActiveSource();
            if (currentView !== 'complete') return;
            await synchronizeMessages(false).catch(error => notice(error.message || '无法刷新消息', 'error'));
            if (currentView === 'complete') await openMessage(initialNavigation.reference);
          }
        } else if (initialNavigation?.route?.startsWith('authorization.')) {
          const source = sources.find(item => item.id === initialNavigation.route.slice('authorization.'.length));
          if (source) {
            selectSource(source);
            // A delayed notification may refer to an already repaired session.
            const status = await openActiveSource();
            if (status?.phase === 'needs-authorization') showView('account');
          }
        } else if (initialNavigation?.route?.startsWith('overview.')) {
          const source = sources.find(item => item.id === initialNavigation.route.slice('overview.'.length));
          if (source) {
            selectSource(source);
            await openActiveSource();
          }
        } else if (sources.length && !initialNavigation?.route && byId('notice').hidden) {
          const preferred = await znetPlugin.storage.getJson(component, 'cache', preferredSource).catch(() => null);
          const source = sources.length === 1 ? sources[0] : sources.find(item => item.id === preferred);
          if (source && await stateGet('source/' + source.id + '/subscription/binding').catch(() => null)) {
            await openSource(source);
          }
        }
      })().catch(error => {
        showView('sources');
        notice(connectFailure(error), 'error');
      }).finally(() => {
        initializing = false;
        byId('addSource').disabled = false;
      });
    })();
