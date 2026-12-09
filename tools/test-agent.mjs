/*
 * 火风地球 · 嵌入式 GIS Agent 自动化单元测试与服务端网关端到端联调
 * 运行方式：node tools/test-agent.mjs
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);

let passed = 0;
function check(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed++;
      console.log('  [PASS] ' + name);
    });
}

/* ================================================================== *
 * 构造轻量模拟浏览器环境（无外部依赖）
 * ================================================================== */

function setupMockBrowser() {
  const calls = [];
  const fakeLayers = [
    {
      id: 'layer_1',
      name: '火场边界矢量',
      type: 'vector',
      visible: true,
      featureCount: 3,
      datasource: {
        show: true,
        entities: {
          values: [{ id: 'e1', rawCoordsSecret: [[102.712345, 25.041234]] }],
        },
      },
      zoomTo: () => { calls.push(['zoomTo', 'layer_1']); },
    },
    {
      id: 'layer_2',
      name: '本地正射影像',
      type: 'imagery',
      visible: true,
      imageryLayer: { show: true },
    },
  ];

  let netMode = 'offline';
  let renderCount = 0;

  globalThis.window = globalThis;
  globalThis.LEOnlineStatus = {
    getMode: () => netMode,
    setMode: (m) => { netMode = m; },
  };
  globalThis.LE = {
    Cesium: { SceneMode: { SCENE2D: 2, SCENE3D: 3 } },
    scene: { mode: 3, requestRender: () => { renderCount++; } },
    requestRender: () => { renderCount++; },
    flyHome: () => { calls.push(['flyHome']); },
    toggle2D: () => {
      globalThis.LE.scene.mode = globalThis.LE.scene.mode === 3 ? 2 : 3;
      calls.push(['toggle2D', globalThis.LE.scene.mode]);
    },
    listLayers: () => fakeLayers,
    removeLayer: (id) => { calls.push(['removeLayer', id]); },
    heightAt: () => 1892.4,
  };
  globalThis.LEDemTiles = {
    heightAt: (lon, lat) => (lon > 100 && lat > 20 ? 1892.4 : null),
  };
  globalThis.LEPlaces = {
    search: (q) => (q.includes('昆明') ? [{ name: '昆明市', province: '云南省', lon: 102.7123, lat: 25.0406 }] : []),
    flyTo: (item) => { calls.push(['places.flyTo', item.name]); },
  };
  globalThis.LEDraw = { list: () => [{ id: 'd1', type: 'polygon', points: [[102.7, 25.0]] }] };
  globalThis.LEMarkers = { list: () => [{ id: 'm1', name: '观测点1', lon: 102.7, lat: 25.0 }] };
  globalThis.MaoMaoEarth = {
    flyTo: (...args) => { calls.push(['flyTo', ...args]); },
    getCamera: () => ({ lon: 102.71, lat: 25.04, height: 15000, heading: 0, pitch: -45, roll: 0 }),
    listLayers: () => fakeLayers,
    setLayerVisible: (id, vis) => { calls.push(['setLayerVisible', id, vis]); },
    removeLayer: (id) => { calls.push(['removeLayer', id]); },
    terrain: {
      isEnabled: () => true,
      setEnabled: async (on) => { calls.push(['terrain.setEnabled', on]); },
      getExaggeration: () => 1,
      setExaggeration: (v) => { calls.push(['terrain.setExaggeration', v]); },
    },
    imagery: { isEnabled: () => true, toggle: () => { calls.push(['imagery.toggle']); } },
    lighting: {
      setEnabled: (on) => { calls.push(['lighting.setEnabled', on]); },
      setTime: (h) => { calls.push(['lighting.setTime', h]); },
      setShadowEnhance: (on) => { calls.push(['lighting.setShadowEnhance', on]); },
    },
    perf: { getMode: () => 'auto', getEffective: () => 'high', setMode: (m) => { calls.push(['perf.setMode', m]); } },
    markers: {
      add: (rec, opts) => { calls.push(['markers.add', rec.name, rec.lon, rec.lat, opts]); },
      clear: () => { calls.push(['markers.clear']); },
    },
    draw: {
      start: (m) => { calls.push(['draw.start', m]); },
      stop: () => { calls.push(['draw.stop']); },
      undo: () => { calls.push(['draw.undo']); },
      clear: () => { calls.push(['draw.clear']); },
    },
    particles: {
      start: (o) => { calls.push(['particles.start', o]); },
      stop: () => { calls.push(['particles.stop']); },
      setDensity: (n) => { calls.push(['particles.setDensity', n]); },
      setMode: (m) => { calls.push(['particles.setMode', m]); },
    },
    windProfile: {
      open: () => { calls.push(['windProfile.open']); },
      close: () => { calls.push(['windProfile.close']); },
      setPoint: (lon, lat) => { calls.push(['windProfile.setPoint', lon, lat]); },
      setSlices: (on) => { calls.push(['windProfile.setSlices', on]); },
    },
    windninja: {
      clear: () => { calls.push(['windninja.clear']); },
      getStats: () => ({ arrows: 320, speedMin: 1.2, speedMax: 14.8 }),
    },
    diagnostics: { getReport: () => ({ fps: 60, layers: 2, terrain: { enabled: true } }) },
    export: {
      png: async (o) => { calls.push(['export.png', o]); },
      pdf: async () => { calls.push(['export.pdf']); },
      geojson: async () => { calls.push(['export.geojson']); },
      kml: async () => { calls.push(['export.kml']); },
      kmz: async () => { calls.push(['export.kmz']); },
    },
    snapshot: { downloadHtml: (o) => { calls.push(['snapshot.downloadHtml', o]); } },
  };

  // 加载真实的原生模块
  require(path.join(ROOT, 'js', 'analysis.js'));
  require(path.join(ROOT, 'js', 'plugins.js'));
  const agentTools = require(path.join(ROOT, 'js', 'agent-tools.js'));
  const agent = require(path.join(ROOT, 'js', 'agent.js'));

  return {
    calls,
    agentTools,
    agent,
    getRenderCount: () => renderCount,
    setNetMode: (m) => { netMode = m; },
  };
}

/* ================================================================== *
 * 临时 Mock 本地大模型服务（模拟 Ollama /v1/models & /v1/chat/completions）
 * ================================================================== */

function startMockLocalLLM() {
  return new Promise((resolve) => {
    let chatTurn = 0;
    const server = http.createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          object: 'list',
          data: [
            { id: 'qwen3:1.7b', object: 'model' },
            { id: 'qwen3:8b', object: 'model' },
          ],
        }));
        return;
      }
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => {
          chatTurn++;
          const parsed = JSON.parse(body || '{}');
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          const hasToolResult = Array.isArray(parsed.messages) && parsed.messages.some((m) => m.role === 'tool');
          if (!hasToolResult) {
            // 第一轮返回标准 OpenAI tool_calls，验证本地模型操控 GIS 动作总线
            res.end(JSON.stringify({
              id: 'mock-cmpl-' + chatTurn,
              choices: [{
                index: 0,
                message: {
                  role: 'assistant',
                  content: '',
                  tool_calls: [{
                    id: 'call_mock_1',
                    type: 'function',
                    function: {
                      name: 'dem_query_height',
                      arguments: JSON.stringify({ lon: 102.71, lat: 25.04 }),
                    },
                  }],
                },
              }],
            }));
          } else {
            // 第二轮汇总工具执行结果
            res.end(JSON.stringify({
              id: 'mock-cmpl-' + chatTurn,
              choices: [{
                index: 0,
                message: {
                  role: 'assistant',
                  content: '已为您查询完成，该坐标本地 DEM 海拔约为 1892.4 米。',
                },
              }],
            }));
          }
        });
        return;
      }
      res.writeHead(404);
      res.end('Not Found');
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, port: addr.port, baseUrl: `http://127.0.0.1:${addr.port}/v1` });
    });
  });
}

async function waitForServer(url, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(url);
      if (r.ok) return true;
    } catch (_) { /* retry */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('等待本地服务就绪超时：' + url);
}

async function main() {
  console.log('=== 测试组 A：GIS 工具自省、安全校验与二次确认 ===');
  const env = setupMockBrowser();
  const { agentTools, agent, calls } = env;

  await check('全部自省与内置工具名严格满足 ^[a-zA-Z0-9_-]{1,64}$ 且包含 19 个原生算法', () => {
    const tools = agentTools.listTools();
    const algoTools = tools.filter((t) => t.sourceKind === 'analysis');
    assert.equal(algoTools.length, 19, '应自省出 19 个原生算法');
    const nameRe = /^[a-zA-Z0-9_-]{1,64}$/;
    for (const t of tools) {
      assert.match(t.name, nameRe, '非法工具名：' + t.name);
    }
    const openAITools = agentTools.toOpenAITools(tools);
    assert.equal(openAITools.length, tools.length);
  });

  await check('小模型工具召回器 selectToolsForQuery 正确裁剪并保留相关算法', () => {
    const subset = agentTools.selectToolsForQuery('帮我生成 50 米间隔等值线并查看坡度', 8);
    assert.equal(subset.length, 8);
    const names = subset.map((t) => t.function.name);
    assert.ok(names.includes('algo_native_contour'), '应召回等值线算法');
  });

  await check('scene_get_context 输出脱敏摘要且绝不泄露原始坐标点串', () => {
    const ctx = agentTools.collectSafeContext();
    const dump = JSON.stringify(ctx);
    assert.equal(ctx.layers.length, 2);
    assert.ok(!dump.includes('rawCoordsSecret'), '不得包含实体内部属性');
    assert.ok(!dump.includes('102.712345'), '不得泄露矢量要素原始坐标');
  });

  await check('危险操作（layer_remove / draw_clear / markers_clear）未确认时拦截，确认后执行', async () => {
    const beforeCalls = calls.length;
    const r1 = await agentTools.execute('layer_remove', { target: '火场边界' });
    assert.equal(r1.status, 'confirm_required');
    assert.equal(calls.length, beforeCalls, '未确认前不得调用底层 removeLayer');

    const r2 = await agentTools.execute('draw_clear', {});
    assert.equal(r2.status, 'confirm_required');

    const r3 = await agentTools.execute('markers_clear', {});
    assert.equal(r3.status, 'confirm_required');

    const r1ok = await agentTools.execute('layer_remove', { target: '火场边界' }, { confirmed: true });
    assert.equal(r1ok.status, 'done');
    assert.ok(calls.some((c) => c[0] === 'removeLayer' && c[1] === 'layer_1'));
  });

  console.log('\n=== 测试组 B：L0 规则引擎与前端网络锁 ===');
  const ruleCases = [
    ['飞到昆明', 'camera_fly_to', (p) => p.query === '昆明'],
    ['飞到 102.71, 25.04 高度 8000 米', 'camera_fly_to', (p) => p.lon === 102.71 && p.lat === 25.04 && p.height === 8000],
    ['回到全球视角', 'camera_home', () => true],
    ['切到2D模式', 'scene_set_view_mode', (p) => p.mode === '2d'],
    ['地形夸张 2.5 倍', 'terrain_configure', (p) => p.exaggeration === 2.5],
    ['把光照时间调到 16:30', 'lighting_configure', (p) => p.enabled === true && Math.abs(p.hours - 16.5) < 0.01],
    ['当前视野坡度分析', 'algo_native_slope', (p) => p.SCOPE === '当前视野'],
    ['生成 50 米间隔等值线', 'algo_native_contour', (p) => p.INTERVAL === 50],
    ['给图层做 1.5 公里缓冲区', 'algo_native_buffer', (p) => p.DISTANCE === 1500],
    ['高程统计', 'algo_native_demstats', () => true],
    ['栅格计算 表达式: dem > 2000', 'algo_native_rastercalc', (p) => p.EXPRESSION === 'dem > 2000'],
    ['在 102.7, 25.04 添加标点 叫火点1', 'marker_add', (p) => p.name === '火点1' && p.lon === 102.7 && p.lat === 25.04],
    ['启动风场粒子 密度 2000', 'wind_particles_control', (p) => p.running === true && p.density === 2000],
    ['导出 PNG', 'export_output', (p) => p.format === 'png'],
    ['删除 火场边界 图层', 'layer_remove', (p) => p.target === '火场边界'],
    ['查看图层列表', 'layer_list', () => true],
  ];

  for (const [text, expectedTool, pred] of ruleCases) {
    await check(`L0 规则识别：「${text}」 -> ${expectedTool}`, () => {
      const m = agent.matchRule(text);
      assert.ok(m, '未匹配到规则');
      assert.equal(m.tool, expectedTool);
      assert.ok(pred(m.params), '参数抽取不符：' + JSON.stringify(m.params));
    });
  }

  await check('L0 规则直达执行并触发按需渲染刷新', async () => {
    const rBefore = env.getRenderCount();
    const resp = await agent.ask('地形夸张 2 倍', { tier: 'rule' });
    assert.equal(resp.ok, true);
    assert.equal(resp.tier, 'rule');
    assert.ok(env.getRenderCount() > rBefore, '场景变更后应触发 requestRender');
  });

  await check('前端网络锁：offline 与 auto 模式下严禁调用 online_api', async () => {
    env.setNetMode('offline');
    const rOff = await agent.ask('帮我综合分析一下当前区域风险', { tier: 'online_api' });
    assert.equal(rOff.ok, false);
    assert.equal(rOff.blocked, true);

    env.setNetMode('auto');
    const rAuto = await agent.ask('帮我综合分析一下当前区域风险', { tier: 'online_api' });
    assert.equal(rAuto.ok, false);
    assert.equal(rAuto.blocked, true);
  });

  console.log('\n=== 测试组 C：serve.ps1 /api/agent/* 安全网关与 Mock 本地模型联调 ===');
  const configPath = path.join(ROOT, '.agent-config.local');
  const hadOldConfig = fs.existsSync(configPath);
  const oldConfigBackup = hadOldConfig ? fs.readFileSync(configPath) : null;

  const mockLLM = await startMockLocalLLM();
  const testPort = 18237;
  const serverBase = `http://127.0.0.1:${testPort}`;
  const psProc = spawn('powershell', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass',
    '-File', path.join(ROOT, 'serve.ps1'),
    '-Port', String(testPort),
    '-NoBrowser',
  ], {
    cwd: ROOT,
    env: Object.assign({}, process.env, { LOCAL_EARTH_QUIET: '1' }),
    stdio: 'ignore',
  });

  try {
    await waitForServer(`${serverBase}/api/app/identity`, 15000);

    await check('GET /api/agent/status 返回 200 与探测结构', async () => {
      const r = await fetch(`${serverBase}/api/agent/status`);
      assert.equal(r.status, 200);
      const j = await r.json();
      assert.equal(j.ok, true);
      assert.ok(j.config && j.detected);
    });

    await check('POST /api/agent/config 拦截非回环本地地址（SSRF 防护）', async () => {
      const r = await fetch(`${serverBase}/api/agent/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ localBaseUrl: 'http://192.168.1.99:11434/v1' }),
      });
      assert.equal(r.status, 400);
    });

    await check('POST /api/agent/config 保存本机端点与在线 Key 并返回脱敏掩码', async () => {
      const r = await fetch(`${serverBase}/api/agent/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          localBaseUrl: mockLLM.baseUrl,
          localModels: { l1: 'qwen3:1.7b', l2: 'qwen3:8b', l3: '' },
          onlineBaseUrl: 'https://api.example.invalid/v1',
          onlineModel: 'demo-cloud-model',
          apiKey: 'sk-test-1234567890abcdef',
        }),
      });
      assert.equal(r.status, 200);
      const j = await r.json();
      assert.equal(j.ok, true);
      assert.equal(j.config.hasApiKey, true);
      assert.equal(j.config.apiKeyMasked, 'sk-t****cdef');
      assert.ok(!JSON.stringify(j).includes('1234567890'), '响应不得泄露明文 API Key');
      assert.ok(j.detected.models.some((m) => m.model === 'qwen3:8b' && m.tier === 'l2'), '应自动识别并分档 mock 本地模型');
    });

    await check('POST /api/agent/chat 服务端物理锁：offline/auto 模式下请求 online 返回 HTTP 403', async () => {
      for (const mode of ['offline', 'auto']) {
        const r = await fetch(`${serverBase}/api/agent/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            target: 'online',
            netMode: mode,
            messages: [{ role: 'user', content: '测试' }],
          }),
        });
        assert.equal(r.status, 403, `netMode=${mode} 应返回 403`);
      }
    });

    await check('端到端闭环：自然语言 -> agent.js -> serve.ps1 /api/agent/chat -> Mock 本地模型 Tool Call -> GIS 执行', async () => {
      // 将 agent 内部 fetch 重定向到临时测试端口
      const origFetch = globalThis.fetch;
      globalThis.fetch = (u, opts) => origFetch(typeof u === 'string' && u.startsWith('/') ? (serverBase + u) : u, opts);
      try {
        await agent.probeStatus();
        const res = await agent.ask('帮我查一下昆明这个坐标的地形高度', { tier: 'local_l2' });
        assert.equal(res.ok, true, '端到端执行失败：' + res.reply);
        assert.equal(res.tier, 'local_l2');
        assert.equal(res.receipts.length, 1);
        assert.equal(res.receipts[0].tool, 'dem_query_height');
        assert.equal(res.receipts[0].data.heightM, 1892.4);
        assert.ok(res.reply.includes('1892.4'), '最终回复应包含工具采样结果');
      } finally {
        globalThis.fetch = origFetch;
      }
    });
  } finally {
    try { psProc.kill(); } catch (_) { /* ignore */ }
    await new Promise((r) => mockLLM.server.close(r));
    if (hadOldConfig) fs.writeFileSync(configPath, oldConfigBackup);
    else if (fs.existsSync(configPath)) fs.unlinkSync(configPath);
  }

  console.log(`\n全部通过：${passed} 项测试 100% PASS。`);
}

main().catch((err) => {
  console.error('\n[FAIL]', err);
  process.exit(1);
});
