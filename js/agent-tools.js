/*
 * 火风地球 · 智能体 GIS 能力自省与统一动作总线
 * ---------------------------------------------------------------------------
 * 职责：
 *   1. 动态自省 window.LEAnalysis（19 个原生空间分析算法）与 window.LEPlugins（沙箱插件），
 *      自动转换为标准 OpenAI Function Calling JSON Schema；
 *   2. 封装全场景三维地球操控工具（相机、图层、地形、光照、标点、绘制、风场、路网、拓扑、漫游、导出）；
 *   3. 严格工具名合法化（^[a-zA-Z0-9_-]{1,64}$，无冒号）、参数校验与危险操作二次确认门禁；
 *   4. 所有场景变更后自动触发 LE.requestRender()，适配按需渲染模式。
 *
 * 对外 API：window.LEAgentTools（同时兼容 Node module.exports）
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.LEAgentTools = api;
})(typeof self !== 'undefined' ? self : (typeof global !== 'undefined' ? global : this), function (root) {
  'use strict';

  function getGlobal() {
    if (typeof window !== 'undefined' && window) return window;
    return root || {};
  }

  function getLE() {
    const g = getGlobal();
    return g.LE || null;
  }

  function getApi() {
    const g = getGlobal();
    return g.MaoMaoEarth || null;
  }

  function triggerRender() {
    const le = getLE();
    if (le && typeof le.requestRender === 'function') {
      try { le.requestRender(); } catch (_) { /* ignore */ }
    } else if (le && le.scene && typeof le.scene.requestRender === 'function') {
      try { le.scene.requestRender(); } catch (_) { /* ignore */ }
    }
  }

  function sanitizeToolName(prefix, rawId) {
    const clean = String(rawId || 'unknown')
      .replace(/[^A-Za-z0-9_-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .replace(/_+/g, '_');
    const combined = (prefix ? prefix + '_' : '') + (clean || 'tool');
    return combined.slice(0, 64);
  }

  function clampNumber(val, min, max, fallback) {
    const n = Number(val);
    if (!isFinite(n)) return fallback;
    if (min != null && n < min) return min;
    if (max != null && n > max) return max;
    return n;
  }

  function findLayerByTarget(target) {
    const le = getLE();
    if (!le || typeof le.listLayers !== 'function') return null;
    const layers = le.listLayers() || [];
    const q = String(target || '').trim();
    if (!q) return null;
    // 精确匹配 id 或名称
    for (let i = 0; i < layers.length; i++) {
      if (layers[i].id === q || layers[i].name === q) return layers[i];
    }
    // 大小写不敏感包含匹配
    const ql = q.toLowerCase();
    for (let i = 0; i < layers.length; i++) {
      const name = String(layers[i].name || '').toLowerCase();
      if (name && name.indexOf(ql) >= 0) return layers[i];
    }
    return null;
  }

  function getNetMode() {
    const g = getGlobal();
    if (g.LEOnlineStatus && typeof g.LEOnlineStatus.getMode === 'function') {
      try { return g.LEOnlineStatus.getMode(); } catch (_) { /* ignore */ }
    }
    return 'offline';
  }

  /* ------------------------------------------------------------------ *
   * 脱敏场景上下文（绝不包含原始坐标数组或本机磁盘路径）
   * ------------------------------------------------------------------ */

  function collectSafeContext() {
    const g = getGlobal();
    const le = getLE();
    const api = getApi();
    const ctx = {
      netMode: getNetMode(),
      viewMode: '3d',
      camera: null,
      terrain: { enabled: false, exaggeration: 1 },
      imageryEnabled: false,
      layers: [],
      drawCount: 0,
      markerCount: 0,
      windStats: null,
      perfMode: null,
    };

    try {
      if (api && typeof api.getCamera === 'function') {
        const c = api.getCamera();
        if (c) {
          ctx.camera = {
            lon: Number(Number(c.lon).toFixed(4)),
            lat: Number(Number(c.lat).toFixed(4)),
            height: Math.round(Number(c.height) || 0),
            heading: Math.round(Number(c.heading) || 0),
            pitch: Math.round(Number(c.pitch) || 0),
          };
        }
      }
    } catch (_) { /* ignore */ }

    try {
      if (le && le.scene && le.Cesium && le.Cesium.SceneMode) {
        ctx.viewMode = le.scene.mode === le.Cesium.SceneMode.SCENE2D ? '2d' : '3d';
      }
    } catch (_) { /* ignore */ }

    try {
      if (api && api.terrain) {
        ctx.terrain.enabled = !!api.terrain.isEnabled();
        if (typeof api.terrain.getExaggeration === 'function') {
          ctx.terrain.exaggeration = Number(api.terrain.getExaggeration()) || 1;
        }
      }
      if (api && api.imagery && typeof api.imagery.isEnabled === 'function') {
        ctx.imageryEnabled = !!api.imagery.isEnabled();
      }
      if (api && api.perf && typeof api.perf.getMode === 'function') {
        ctx.perfMode = api.perf.getMode();
      }
    } catch (_) { /* ignore */ }

    try {
      const list = (le && typeof le.listLayers === 'function') ? (le.listLayers() || []) : [];
      ctx.layers = list.slice(0, 40).map(function (l) {
        let visible = true;
        if (typeof l.visible === 'boolean') visible = l.visible;
        else if (l.datasource) visible = l.datasource.show !== false;
        else if (l.imageryLayer) visible = l.imageryLayer.show !== false;
        return {
          id: String(l.id || ''),
          name: String(l.name || '未命名图层'),
          type: String(l.type || 'unknown'),
          visible: visible,
          featureCount: typeof l.featureCount === 'number' ? l.featureCount : undefined,
        };
      });
    } catch (_) { /* ignore */ }

    try {
      if (g.LEDraw && typeof g.LEDraw.list === 'function') {
        const d = g.LEDraw.list() || [];
        ctx.drawCount = d.length;
      }
    } catch (_) { /* ignore */ }

    try {
      if (g.LEMarkers && typeof g.LEMarkers.list === 'function') {
        const m = g.LEMarkers.list() || [];
        ctx.markerCount = m.length;
      }
    } catch (_) { /* ignore */ }

    try {
      if (g.LEWindninja && typeof g.LEWindninja.getStats === 'function') {
        const ws = g.LEWindninja.getStats();
        if (ws && (ws.arrows || ws.speedMax != null)) {
          ctx.windStats = {
            arrows: ws.arrows || 0,
            speedMin: ws.speedMin,
            speedMax: ws.speedMax,
          };
        }
      }
    } catch (_) { /* ignore */ }

    return ctx;
  }

  /* ------------------------------------------------------------------ *
   * 内置全场景 GIS 控制工具表
   * ------------------------------------------------------------------ */

  const BUILTIN_TOOLS = [
    {
      name: 'scene_get_context',
      title: '获取当前场景摘要',
      group: '场景感知',
      readOnly: true,
      keywords: ['状态', '摘要', '场景', '视角', '相机', '概况', '当前', 'context'],
      description: '获取当前三维地球脱敏后的场景摘要，包括相机位置、2D/3D 模式、地形与影像状态、网络模式、图层清单及标绘/风场统计。',
      parameters: { type: 'object', properties: {}, required: [] },
      run: async function () {
        const ctx = collectSafeContext();
        const camText = ctx.camera
          ? (ctx.camera.lon + '°, ' + ctx.camera.lat + '°，高度 ' + ctx.camera.height + ' m')
          : '未获取';
        return {
          ok: true,
          status: 'done',
          summary: '当前处于 ' + ctx.viewMode.toUpperCase() + ' 模式，网络模式「' + ctx.netMode +
            '」，共 ' + ctx.layers.length + ' 个图层，' + ctx.drawCount + ' 个绘制要素，' + ctx.markerCount + ' 个标点。',
          data: ctx,
          stats: {
            视图模式: ctx.viewMode.toUpperCase(),
            网络模式: ctx.netMode,
            当前视角: camText,
            三维地形: ctx.terrain.enabled ? ('开启（' + ctx.terrain.exaggeration + 'x）') : '关闭',
            图层数量: ctx.layers.length,
            绘制要素: ctx.drawCount,
            坐标标点: ctx.markerCount,
          },
        };
      },
    },
    {
      name: 'layer_list',
      title: '列出全部图层',
      group: '图层管理',
      readOnly: true,
      keywords: ['图层', '列表', '有哪些', '查看图层', 'layers'],
      description: '列出当前地球中已加载的全部图层名称、类型与可见性。',
      parameters: { type: 'object', properties: {}, required: [] },
      run: async function () {
        const ctx = collectSafeContext();
        const rows = ctx.layers.map(function (l) {
          return [l.name, l.type, l.visible ? '显示' : '隐藏'];
        });
        return {
          ok: true,
          status: 'done',
          summary: ctx.layers.length ? ('当前共有 ' + ctx.layers.length + ' 个图层。') : '当前暂无已加载图层。',
          data: ctx.layers,
          table: { columns: ['图层名称', '类型', '状态'], rows: rows },
        };
      },
    },
    {
      name: 'places_search',
      title: '离线地名与坐标检索',
      group: '视角与导航',
      readOnly: true,
      keywords: ['地名', '搜索', '查找', '在哪', '坐标', '城市', 'place'],
      description: '在本地离线地名索引中搜索城市、地标或解析经纬度坐标。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '地名关键词或经纬度文本，如「昆明」或「102.7, 25.04」' },
        },
        required: ['query'],
      },
      run: async function (p) {
        const g = getGlobal();
        const q = String(p.query || '').trim();
        if (!q) return { ok: false, status: 'error', error: '请提供要搜索的地名或坐标。' };
        if (!g.LEPlaces || typeof g.LEPlaces.search !== 'function') {
          return { ok: false, status: 'error', error: '离线地名模块 LEPlaces 未加载。' };
        }
        const items = (g.LEPlaces.search(q) || []).slice(0, 8);
        const simplified = items.map(function (it) {
          return {
            name: it.name || it.label || q,
            province: it.province || it.admin || '',
            lon: Number(Number(it.lon).toFixed(5)),
            lat: Number(Number(it.lat).toFixed(5)),
          };
        });
        return {
          ok: true,
          status: 'done',
          summary: simplified.length
            ? ('找到 ' + simplified.length + ' 个匹配地点，首项为「' + simplified[0].name + '」(' + simplified[0].lon + ', ' + simplified[0].lat + ')。')
            : ('本地地名库未找到「' + q + '」。'),
          data: simplified,
          table: simplified.length ? {
            columns: ['名称', '区域', '经度', '纬度'],
            rows: simplified.map(function (r) { return [r.name, r.province || '-', r.lon, r.lat]; }),
          } : undefined,
        };
      },
    },
    {
      name: 'dem_query_height',
      title: '查询指定点海拔高程',
      group: '地形与高程',
      readOnly: true,
      keywords: ['高程', '海拔', '高度', 'dem', '多高'],
      description: '从本地 DEM 地形金字塔采样指定经纬度的海拔高度（米）。',
      parameters: {
        type: 'object',
        properties: {
          lon: { type: 'number', description: '经度（-180 到 180）' },
          lat: { type: 'number', description: '纬度（-90 到 90）' },
        },
        required: ['lon', 'lat'],
      },
      run: async function (p) {
        const lon = Number(p.lon);
        const lat = Number(p.lat);
        if (!isFinite(lon) || !isFinite(lat) || lon < -180 || lon > 180 || lat < -90 || lat > 90) {
          return { ok: false, status: 'error', error: '经纬度数值无效，经度应在 [-180,180]，纬度应在 [-90,90]。' };
        }
        const g = getGlobal();
        const le = getLE();
        let h = null;
        if (g.LEDemTiles && typeof g.LEDemTiles.heightAt === 'function') {
          h = g.LEDemTiles.heightAt(lon, lat);
        } else if (le && typeof le.heightAt === 'function') {
          h = le.heightAt(lon, lat);
        }
        if (h == null || !isFinite(h)) {
          return {
            ok: true,
            status: 'done',
            summary: '坐标 (' + lon.toFixed(5) + ', ' + lat.toFixed(5) + ') 当前无本地 DEM 覆盖数据。',
            stats: { 经度: lon.toFixed(5), 纬度: lat.toFixed(5), 海拔: '无数据' },
          };
        }
        const rounded = Math.round(h * 10) / 10;
        return {
          ok: true,
          status: 'done',
          summary: '坐标 (' + lon.toFixed(5) + ', ' + lat.toFixed(5) + ') 的本地 DEM 海拔约为 ' + rounded + ' 米。',
          data: { lon: lon, lat: lat, heightM: rounded },
          stats: { 经度: lon.toFixed(5), 纬度: lat.toFixed(5), 海拔高程: rounded + ' m' },
        };
      },
    },
    {
      name: 'diagnostics_summary',
      title: '系统运行与帧率诊断',
      group: '系统设置',
      readOnly: true,
      keywords: ['诊断', '帧率', 'fps', '性能', '内存', '卡顿', '报告'],
      description: '获取系统运行诊断报告，包括帧率 FPS、GPU 信息、内存与性能档位。',
      parameters: { type: 'object', properties: {}, required: [] },
      run: async function () {
        const api = getApi();
        if (!api || !api.diagnostics || typeof api.diagnostics.getReport !== 'function') {
          return { ok: false, status: 'error', error: '诊断模块未就绪。' };
        }
        const r = api.diagnostics.getReport() || {};
        const stats = {
          性能档位: (r.perf && r.perf.effective) || (api.perf && api.perf.getEffective && api.perf.getEffective()) || '未知',
          当前帧率: r.fps != null ? (r.fps + ' FPS') : (r.perf && r.perf.fps != null ? (r.perf.fps + ' FPS') : '按需渲染空闲'),
          图层总数: r.layers != null ? r.layers : ((getLE() && getLE().listLayers().length) || 0),
          地形状态: r.terrain && r.terrain.enabled ? '已启用' : (api.terrain && api.terrain.isEnabled() ? '已启用' : '未启用'),
        };
        return {
          ok: true,
          status: 'done',
          summary: '系统诊断完成：当前生效性能档位为「' + stats.性能档位 + '」，图层数 ' + stats.图层总数 + '。',
          data: stats,
          stats: stats,
        };
      },
    },
    {
      name: 'camera_fly_to',
      title: '飞行定位到指定地点或坐标',
      group: '视角与导航',
      readOnly: false,
      keywords: ['飞到', '跳到', '定位', '前往', '去', '视角', 'fly', 'camera'],
      description: '将三维地球相机平滑飞向指定的地名或经纬度坐标。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '城市或地标名称，例如「昆明」「北京」「大理」' },
          lon: { type: 'number', description: '目标经度（度）' },
          lat: { type: 'number', description: '目标纬度（度）' },
          height: { type: 'number', description: '相机高度（米），默认 25000' },
          heading: { type: 'number', description: '航向角（度），默认 0' },
          pitch: { type: 'number', description: '俯仰角（度），默认 -45' },
        },
        required: [],
      },
      run: async function (p) {
        const g = getGlobal();
        const api = getApi();
        let lon = p.lon != null ? Number(p.lon) : NaN;
        let lat = p.lat != null ? Number(p.lat) : NaN;
        let label = '';

        if ((!isFinite(lon) || !isFinite(lat)) && p.query) {
          if (g.LEPlaces && typeof g.LEPlaces.search === 'function') {
            const list = g.LEPlaces.search(String(p.query).trim()) || [];
            if (list.length > 0) {
              const first = list[0];
              label = first.name || String(p.query);
              if (p.height == null && typeof g.LEPlaces.flyTo === 'function') {
                g.LEPlaces.flyTo(first);
                triggerRender();
                return {
                  ok: true,
                  status: 'done',
                  summary: '已飞向「' + label + '」(' + Number(first.lon).toFixed(4) + ', ' + Number(first.lat).toFixed(4) + ')。',
                  stats: { 目标地点: label, 经度: Number(first.lon).toFixed(4), 纬度: Number(first.lat).toFixed(4) },
                };
              }
              lon = Number(first.lon);
              lat = Number(first.lat);
            }
          }
        }

        if (!isFinite(lon) || !isFinite(lat) || lon < -180 || lon > 180 || lat < -90 || lat > 90) {
          return {
            ok: false,
            status: 'error',
            error: p.query
              ? ('本地地名库未找到「' + p.query + '」，请尝试输入经纬度（如 102.7, 25.04）。')
              : '请提供有效的经纬度坐标或地名。',
          };
        }
        const h = clampNumber(p.height, 50, 30000000, 25000);
        const heading = clampNumber(p.heading, -360, 360, 0);
        const pitch = clampNumber(p.pitch, -90, 0, -45);
        if (!api || typeof api.flyTo !== 'function') {
          return { ok: false, status: 'error', error: '相机控制接口未就绪。' };
        }
        api.flyTo(lon, lat, h, heading, pitch);
        triggerRender();
        return {
          ok: true,
          status: 'done',
          summary: '已飞向' + (label ? ('「' + label + '」') : '目标坐标') +
            ' (' + lon.toFixed(4) + '°, ' + lat.toFixed(4) + '°，高度 ' + Math.round(h) + ' m)。',
          stats: {
            目标: label || '指定坐标',
            经度: lon.toFixed(4),
            纬度: lat.toFixed(4),
            高度: Math.round(h) + ' m',
          },
        };
      },
    },
    {
      name: 'camera_home',
      title: '回到全球初始视角',
      group: '视角与导航',
      readOnly: false,
      keywords: ['全球', '回家', '复位', '初始视角', 'home'],
      description: '将相机复位到全球俯视初始视角。',
      parameters: { type: 'object', properties: {}, required: [] },
      run: async function () {
        const le = getLE();
        if (!le || typeof le.flyHome !== 'function') {
          return { ok: false, status: 'error', error: 'flyHome 接口未就绪。' };
        }
        le.flyHome();
        triggerRender();
        return { ok: true, status: 'done', summary: '已复位到全球初始视角。' };
      },
    },
    {
      name: 'scene_set_view_mode',
      title: '切换 2D / 3D 视图',
      group: '视角与导航',
      readOnly: false,
      keywords: ['2d', '3d', '二维', '三维', '平面', '球体', '视图'],
      description: '将地球视图切换为 2D 平面或 3D 球体模式。',
      parameters: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['2d', '3d'], description: '目标视图模式：2d 或 3d' },
        },
        required: ['mode'],
      },
      run: async function (p) {
        const le = getLE();
        const target = String(p.mode || '').toLowerCase();
        if (target !== '2d' && target !== '3d') {
          return { ok: false, status: 'error', error: '视图模式仅支持 2d 或 3d。' };
        }
        if (!le || typeof le.toggle2D !== 'function') {
          return { ok: false, status: 'error', error: '2D/3D 切换接口未就绪。' };
        }
        const curIs2D = !!(le.scene && le.Cesium && le.Cesium.SceneMode && le.scene.mode === le.Cesium.SceneMode.SCENE2D);
        if ((target === '2d' && !curIs2D) || (target === '3d' && curIs2D)) {
          le.toggle2D();
          triggerRender();
        }
        return { ok: true, status: 'done', summary: '当前已处于 ' + target.toUpperCase() + ' 视图模式。' };
      },
    },
    {
      name: 'terrain_configure',
      title: '配置 3D 地形与卫星影像',
      group: '地形与高程',
      readOnly: false,
      keywords: ['地形', '夸张', '卫星', '影像', '底图', 'terrain', 'imagery'],
      description: '开关 3D 地形、调整地形垂直夸张倍数（0.5–10），或开关卫星影像层。',
      parameters: {
        type: 'object',
        properties: {
          enabled: { type: 'boolean', description: '是否启用 3D 地形' },
          exaggeration: { type: 'number', description: '地形夸张倍数（0.1 到 10）' },
          imageryEnabled: { type: 'boolean', description: '是否显示卫星影像' },
        },
        required: [],
      },
      run: async function (p) {
        const api = getApi();
        if (!api || !api.terrain) return { ok: false, status: 'error', error: '地形控制接口未就绪。' };
        const changes = [];
        if (typeof p.enabled === 'boolean') {
          await api.terrain.setEnabled(p.enabled);
          changes.push('3D 地形：' + (p.enabled ? '已开启' : '已关闭'));
        }
        if (p.exaggeration != null) {
          const ex = clampNumber(p.exaggeration, 0.1, 10, 1);
          api.terrain.setExaggeration(ex);
          changes.push('地形夸张：' + ex + ' 倍');
        }
        if (typeof p.imageryEnabled === 'boolean' && api.imagery) {
          const cur = api.imagery.isEnabled();
          if (cur !== p.imageryEnabled) api.imagery.toggle();
          changes.push('卫星影像：' + (p.imageryEnabled ? '已开启' : '已关闭'));
        }
        triggerRender();
        if (!changes.length) {
          return { ok: false, status: 'error', error: '未指定要调整的地形或影像参数。' };
        }
        return { ok: true, status: 'done', summary: '已完成调整：' + changes.join('，') + '。' };
      },
    },
    {
      name: 'lighting_configure',
      title: '配置实时日照与阴影',
      group: '环境与外观',
      readOnly: false,
      keywords: ['光照', '太阳', '日照', '阴影', '时间', '几点', 'light'],
      description: '开关实时太阳光照、调节时间（0–24 小时）或增强地形阴影。',
      parameters: {
        type: 'object',
        properties: {
          enabled: { type: 'boolean', description: '是否启用实时光照' },
          hours: { type: 'number', description: '北京时间小时数（0 到 24，如 15.5 表示 15:30）' },
          shadowEnhance: { type: 'boolean', description: '是否开启山体阴影增强' },
        },
        required: [],
      },
      run: async function (p) {
        const api = getApi();
        if (!api || !api.lighting) return { ok: false, status: 'error', error: '光照模块未就绪。' };
        const parts = [];
        if (typeof p.enabled === 'boolean') {
          api.lighting.setEnabled(p.enabled);
          parts.push('实时光照：' + (p.enabled ? '开启' : '关闭'));
        }
        if (p.hours != null) {
          const h = clampNumber(p.hours, 0, 24, 12);
          api.lighting.setEnabled(true);
          api.lighting.setTime(h);
          const hh = Math.floor(h);
          const mm = Math.round((h - hh) * 60);
          parts.push('日照时刻：' + String(hh).padStart(2, '0') + ':' + String(mm).padStart(2, '0'));
        }
        if (typeof p.shadowEnhance === 'boolean') {
          api.lighting.setShadowEnhance(p.shadowEnhance);
          parts.push('阴影增强：' + (p.shadowEnhance ? '开启' : '关闭'));
        }
        triggerRender();
        return { ok: true, status: 'done', summary: '光照设置已更新：' + (parts.join('，') || '无变化') + '。' };
      },
    },
    {
      name: 'perf_set_mode',
      title: '切换性能渲染档位',
      group: '系统设置',
      readOnly: false,
      keywords: ['性能', '流畅', '均衡', '高画质', '自动', '画质', '卡'],
      description: '切换地球渲染性能档位：auto（自动）、low（流畅）、medium（均衡）、high（高画质）。',
      parameters: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['auto', 'low', 'medium', 'high'], description: '性能档位' },
        },
        required: ['mode'],
      },
      run: async function (p) {
        const api = getApi();
        const m = String(p.mode || '').toLowerCase();
        if (['auto', 'low', 'medium', 'high'].indexOf(m) < 0) {
          return { ok: false, status: 'error', error: '性能档位仅支持 auto / low / medium / high。' };
        }
        if (!api || !api.perf) return { ok: false, status: 'error', error: '性能调度模块未就绪。' };
        api.perf.setMode(m);
        triggerRender();
        const names = { auto: '自动', low: '流畅', medium: '均衡', high: '高画质' };
        return { ok: true, status: 'done', summary: '性能模式已切换为「' + names[m] + '」。' };
      },
    },
    {
      name: 'layer_set_visible',
      title: '控制图层显示或隐藏',
      group: '图层管理',
      readOnly: false,
      keywords: ['显示', '隐藏', '打开', '关闭', '图层', '可见'],
      description: '按图层名称或 ID 显示或隐藏指定图层。',
      parameters: {
        type: 'object',
        properties: {
          target: { type: 'string', description: '图层名称（支持模糊匹配）或图层 ID' },
          visible: { type: 'boolean', description: 'true 为显示，false 为隐藏' },
        },
        required: ['target', 'visible'],
      },
      run: async function (p) {
        const api = getApi();
        const layer = findLayerByTarget(p.target);
        if (!layer) return { ok: false, status: 'error', error: '未找到匹配的图层：「' + p.target + '」。' };
        api.setLayerVisible(layer.id, !!p.visible);
        triggerRender();
        return {
          ok: true,
          status: 'done',
          layerId: layer.id,
          layerName: layer.name,
          summary: '已' + (p.visible ? '显示' : '隐藏') + '图层「' + layer.name + '」。',
        };
      },
    },
    {
      name: 'layer_zoom_to',
      title: '定位缩放到指定图层',
      group: '图层管理',
      readOnly: false,
      keywords: ['定位', '缩放', '查看', '飞向图层', 'zoom'],
      description: '将相机飞向指定图层的空间覆盖范围。',
      parameters: {
        type: 'object',
        properties: {
          target: { type: 'string', description: '图层名称或 ID' },
        },
        required: ['target'],
      },
      run: async function (p) {
        const layer = findLayerByTarget(p.target);
        if (!layer) return { ok: false, status: 'error', error: '未找到图层：「' + p.target + '」。' };
        if (typeof layer.zoomTo === 'function') {
          layer.zoomTo();
          triggerRender();
          return { ok: true, status: 'done', layerId: layer.id, layerName: layer.name, summary: '已定位到图层「' + layer.name + '」。' };
        }
        return { ok: false, status: 'error', error: '图层「' + layer.name + '」不支持自动定位。' };
      },
    },
    {
      name: 'marker_add',
      title: '添加坐标标点',
      group: '绘制与标点',
      readOnly: false,
      keywords: ['标点', '打点', '标记', '标注', '火点', 'marker'],
      description: '在指定经纬度处添加一个坐标标点并可选飞向该位置。',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '标点名称，例如「火点1」「观测站A」' },
          lon: { type: 'number', description: '经度（度）' },
          lat: { type: 'number', description: '纬度（度）' },
          note: { type: 'string', description: '备注说明（可选）' },
          color: { type: 'string', description: '十六进制颜色，例如 #ff5252（可选）' },
          fly: { type: 'boolean', description: '添加后是否飞向该点，默认 true' },
        },
        required: ['name', 'lon', 'lat'],
      },
      run: async function (p) {
        const api = getApi();
        const lon = Number(p.lon);
        const lat = Number(p.lat);
        if (!isFinite(lon) || !isFinite(lat) || lon < -180 || lon > 180 || lat < -90 || lat > 90) {
          return { ok: false, status: 'error', error: '标点经纬度无效。' };
        }
        if (!api || !api.markers) return { ok: false, status: 'error', error: '标点模块未就绪。' };
        const rec = {
          name: String(p.name || '标点').trim(),
          lon: lon,
          lat: lat,
          note: p.note ? String(p.note) : '',
          color: p.color ? String(p.color) : '#ff6b4a',
          heightMode: 'clamp',
        };
        api.markers.add(rec, { fly: p.fly !== false });
        triggerRender();
        return {
          ok: true,
          status: 'done',
          summary: '已添加标点「' + rec.name + '」(' + lon.toFixed(5) + ', ' + lat.toFixed(5) + ')。',
          stats: { 名称: rec.name, 经度: lon.toFixed(5), 纬度: lat.toFixed(5) },
        };
      },
    },
    {
      name: 'draw_control',
      title: '绘制工具控制',
      group: '绘制与标点',
      readOnly: false,
      keywords: ['绘制', '画点', '画线', '画面', '多边形', '停止绘制', '撤销', 'draw'],
      description: '在地球上启动贴地绘制（点/线/面）、停止当前绘制或撤销上一步。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['point', 'line', 'polygon', 'stop', 'undo'], description: '绘制动作' },
        },
        required: ['action'],
      },
      run: async function (p) {
        const api = getApi();
        if (!api || !api.draw) return { ok: false, status: 'error', error: '绘制模块未就绪。' };
        const act = String(p.action || '');
        if (act === 'point' || act === 'line' || act === 'polygon') {
          api.draw.start(act);
          const labels = { point: '点', line: '折线', polygon: '多边形面' };
          return { ok: true, status: 'done', summary: '已进入绘制「' + labels[act] + '」模式，请在地球上点击绘制。' };
        }
        if (act === 'stop') {
          api.draw.stop();
          return { ok: true, status: 'done', summary: '已停止当前绘制。' };
        }
        if (act === 'undo') {
          api.draw.undo();
          triggerRender();
          return { ok: true, status: 'done', summary: '已撤销上一步绘制操作。' };
        }
        return { ok: false, status: 'error', error: '不支持的绘制动作：' + act };
      },
    },
    {
      name: 'wind_particles_control',
      title: '控制三维风场粒子与箭头',
      group: '风场可视化',
      readOnly: false,
      keywords: ['风场', '粒子', '风向', '箭头', '流线', '密度', 'wind', 'particle'],
      description: '启动或停止风场流线粒子动画，调整粒子密度（200–5000）或切换展示模式（particles/arrows/both）。',
      parameters: {
        type: 'object',
        properties: {
          running: { type: 'boolean', description: 'true 启动粒子，false 停止粒子' },
          density: { type: 'number', description: '粒子数量密度（200 到 5000）' },
          mode: { type: 'string', enum: ['particles', 'arrows', 'both'], description: '风场显示模式' },
        },
        required: [],
      },
      run: async function (p) {
        const api = getApi();
        if (!api || !api.particles) return { ok: false, status: 'error', error: '风场粒子模块未就绪。' };
        const changes = [];
        if (p.mode && ['particles', 'arrows', 'both'].indexOf(p.mode) >= 0) {
          api.particles.setMode(p.mode);
          changes.push('显示模式：' + p.mode);
        }
        if (p.density != null) {
          const d = Math.round(clampNumber(p.density, 200, 5000, 1200));
          api.particles.setDensity(d);
          changes.push('粒子密度：' + d);
        }
        if (p.running === true) {
          api.particles.start(p.density ? { density: Math.round(clampNumber(p.density, 200, 5000, 1200)) } : {});
          changes.push('风场粒子：已启动');
        } else if (p.running === false) {
          api.particles.stop();
          changes.push('风场粒子：已停止');
        }
        triggerRender();
        return { ok: true, status: 'done', summary: '风场可视化已更新：' + (changes.join('，') || '无变化') + '。' };
      },
    },
    {
      name: 'wind_profile_inspect',
      title: '查看垂直风廓线与高度切片',
      group: '风场可视化',
      readOnly: false,
      keywords: ['风廓线', '垂直', '高度切片', 'profile', 'wind'],
      description: '打开垂直风廓线面板，设置采样点经纬度或开关 3D 高度切片。',
      parameters: {
        type: 'object',
        properties: {
          open: { type: 'boolean', description: '是否打开风廓线面板' },
          lon: { type: 'number', description: '采样点经度' },
          lat: { type: 'number', description: '采样点纬度' },
          slices: { type: 'boolean', description: '是否开启 3D 高度切片' },
        },
        required: [],
      },
      run: async function (p) {
        const api = getApi();
        if (!api || !api.windProfile) return { ok: false, status: 'error', error: '垂直风廓线模块未就绪。' };
        if (p.open === false) {
          api.windProfile.close();
          return { ok: true, status: 'done', summary: '已关闭垂直风廓线面板。' };
        }
        api.windProfile.open();
        if (p.lon != null && p.lat != null && isFinite(Number(p.lon)) && isFinite(Number(p.lat))) {
          api.windProfile.setPoint(Number(p.lon), Number(p.lat));
        }
        if (typeof p.slices === 'boolean') api.windProfile.setSlices(p.slices);
        triggerRender();
        return { ok: true, status: 'done', summary: '已更新垂直风廓线视图。' };
      },
    },
    {
      name: 'network_analyze',
      title: '路网最短路径与服务区分析',
      group: '网络分析',
      readOnly: false,
      keywords: ['最短路', '路径', '导航', '服务区', '可达范围', '路网', 'network'],
      description: '基于当前线要素构建路网，计算两点间最短路径或单点等距服务区并在地球高亮绘制。',
      parameters: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['shortest_path', 'service_area'], description: 'shortest_path 或 service_area' },
          startLon: { type: 'number', description: '起点经度' },
          startLat: { type: 'number', description: '起点纬度' },
          endLon: { type: 'number', description: '终点经度（最短路径必填）' },
          endLat: { type: 'number', description: '终点纬度（最短路径必填）' },
          limitM: { type: 'number', description: '服务区最大距离（米），默认 1000' },
          sourceId: { type: 'string', description: '数据源 ID，默认 __all__' },
        },
        required: ['mode', 'startLon', 'startLat'],
      },
      run: async function (p) {
        const g = getGlobal();
        const nw = g.LENetworkShell;
        if (!nw) return { ok: false, status: 'error', error: '路网分析模块未加载。' };
        const start = { lon: Number(p.startLon), lat: Number(p.startLat) };
        if (p.mode === 'shortest_path') {
          if (p.endLon == null || p.endLat == null) return { ok: false, status: 'error', error: '最短路径分析需要提供终点经纬度。' };
          const res = nw.shortestPath({
            sourceId: p.sourceId || '__all__',
            start: start,
            end: { lon: Number(p.endLon), lat: Number(p.endLat) },
          });
          if (!res || !res.ok) return { ok: false, status: 'error', error: (res && res.error) || '最短路径计算失败。' };
          nw.drawPath(res);
          triggerRender();
          return {
            ok: true,
            status: 'done',
            summary: '最短路径计算完成，总长约 ' + Number(res.distanceKm || 0).toFixed(3) + ' km，已在地球高亮绘制。',
            stats: { 路径长度: Number(res.distanceKm || 0).toFixed(3) + ' km' },
          };
        }
        const limitM = clampNumber(p.limitM, 50, 500000, 1000);
        const res = nw.serviceArea({ sourceId: p.sourceId || '__all__', start: start, limitM: limitM });
        if (!res || !res.ok) return { ok: false, status: 'error', error: (res && res.error) || '服务区计算失败。' };
        nw.drawServiceArea(res);
        triggerRender();
        return {
          ok: true,
          status: 'done',
          summary: '服务区分析完成（阈值 ' + Math.round(limitM) + ' m），覆盖面积约 ' + Number(res.areaKm2 || 0).toFixed(3) + ' km²。',
          stats: { 距离阈值: Math.round(limitM) + ' m', 覆盖面积: Number(res.areaKm2 || 0).toFixed(3) + ' km²' },
        };
      },
    },
    {
      name: 'topology_check',
      title: '矢量拓扑质量检查',
      group: '矢量分析',
      readOnly: false,
      keywords: ['拓扑', '自相交', '悬挂', '检查', 'topology'],
      description: '对当前矢量要素执行拓扑检查，统计自相交、悬挂点等问题并可选在地图标记。',
      parameters: {
        type: 'object',
        properties: {
          sourceId: { type: 'string', description: '数据源 ID，默认 __all__' },
          markIssues: { type: 'boolean', description: '是否在地球上高亮标记问题点，默认 true' },
        },
        required: [],
      },
      run: async function (p) {
        const g = getGlobal();
        const topo = g.LETopologyShell;
        if (!topo || typeof topo.check !== 'function') return { ok: false, status: 'error', error: '拓扑检查模块未加载。' };
        const res = topo.check({ sourceId: p.sourceId || '__all__' });
        if (p.markIssues !== false && typeof topo.markIssues === 'function') {
          try { topo.markIssues(res); } catch (_) { /* ignore */ }
        }
        triggerRender();
        const total = (res && res.issues && res.issues.length) || 0;
        return {
          ok: true,
          status: 'done',
          summary: '拓扑检查完成，共发现 ' + total + ' 处问题。',
          stats: { 拓扑问题数: total },
        };
      },
    },
    {
      name: 'tour_control',
      title: '飞行漫游运镜控制',
      group: '漫游与输出',
      readOnly: false,
      keywords: ['漫游', '运镜', '关键帧', '播放', '暂停', 'tour'],
      description: '添加当前视角为漫游关键帧，或播放/暂停/停止电影运镜。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['add_keyframe', 'play', 'pause', 'stop'], description: '运镜动作' },
        },
        required: ['action'],
      },
      run: async function (p) {
        const g = getGlobal();
        const tour = g.LETourShell;
        if (!tour) return { ok: false, status: 'error', error: '漫游模块未加载。' };
        if (p.action === 'add_keyframe') { tour.addKeyframe(); return { ok: true, status: 'done', summary: '已将当前视角记录为漫游关键帧。' }; }
        if (p.action === 'play') { tour.play(); return { ok: true, status: 'done', summary: '已开始播放飞行漫游。' }; }
        if (p.action === 'pause') { tour.pause(); return { ok: true, status: 'done', summary: '已暂停飞行漫游。' }; }
        if (p.action === 'stop') { tour.stop(); return { ok: true, status: 'done', summary: '已停止飞行漫游。' }; }
        return { ok: false, status: 'error', error: '未知漫游动作：' + p.action };
      },
    },
    {
      name: 'export_output',
      title: '导出地图与成果文件',
      group: '漫游与输出',
      readOnly: false,
      keywords: ['导出', '出图', '截图', 'png', 'pdf', 'geojson', 'kml', 'kmz', '快照', 'html', 'export'],
      description: '将当前三维视图或要素导出为 PNG 图片、PDF 文档、GeoJSON、KML、KMZ 或离线 HTML 快照。',
      parameters: {
        type: 'object',
        properties: {
          format: { type: 'string', enum: ['png', 'pdf', 'geojson', 'kml', 'kmz', 'snapshot_html'], description: '导出格式' },
          scale: { type: 'number', description: 'PNG 导出倍率（1–3，默认 2）' },
          title: { type: 'string', description: 'HTML 快照标题（可选）' },
        },
        required: ['format'],
      },
      run: async function (p) {
        const api = getApi();
        const fmt = String(p.format || '').toLowerCase();
        if (fmt === 'snapshot_html') {
          if (!api || !api.snapshot) return { ok: false, status: 'error', error: 'HTML 快照模块未就绪。' };
          api.snapshot.downloadHtml({ title: p.title || '火风地球场景快照' });
          return { ok: true, status: 'done', summary: '已触发下载离线 HTML 快照。' };
        }
        if (!api || !api.export || typeof api.export[fmt] !== 'function') {
          return { ok: false, status: 'error', error: '不支持的导出格式：' + fmt };
        }
        if (fmt === 'png') await api.export.png({ scale: clampNumber(p.scale, 1, 3, 2) });
        else await api.export[fmt]();
        return { ok: true, status: 'done', summary: '已触发导出 ' + fmt.toUpperCase() + ' 文件。' };
      },
    },
    /* --- 危险/破坏性操作（必须经用户二次确认） --- */
    {
      name: 'layer_remove',
      title: '移除指定图层',
      group: '图层管理',
      readOnly: false,
      requiresConfirm: true,
      keywords: ['删除', '移除', '删掉', '图层', 'remove'],
      description: '从当前场景中移除指定图层（破坏性操作，执行前需要用户确认）。',
      parameters: {
        type: 'object',
        properties: {
          target: { type: 'string', description: '要移除的图层名称或 ID' },
        },
        required: ['target'],
      },
      confirmMessage: function (p) {
        const l = findLayerByTarget(p.target);
        return '确定要移除图层「' + (l ? l.name : p.target) + '」吗？此操作会从当前视图卸载该图层。';
      },
      run: async function (p) {
        const api = getApi();
        const layer = findLayerByTarget(p.target);
        if (!layer) return { ok: false, status: 'error', error: '未找到要移除的图层：「' + p.target + '」。' };
        api.removeLayer(layer.id);
        triggerRender();
        return { ok: true, status: 'done', summary: '已移除图层「' + layer.name + '」。' };
      },
    },
    {
      name: 'draw_clear',
      title: '清空全部手绘要素',
      group: '绘制与标点',
      readOnly: false,
      requiresConfirm: true,
      keywords: ['清空绘制', '清除绘制', '删除绘制', '清空画图'],
      description: '清空地球上全部手工绘制的点、线、面要素（需要用户确认）。',
      parameters: { type: 'object', properties: {}, required: [] },
      confirmMessage: function () { return '确定要清空地图上全部手绘要素吗？清空后无法一键恢复。'; },
      run: async function () {
        const api = getApi();
        if (!api || !api.draw) return { ok: false, status: 'error', error: '绘制模块未就绪。' };
        api.draw.clear();
        triggerRender();
        return { ok: true, status: 'done', summary: '已清空全部手绘要素。' };
      },
    },
    {
      name: 'markers_clear',
      title: '清空全部坐标标点',
      group: '绘制与标点',
      readOnly: false,
      requiresConfirm: true,
      keywords: ['清空标点', '清除标点', '删除标点'],
      description: '清空地球上全部坐标标点（需要用户确认）。',
      parameters: { type: 'object', properties: {}, required: [] },
      confirmMessage: function () { return '确定要清空地图上全部坐标标点吗？'; },
      run: async function () {
        const api = getApi();
        if (!api || !api.markers) return { ok: false, status: 'error', error: '标点模块未就绪。' };
        api.markers.clear();
        triggerRender();
        return { ok: true, status: 'done', summary: '已清空全部坐标标点。' };
      },
    },
    {
      name: 'wind_clear',
      title: '清除当前风场结果',
      group: '风场可视化',
      readOnly: false,
      requiresConfirm: true,
      keywords: ['清除风场', '清空风场', '移除风场'],
      description: '清除当前已加载的 WindNinja/Wind3D 风场可视化结果（需要用户确认）。',
      parameters: { type: 'object', properties: {}, required: [] },
      confirmMessage: function () { return '确定要清除当前加载的风场可视化结果吗？'; },
      run: async function () {
        const api = getApi();
        if (!api || !api.windninja) return { ok: false, status: 'error', error: '风场模块未就绪。' };
        api.windninja.clear();
        triggerRender();
        return { ok: true, status: 'done', summary: '已清除当前风场结果。' };
      },
    },
  ];

  /* ------------------------------------------------------------------ *
   * 动态自省：LEAnalysis（19 个原生算法）+ LEPlugins（沙箱插件）
   * ------------------------------------------------------------------ */

  function paramDefToSchema(def) {
    const type = def.type || 'text';
    const prop = {
      description: String(def.description || def.label || def.name) +
        (def.default != null ? ('（默认 ' + def.default + '）') : ''),
    };
    if (type === 'number') {
      prop.type = 'number';
    } else if (type === 'boolean') {
      prop.type = 'boolean';
    } else if (type === 'enum' && Array.isArray(def.options) && def.options.length) {
      prop.type = 'string';
      prop.enum = def.options.map(function (o) {
        return (o && typeof o === 'object') ? String(o.value != null ? o.value : o.label) : String(o);
      });
    } else {
      prop.type = 'string';
    }
    return prop;
  }

  function introspectDynamicTools() {
    const g = getGlobal();
    const out = [];

    if (g.LEAnalysis && typeof g.LEAnalysis.algorithms === 'function') {
      const algos = g.LEAnalysis.algorithms() || [];
      for (let i = 0; i < algos.length; i++) {
        const a = algos[i];
        const toolName = sanitizeToolName('algo', a.id);
        const props = {};
        const req = [];
        const params = Array.isArray(a.parameters) ? a.parameters : [];
        for (let j = 0; j < params.length; j++) {
          const pd = params[j];
          props[pd.name] = paramDefToSchema(pd);
          if (pd.required) req.push(pd.name);
        }
        out.push({
          name: toolName,
          algoId: a.id,
          sourceKind: 'analysis',
          title: '空间分析 · ' + a.name,
          group: a.group || '空间分析',
          readOnly: false,
          requiresConfirm: false,
          keywords: [a.name, a.group || '', a.id],
          description: '运行内置空间分析算法「' + a.name + '」（' + (a.group || '分析') + '）：' + (a.description || a.name) + '，并自动将结果加载为地球图层。',
          parameters: { type: 'object', properties: props, required: req },
          rawParams: params,
        });
      }
    }

    if (g.LEPlugins && typeof g.LEPlugins.list === 'function') {
      const plugins = g.LEPlugins.list() || [];
      for (let i = 0; i < plugins.length; i++) {
        const pl = plugins[i];
        const toolName = sanitizeToolName('plugin', pl.id);
        const props = {};
        const params = Array.isArray(pl.parameters) ? pl.parameters : [];
        for (let j = 0; j < params.length; j++) {
          const pd = params[j];
          props[pd.name] = paramDefToSchema(pd);
        }
        out.push({
          name: toolName,
          pluginId: pl.id,
          sourceKind: 'plugin',
          title: '插件算法 · ' + pl.name,
          group: pl.group || '扩展插件',
          readOnly: false,
          requiresConfirm: false,
          keywords: [pl.name, pl.group || '', pl.id],
          description: '运行已安装的沙箱扩展插件「' + pl.name + '」：' + (pl.description || pl.name),
          parameters: { type: 'object', properties: props, required: [] },
          rawParams: params,
        });
      }
    }

    return out;
  }

  function listTools() {
    return BUILTIN_TOOLS.concat(introspectDynamicTools());
  }

  function findTool(toolName) {
    const all = listTools();
    for (let i = 0; i < all.length; i++) {
      if (all[i].name === toolName) return all[i];
    }
    // 兼容按原始 algoId 直接查找（如 native:slope）
    for (let i = 0; i < all.length; i++) {
      if (all[i].algoId === toolName || all[i].pluginId === toolName) return all[i];
    }
    return null;
  }

  function toOpenAITools(toolList) {
    return (toolList || listTools()).map(function (t) {
      return {
        type: 'function',
        function: {
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        },
      };
    });
  }

  /**
   * 为小参数本地模型（L1/L2）按查询关键词召回最相关的工具子集，
   * 避免一次性传入 40+ 工具导致上下文过长或选错工具。
   */
  function selectToolsForQuery(text, maxTools) {
    const all = listTools();
    const limit = maxTools || 12;
    if (all.length <= limit) return toOpenAITools(all);

    const q = String(text || '').toLowerCase();
    const coreNames = { scene_get_context: 1, camera_fly_to: 1, layer_list: 1 };
    const scored = all.map(function (t) {
      let score = coreNames[t.name] ? 5 : 0;
      const hay = (t.title + ' ' + t.description + ' ' + t.group + ' ' + (t.keywords || []).join(' ')).toLowerCase();
      const kws = t.keywords || [];
      for (let i = 0; i < kws.length; i++) {
        const kw = String(kws[i] || '').toLowerCase();
        if (kw && q.indexOf(kw) >= 0) score += 10;
      }
      // 二字中文切词粗匹配
      for (let i = 0; i < q.length - 1; i++) {
        const bi = q.slice(i, i + 2);
        if (/^[\u4e00-\u9fa5]{2}$/.test(bi) && hay.indexOf(bi) >= 0) score += 3;
      }
      return { tool: t, score: score };
    });

    scored.sort(function (a, b) { return b.score - a.score; });
    return toOpenAITools(scored.slice(0, limit).map(function (x) { return x.tool; }));
  }

  /* ------------------------------------------------------------------ *
   * 参数净化与统一执行入口
   * ------------------------------------------------------------------ */

  function sanitizeParams(toolDef, rawParams) {
    const src = (rawParams && typeof rawParams === 'object') ? rawParams : {};
    const out = {};
    const props = (toolDef.parameters && toolDef.parameters.properties) || {};

    for (const k of Object.keys(props)) {
      if (src[k] === undefined || src[k] === null || src[k] === '') continue;
      const schema = props[k];
      if (schema.type === 'number') {
        const n = Number(src[k]);
        if (isFinite(n)) out[k] = n;
      } else if (schema.type === 'boolean') {
        if (typeof src[k] === 'boolean') out[k] = src[k];
        else if (src[k] === 'true' || src[k] === '1' || src[k] === 1) out[k] = true;
        else if (src[k] === 'false' || src[k] === '0' || src[k] === 0) out[k] = false;
      } else {
        const s = String(src[k]);
        if (Array.isArray(schema.enum) && schema.enum.length && schema.enum.indexOf(s) < 0) {
          // 忽略非法枚举值，让底层回退默认值
          continue;
        }
        out[k] = s;
      }
    }

    // 填充算法默认值
    if (Array.isArray(toolDef.rawParams)) {
      for (let i = 0; i < toolDef.rawParams.length; i++) {
        const pd = toolDef.rawParams[i];
        if (out[pd.name] === undefined && pd.default !== undefined) {
          out[pd.name] = pd.default;
        }
      }
    }
    return out;
  }

  async function execute(toolName, rawParams, opts) {
    const o = opts || {};
    const def = findTool(toolName);
    if (!def) {
      return { ok: false, status: 'error', tool: toolName, error: '未找到可执行工具：' + toolName };
    }

    const params = sanitizeParams(def, rawParams);

    // 必填项校验
    const req = (def.parameters && def.parameters.required) || [];
    for (let i = 0; i < req.length; i++) {
      if (params[req[i]] === undefined || params[req[i]] === '') {
        return {
          ok: false,
          status: 'error',
          tool: def.name,
          title: def.title,
          error: '缺少必要参数：' + req[i],
        };
      }
    }

    // 危险操作门禁
    if (def.requiresConfirm && !o.confirmed) {
      const warn = typeof def.confirmMessage === 'function'
        ? def.confirmMessage(params)
        : ('即将执行敏感操作「' + def.title + '」，请确认是否继续。');
      return {
        ok: true,
        status: 'confirm_required',
        tool: def.name,
        title: def.title,
        params: params,
        warning: warn,
        summary: warn,
      };
    }

    const t0 = Date.now();
    try {
      // 1) 内置工具
      if (typeof def.run === 'function') {
        const res = await def.run(params);
        return Object.assign({
          tool: def.name,
          title: def.title,
          params: params,
          ms: Date.now() - t0,
        }, res);
      }

      // 2) 原生分析算法（LEAnalysis）
      const g = getGlobal();
      const le = getLE();
      if (def.sourceKind === 'analysis') {
        if (!g.LEAnalysis) {
          return { ok: false, status: 'error', tool: def.name, title: def.title, error: '分析引擎 LEAnalysis 未加载。' };
        }
        let mounted;
        if (le && typeof g.LEAnalysis.runToLayer === 'function') {
          mounted = await g.LEAnalysis.runToLayer(le, def.algoId, params);
        } else {
          const rawRes = await g.LEAnalysis.run(def.algoId, params);
          mounted = { result: rawRes, entry: null };
        }
        triggerRender();
        const r = (mounted && mounted.result) || {};
        const entry = (mounted && mounted.entry) || null;
        return {
          ok: true,
          status: 'done',
          tool: def.name,
          algoId: def.algoId,
          title: def.title,
          params: params,
          ms: Date.now() - t0,
          kind: r.kind || 'unknown',
          layerId: entry ? entry.id : null,
          layerName: entry ? entry.name : null,
          stats: r.stats || null,
          table: r.table || null,
          summary: '已完成「' + def.title.replace(/^空间分析 · /, '') + '」分析' +
            (entry ? ('，结果已挂载为图层「' + entry.name + '」') : '') + '。',
        };
      }

      // 3) 沙箱扩展插件（LEPlugins）
      if (def.sourceKind === 'plugin') {
        if (!g.LEPlugins || typeof g.LEPlugins.run !== 'function') {
          return { ok: false, status: 'error', tool: def.name, title: def.title, error: '插件系统 LEPlugins 未加载。' };
        }
        const pr = await g.LEPlugins.run(def.pluginId, params);
        if (pr && pr.kind === 'error') {
          return { ok: false, status: 'error', tool: def.name, title: def.title, error: pr.error || '插件执行失败。' };
        }
        triggerRender();
        return {
          ok: true,
          status: 'done',
          tool: def.name,
          pluginId: def.pluginId,
          title: def.title,
          params: params,
          ms: Date.now() - t0,
          stats: pr && pr.stats ? pr.stats : null,
          table: pr && pr.table ? pr.table : null,
          summary: '插件「' + def.title + '」执行完成。',
        };
      }

      return { ok: false, status: 'error', tool: def.name, error: '工具缺少执行器定义。' };
    } catch (err) {
      return {
        ok: false,
        status: 'error',
        tool: def.name,
        title: def.title,
        params: params,
        ms: Date.now() - t0,
        error: err && err.message ? err.message : String(err),
      };
    }
  }

  return {
    sanitizeToolName: sanitizeToolName,
    collectSafeContext: collectSafeContext,
    listTools: listTools,
    findTool: findTool,
    toOpenAITools: toOpenAITools,
    selectToolsForQuery: selectToolsForQuery,
    execute: execute,
  };
});
