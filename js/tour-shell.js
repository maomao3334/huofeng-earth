/*
 * Tour / 电影运镜 · 装载层（P2-4.10）
 * ---------------------------------------------------------------------------
 * 负责把「一串关键帧」变成能在地球上飞的一段动画：
 *
 *   1. 录制：把当前相机位置追加成关键帧
 *   2. 播放：按时间推进相机（用 Cesium 的 camera.setView 逐帧跟随）
 *   3. 导出：录制真实 3D 场景，导出 WebM 或内嵌视频的单文件 HTML
 *
 * 对外 API：window.LETourShell
 *   newTour() / addKeyframe(opts) / removeKeyframe(i) / clear()
 *   load(fileText) / save() / list()
 *   play() / pause() / stop() / seek(t) / getState()
 *   exportHtml(opts) / exportVideo(opts) / cancelExport()
 */
(function () {
  'use strict';

  const C = window.Cesium;
  const T = window.LETour;

  const state = {
    le: null,
    tour: null,          // {version,name,fov,keyframes:[...]}
    playing: false,
    timer: null,
    t: 0,                // 当前播放时间（秒）
    raf: null,
    startedAt: 0,
    startT: 0,
    listeners: [],
    listenersBound: false,
    exportJob: null,
  };

  function byId(id) { return document.getElementById(id); }
  function getLE() { return state.le || window.LE; }

  function toast(msg, kind, ms) {
    const le = getLE();
    if (le && le.toast) le.toast(msg, kind || 'ok', ms || 3200);
  }

  function status(msg) {
    const le = getLE();
    if (le && le.status) le.status(msg);
  }

  function emit(kind, payload) {
    state.listeners.forEach(function (fn) {
      try { fn(kind, payload); } catch (err) { console.error(err); }
    });
  }

  /* ------------------------------------------------------------------ *
   * 录制
   * ------------------------------------------------------------------ */

  function currentCamera() {
    const le = getLE();
    if (!le || !le.viewer) return null;
    const c = le.viewer.camera;
    const pos = c.positionCartographic;
    if (!pos) return null;
    return {
      lon: C.Math.toDegrees(pos.longitude),
      lat: C.Math.toDegrees(pos.latitude),
      height: Math.max(1, pos.height),
      heading: C.Math.toDegrees(c.heading),
      pitch: C.Math.toDegrees(c.pitch),
      roll: C.Math.toDegrees(c.roll),
    };
  }

  function newTour(name) {
    stop();
    state.startT = 0;
    state.tour = { version: T.VERSION, name: name || '未命名航线', keyframes: [] };
    emit('tour', { tour: state.tour });
    return state.tour;
  }

  function ensureTour() {
    if (!state.tour) newTour();
    return state.tour;
  }

  /**
   * 把当前相机位置录成关键帧。
   *
   * 【duration 的约定（重要，别改乱）】
   *   frames[i].duration = 「从第 i 帧飞到第 i+1 帧要几秒」。
   *   所以**最后一帧**的 duration 是「待定值」——
   *   它等于将来从最后一帧飞到下一站要用的秒数。
   *   录新的一站时：
   *     · 刚形成的这一段（倒数第二帧 → 新帧）用 opts.duration；
   *     · 新帧自己的 duration 设为「下一段」的待定值（默认 4 秒）。
   *   总时长 tourDuration() 只累加到倒数第二帧，所以待定值不影响总长。
   *
   * @param {object} opts {name, duration} duration = 刚录的这一段用几秒
   */
  function addKeyframe(opts) {
    opts = opts || {};
    const cam = currentCamera();
    if (!cam) { toast('无法读取当前相机位置', 'error'); return null; }
    const tour = ensureTour();
    const seg = opts.duration != null ? Number(opts.duration) : 4;
    const raw = T.buildKeyframes(tour, cam, { name: opts.name, duration: seg });
    const norm = T.normalizeTour(raw);
    if (!norm.ok) { toast('录制失败：' + norm.error, 'error'); return null; }
    const frames = norm.tour.keyframes;
    // 刚形成的这一段用 seg
    if (frames.length >= 2) frames[frames.length - 2].duration = seg;
    // 新帧自己的 duration = 下一段的待定值
    frames[frames.length - 1].duration = 4;
    state.tour = norm.tour;
    emit('tour', { tour: state.tour });
    return frames[frames.length - 1];
  }

  function removeKeyframe(i) {
    if (!state.tour) return false;
    const frames = state.tour.keyframes;
    if (i < 0 || i >= frames.length) return false;
    frames.splice(i, 1);
    // 删掉之后，新的一组末尾需要一个新的「待定值」
    // （下一段从最后一帧飞到将来新录的一站，用几秒）。
    if (frames.length) frames[frames.length - 1].duration = 4;
    emit('tour', { tour: state.tour });
    return true;
  }

  /**
   * 改某一站「飞到它要几秒」。
   * 关键帧的 duration 语义是「**到下一站**的秒数」，
   * 所以改第 i 站的时长 = 改 i→i+1 这一段。
   *
   * 最后一站没有「下一段」，但它的 duration 是**待定值** ——
   * 将来从它飞到新录的一站要用几秒。所以这里允许改最后一站，
   * 它不会计入当前总时长（tourDuration 只累加到倒数第二帧）。
   */
  function setDuration(i, seconds) {
    if (!state.tour) return false;
    const frames = state.tour.keyframes;
    if (i < 0 || i >= frames.length) return false;
    const n = Number(seconds);
    if (!isFinite(n) || n <= 0) return false;
    frames[i].duration = n;
    emit('tour', { tour: state.tour });
    return true;
  }

  function clear() {
    stop();
    state.tour = null;
    emit('tour', { tour: null });
  }

  /* ------------------------------------------------------------------ *
   * 载入 / 保存
   * ------------------------------------------------------------------ */

  function load(text) {
    const r = T.parseTour(text);
    if (!r.ok) {
      toast('航线文件读取失败：' + r.error, 'error', 5000);
      return null;
    }
    stop();
    state.startT = 0;
    state.tour = r.tour;
    if (r.tour.skipped && r.tour.skipped.length) {
      toast('已跳过 ' + r.tour.skipped.length + ' 个无效关键帧', 'error', 4500);
    }
    emit('tour', { tour: state.tour });
    toast('已载入航线：' + state.tour.name + '（' + state.tour.keyframes.length + ' 站）', 'ok', 3600);
    return state.tour;
  }

  function save() {
    if (!state.tour) return null;
    return T.serializeTour(state.tour);
  }

  /* ------------------------------------------------------------------ *
   * 播放
   * ------------------------------------------------------------------ */

  /**
   * 逐帧驱动相机。
   *
   * 【为什么不用 camera.flyTo 串起来】
   *   flyTo 是「飞过去」，每一段都要等上一段结束，而且不能中途改变节奏。
   *   电影运镜要的是**一条连续曲线**，用 setView 跟着样条走才对。
   */
  function tick() {
    if (!state.playing || !state.tour) return;
    const frames = state.tour.keyframes;
    const total = T.tourDuration(frames);
    const now = performance.now();
    const t = state.startT + (now - state.startedAt) / 1000;

    if (t >= total) {
      applyCamera(T.cameraAt(frames, total));
      stop();
      emit('time', { t: total, done: true });
      emit('play', { playing: false });
      return;
    }
    applyCamera(T.cameraAt(frames, t));
    state.t = t;
    emit('time', { t: t, done: false });
    state.raf = requestAnimationFrame(tick);
  }

  function applyCamera(c) {
    if (!c) return;
    const le = getLE();
    if (!le || !le.viewer || (typeof le.viewer.isDestroyed === 'function' && le.viewer.isDestroyed())) return;
    le.viewer.camera.setView({
      destination: C.Cartesian3.fromDegrees(c.lon, c.lat, c.height),
      orientation: {
        heading: C.Math.toRadians(c.heading),
        pitch: C.Math.toRadians(c.pitch),
        roll: C.Math.toRadians(c.roll || 0),
      },
    });
    if (le.viewer.scene && typeof le.viewer.scene.requestRender === 'function') {
      le.viewer.scene.requestRender();
    }
  }

  function play() {
    if (state.playing || state.exportJob) return;
    if (!state.tour || state.tour.keyframes.length < 2) {
      toast('航线至少需要 2 个关键帧', 'error');
      return;
    }
    const total = T.tourDuration(state.tour.keyframes);
    if (total <= 0) {
      toast('航线总时长为 0，请设置每段的秒数', 'error');
      return;
    }
    const resumeT = Number.isFinite(state.t) && state.t > 0 && state.t < total ? state.t : 0;
    state.playing = true;
    state.startedAt = performance.now();
    state.t = resumeT;
    state.startT = resumeT;
    state.raf = requestAnimationFrame(tick);
    emit('play', { playing: true });
  }

  function pause() {
    if (!state.playing) return;
    state.playing = false;
    if (state.raf) cancelAnimationFrame(state.raf);
    state.raf = null;
    emit('play', { playing: false });
  }

  function stop() {
    pause();
    state.t = 0;
    state.startT = 0;
    emit('time', { t: 0, done: false });
  }

  /** 跳到某个时间点。 */
  function seek(t) {
    if (!state.tour || state.exportJob) return null;
    const total = T.tourDuration(state.tour.keyframes);
    const tt = Math.max(0, Math.min(total, Number(t) || 0));
    state.t = tt;
    if (state.playing) {
      state.startedAt = performance.now();
      state.startT = tt;
    }
    applyCamera(T.cameraAt(state.tour.keyframes, tt));
    emit('time', { t: tt, done: false });
    return tt;
  }

  /* ------------------------------------------------------------------ *
   * 录制当前 3D 场景，并生成可离线播放的单文件 HTML
   * ------------------------------------------------------------------ */

  function waitForRenderedFrame(scene, signal, draw) {
    return new Promise(function (resolve, reject) {
      if (signal.aborted) { reject(signal.reason); return; }
      let timer;
      const remove = scene.postRender.addEventListener(function () {
        try { finish(null, draw ? draw() : null); }
        catch (err) { finish(err); }
      });
      const abort = function () { finish(signal.reason); };
      function finish(err, value) {
        remove();
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        if (err) reject(err);
        else resolve(value);
      }
      signal.addEventListener('abort', abort, { once: true });
      timer = setTimeout(function () { finish(new Error('地图停止渲染，无法继续录制')); }, 8000);
      scene.requestRender();
    });
  }

  function cancelExport(message) {
    if (!state.exportJob) return;
    state.exportJob.abort(new DOMException(message || '已取消导出', 'AbortError'));
  }

  // Chromium 的流式 WebM 默认没有 Duration，导致进度条没有终点。
  // 只处理无 SeekHead、未知 Segment 长度的录制头，已写时长及别的布局保持原样。
  async function addRecordingDuration(blob, elapsedMs) {
    if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return blob;
    const bytes = new Uint8Array(await blob.slice(0, 8192).arrayBuffer());
    function vint(at, max, keepMarker) {
      let mark = 128, len = 1;
      if (!bytes[at]) return null;
      while (!(bytes[at] & mark)) { mark >>= 1; len++; }
      if (len > max || at + len > bytes.length) return null;
      let value = keepMarker ? bytes[at] : bytes[at] & (mark - 1);
      let unknown = !keepMarker && value === mark - 1;
      for (let i = 1; i < len; i++) {
        value = value * 256 + bytes[at + i];
        unknown = unknown && bytes[at + i] === 255;
      }
      return { len: len, value: unknown ? null : value };
    }
    function element(at) {
      const id = vint(at, 4, true);
      const size = id && vint(at + id.len, 8, false);
      if (!size || (size.value !== null && !Number.isSafeInteger(size.value))) return null;
      const data = at + id.len + size.len;
      return { id: id.value, sizeAt: at + id.len, data: data, end: size.value === null ? null : data + size.value };
    }
    const ebml = element(0);
    if (!ebml || ebml.id !== 0x1a45dfa3 || ebml.end === null) return blob;
    const segment = element(ebml.end);
    if (!segment || segment.id !== 0x18538067 || segment.end !== null) return blob;
    const info = element(segment.data);
    if (!info || info.id !== 0x1549a966 || info.end === null || info.end > bytes.length) return blob;
    const tracks = element(info.end);
    const cluster = tracks && tracks.end !== null && element(tracks.end);
    if (!tracks || tracks.id !== 0x1654ae6b || !cluster || cluster.id !== 0x1f43b675 || cluster.end !== null) return blob;
    let scale = 1000000;
    for (let at = info.data; at < info.end;) {
      const e = element(at);
      if (!e || e.end === null || e.end > info.end || e.id === 0x4489 || e.id === 0xbf) return blob;
      if (e.id === 0x2ad7b1) {
        scale = 0;
        for (let i = e.data; i < e.end; i++) scale = scale * 256 + bytes[i];
        if (!Number.isSafeInteger(scale) || scale <= 0) return blob;
      }
      at = e.end;
    }
    const duration = new Uint8Array(11);
    duration.set([0x44, 0x89, 0x88]);
    new DataView(duration.buffer).setFloat64(3, elapsedMs * 1000000 / scale);
    let length = info.end - info.data + duration.length;
    let width = 1;
    while (length >= Math.pow(2, 7 * width) - 1) width++;
    const size = new Uint8Array(width);
    for (let i = width - 1; i >= 0; i--) { size[i] = length & 255; length >>= 8; }
    size[0] |= 128 >> (width - 1);
    return new Blob([blob.slice(0, info.sizeAt), size, blob.slice(info.data, info.end), duration,
      blob.slice(info.end)], { type: blob.type });
  }

  async function exportVideo(opts) {
    opts = opts || {};
    if (state.exportJob) throw new Error('已有运镜正在导出');
    if (!state.tour || state.tour.keyframes.length < 2) throw new Error('航线至少需要 2 个关键帧才能导出');
    const frames = state.tour.keyframes.map(function (k) { return Object.assign({}, k); });
    const title = opts.title || state.tour.name || '我的航线';
    const duration = T.tourDuration(frames);
    if (!Number.isFinite(duration) || duration <= 0) throw new Error('请设置有效的航线时长');
    if (opts.forHtml && duration > 180) throw new Error('HTML 播放器最多嵌入 3 分钟视频；长航线请导出 WebM');
    const controller = new AbortController();
    const signal = controller.signal;
    const viewer = (getLE() || {}).viewer;
    if (!viewer || viewer.scene.mode !== C.SceneMode.SCENE3D) throw new Error('请切换到 3D 视图后再导出');
    if (document.hidden) throw new Error('请保持地图页面在前台后再导出');
    const scene = viewer.scene;
    const camera = viewer.camera;
    const input = scene.screenSpaceCameraController;
    const source = scene.canvas;
    const capture = document.createElement('canvas');
    const maxEdge = Math.min(1, 1280 / source.width, 720 / source.height);
    capture.width = Math.trunc(source.width * maxEdge / 2) * 2;
    capture.height = Math.trunc(source.height * maxEdge / 2) * 2;
    if (!capture.width || !capture.height) throw new Error('地图画布尚未就绪');
    const ctx = capture.getContext('2d', { alpha: false });
    if (!ctx || !capture.captureStream || !window.MediaRecorder) throw new Error('当前浏览器不支持运镜录制，请使用 Edge 或 Chrome');
    const mime = ['video/webm;codecs=vp8', 'video/webm'].find(function (type) {
      return MediaRecorder.isTypeSupported(type);
    });
    if (!mime) throw new Error('当前浏览器不支持 WebM 编码，请使用 Edge 或 Chrome');

    const original = {
      destination: C.Cartesian3.clone(camera.positionWC),
      orientation: { direction: C.Cartesian3.clone(camera.directionWC), up: C.Cartesian3.clone(camera.upWC) },
    };
    const inputWasEnabled = input ? input.enableInputs : false;
    let stream, recorder, recorded;
    const keepVisible = function () { if (document.hidden) cancelExport('页面已切到后台，录制已取消'); };
    const progress = typeof opts.onProgress === 'function' ? opts.onProgress : function () {};
    function drawScene() { ctx.drawImage(source, 0, 0, capture.width, capture.height); }
    state.exportJob = controller;
    document.addEventListener('visibilitychange', keepVisible);
    try {
      pause();
      camera.cancelFlight();
      if (input) input.enableInputs = false;
      progress('loading', 0);
      applyCamera(T.cameraAt(frames, 0));
      // 至少渲染两帧，给首个镜头的影像与地形留出加载时间。
      const readyBy = performance.now() + 8000;
      await waitForRenderedFrame(scene, signal);
      do {
        await waitForRenderedFrame(scene, signal, drawScene);
      } while (scene.globe && !scene.globe.tilesLoaded && performance.now() < readyBy);
      signal.throwIfAborted();
      stream = capture.captureStream(30);
      recorder = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 4500000 });
      let bytes = 0;
      recorded = new Promise(function (resolve, reject) {
        const chunks = [];
        recorder.ondataavailable = function (event) {
          if (!event.data.size) return;
          bytes += event.data.size;
          if (opts.forHtml && bytes > 100 * 1024 * 1024) {
            controller.abort(new Error('录制体积超过 HTML 播放器上限，请直接导出 WebM'));
            reject(signal.reason);
            return;
          }
          chunks.push(event.data);
        };
        recorder.onerror = function (event) {
          const err = event.error || new Error('视频编码失败');
          controller.abort(err);
          reject(err);
        };
        recorder.onstop = function () {
          resolve(new Blob(chunks, { type: 'video/webm' }));
        };
      });
      // 编码器可能在帧循环未结束时异步报错。
      recorded.catch(function () {});
      recorder.start(1000);
      const start = performance.now();
      let lastUpdate = -1;
      while (true) {
        const t = Math.min(duration, (performance.now() - start) / 1000);
        applyCamera(T.cameraAt(frames, t));
        await waitForRenderedFrame(scene, signal, drawScene);
        if (t === duration || t - lastUpdate >= 0.25) {
          progress('recording', t / duration);
          lastUpdate = t;
        }
        if (t === duration) break;
      }
      // 让采集流有时间提交最后一帧，再结束编码。
      const tail = performance.now() + 1000 / 30;
      while (performance.now() < tail) await waitForRenderedFrame(scene, signal);
      progress('encoding', 1);
      recorder.stop();
      const recordedMs = performance.now() - start;
      let finishTimer;
      let blob;
      try {
        blob = await Promise.race([recorded, new Promise(function (_resolve, reject) {
          finishTimer = setTimeout(function () { reject(new Error('视频编码未能完成')); }, 8000);
        })]);
      } finally {
        clearTimeout(finishTimer);
      }
      signal.throwIfAborted();
      if (!blob.size) throw new Error('浏览器没有录到视频帧');
      blob = await addRecordingDuration(blob, recordedMs);
      signal.throwIfAborted();
      return { blob: blob, title: title, duration: duration };
    } finally {
      try {
        if (recorder && recorder.state !== 'inactive') recorder.stop();
      } catch (_) {}
      if (stream) stream.getTracks().forEach(function (track) { track.stop(); });
      document.removeEventListener('visibilitychange', keepVisible);
      state.exportJob = null;
      if (input) input.enableInputs = inputWasEnabled;
      if (typeof viewer.isDestroyed !== 'function' || !viewer.isDestroyed()) {
        camera.setView(original);
        scene.requestRender();
      }
    }
  }

  async function exportHtml(opts) {
    const result = await exportVideo(Object.assign({}, opts, { forHtml: true }));
    const url = await new Promise(function (resolve, reject) {
      const reader = new FileReader();
      reader.onload = function () { resolve(reader.result); };
      reader.onerror = function () { reject(new Error('无法封装 HTML 视频')); };
      reader.readAsDataURL(result.blob);
    });
    if (typeof url !== 'string' || !/^data:video\//i.test(url)) {
      throw new Error('无法封装 HTML 视频');
    }
    const title = escapeHtml(result.title);
    const html = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
      '<meta name="viewport" content="width=device-width,initial-scale=1">' +
      '<title>' + title + ' · 电影运镜</title><style>' +
      'body{margin:0;min-height:100vh;display:grid;grid-template-rows:auto 1fr;gap:12px;box-sizing:border-box;' +
      'padding:16px;background:#0a1018;color:#e9f0f8;font:15px system-ui,sans-serif}' +
      'h1{margin:0;font-size:18px}video{width:100%;height:100%;min-height:0;object-fit:contain;background:#000}' +
      '</style></head><body><h1>' + title + '</h1>' +
      '<video controls playsinline preload="metadata" src="' + escapeHtml(url) + '">请用支持 WebM 的浏览器打开。</video></body></html>';
    return { html: html, bytes: new Blob([html]).size, duration: result.duration };
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (ch) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch];
    });
  }

  /* ------------------------------------------------------------------ *
   * 状态
   * ------------------------------------------------------------------ */

  function getState() {
    const tour = state.tour;
    const total = tour ? T.tourDuration(tour.keyframes) : 0;
    return {
      hasTour: !!tour,
      name: tour ? tour.name : null,
      count: tour ? tour.keyframes.length : 0,
      duration: total,
      playing: state.playing,
      t: state.t,
      fov: tour && tour.fov != null ? tour.fov : null,
      keyframes: tour ? tour.keyframes.map(function (k) {
        return { name: k.name, lon: k.lon, lat: k.lat, height: k.height,
                 heading: k.heading, pitch: k.pitch, roll: k.roll || 0,
                 duration: k.duration };
      }) : [],
    };
  }

  function init(le) {
    state.le = le || window.LE;
    if (state.listenersBound) return;
    state.listenersBound = true;
    // 【不要在这里再订阅自己的 on】
    //   state.listeners 就是 emit 的分发目标；在 init 里再 shell.on(...) 注册一个
    //   转发函数，等于让 emit('tour') 调用自己 → 无限递归 → 爆栈。
    //   事件本来就由本模块的 emit 发出，界面直接订阅即可。
  }

  window.LETourShell = {
    init: init,
    newTour: newTour,
    addKeyframe: addKeyframe,
    removeKeyframe: removeKeyframe,
    setDuration: setDuration,
    clear: clear,
    load: load,
    save: save,
    play: play,
    pause: pause,
    stop: stop,
    seek: seek,
    exportHtml: exportHtml,
    exportVideo: exportVideo,
    cancelExport: cancelExport,
    currentCamera: currentCamera,
    getState: getState,
    on: function (fn) { state.listeners.push(fn); return fn; },
    off: function (fn) {
      const i = state.listeners.indexOf(fn);
      if (i >= 0) state.listeners.splice(i, 1);
    },
  };

  if (window.LE && window.LE.viewer) init(window.LE);
  else document.addEventListener('local-earth-ready', function (ev) {
    init((ev && ev.detail) || window.LE);
  }, { once: true });
})();
