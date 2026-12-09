/*
 * 火风地球 · 智能助手右侧悬浮抽屉面板
 * ---------------------------------------------------------------------------
 * - 顶栏 #btn-agent 与快捷键 Alt+A 呼出/收起
 * - 贴边可折叠抽屉，不挤占左侧数据栏
 * - 实时联动 LEOnlineStatus 网络锁与分级模型配置（L0 / L1 / L2 / L3 / L4）
 * - 结构化工具执行回执卡片 + 危险操作二次确认卡片
 *
 * 对外 API：window.LEAgentUI
 */
(function () {
  'use strict';

  const ONLINE_PRESETS = [
    { id: 'custom', name: '自定义 OpenAI 兼容接口', baseUrl: '', model: '' },
    { id: 'deepseek', name: 'DeepSeek API', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
    { id: 'dashscope', name: '通义千问（DashScope 兼容）', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus' },
    { id: 'gemini', name: 'Google Gemini（OpenAI 兼容）', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-2.5-flash' },
    { id: 'openai', name: 'OpenAI API', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  ];

  const QUICK_CHIPS = [
    '飞到昆明',
    '当前视野坡度分析',
    '生成 50 米等值线',
    '查看当前场景状态',
    '查看图层列表',
    '地形夸张 2 倍',
  ];

  const state = {
    le: null,
    open: false,
    collapsed: false,
    settingsOpen: false,
    busy: false,
    bound: false,
    els: {},
  };

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  function getAgent() { return window.LEAgent || null; }
  function getNetMode() {
    return (window.LEOnlineStatus && typeof window.LEOnlineStatus.getMode === 'function')
      ? window.LEOnlineStatus.getMode()
      : 'offline';
  }

  function updateNetPill() {
    const pill = state.els.netPill;
    if (!pill) return;
    const mode = getNetMode();
    if (mode === 'online') {
      pill.textContent = '在线已解锁';
      pill.className = 'agent-net-pill is-online';
      pill.title = '当前为在线模式：允许在配置 Key 后调用 L4 在线 API（仅发脱敏摘要）';
    } else {
      pill.textContent = mode === 'offline' ? '离线锁定' : '自动保护';
      pill.className = 'agent-net-pill is-offline';
      pill.title = '当前处于非在线模式：前后端双重拦截外网 API，仅运行 L0 规则与本机模型';
    }
    syncTierOptions();
  }

  function syncTierOptions() {
    const sel = state.els.tierSelect;
    const agent = getAgent();
    if (!sel || !agent) return;
    const mode = getNetMode();
    const cur = agent.getTier();
    sel.textContent = '';
    agent.tiers().forEach(function (t) {
      const opt = document.createElement('option');
      opt.value = t.id;
      opt.textContent = t.name + (t.id === 'online_api' && mode !== 'online' ? '（需切在线）' : '');
      sel.appendChild(opt);
    });
    sel.value = cur;
  }

  function renderProbeStatus(status) {
    const box = state.els.probeBox;
    if (!box) return;
    box.textContent = '';
    if (!status || !status.detected) {
      box.textContent = '尚未探测本机服务。可点击「探测本机」扫描 Ollama (11434) / llama.cpp (8080) / LM Studio (1234)。';
      return;
    }
    const rts = status.detected.runtimes || [];
    const onlineRts = rts.filter(function (r) { return r.online; });
    const models = status.detected.models || [];
    const line1 = el('div', null, onlineRts.length
      ? ('已发现 ' + onlineRts.length + ' 个运行中的本机服务：' + onlineRts.map(function (r) { return r.name; }).join('、'))
      : '未发现运行中的本机模型服务（离线可使用 L0 规则引擎，或启动 Ollama / llama-server 后重测）。');
    box.appendChild(line1);

    if (models.length) {
      const tip = el('div', null, '点击下方已发现模型可自动填入对应分级槽位：');
      box.appendChild(tip);
      const tags = el('div', 'agent-model-tags');
      models.slice(0, 16).forEach(function (m) {
        const tag = el('button', 'agent-model-tag', m.tier.toUpperCase() + ' · ' + m.model);
        tag.type = 'button';
        tag.title = '点击将 ' + m.model + ' 填入 ' + m.tier.toUpperCase() + ' 槽位';
        tag.addEventListener('click', function () {
          if (state.els.localBaseInput && m.baseUrl) state.els.localBaseInput.value = m.baseUrl;
          const slotMap = { l1: state.els.l1Input, l2: state.els.l2Input, l3: state.els.l3Input };
          if (slotMap[m.tier]) slotMap[m.tier].value = m.model;
        });
        tags.appendChild(tag);
      });
      box.appendChild(tags);
    }

    // 同步表单字段
    const cfg = status.config || {};
    if (state.els.localBaseInput && cfg.localBaseUrl) state.els.localBaseInput.value = cfg.localBaseUrl;
    if (state.els.l1Input && cfg.localModels) state.els.l1Input.value = cfg.localModels.l1 || '';
    if (state.els.l2Input && cfg.localModels) state.els.l2Input.value = cfg.localModels.l2 || '';
    if (state.els.l3Input && cfg.localModels) state.els.l3Input.value = cfg.localModels.l3 || '';
    if (state.els.onlineBaseInput) state.els.onlineBaseInput.value = cfg.onlineBaseUrl || '';
    if (state.els.onlineModelInput) state.els.onlineModelInput.value = cfg.onlineModel || '';
    if (state.els.apiKeyInput) {
      state.els.apiKeyInput.value = '';
      state.els.apiKeyInput.placeholder = cfg.hasApiKey
        ? ('已保存：' + cfg.apiKeyMasked + '（留空保持不变）')
        : '输入 API Key（仅存于本机 .agent-config.local）';
    }
  }

  function appendWelcome() {
    const box = state.els.messages;
    if (!box) return;
    const w = el('div', 'agent-welcome');
    w.appendChild(el('div', 'agent-welcome-title', '火风地球 GIS 智能助手'));
    w.appendChild(el('div', 'agent-welcome-desc',
      '支持中文自然语言操控相机、图层、地形光照、绘制标点、19 个空间分析算法、路网与风场可视化。离线默认零出网，可按机器性能接入本地分级模型，在线模式可解锁云端 API。'));
    const chips = el('div', 'agent-chips');
    QUICK_CHIPS.forEach(function (text) {
      const c = el('button', 'agent-chip', text);
      c.type = 'button';
      c.addEventListener('click', function () { sendText(text); });
      chips.appendChild(c);
    });
    w.appendChild(chips);
    box.appendChild(w);
  }

  function renderReceiptCard(r) {
    if (r.status === 'confirm_required' && r.confirmId) {
      const card = el('div', 'agent-confirm-card');
      card.appendChild(el('div', 'agent-confirm-title', '待确认敏感操作 · ' + (r.title || r.tool)));
      card.appendChild(el('div', 'agent-confirm-desc', r.warning || r.summary || '请确认是否继续执行。'));
      const btns = el('div', 'agent-confirm-btns');
      const okBtn = el('button', 'agent-btn-danger', '确认执行');
      okBtn.type = 'button';
      const cancelBtn = el('button', 'agent-mini-btn', '取消');
      cancelBtn.type = 'button';

      okBtn.addEventListener('click', async function () {
        okBtn.disabled = true;
        cancelBtn.disabled = true;
        const agent = getAgent();
        const res = await agent.confirmAction(r.confirmId);
        card.textContent = '';
        card.appendChild(el('div', 'agent-confirm-title', res.ok ? '已确认执行' : '执行失败'));
        card.appendChild(el('div', 'agent-confirm-desc', res.ok ? (res.summary || '操作完成。') : (res.error || '失败')));
      });
      cancelBtn.addEventListener('click', function () {
        const agent = getAgent();
        if (agent) agent.cancelAction(r.confirmId);
        card.textContent = '';
        card.appendChild(el('div', 'agent-confirm-title', '已取消操作'));
        card.appendChild(el('div', 'agent-confirm-desc', '未对场景数据做任何修改。'));
      });
      btns.appendChild(okBtn);
      btns.appendChild(cancelBtn);
      card.appendChild(btns);
      return card;
    }

    const card = el('div', 'agent-receipt' + (r.ok ? '' : ' is-error'));
    const head = el('div', 'agent-receipt-head');
    head.appendChild(el('span', null, r.title || r.tool || '工具执行'));
    const tagText = r.ok ? ('成功' + (r.ms != null ? (' · ' + r.ms + 'ms') : '')) : '失败';
    head.appendChild(el('span', 'agent-receipt-tag', tagText));
    card.appendChild(head);

    if (r.stats && typeof r.stats === 'object') {
      const grid = el('div', 'agent-stats-grid');
      Object.keys(r.stats).forEach(function (k) {
        if (r.stats[k] == null) return;
        grid.appendChild(el('span', 'agent-stats-k', k));
        grid.appendChild(el('span', 'agent-stats-v', String(r.stats[k])));
      });
      card.appendChild(grid);
    }

    if (r.table && Array.isArray(r.table.columns) && Array.isArray(r.table.rows) && r.table.rows.length) {
      const wrap = el('div', 'agent-table-wrap');
      const tbl = el('table', 'agent-table');
      const thead = document.createElement('thead');
      const trh = document.createElement('tr');
      r.table.columns.forEach(function (col) { trh.appendChild(el('th', null, String(col))); });
      thead.appendChild(trh);
      tbl.appendChild(thead);
      const tbody = document.createElement('tbody');
      r.table.rows.slice(0, 12).forEach(function (row) {
        const tr = document.createElement('tr');
        row.forEach(function (cell) { tr.appendChild(el('td', null, cell == null ? '' : String(cell))); });
        tbody.appendChild(tr);
      });
      tbl.appendChild(tbody);
      wrap.appendChild(tbl);
      card.appendChild(wrap);
    }

    if (r.layerId && window.LEAgentTools) {
      const btnRow = el('div', 'agent-confirm-btns');
      const zoomBtn = el('button', 'agent-mini-btn', '定位到结果图层');
      zoomBtn.type = 'button';
      zoomBtn.addEventListener('click', function () {
        window.LEAgentTools.execute('layer_zoom_to', { target: r.layerId });
      });
      btnRow.appendChild(zoomBtn);
      card.appendChild(btnRow);
    }
    return card;
  }

  function appendMessage(role, text, metaText, receipts) {
    const box = state.els.messages;
    if (!box) return;
    const item = el('div', 'agent-msg ' + (role === 'user' ? 'is-user' : 'is-assistant'));
    item.appendChild(el('div', 'agent-bubble', text));
    if (Array.isArray(receipts) && receipts.length) {
      receipts.forEach(function (r) { item.appendChild(renderReceiptCard(r)); });
    }
    if (metaText) item.appendChild(el('div', 'agent-msg-meta', metaText));
    box.appendChild(item);
    box.scrollTop = box.scrollHeight;
  }

  function setStatusLine(msg) {
    const s = state.els.statusLine;
    if (!s) return;
    if (!msg) {
      s.textContent = '';
      s.classList.add('hidden');
    } else {
      s.textContent = msg;
      s.classList.remove('hidden');
    }
  }

  async function sendText(rawText) {
    const text = String(rawText || '').trim();
    if (!text || state.busy) return;
    const agent = getAgent();
    if (!agent) return;

    state.busy = true;
    if (state.els.sendBtn) state.els.sendBtn.disabled = true;
    if (state.els.input) state.els.input.value = '';
    appendMessage('user', text);
    setStatusLine('正在解析指令…');

    try {
      const res = await agent.ask(text, {
        onProgress: function (p) { setStatusLine(p); },
      });
      const meta = (res.backend || 'Agent') + (res.ms != null ? (' · ' + res.ms + ' ms') : '');
      appendMessage('assistant', res.reply || '已完成。', meta, res.receipts || []);
    } catch (err) {
      appendMessage('assistant', '执行异常：' + (err && err.message ? err.message : String(err)), '错误');
    } finally {
      state.busy = false;
      setStatusLine('');
      if (state.els.sendBtn) state.els.sendBtn.disabled = false;
      if (state.els.input) state.els.input.focus();
    }
  }

  function buildPanel() {
    if (state.els.drawer) return;

    const tab = el('button', 'agent-collapsed-tab hidden', '智能助手');
    tab.type = 'button';
    tab.title = '展开智能助手面板（Alt+A）';
    tab.addEventListener('click', function () { expand(); });
    document.body.appendChild(tab);
    state.els.tab = tab;

    const drawer = el('aside', 'agent-drawer hidden');
    drawer.id = 'agent-drawer';
    drawer.setAttribute('role', 'dialog');
    drawer.setAttribute('aria-label', '火风地球智能助手');

    // 1. 头部
    const head = el('div', 'agent-head');
    const titleWrap = el('div', 'agent-head-title');
    titleWrap.appendChild(el('h4', null, '智能助手'));
    const netPill = el('span', 'agent-net-pill is-offline', '离线锁定');
    titleWrap.appendChild(netPill);
    head.appendChild(titleWrap);

    const actions = el('div', 'le-panel-actions');
    const collapseBtn = el('button', null, '收起');
    collapseBtn.type = 'button';
    collapseBtn.title = '收起到右侧边缘';
    collapseBtn.addEventListener('click', function () { collapse(); });

    const closeBtn = el('button', 'le-close', '×');
    closeBtn.type = 'button';
    closeBtn.title = '关闭面板';
    closeBtn.addEventListener('click', function () { close(); });

    actions.appendChild(collapseBtn);
    actions.appendChild(closeBtn);
    head.appendChild(actions);
    drawer.appendChild(head);

    // 2. 工具条（档位切换 + 模型配置 + 清空对话）
    const toolbar = el('div', 'agent-toolbar');
    const tierSelect = el('select', 'agent-tier-select');
    tierSelect.setAttribute('aria-label', '模型运行档位');
    tierSelect.addEventListener('change', function () {
      const agent = getAgent();
      if (agent) agent.setTier(tierSelect.value);
    });

    const cfgBtn = el('button', 'agent-mini-btn', '模型配置');
    cfgBtn.type = 'button';
    cfgBtn.addEventListener('click', function () {
      state.settingsOpen = !state.settingsOpen;
      state.els.settings.classList.toggle('hidden', !state.settingsOpen);
      cfgBtn.classList.toggle('active', state.settingsOpen);
      if (state.settingsOpen && getAgent()) getAgent().probeStatus().then(renderProbeStatus);
    });

    const clearBtn = el('button', 'agent-mini-btn', '清空');
    clearBtn.type = 'button';
    clearBtn.title = '清空当前对话历史';
    clearBtn.addEventListener('click', function () {
      if (getAgent()) getAgent().clearHistory();
      state.els.messages.textContent = '';
      appendWelcome();
    });

    toolbar.appendChild(tierSelect);
    toolbar.appendChild(cfgBtn);
    toolbar.appendChild(clearBtn);
    drawer.appendChild(toolbar);

    // 3. 模型分级配置折叠区
    const settings = el('div', 'agent-settings hidden');

    // 本地分级模型组
    const localGrp = el('div', 'agent-cfg-group');
    const localTitle = el('div', 'agent-cfg-title');
    localTitle.appendChild(el('span', null, '本地分级模型（仅 127.0.0.1，纯离线）'));
    const probeBtn = el('button', 'agent-mini-btn', '探测本机');
    probeBtn.type = 'button';
    probeBtn.addEventListener('click', async function () {
      probeBtn.disabled = true;
      probeBtn.textContent = '探测中…';
      try {
        const st = await getAgent().probeStatus();
        renderProbeStatus(st);
      } finally {
        probeBtn.disabled = false;
        probeBtn.textContent = '探测本机';
      }
    });
    localTitle.appendChild(probeBtn);
    localGrp.appendChild(localTitle);

    const probeBox = el('div', 'agent-probe-box', '点击「探测本机」扫描 Ollama / llama-server / LM Studio。');
    localGrp.appendChild(probeBox);

    const fLocalBase = el('div', 'agent-field');
    fLocalBase.appendChild(el('label', null, '本地 OpenAI 兼容端点（默认 Ollama 11434）'));
    const localBaseInput = document.createElement('input');
    localBaseInput.type = 'text';
    localBaseInput.placeholder = 'http://127.0.0.1:11434/v1';
    fLocalBase.appendChild(localBaseInput);
    localGrp.appendChild(fLocalBase);

    const tierGrid = el('div', 'agent-tier-grid');
    function makeSlot(labelText, placeholder) {
      const wrap = el('div', 'agent-field');
      wrap.appendChild(el('label', null, labelText));
      const inp = document.createElement('input');
      inp.type = 'text';
      inp.placeholder = placeholder;
      wrap.appendChild(inp);
      tierGrid.appendChild(wrap);
      return inp;
    }
    const l1Input = makeSlot('L1 极轻 (0.6-2B)', 'qwen3:1.7b');
    const l2Input = makeSlot('L2 标准 (4-8B)', 'qwen3:8b');
    const l3Input = makeSlot('L3 工作站 (14B+)', 'qwen3:14b');
    localGrp.appendChild(tierGrid);
    settings.appendChild(localGrp);

    // 在线 API 组
    const onlineGrp = el('div', 'agent-cfg-group');
    onlineGrp.appendChild(el('div', 'agent-cfg-title', 'L4 在线云端 API（仅「在线」模式解锁）'));

    const fPreset = el('div', 'agent-field');
    fPreset.appendChild(el('label', null, '快捷模板'));
    const presetSel = document.createElement('select');
    ONLINE_PRESETS.forEach(function (pr) {
      const opt = document.createElement('option');
      opt.value = pr.id;
      opt.textContent = pr.name;
      presetSel.appendChild(opt);
    });
    presetSel.addEventListener('change', function () {
      const found = ONLINE_PRESETS.find(function (x) { return x.id === presetSel.value; });
      if (found && found.baseUrl) {
        onlineBaseInput.value = found.baseUrl;
        onlineModelInput.value = found.model;
      }
    });
    fPreset.appendChild(presetSel);
    onlineGrp.appendChild(fPreset);

    const fOnlineBase = el('div', 'agent-field');
    fOnlineBase.appendChild(el('label', null, '在线 API Base URL'));
    const onlineBaseInput = document.createElement('input');
    onlineBaseInput.type = 'text';
    onlineBaseInput.placeholder = 'https://api.deepseek.com/v1';
    fOnlineBase.appendChild(onlineBaseInput);
    onlineGrp.appendChild(fOnlineBase);

    const fOnlineModel = el('div', 'agent-field');
    fOnlineModel.appendChild(el('label', null, '在线模型名称'));
    const onlineModelInput = document.createElement('input');
    onlineModelInput.type = 'text';
    onlineModelInput.placeholder = 'deepseek-chat / qwen-plus / gemini-2.5-flash';
    fOnlineModel.appendChild(onlineModelInput);
    onlineGrp.appendChild(fOnlineModel);

    const fKey = el('div', 'agent-field');
    fKey.appendChild(el('label', null, 'API Key（保存在本机 .agent-config.local，不进浏览器缓存）'));
    const apiKeyInput = document.createElement('input');
    apiKeyInput.type = 'password';
    apiKeyInput.autocomplete = 'off';
    apiKeyInput.placeholder = '输入 API Key';
    fKey.appendChild(apiKeyInput);
    onlineGrp.appendChild(fKey);

    onlineGrp.appendChild(el('div', 'agent-cfg-note',
      '安全说明：在线模式仅向模型发送你的指令与脱敏后的图层元数据摘要，不上传原始坐标与本地文件；切换回「离线」后服务端物理阻断一切外网请求。'));

    const cfgActions = el('div', 'agent-cfg-actions');
    const saveBtn = el('button', 'agent-save-btn', '保存配置');
    saveBtn.type = 'button';
    saveBtn.addEventListener('click', async function () {
      saveBtn.disabled = true;
      saveBtn.textContent = '保存中…';
      try {
        const keyVal = apiKeyInput.value.trim();
        const st = await getAgent().saveConfig({
          localBaseUrl: localBaseInput.value.trim(),
          localModels: {
            l1: l1Input.value.trim(),
            l2: l2Input.value.trim(),
            l3: l3Input.value.trim(),
          },
          onlineBaseUrl: onlineBaseInput.value.trim(),
          onlineModel: onlineModelInput.value.trim(),
          apiKey: keyVal ? keyVal : '__KEEP__',
        });
        renderProbeStatus(st);
        if (state.le && state.le.toast) state.le.toast('智能体模型配置已保存到本机', 'ok', 2800);
      } catch (err) {
        if (state.le && state.le.toast) state.le.toast(err.message || '保存失败', 'error', 4000);
      } finally {
        saveBtn.disabled = false;
        saveBtn.textContent = '保存配置';
      }
    });
    cfgActions.appendChild(saveBtn);
    onlineGrp.appendChild(cfgActions);
    settings.appendChild(onlineGrp);
    drawer.appendChild(settings);

    // 4. 对话消息流
    const messages = el('div', 'agent-messages');
    drawer.appendChild(messages);

    // 5. 状态行 + 输入区
    const statusLine = el('div', 'agent-status-line hidden');
    drawer.appendChild(statusLine);

    const composer = el('div', 'agent-composer');
    const input = document.createElement('textarea');
    input.className = 'agent-input';
    input.rows = 1;
    input.placeholder = '输入中文指令（Enter 发送，Shift+Enter 换行）…';
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendText(input.value);
      }
    });

    const sendBtn = el('button', 'agent-send-btn', '发送');
    sendBtn.type = 'button';
    sendBtn.addEventListener('click', function () { sendText(input.value); });

    composer.appendChild(input);
    composer.appendChild(sendBtn);
    drawer.appendChild(composer);

    document.body.appendChild(drawer);

    state.els = {
      drawer: drawer,
      tab: tab,
      netPill: netPill,
      tierSelect: tierSelect,
      settings: settings,
      probeBox: probeBox,
      localBaseInput: localBaseInput,
      l1Input: l1Input,
      l2Input: l2Input,
      l3Input: l3Input,
      onlineBaseInput: onlineBaseInput,
      onlineModelInput: onlineModelInput,
      apiKeyInput: apiKeyInput,
      messages: messages,
      statusLine: statusLine,
      input: input,
      sendBtn: sendBtn,
    };

    appendWelcome();
    updateNetPill();
  }

  function open() {
    buildPanel();
    state.open = true;
    state.collapsed = false;
    state.els.drawer.classList.remove('hidden');
    state.els.tab.classList.add('hidden');
    updateNetPill();
    if (getAgent()) getAgent().probeStatus().then(renderProbeStatus);
    if (state.els.input) state.els.input.focus();
  }

  function collapse() {
    buildPanel();
    state.open = false;
    state.collapsed = true;
    state.els.drawer.classList.add('hidden');
    state.els.tab.classList.remove('hidden');
  }

  function expand() { open(); }

  function close() {
    if (!state.els.drawer) return;
    state.open = false;
    state.collapsed = false;
    state.els.drawer.classList.add('hidden');
    state.els.tab.classList.add('hidden');
  }

  function toggle() {
    if (state.open) collapse();
    else open();
  }

  function init(le) {
    state.le = le || window.LE || null;
    if (state.bound) return;
    state.bound = true;

    const btn = document.getElementById('btn-agent');
    if (btn) btn.addEventListener('click', toggle);

    document.addEventListener('keydown', function (e) {
      if (e.altKey && !e.ctrlKey && !e.metaKey && (e.key === 'a' || e.key === 'A')) {
        e.preventDefault();
        toggle();
      }
    });

    if (window.LEOnlineStatus && typeof window.LEOnlineStatus.onChange === 'function') {
      window.LEOnlineStatus.onChange(function () { updateNetPill(); });
    }
    if (window.LEAgent && typeof window.LEAgent.on === 'function') {
      window.LEAgent.on(function (kind, payload) {
        if (kind === 'status') renderProbeStatus(payload);
        if (kind === 'tier') syncTierOptions();
      });
    }
  }

  window.LEAgentUI = {
    init: init,
    open: open,
    close: close,
    collapse: collapse,
    toggle: toggle,
    isOpen: function () { return state.open; },
  };
})();
