/*
 * 火风地球 · 智能体调度与分级模型路由内核
 * ---------------------------------------------------------------------------
 * 支持六种运行档位：
 *   - auto       智能级联（高频确定性指令走 L0 秒回；复杂指令按网络模式路由 L4 或本机最高可用档）
 *   - rule       L0 零依赖规则引擎（纯离线、<10ms）
 *   - local_l1   L1 极轻本地级（0.6B–2B，Top 8 工具裁剪）
 *   - local_l2   L2 标准桌面本地级（4B–8B，Top 14 工具裁剪）
 *   - local_l3   L3 工作站本地级（14B+，完整工具集）
 *   - online_api L4 在线云端 API（仅当 LEOnlineStatus.getMode() === 'online' 且已配 Key 时解锁）
 *
 * 对外 API：window.LEAgent（同时兼容 Node module.exports）
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.LEAgent = api;
})(typeof self !== 'undefined' ? self : (typeof global !== 'undefined' ? global : this), function (root) {
  'use strict';

  const STORAGE_TIER_KEY = 'le.agent.tier';
  const MAX_TOOL_ROUNDS = 4;

  const TIERS = [
    { id: 'auto', name: '自动级联', short: '自动', desc: '固定指令走 L0 秒回，复杂表述按当前网络自动匹配最佳模型' },
    { id: 'rule', name: 'L0 · 规则引擎', short: 'L0 规则', desc: '零依赖、零显存、纯离线毫秒级响应' },
    { id: 'local_l1', name: 'L1 · 极轻本地', short: 'L1 本地', desc: '适配 0.6B–2B 本地模型（如 qwen3:0.6b / 1.7b）' },
    { id: 'local_l2', name: 'L2 · 标准本地', short: 'L2 本地', desc: '适配 4B–8B 本地模型（如 qwen3:4b / 8b）' },
    { id: 'local_l3', name: 'L3 · 工作站本地', short: 'L3 本地', desc: '适配 14B+ 本地大模型（如 qwen3:14b / 32b）' },
    { id: 'online_api', name: 'L4 · 在线 API', short: 'L4 在线', desc: '仅「在线」模式可用，经本机网关脱敏调用云端大模型' },
  ];

  const state = {
    le: null,
    tier: 'auto',
    serverStatus: null,
    history: [], // { role: 'user'|'assistant', content: string }
    pendingConfirms: Object.create(null),
    confirmSeq: 0,
    listeners: [],
  };

  function getGlobal() {
    if (typeof window !== 'undefined' && window) return window;
    return root || {};
  }

  function getTools() {
    const g = getGlobal();
    return g.LEAgentTools || null;
  }

  function getNetMode() {
    const g = getGlobal();
    if (g.LEOnlineStatus && typeof g.LEOnlineStatus.getMode === 'function') {
      try { return g.LEOnlineStatus.getMode(); } catch (_) { /* ignore */ }
    }
    return 'offline';
  }

  function readSavedTier() {
    try {
      if (typeof localStorage !== 'undefined') {
        const v = localStorage.getItem(STORAGE_TIER_KEY);
        if (TIERS.some(function (t) { return t.id === v; })) return v;
      }
    } catch (_) { /* ignore */ }
    return 'auto';
  }

  function saveTier(tierId) {
    try {
      if (typeof localStorage !== 'undefined') localStorage.setItem(STORAGE_TIER_KEY, tierId);
    } catch (_) { /* ignore */ }
  }

  function emit(kind, payload) {
    for (let i = 0; i < state.listeners.length; i++) {
      try { state.listeners[i](kind, payload); } catch (_) { /* ignore */ }
    }
  }

  /* ------------------------------------------------------------------ *
   * L0 零依赖规则意图匹配引擎
   * ------------------------------------------------------------------ */

  function parseLonLat(text) {
    const m = text.match(/(-?\d{1,3}(?:\.\d+)?)\s*[,，\s]\s*(-?\d{1,2}(?:\.\d+)?)/);
    if (!m) return null;
    const a = Number(m[1]);
    const b = Number(m[2]);
    if (!isFinite(a) || !isFinite(b)) return null;
    // 若第一个数落在纬度范围而第二个数 > 90，自动纠正顺序
    if (Math.abs(a) <= 90 && Math.abs(b) > 90 && Math.abs(b) <= 180) {
      return { lon: b, lat: a };
    }
    if (Math.abs(a) <= 180 && Math.abs(b) <= 90) {
      return { lon: a, lat: b };
    }
    return null;
  }

  function parseDistanceMeters(text, defaultM) {
    const m = text.match(/(\d+(?:\.\d+)?)\s*(公里|千米|km|米|m)/i);
    if (!m) return defaultM;
    const val = Number(m[1]);
    if (!isFinite(val) || val <= 0) return defaultM;
    const unit = m[2].toLowerCase();
    if (unit === '公里' || unit === '千米' || unit === 'km') return Math.round(val * 1000);
    return Math.round(val);
  }

  function detectScope(text) {
    if (/绘制范围|画的面|手绘面|所画区域/.test(text)) return '绘制范围';
    return '当前视野';
  }

  /**
   * 纯函数意图匹配器，返回 { tool, params, confidence } 或 null。
   */
  function matchRule(rawText) {
    const text = String(rawText || '').trim();
    if (!text) return null;

    // 1. 危险操作（交由动作总线触发二次确认）
    if (/(清空|清除|删掉|删除).*(绘制|手绘|画图)/.test(text)) {
      return { tool: 'draw_clear', params: {}, confidence: 0.95 };
    }
    if (/(清空|清除|删掉|删除).*(标点|标记点)/.test(text)) {
      return { tool: 'markers_clear', params: {}, confidence: 0.95 };
    }
    if (/(清空|清除|移除|删掉).*(风场|windninja)/i.test(text)) {
      return { tool: 'wind_clear', params: {}, confidence: 0.95 };
    }
    {
      const mDelLayer = text.match(/(?:删除|移除|删掉|卸载)\s*(?:图层)?\s*[「《"']?([^「」《》"'\s，。]+)[」》"']?\s*(?:图层)?/);
      if (mDelLayer && /图层/.test(text)) {
        return { tool: 'layer_remove', params: { target: mDelLayer[1] }, confidence: 0.92 };
      }
    }

    // 2. 导出成果
    if (/(导出|出图|下载|保存).*(快照|html)/i.test(text)) {
      return { tool: 'export_output', params: { format: 'snapshot_html' }, confidence: 0.94 };
    }
    if (/(导出|出图|截图|下载).*(png|图片|高清图)/i.test(text)) {
      const mScale = text.match(/(\d)\s*倍/);
      return { tool: 'export_output', params: { format: 'png', scale: mScale ? Number(mScale[1]) : 2 }, confidence: 0.95 };
    }
    if (/(导出|下载).*(pdf)/i.test(text)) {
      return { tool: 'export_output', params: { format: 'pdf' }, confidence: 0.95 };
    }
    if (/(导出|下载).*(geojson)/i.test(text)) {
      return { tool: 'export_output', params: { format: 'geojson' }, confidence: 0.95 };
    }
    if (/(导出|下载).*(kmz)/i.test(text)) {
      return { tool: 'export_output', params: { format: 'kmz' }, confidence: 0.95 };
    }
    if (/(导出|下载).*(kml)/i.test(text)) {
      return { tool: 'export_output', params: { format: 'kml' }, confidence: 0.95 };
    }

    // 3. 19 个原生空间分析算法
    if (/栅格计算|栅格表达式|栅格公式/.test(text)) {
      const mExpr = text.match(/(?:表达式|公式)[:：\s]*([a-zA-Z0-9_+\-*/().><=\s]+)$/) ||
        text.match(/栅格计算器?[:：\s]+([a-zA-Z0-9_+\-*/().><=\s]+)$/);
      if (mExpr && mExpr[1].trim()) {
        return { tool: 'algo_native_rastercalc', params: { EXPRESSION: mExpr[1].trim(), SCOPE: detectScope(text) }, confidence: 0.9 };
      }
    }
    if (/坡度/.test(text) && !/坡向/.test(text)) {
      return { tool: 'algo_native_slope', params: { SCOPE: detectScope(text) }, confidence: 0.92 };
    }
    if (/坡向/.test(text)) {
      return { tool: 'algo_native_aspect', params: { SCOPE: detectScope(text) }, confidence: 0.92 };
    }
    if (/山体阴影|晕渲/.test(text)) {
      return { tool: 'algo_native_hillshade', params: { SCOPE: detectScope(text) }, confidence: 0.92 };
    }
    if (/等值线|等高线/.test(text)) {
      const interval = parseDistanceMeters(text, 50);
      return { tool: 'algo_native_contour', params: { INTERVAL: interval, SCOPE: detectScope(text) }, confidence: 0.94 };
    }
    if (/高程统计|海拔统计/.test(text)) {
      return { tool: 'algo_native_demstats', params: { SCOPE: detectScope(text) }, confidence: 0.94 };
    }
    if (/缓冲区|做.*缓冲|缓冲.*(\d)/.test(text)) {
      const dist = parseDistanceMeters(text, 500);
      return { tool: 'algo_native_buffer', params: { DISTANCE: dist }, confidence: 0.93 };
    }
    if (/分级渲染|按高程分级|分\s*\d+\s*级/.test(text)) {
      const mCls = text.match(/(\d+)\s*级/);
      return { tool: 'algo_native_classify', params: { CLASSES: mCls ? Number(mCls[1]) : 5, SCOPE: detectScope(text) }, confidence: 0.9 };
    }
    if (/直方图/.test(text)) {
      return { tool: 'algo_native_rasterhist', params: { SCOPE: detectScope(text) }, confidence: 0.92 };
    }
    if (/k-?means|非监督分类|聚类分类/i.test(text)) {
      const mCls = text.match(/(\d+)\s*类/);
      return { tool: 'algo_native_kmeansclassify', params: { CLASSES: mCls ? Number(mCls[1]) : 5, SCOPE: detectScope(text) }, confidence: 0.92 };
    }
    if (/监督分类/.test(text)) {
      return { tool: 'algo_native_supervisedclassify', params: { SCOPE: detectScope(text) }, confidence: 0.92 };
    }
    if (/质心|中心点/.test(text)) {
      return { tool: 'algo_native_centroid', params: {}, confidence: 0.9 };
    }
    if (/凸包/.test(text)) {
      return { tool: 'algo_native_convexhull', params: {}, confidence: 0.92 };
    }
    if (/(计算|算).*(长度|面积)/.test(text)) {
      return { tool: 'algo_native_lenarea', params: {}, confidence: 0.9 };
    }
    if (/沿线剖面|高程剖面/.test(text)) {
      return { tool: 'algo_native_profile', params: {}, confidence: 0.9 };
    }
    if (/tin\s*插值|空间插值/i.test(text)) {
      return { tool: 'algo_native_interpolate', params: {}, confidence: 0.9 };
    }
    if (/拓扑检查|检查拓扑/.test(text)) {
      return { tool: 'topology_check', params: { markIssues: true }, confidence: 0.93 };
    }

    // 4. 风场粒子与风廓线
    if (/风廓线|垂直风/.test(text)) {
      const pt = parseLonLat(text);
      const params = { open: !/关闭/.test(text) };
      if (pt) { params.lon = pt.lon; params.lat = pt.lat; }
      if (/切片/.test(text)) params.slices = !/关闭切片/.test(text);
      return { tool: 'wind_profile_inspect', params: params, confidence: 0.92 };
    }
    if (/风场粒子|粒子流线|风场动画/.test(text)) {
      const params = {};
      if (/关闭|停止/.test(text)) params.running = false;
      else if (/开启|启动|打开|播放/.test(text)) params.running = true;
      const mDens = text.match(/密度[^\d]*(\d{2,5})/);
      if (mDens) params.density = Number(mDens[1]);
      if (/箭头和粒子|全部|同时/.test(text)) params.mode = 'both';
      else if (/仅箭头|只看箭头/.test(text)) params.mode = 'arrows';
      return { tool: 'wind_particles_control', params: params, confidence: 0.92 };
    }

    // 5. 标点与绘制
    if (/(添加|打一个|打个|新增|创建).*(标点|标记)/.test(text)) {
      const pt = parseLonLat(text);
      if (pt) {
        const mName = text.match(/(?:叫|名称为?|名为)\s*[「《"']?([^「」《》"'\s，。]+)[」》"']?/);
        return {
          tool: 'marker_add',
          params: { name: mName ? mName[1] : '智能体标点', lon: pt.lon, lat: pt.lat, fly: true },
          confidence: 0.94,
        };
      }
    }
    if (/停止绘制|结束绘制/.test(text)) return { tool: 'draw_control', params: { action: 'stop' }, confidence: 0.95 };
    if (/撤销绘制|撤销上一步/.test(text)) return { tool: 'draw_control', params: { action: 'undo' }, confidence: 0.95 };
    if (/(开始|我要)?(画|绘制)(一条)?(折)?线/.test(text)) return { tool: 'draw_control', params: { action: 'line' }, confidence: 0.92 };
    if (/(开始|我要)?(画|绘制)(一个)?(多边形|面|区域)/.test(text)) return { tool: 'draw_control', params: { action: 'polygon' }, confidence: 0.92 };
    if (/(开始|我要)?(画|绘制)(一个)?点/.test(text)) return { tool: 'draw_control', params: { action: 'point' }, confidence: 0.9 };

    // 6. 场景感知、图层列表、高程查询、诊断
    if (/查询.*(海拔|高程)|海拔是多少|高程是多少/.test(text)) {
      const pt = parseLonLat(text);
      if (pt) return { tool: 'dem_query_height', params: pt, confidence: 0.95 };
    }
    if (/诊断|帧率|fps|性能报告/i.test(text)) {
      return { tool: 'diagnostics_summary', params: {}, confidence: 0.93 };
    }
    if (/(有哪些|查看|列出|看看).*(图层)/.test(text) && !/隐藏|关闭|显示|打开/.test(text)) {
      return { tool: 'layer_list', params: {}, confidence: 0.95 };
    }
    if (/(场景|当前).*(状态|摘要|概况)/.test(text)) {
      return { tool: 'scene_get_context', params: {}, confidence: 0.95 };
    }

    // 7. 图层显隐与定位
    {
      const mVis = text.match(/(显示|打开|隐藏|关闭)\s*(?:图层)?\s*[「《"']?([^「」《》"'\s，。]+)[」》"']?\s*图层/);
      if (mVis) {
        const show = mVis[1] === '显示' || mVis[1] === '打开';
        return { tool: 'layer_set_visible', params: { target: mVis[2], visible: show }, confidence: 0.92 };
      }
      const mZoomLayer = text.match(/(?:定位到|缩放到|飞到)\s*[「《"']?([^「」《》"'\s，。]+)[」》"']?\s*图层/);
      if (mZoomLayer) {
        return { tool: 'layer_zoom_to', params: { target: mZoomLayer[1] }, confidence: 0.92 };
      }
    }

    // 8. 视角、2D/3D、地形、光照、性能档位
    if (/回到全球|全球视角|复位视角|回家/.test(text)) {
      return { tool: 'camera_home', params: {}, confidence: 0.96 };
    }
    if (/(切|换|转|变).*(2d|二维)/i.test(text)) {
      return { tool: 'scene_set_view_mode', params: { mode: '2d' }, confidence: 0.95 };
    }
    if (/(切|换|转|变).*(3d|三维)/i.test(text)) {
      return { tool: 'scene_set_view_mode', params: { mode: '3d' }, confidence: 0.95 };
    }
    if (/地形夸张|夸张.*倍/.test(text)) {
      const mEx = text.match(/(\d+(?:\.\d+)?)\s*倍?/);
      if (mEx) return { tool: 'terrain_configure', params: { exaggeration: Number(mEx[1]) }, confidence: 0.95 };
    }
    if (/(开启|打开|启用).*(3d)?地形/i.test(text)) {
      return { tool: 'terrain_configure', params: { enabled: true }, confidence: 0.94 };
    }
    if (/(关闭|关掉|禁用).*(3d)?地形/i.test(text)) {
      return { tool: 'terrain_configure', params: { enabled: false }, confidence: 0.94 };
    }
    if (/(开启|打开|显示).*(卫星影像|卫星图)/.test(text)) {
      return { tool: 'terrain_configure', params: { imageryEnabled: true }, confidence: 0.94 };
    }
    if (/(关闭|关掉|隐藏).*(卫星影像|卫星图)/.test(text)) {
      return { tool: 'terrain_configure', params: { imageryEnabled: false }, confidence: 0.94 };
    }
    if (/光照|太阳|日照/.test(text)) {
      if (/关闭|关掉/.test(text)) return { tool: 'lighting_configure', params: { enabled: false }, confidence: 0.93 };
      const mTime = text.match(/(\d{1,2})(?::|：|点)(\d{1,2})?/);
      if (mTime) {
        const hh = Number(mTime[1]);
        const mm = mTime[2] ? Number(mTime[2]) : 0;
        const hrs = hh + mm / 60;
        return { tool: 'lighting_configure', params: { enabled: true, hours: hrs }, confidence: 0.93 };
      }
      if (/开启|打开/.test(text)) return { tool: 'lighting_configure', params: { enabled: true }, confidence: 0.92 };
    }
    if (/流畅模式|性能.*低|切.*流畅/.test(text)) return { tool: 'perf_set_mode', params: { mode: 'low' }, confidence: 0.92 };
    if (/均衡模式|性能.*中|切.*均衡/.test(text)) return { tool: 'perf_set_mode', params: { mode: 'medium' }, confidence: 0.92 };
    if (/高画质|性能.*高|切.*高画质/.test(text)) return { tool: 'perf_set_mode', params: { mode: 'high' }, confidence: 0.92 };
    if (/自动性能|性能.*自动/.test(text)) return { tool: 'perf_set_mode', params: { mode: 'auto' }, confidence: 0.92 };

    // 9. 飞向坐标或地名
    if (/^(?:请|帮我)?(?:飞到|飞往|飞向|跳到|定位到|去看看|前往|去)\s*/.test(text)) {
      const pt = parseLonLat(text);
      if (pt) {
        const h = /高度|米|km|公里/i.test(text) ? parseDistanceMeters(text, 25000) : 25000;
        return { tool: 'camera_fly_to', params: { lon: pt.lon, lat: pt.lat, height: h }, confidence: 0.95 };
      }
      const place = text
        .replace(/^(?:请|帮我)?(?:飞到|飞往|飞向|跳到|定位到|去看看|前往|去)\s*/, '')
        .replace(/(?:看看|看一眼|上空|附近)?[。！!？?]*$/, '')
        .trim();
      if (place && place.length <= 24) {
        return { tool: 'camera_fly_to', params: { query: place }, confidence: 0.9 };
      }
    }

    // 10. 地名检索
    {
      const mWhere = text.match(/^(?:搜索|查找|查一下)?\s*([^\s，。？?]{2,16})(?:在哪|在哪里|的坐标)$/);
      if (mWhere) {
        return { tool: 'places_search', params: { query: mWhere[1] }, confidence: 0.9 };
      }
    }

    return null;
  }

  /* ------------------------------------------------------------------ *
   * 服务端网关通信（/api/agent/*）
   * ------------------------------------------------------------------ */

  async function apiFetch(path, opts) {
    const fetchFn = (typeof fetch === 'function') ? fetch : (getGlobal().fetch);
    if (typeof fetchFn !== 'function') throw new Error('当前环境缺少 fetch 实现');
    const r = await fetchFn(path, opts);
    let data = null;
    try { data = await r.json(); } catch (_) { data = { ok: false, error: 'HTTP ' + r.status }; }
    return { status: r.status, ok: r.ok, data: data };
  }

  async function probeStatus() {
    try {
      const res = await apiFetch('/api/agent/status', { method: 'GET', cache: 'no-store' });
      if (res.ok && res.data && res.data.ok) {
        state.serverStatus = res.data;
        emit('status', state.serverStatus);
        return state.serverStatus;
      }
    } catch (_) { /* 离线纯文件预览模式无服务端 */ }
    return state.serverStatus;
  }

  async function saveConfig(cfg) {
    const res = await apiFetch('/api/agent/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(cfg || {}),
    });
    if (!res.ok || !res.data || !res.data.ok) {
      throw new Error((res.data && res.data.error) || ('保存配置失败（HTTP ' + res.status + '）'));
    }
    state.serverStatus = res.data;
    emit('status', state.serverStatus);
    return res.data;
  }

  /* ------------------------------------------------------------------ *
   * 分级后端解析与校验
   * ------------------------------------------------------------------ */

  function pickLocalModelForTier(tierId, status) {
    const st = status || state.serverStatus;
    if (!st) return null;
    const cfg = st.config || {};
    const lm = cfg.localModels || {};
    const key = tierId === 'local_l1' ? 'l1' : tierId === 'local_l2' ? 'l2' : 'l3';
    const configuredModel = lm[key] || '';
    const baseUrl = cfg.localBaseUrl || (st.detected && st.detected.defaultEndpoint) || 'http://127.0.0.1:11434/v1';

    if (configuredModel) {
      return { baseUrl: baseUrl, model: configuredModel, tier: tierId };
    }
    // 若未手动指定该档模型，尝试使用自动探测分档结果
    const rec = st.detected && st.detected.recommendedByTier;
    if (rec && rec[key] && rec[key].model) {
      return { baseUrl: rec[key].baseUrl || baseUrl, model: rec[key].model, tier: tierId };
    }
    return null;
  }

  function resolveBackend(requestedTier) {
    const tier = requestedTier || state.tier || 'auto';
    const netMode = getNetMode();
    const st = state.serverStatus;
    const cfg = (st && st.config) || {};
    const hasOnlineReady = !!(cfg.hasApiKey && cfg.onlineBaseUrl && cfg.onlineModel);

    if (tier === 'rule') return { kind: 'rule', tier: 'rule', label: 'L0 规则引擎' };

    if (tier === 'online_api') {
      if (netMode !== 'online') {
        return {
          kind: 'blocked_offline',
          tier: 'online_api',
          error: '当前处于「' + (netMode === 'offline' ? '离线' : '自动') +
            '」保护模式，已禁止外发在线 API 请求。如需使用在线大模型，请先点击左上角徽章切换为「在线」模式。',
        };
      }
      if (!hasOnlineReady) {
        return {
          kind: 'unconfigured',
          tier: 'online_api',
          error: '尚未配置在线 API（Base URL / Model / API Key），请点击右上角「模型配置」完成填写。',
        };
      }
      return { kind: 'online', tier: 'online_api', label: 'L4 在线 · ' + cfg.onlineModel, model: cfg.onlineModel };
    }

    if (tier === 'local_l1' || tier === 'local_l2' || tier === 'local_l3') {
      const picked = pickLocalModelForTier(tier, st);
      if (!picked) {
        return {
          kind: 'unconfigured',
          tier: tier,
          error: '未探测到 ' + tier.toUpperCase() + ' 对应的本机模型服务。请启动 Ollama / llama-server / LM Studio，或在「模型配置」中指定模型名。',
        };
      }
      const shortTier = tier === 'local_l1' ? 'L1' : tier === 'local_l2' ? 'L2' : 'L3';
      return {
        kind: 'local',
        tier: tier,
        label: shortTier + ' 本地 · ' + picked.model,
        baseUrl: picked.baseUrl,
        model: picked.model,
      };
    }

    // auto 智能级联
    if (netMode === 'online' && hasOnlineReady) {
      return { kind: 'online', tier: 'online_api', label: 'L4 在线 · ' + cfg.onlineModel, model: cfg.onlineModel };
    }
    const order = ['local_l3', 'local_l2', 'local_l1'];
    for (let i = 0; i < order.length; i++) {
      const picked = pickLocalModelForTier(order[i], st);
      if (picked) {
        const shortTier = order[i] === 'local_l1' ? 'L1' : order[i] === 'local_l2' ? 'L2' : 'L3';
        return {
          kind: 'local',
          tier: order[i],
          label: shortTier + ' 本地 · ' + picked.model,
          baseUrl: picked.baseUrl,
          model: picked.model,
        };
      }
    }
    return { kind: 'rule', tier: 'rule', label: 'L0 规则引擎' };
  }

  /* ------------------------------------------------------------------ *
   * 模型响应中的 JSON 工具调用兼容解析（兼容不支持原生 tool_calls 的小模型）
   * ------------------------------------------------------------------ */

  function tryParseFallbackToolCall(content) {
    if (!content || typeof content !== 'string') return null;
    const fenced = content.match(/```(?:json)?\s*(\{[\s\S]*?\})\s*```/i);
    const raw = fenced ? fenced[1] : (content.trim().charAt(0) === '{' ? content.trim() : '');
    if (!raw) return null;
    try {
      const obj = JSON.parse(raw);
      if (obj && typeof obj.tool === 'string') {
        return [{
          id: 'fallback_' + Date.now(),
          function: {
            name: obj.tool,
            arguments: JSON.stringify(obj.params || obj.arguments || {}),
          },
        }];
      }
    } catch (_) { /* ignore */ }
    return null;
  }

  function buildSystemPrompt(contextObj) {
    return [
      '你是「火风地球（HuofengEarth）」三维 GIS 工作台内置智能助手，请使用简洁准确的中文回答。',
      '规则：',
      '1. 涉及操作地图视角、图层、地形、标点、绘制、风场、导出或空间分析时，必须调用提供的工具，不要口头假装已执行。',
      '2. 严禁编造高程、坐标或图层统计数据；若缺少关键信息请先调用感知工具或礼貌向用户追问。',
      '3. 工具执行完成后，用简明中文总结结果与关键指标。',
      '当前场景脱敏摘要：' + JSON.stringify(contextObj || {}),
    ].join('\n');
  }

  function registerPendingConfirm(receipt) {
    state.confirmSeq++;
    const id = 'cfm_' + state.confirmSeq;
    state.pendingConfirms[id] = {
      id: id,
      tool: receipt.tool,
      title: receipt.title,
      params: receipt.params || {},
      warning: receipt.warning || receipt.summary,
    };
    return id;
  }

  /* ------------------------------------------------------------------ *
   * 主对话执行入口
   * ------------------------------------------------------------------ */

  async function ask(text, opts) {
    const o = opts || {};
    const query = String(text || '').trim();
    if (!query) return { ok: false, reply: '请输入指令。', receipts: [] };

    const toolsMod = getTools();
    if (!toolsMod) return { ok: false, reply: '动作总线 LEAgentTools 未加载。', receipts: [] };

    const t0 = Date.now();
    const requestedTier = o.tier || state.tier || 'auto';

    // 显式 L0 或 auto 模式下先尝试 L0 规则引擎秒回
    if (requestedTier === 'rule' || requestedTier === 'auto') {
      const ruleHit = matchRule(query);
      if (ruleHit) {
        if (o.onProgress) o.onProgress('L0 规则命中 · 正在执行…');
        const execRes = await toolsMod.execute(ruleHit.tool, ruleHit.params);
        const receipt = Object.assign({}, execRes);
        if (receipt.status === 'confirm_required') {
          receipt.confirmId = registerPendingConfirm(receipt);
        }
        const reply = receipt.ok
          ? (receipt.summary || '操作已执行完成。')
          : ('执行失败：' + (receipt.error || '未知错误'));
        state.history.push({ role: 'user', content: query }, { role: 'assistant', content: reply });
        return {
          ok: receipt.ok,
          backend: 'L0 规则引擎',
          tier: 'rule',
          ms: Date.now() - t0,
          reply: reply,
          receipts: [receipt],
        };
      }
      if (requestedTier === 'rule') {
        const helpMsg = 'L0 规则引擎暂未匹配到固定句式。你可以试试：「飞到昆明」「地形夸张 2 倍」「当前视野坡度分析」「生成 50 米等值线」「做 500 米缓冲区」「查看图层列表」「导出 PNG」；或切换到本地 L1–L3 / 在线 L4 模型以支持自由自然语言理解。';
        return { ok: true, backend: 'L0 规则引擎', tier: 'rule', ms: Date.now() - t0, reply: helpMsg, receipts: [] };
      }
    }

    // 解析目标模型后端
    const backend = resolveBackend(requestedTier);
    if (backend.kind === 'blocked_offline' || backend.kind === 'unconfigured') {
      return {
        ok: false,
        blocked: backend.kind === 'blocked_offline',
        backend: backend.tier,
        tier: backend.tier,
        ms: Date.now() - t0,
        reply: backend.error,
        receipts: [],
      };
    }

    if (backend.kind === 'rule') {
      const fallbackMsg = '当前未检测到已启动的本机大模型服务（Ollama / llama-server / LM Studio），且未在「在线」模式配置云端 API。已保持零出网安全状态；你可以使用标准快捷指令，或在右上角「模型配置」接入本地/在线模型。';
      return { ok: true, backend: 'L0 规则引擎', tier: 'rule', ms: Date.now() - t0, reply: fallbackMsg, receipts: [] };
    }

    // 准备模型对话与工具裁剪
    const safeCtx = toolsMod.collectSafeContext();
    const maxTools = backend.tier === 'local_l1' ? 8 : (backend.tier === 'local_l2' ? 14 : 60);
    const openAITools = toolsMod.selectToolsForQuery(query, maxTools);
    const messages = [{ role: 'system', content: buildSystemPrompt(safeCtx) }];

    // 带入最近 6 条历史上下文
    const recent = state.history.slice(-6);
    for (let i = 0; i < recent.length; i++) messages.push(recent[i]);
    messages.push({ role: 'user', content: query });

    const receipts = [];
    let finalReply = '';

    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      if (o.onProgress) o.onProgress('正在请求 ' + backend.label + (round > 0 ? ('（第 ' + (round + 1) + ' 步）…') : '…'));
      const payload = {
        target: backend.kind, // 'local' | 'online'
        netMode: getNetMode(),
        baseUrl: backend.baseUrl || '',
        model: backend.model || '',
        messages: messages,
        tools: openAITools,
        temperature: 0.2,
      };

      const res = await apiFetch('/api/agent/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      if (!res.ok || !res.data || !res.data.ok) {
        const errText = (res.data && res.data.error) || ('模型网关调用失败（HTTP ' + res.status + '）');
        return {
          ok: false,
          backend: backend.label,
          tier: backend.tier,
          ms: Date.now() - t0,
          reply: errText,
          receipts: receipts,
        };
      }

      const rawResp = res.data.response || {};
      const choice = rawResp.choices && rawResp.choices[0];
      const msg = (choice && choice.message) || {};
      let toolCalls = Array.isArray(msg.tool_calls) && msg.tool_calls.length ? msg.tool_calls : null;
      if (!toolCalls) toolCalls = tryParseFallbackToolCall(msg.content);

      if (!toolCalls || !toolCalls.length) {
        finalReply = String(msg.content || '').trim() || (receipts.length ? receipts[receipts.length - 1].summary : '已完成。');
        break;
      }

      messages.push({
        role: 'assistant',
        content: msg.content || '',
        tool_calls: toolCalls,
      });

      let needPauseForConfirm = false;
      for (let i = 0; i < toolCalls.length; i++) {
        const tc = toolCalls[i];
        const fnName = tc.function && tc.function.name;
        let args = {};
        try {
          args = (tc.function && typeof tc.function.arguments === 'string')
            ? JSON.parse(tc.function.arguments || '{}')
            : ((tc.function && tc.function.arguments) || {});
        } catch (_) { args = {}; }

        if (o.onProgress) o.onProgress('正在执行工具：' + fnName + '…');
        const execRes = await toolsMod.execute(fnName, args);
        const receipt = Object.assign({}, execRes);
        if (receipt.status === 'confirm_required') {
          receipt.confirmId = registerPendingConfirm(receipt);
          needPauseForConfirm = true;
        }
        receipts.push(receipt);

        messages.push({
          role: 'tool',
          tool_call_id: tc.id || ('call_' + round + '_' + i),
          name: fnName,
          content: JSON.stringify({
            ok: receipt.ok,
            status: receipt.status,
            summary: receipt.summary,
            stats: receipt.stats || undefined,
            error: receipt.error || undefined,
          }),
        });
      }

      if (needPauseForConfirm) {
        finalReply = '检测到敏感操作，请在下方卡片确认后再执行。';
        break;
      }
    }

    if (!finalReply) {
      finalReply = receipts.length ? receipts.map(function (r) { return r.summary || r.error; }).join('\n') : '处理完成。';
    }

    state.history.push({ role: 'user', content: query }, { role: 'assistant', content: finalReply });
    if (state.history.length > 20) state.history = state.history.slice(-20);

    return {
      ok: true,
      backend: backend.label,
      tier: backend.tier,
      ms: Date.now() - t0,
      reply: finalReply,
      receipts: receipts,
    };
  }

  async function confirmAction(confirmId) {
    const item = state.pendingConfirms[confirmId];
    if (!item) return { ok: false, status: 'error', error: '该确认项已失效或已处理。' };
    delete state.pendingConfirms[confirmId];
    const toolsMod = getTools();
    if (!toolsMod) return { ok: false, status: 'error', error: '动作总线未加载。' };
    return await toolsMod.execute(item.tool, item.params, { confirmed: true });
  }

  function cancelAction(confirmId) {
    const item = state.pendingConfirms[confirmId];
    if (!item) return false;
    delete state.pendingConfirms[confirmId];
    return true;
  }

  function setTier(tierId) {
    if (!TIERS.some(function (t) { return t.id === tierId; })) {
      throw new Error('未知的智能体档位：' + tierId);
    }
    state.tier = tierId;
    saveTier(tierId);
    emit('tier', tierId);
    return state.tier;
  }

  function init(le) {
    state.le = le || getGlobal().LE || null;
    state.tier = readSavedTier();
    probeStatus();
  }

  return {
    init: init,
    tiers: function () { return TIERS.slice(); },
    getTier: function () { return state.tier; },
    setTier: setTier,
    getStatus: function () { return state.serverStatus; },
    probeStatus: probeStatus,
    saveConfig: saveConfig,
    matchRule: matchRule,
    resolveBackend: resolveBackend,
    ask: ask,
    confirmAction: confirmAction,
    cancelAction: cancelAction,
    clearHistory: function () { state.history = []; state.pendingConfirms = Object.create(null); },
    on: function (fn) { if (typeof fn === 'function') state.listeners.push(fn); return fn; },
  };
});
