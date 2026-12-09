/*
 * 多版本 / 多格式影像与离线瓦片包导入引擎（js/imagery-formats.js）
 * ---------------------------------------------------------------------------
 * 职责：纯离线、零外部进程，在浏览器内统一识别、解码、重投影并挂载多版本影像与瓦片包：
 *   1. 多版本 GeoTIFF / BigTIFF（Classic LE/BE + BigTIFF LE/BE + Overviews 金字塔 +
 *      投影坐标系自动逆投影 + 自定义 32767 GeoKeys + 6 参数旋转仿射 + 多点 Tiepoints +
 *      World File / .aux.xml / 内嵌 Tag 50844 RPC / 调色板 ColorMap / YCbCr-CMYK /
 *      RGBA vs 4波段多光谱自动判别 / GDAL_NODATA 透明）
 *   2. PEK 多版本影像/瓦片容器（魔数自适应嗅探：SQLite 瓦片库 / ZIP 瓦片包 /
 *      ArcGIS Compact Cache V1 & V2 / PMTiles / GeoTIFF / ERDAS HFA / PEK1 二进制头 /
 *      配准图像 / Adobe 音频波形缓存精准鉴别）
 *   3. 离线瓦片包直读（.mbtiles / .gpkg 栅格瓦片与 2D 网格覆盖 / .tpk V1 / .tpkx V2 /
 *      .pmtiles v2 & v3 / .sqlitedb RMaps & BigPlanet / .zip / 整文件夹 XYZ-TMS-Bundle）
 *   4. 专业遥感与科学栅格（ENVI .hdr+栅格 / ERDAS IMAGINE HFA .img / Esri BIL-BIP-BSQ-FLT /
 *      SRTM .hgt & .hgt.gz / Surfer Grid .grd DSAA-DSBB-DSRB / USGS .dem / GDAL .vrt /
 *      PCIDSK .pix / GeoJP2-GMLJP2 .jp2 / PNG-JPG-WebP-BMP-GIF + WorldFile-.tab-.map-.aux.xml）
 *   5. KML / KMZ GroundOverlay 地面叠加影像提取
 *
 * 导出：window.LEImageryFormats
 */
(function () {
  'use strict';

  const C = window.Cesium;

  /* ================================================================== *
   * 扩展名集合、旁挂归组与魔数嗅探
   * ================================================================== */

  const IMAGERY_EXT = new Set([
    'tif', 'tiff', 'gtiff',
    'pek', 'tpk', 'tpkx', 'mbtiles', 'pmtiles', 'sqlitedb', 'db', 'rmap', 'ovmap', 'pak', 'pkg',
    'img', 'dat', 'bsq', 'bil', 'bip', 'flt', 'grd', 'dem', 'hgt', 'vrt', 'pix', 'jp2', 'j2k',
    'png', 'jpg', 'jpeg', 'webp', 'bmp', 'gif', 'pgm', 'ppm', 'pnm',
  ]);

  const PACKAGE_EXT = new Set([
    'pek', 'tpk', 'tpkx', 'mbtiles', 'pmtiles', 'sqlitedb', 'db', 'rmap', 'ovmap', 'pak', 'pkg', 'zip',
  ]);

  const WORLD_FILE_EXT = new Set([
    'tfw', 'tifw', 'tiffw', 'jgw', 'jpgw', 'jpegw', 'pgw', 'pngw',
    'bpw', 'gfw', 'webpw', 'j2w', 'wld', 'blw', 'flw', 'pekw', 'sdw', 'bqw',
  ]);

  const IMAGERY_SIDECAR_EXT = new Set([
    ...WORLD_FILE_EXT,
    'rpb', 'rpc', 'prj', 'aux', 'tab', 'map', 'bundlx', 'idx', 'ers', 'ovr', 'rrd', 'tfwx', 'jgwx', 'pgwx', 'enp', 'sta', 'sml',
  ]);

  function extOf(name) {
    const m = /\.([^.]+)$/.exec(String(name || '').toLowerCase());
    return m ? m[1] : '';
  }

  function baseNameOf(name) {
    return String(name || '').replace(/\.[^.]+$/, '');
  }

  function dirAndFile(file) {
    const raw = (file && (file.webkitRelativePath || file.relativePath || file.name)) || '';
    const norm = String(raw).replace(/\\/g, '/');
    const idx = norm.lastIndexOf('/');
    return {
      full: norm,
      dir: idx >= 0 ? norm.slice(0, idx) : '',
      fileName: idx >= 0 ? norm.slice(idx + 1) : norm,
    };
  }

  /**
   * 复合旁挂文件名归一化：
   *   foo.tif.aux.xml / foo.aux.xml → { isSidecar: true, base: 'foo', key: 'aux.xml' }
   *   foo_rpc.txt / foo-rpc.txt / foo.rpc.txt / foo_rpb.txt → { isSidecar: true, base: 'foo', key: 'rpc' }
   *   foo.tif.ovr / foo.tif.rrd → { isSidecar: true, base: 'foo', key: 'ovr' }
   *   foo.hgt.gz → { isSidecar: false, base: 'foo', ext: 'hgt.gz' }
   */
  function canonicalSidecar(fileName) {
    const name = String(fileName || '');
    const lower = name.toLowerCase();

    if (/\.aux\.xml$/i.test(lower)) {
      let base = name.slice(0, -8);
      // 去掉主文件扩展名（如 dom.tif.aux.xml → dom）
      const m = /^(.+)\.([a-z0-9]{2,6})$/i.exec(base);
      if (m && (IMAGERY_EXT.has(m[2].toLowerCase()) || m[2].toLowerCase() === 'asc')) {
        base = m[1];
      }
      return { isSidecar: true, base: base, key: 'aux.xml' };
    }
    if (/\.xml\.aux\.xml$/i.test(lower)) {
      return { isSidecar: true, base: name.replace(/\.xml\.aux\.xml$/i, ''), key: 'aux.xml' };
    }
    if (/(?:_rpc|-rpc|\.rpc|_rpb|-rpb)\.txt$/i.test(lower)) {
      const base = name.replace(/(?:_rpc|-rpc|\.rpc|_rpb|-rpb)\.txt$/i, '');
      return { isSidecar: true, base: base, key: 'rpc' };
    }
    if (/\.(?:ovr|rrd|pyramid)$/i.test(lower)) {
      let base = name.replace(/\.(?:ovr|rrd|pyramid)$/i, '');
      const m = /^(.+)\.([a-z0-9]{2,6})$/i.exec(base);
      if (m && IMAGERY_EXT.has(m[2].toLowerCase())) base = m[1];
      return { isSidecar: true, base: base, key: 'ovr' };
    }
    if (/\.hgt\.gz$/i.test(lower)) {
      return { isSidecar: false, base: name.slice(0, -7), ext: 'hgt.gz' };
    }
    const ext = extOf(lower);
    if (IMAGERY_SIDECAR_EXT.has(ext)) {
      const key = WORLD_FILE_EXT.has(ext) ? 'wld' : ext;
      return { isSidecar: true, base: baseNameOf(name), key: key, rawExt: ext };
    }
    return { isSidecar: false, base: baseNameOf(name), ext: ext };
  }

  function isFiniteNum(v) {
    return typeof v === 'number' && isFinite(v);
  }

  function clamp(v, lo, hi) {
    return v < lo ? lo : (v > hi ? hi : v);
  }

  async function readHead(file, len) {
    const n = Math.min(file.size || 0, len || 64);
    const buf = await file.slice(0, n).arrayBuffer();
    return new Uint8Array(buf);
  }

  async function readText(file) {
    if (!file) return null;
    if (typeof file === 'string') return file;
    try {
      const buf = new Uint8Array(await file.arrayBuffer());
      const utf8 = new TextDecoder('utf-8', { fatal: false }).decode(buf);
      if (utf8.indexOf('\uFFFD') >= 0) {
        try {
          const gbk = new TextDecoder('gbk', { fatal: false }).decode(buf);
          if (gbk.indexOf('\uFFFD') < 0) return gbk;
        } catch (_) { /* ignore */ }
      }
      return utf8;
    } catch (_) {
      return typeof file.text === 'function' ? file.text() : null;
    }
  }

  function asciiAt(u8, start, len) {
    let s = '';
    const end = Math.min(u8.length, start + len);
    for (let i = start; i < end; i++) s += String.fromCharCode(u8[i]);
    return s;
  }

  /**
   * 依据文件头部字节判断真实二进制格式（魔数优先于扩展名）。
   */
  function sniffMagic(u8) {
    if (!u8 || u8.length < 4) return 'unknown';
    if (u8[0] === 0x49 && u8[1] === 0x49 && u8[2] === 0x2A && u8[3] === 0x00) return 'tiff-le';
    if (u8[0] === 0x4D && u8[1] === 0x4D && u8[2] === 0x00 && u8[3] === 0x2A) return 'tiff-be';
    if (u8[0] === 0x49 && u8[1] === 0x49 && u8[2] === 0x2B && u8[3] === 0x00) return 'bigtiff-le';
    if (u8[0] === 0x4D && u8[1] === 0x4D && u8[2] === 0x00 && u8[3] === 0x2B) return 'bigtiff-be';
    if (u8.length >= 15 && asciiAt(u8, 0, 15) === 'SQLite format 3') return 'sqlite';
    if (u8[0] === 0x50 && u8[1] === 0x4B && (u8[2] === 0x03 || u8[2] === 0x05 || u8[2] === 0x07)) return 'zip';
    if (u8.length >= 8 && asciiAt(u8, 0, 7) === 'PMTiles' && u8[7] === 3) return 'pmtiles-v3';
    if (u8.length >= 4 && u8[0] === 0x50 && u8[1] === 0x4D && u8[2] === 0x02 && u8[3] === 0x00) return 'pmtiles-v2';
    if (u8.length >= 15 && asciiAt(u8, 0, 15) === 'EHFA_HEADER_TAG') return 'erdas-hfa';
    const head4 = asciiAt(u8, 0, 4);
    if (head4 === 'DSAA') return 'surfer-ascii';
    if (head4 === 'DSBB') return 'surfer-6';
    if (head4 === 'DSRB') return 'surfer-7';
    if (head4 === 'PEK1' || head4 === 'PEK2' || head4 === 'PEKP' || head4 === 'PEK\0') return 'pek-bin';
    if (head4 === 'DDB ' || (u8.length >= 8 && asciiAt(u8, 0, 6) === 'PCIDSK')) return 'pcidsk';
    if (u8[0] === 0x89 && u8[1] === 0x50 && u8[2] === 0x4E && u8[3] === 0x47) return 'png';
    if (u8[0] === 0xFF && u8[1] === 0xD8 && u8[2] === 0xFF) return 'jpeg';
    if (u8.length >= 12 && head4 === 'RIFF' && asciiAt(u8, 8, 4) === 'WEBP') return 'webp';
    if (u8[0] === 0x42 && u8[1] === 0x4D) return 'bmp';
    if (head4 === 'GIF8') return 'gif';
    if (u8.length >= 12 && u8[0] === 0x00 && u8[1] === 0x00 && u8[2] === 0x00 && u8[3] === 0x0C &&
        asciiAt(u8, 4, 4) === 'jP  ') return 'jp2';
    if (u8[0] === 0xFF && u8[1] === 0x4F && u8[2] === 0xFF && u8[3] === 0x51) return 'jp2';
    if (u8[0] === 0x1F && u8[1] === 0x8B) return 'gzip';
    if (u8[0] === 0x50 && (u8[1] === 0x32 || u8[1] === 0x33 || u8[1] === 0x35 || u8[1] === 0x36)) return 'netpbm';
    return 'unknown';
  }

  function isTiffMagic(magic) {
    return magic === 'tiff-le' || magic === 'tiff-be' || magic === 'bigtiff-le' || magic === 'bigtiff-be';
  }

  function isBrowserImageMagic(magic) {
    return magic === 'png' || magic === 'jpeg' || magic === 'webp' || magic === 'bmp' || magic === 'gif';
  }

  /* ================================================================== *
   * 坐标系、仿射变换与多种地理配准旁挂解析
   * ================================================================== */

  function parseWorldFile(text) {
    if (!text) return null;
    const nums = String(text).trim().split(/\s+/).map(Number).filter(isFiniteNum);
    if (nums.length < 6) return null;
    const A = nums[0], D = nums[1], B = nums[2], E = nums[3], C0 = nums[4], F0 = nums[5];
    if (Math.abs(A * E - B * D) < 1e-24) return null;
    // World File 的 (C0, F0) 是左上角像元中心，换算成左上角像元角点
    return [C0 - 0.5 * (A + B), A, B, F0 - 0.5 * (D + E), D, E];
  }

  function parseAuxXml(text) {
    if (!text) return null;
    const out = { srs: null, geoTransform: null, nodata: null, rpc: null, histMin: null, histGap: false, bandStats: null };
    const srsM = /<SRS[^>]*>([\s\S]*?)<\/SRS>/i.exec(text);
    if (srsM && srsM[1].trim()) out.srs = srsM[1].trim().replace(/&quot;/g, '"').replace(/&amp;/g, '&');
    const gtM = /<GeoTransform[^>]*>([\s\S]*?)<\/GeoTransform>/i.exec(text);
    if (gtM) {
      const nums = gtM[1].trim().split(/[,\s]+/).map(Number).filter(isFiniteNum);
      if (nums.length >= 6) out.geoTransform = nums.slice(0, 6);
    }
    const ndM = /<NoDataValue[^>]*>([^<]+)<\/NoDataValue>/i.exec(text);
    if (ndM) {
      const v = Number(ndM[1].trim());
      if (isFiniteNum(v)) out.nodata = v;
    }
    const hmM = /<HistMin[^>]*>([^<]+)<\/HistMin>/i.exec(text);
    if (hmM) {
      const v = Number(hmM[1].trim());
      if (isFiniteNum(v)) out.histMin = v;
    }
    const hcM = /<HistCounts[^>]*>([^<]+)<\/HistCounts>/i.exec(text);
    if (hcM && out.histMin != null) {
      const counts = hcM[1].trim().split('|').map(Number);
      if (counts.length >= 10 && counts[0] > 0) {
        let zeroRun = 0;
        for (let k = 1; k < Math.min(counts.length, 32); k++) {
          if (counts[k] === 0) zeroRun++;
          else break;
        }
        if (zeroRun >= 5) out.histGap = true;
      }
    }
    // 提取各波段精确直方图与统计元数据（供流式渲染零开销全局色彩拉伸）
    const bandRe = /<PAMRasterBand\b[^>]*band=["'](\d+)["'][^>]*>([\s\S]*?)<\/PAMRasterBand>/gi;
    let bm;
    const bandStats = {};
    let bandCount = 0;
    while ((bm = bandRe.exec(text)) !== null) {
      const bIdx = parseInt(bm[1], 10) - 1;
      if (bIdx < 0) continue;
      const body = bm[2];
      const st = {};
      const bMinM = /<HistMin[^>]*>([^<]+)<\/HistMin>/i.exec(body);
      const bMaxM = /<HistMax[^>]*>([^<]+)<\/HistMax>/i.exec(body);
      const bCntM = /<HistCounts[^>]*>([^<]+)<\/HistCounts>/i.exec(body);
      if (bMinM && bMaxM && bCntM) {
        const hMin = Number(bMinM[1].trim());
        const hMax = Number(bMaxM[1].trim());
        const cnts = bCntM[1].trim().split('|').map(Number);
        if (isFiniteNum(hMin) && isFiniteNum(hMax) && hMax > hMin && cnts.length >= 8) {
          let total = 0;
          for (let k = 0; k < cnts.length; k++) {
            if (isFiniteNum(cnts[k]) && cnts[k] > 0) total += cnts[k];
          }
          if (total > 0) {
            const pctAt = (q) => {
              const target = total * q;
              let acc = 0;
              for (let k = 0; k < cnts.length; k++) {
                const c = isFiniteNum(cnts[k]) && cnts[k] > 0 ? cnts[k] : 0;
                acc += c;
                if (acc >= target) {
                  return hMin + ((k + 0.5) / cnts.length) * (hMax - hMin);
                }
              }
              return hMax;
            };
            st.p05 = pctAt(0.005);
            st.p2 = pctAt(0.02);
            st.p50 = pctAt(0.50);
            st.p98 = pctAt(0.98);
            st.p995 = pctAt(0.995);
            st.min = hMin;
            st.max = hMax;
          }
        }
      }
      const statMap = {
        STATISTICS_MINIMUM: 'min',
        STATISTICS_MAXIMUM: 'max',
        STATISTICS_MEAN: 'mean',
        STATISTICS_STDDEV: 'stddev',
      };
      for (const key in statMap) {
        const m = new RegExp('<MDI\\s+key=["\']' + key + '["\'][^>]*>([^<]+)<\\/MDI>', 'i').exec(body);
        if (m) {
          const v = Number(m[1].trim());
          if (isFiniteNum(v)) st[statMap[key]] = v;
        }
      }
      if (st.p50 != null || st.mean != null) {
        bandStats[bIdx] = st;
        bandCount++;
      }
    }
    if (bandCount > 0) out.bandStats = bandStats;
    if (window.LERpc && /LINE_OFF/i.test(text)) {
      out.rpc = window.LERpc.parse(text);
    }
    return out;
  }

  /**
   * 最小二乘法由 >=3 个控制点 [{px, py, x, y}] 拟合 6 参数仿射变换。
   */
  function fitAffineFromGcps(gcps) {
    if (!gcps || gcps.length < 3) return null;
    // 解正规方程 A^T A c = A^T b，未知数 [c0, c1, c2] 对应 1, px, py
    const m = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    const bx = [0, 0, 0];
    const by = [0, 0, 0];
    for (const g of gcps) {
      const v = [1, g.px, g.py];
      for (let r = 0; r < 3; r++) {
        for (let c = 0; c < 3; c++) m[r][c] += v[r] * v[c];
        bx[r] += v[r] * g.x;
        by[r] += v[r] * g.y;
      }
    }
    const solve3 = (A, b) => {
      const M = A.map((row, i) => row.concat([b[i]]));
      for (let i = 0; i < 3; i++) {
        let piv = i;
        for (let r = i + 1; r < 3; r++) {
          if (Math.abs(M[r][i]) > Math.abs(M[piv][i])) piv = r;
        }
        if (Math.abs(M[piv][i]) < 1e-18) return null;
        if (piv !== i) { const tmp = M[i]; M[i] = M[piv]; M[piv] = tmp; }
        const div = M[i][i];
        for (let c = i; c < 4; c++) M[i][c] /= div;
        for (let r = 0; r < 3; r++) {
          if (r === i) continue;
          const f = M[r][i];
          for (let c = i; c < 4; c++) M[r][c] -= f * M[i][c];
        }
      }
      return [M[0][3], M[1][3], M[2][3]];
    };
    const cx = solve3(m, bx);
    const cy = solve3(m, by);
    if (!cx || !cy) return null;
    if (Math.abs(cx[1] * cy[2] - cx[2] * cy[1]) < 1e-24) return null;
    return [cx[0], cx[1], cx[2], cy[0], cy[1], cy[2]];
  }

  /** 解析 MapInfo .tab 栅格配准文件。 */
  function parseMapInfoTab(text) {
    if (!text) return null;
    const gcps = [];
    const re = /\(\s*([-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)\s*,\s*([-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)\s*\)\s*\(\s*([-+]?\d+(?:\.\d+)?)\s*,\s*([-+]?\d+(?:\.\d+)?)\s*\)\s*Label/gi;
    let m;
    while ((m = re.exec(text)) !== null) {
      gcps.push({ x: Number(m[1]), y: Number(m[2]), px: Number(m[3]), py: Number(m[4]) });
    }
    const gt = fitAffineFromGcps(gcps);
    if (!gt) return null;
    let crsText = null;
    if (/CoordSys\s+Earth\s+Projection\s+1\b/i.test(text)) crsText = 'EPSG:4326';
    else if (/CoordSys\s+Earth\s+Projection\s+10\b/i.test(text)) crsText = 'EPSG:3857';
    return { geoTransform: gt, crsText: crsText, source: 'MapInfo .tab 配准' };
  }

  /** 解析 OziExplorer .map 栅格配准文件。 */
  function parseOziMap(text, width, height) {
    if (!text) return null;
    const gcps = [];
    const lines = String(text).split(/\r?\n/);
    for (const line of lines) {
      const m = /^Point\d+\s*,\s*xy\s*,\s*([-+]?\d+(?:\.\d+)?)\s*,\s*([-+]?\d+(?:\.\d+)?)\s*,\s*in\s*,\s*deg\s*,\s*(\d+)\s*,\s*([\d.]+)\s*,\s*([NS])\s*,\s*(\d+)\s*,\s*([\d.]+)\s*,\s*([EW])/i.exec(line.trim());
      if (m) {
        let lat = Number(m[3]) + Number(m[4]) / 60;
        if (m[5].toUpperCase() === 'S') lat = -lat;
        let lon = Number(m[6]) + Number(m[7]) / 60;
        if (m[8].toUpperCase() === 'W') lon = -lon;
        gcps.push({ px: Number(m[1]), py: Number(m[2]), x: lon, y: lat });
      }
    }
    if (gcps.length >= 3) {
      const gt = fitAffineFromGcps(gcps);
      if (gt) return { geoTransform: gt, crsText: 'EPSG:4326', source: 'OziExplorer .map 配准' };
    }
    // 回退 MMPLL 四角
    const pts = [];
    for (const line of lines) {
      const m = /^MMPLL\s*,\s*(\d+)\s*,\s*([-+]?\d+(?:\.\d+)?)\s*,\s*([-+]?\d+(?:\.\d+)?)/i.exec(line.trim());
      if (m) pts.push({ idx: Number(m[1]), lon: Number(m[2]), lat: Number(m[3]) });
    }
    if (pts.length >= 4 && width && height) {
      const lons = pts.map((p) => p.lon);
      const lats = pts.map((p) => p.lat);
      const west = Math.min(...lons), east = Math.max(...lons);
      const south = Math.min(...lats), north = Math.max(...lats);
      return {
        geoTransform: [west, (east - west) / width, 0, north, 0, -(north - south) / height],
        crsText: 'EPSG:4326',
        source: 'OziExplorer .map 四角范围',
      };
    }
    return null;
  }

  /** 从文件名解析 SRTM HGT 或四至经纬度约定。 */
  function boundsFromFileName(name) {
    const s = String(name || '');
    const hgtM = /(?:^|[^A-Za-z])([NS])(\d{1,2})([EW])(\d{1,3})(?:[^0-9]|$)/i.exec(s);
    if (hgtM) {
      let lat = parseInt(hgtM[2], 10);
      if (hgtM[1].toUpperCase() === 'S') lat = -lat;
      let lon = parseInt(hgtM[4], 10);
      if (hgtM[3].toUpperCase() === 'W') lon = -lon;
      if (lat >= -90 && lat < 90 && lon >= -180 && lon < 180) {
        return { west: lon, south: lat, east: lon + 1, north: lat + 1, source: '文件名行列号（' + hgtM[0].trim() + '）' };
      }
    }
    const bboxM = /_(-?\d+(?:\.\d+)?)_(-?\d+(?:\.\d+)?)_(-?\d+(?:\.\d+)?)_(-?\d+(?:\.\d+)?)(?:\.|$)/.exec(s);
    if (bboxM) {
      const w = Number(bboxM[1]), so = Number(bboxM[2]), e = Number(bboxM[3]), n = Number(bboxM[4]);
      if (Math.abs(w) <= 180 && Math.abs(e) <= 180 && Math.abs(so) <= 90 && Math.abs(n) <= 90 && e > w && n > so) {
        return { west: w, south: so, east: e, north: n, source: '文件名四至范围' };
      }
    }
    return null;
  }

  /**
   * 从 GeoTIFF GeoKeys 解析坐标系（含自定义 ProjectedCSTypeGeoKey = 32767）。
   */
  function crsFromGeoKeys(keys, prjText) {
    const LP = window.LEProj;
    if (!LP) return null;
    if (prjText) {
      const c = LP.parse(prjText);
      if (c && c.ok) return { crs: c, raw: prjText, label: c.name || '自定义投影' };
    }
    if (!keys) return null;

    const pcs = keys.ProjectedCSTypeGeoKey;
    const gcs = keys.GeographicTypeGeoKey;
    if (pcs && pcs !== 32767) {
      const c = LP.parse('EPSG:' + pcs);
      if (c && c.ok) return { crs: c, raw: 'EPSG:' + pcs, label: c.name || ('EPSG:' + pcs) };
    }
    if ((!pcs || pcs === 32767) && keys.GTModelTypeGeoKey === 2 && gcs && gcs !== 32767) {
      const c = LP.parse('EPSG:' + gcs);
      if (c && c.ok) return { crs: c, raw: 'EPSG:' + gcs, label: c.name || ('EPSG:' + gcs) };
    }

    // 自定义投影（32767）：先试 Citation 文本，再按 GeoKeys 拼 PROJ 字符串
    const cite = String(keys.PCSCitationGeoKey || keys.GTCitationGeoKey || '').trim();
    if (cite) {
      const c = LP.parse(cite);
      if (c && c.ok) return { crs: c, raw: cite, label: c.name || cite };
    }

    const ct = keys.ProjCoordTransGeoKey;
    if (ct) {
      const parts = [];
      if (ct === 1) parts.push('+proj=tmerc');
      else if (ct === 3 || ct === 8) parts.push('+proj=lcc');
      else if (ct === 7) parts.push('+proj=merc');
      else if (ct === 11) parts.push('+proj=aea');
      else if (ct === 14 || ct === 15) parts.push('+proj=stere');
      else if (ct === 10) parts.push('+proj=laea');
      else if (ct === 17) parts.push('+proj=eqc');

      if (parts.length) {
        const lat0 = keys.ProjNatOriginLatGeoKey ?? keys.ProjCenterLatGeoKey ?? keys.ProjFalseOriginLatGeoKey ?? 0;
        const lon0 = keys.ProjNatOriginLongGeoKey ?? keys.ProjCenterLongGeoKey ?? keys.ProjFalseOriginLongGeoKey ?? 0;
        const k0 = keys.ProjScaleAtNatOriginGeoKey ?? keys.ProjScaleAtCenterGeoKey;
        const x0 = keys.ProjFalseEastingGeoKey ?? keys.ProjFalseOriginEastingGeoKey ?? 0;
        const y0 = keys.ProjFalseNorthingGeoKey ?? keys.ProjFalseOriginNorthingGeoKey ?? 0;
        parts.push('+lat_0=' + lat0, '+lon_0=' + lon0);
        if (keys.ProjStdParallel1GeoKey != null) parts.push('+lat_1=' + keys.ProjStdParallel1GeoKey);
        if (keys.ProjStdParallel2GeoKey != null) parts.push('+lat_2=' + keys.ProjStdParallel2GeoKey);
        if (k0 != null) parts.push('+k=' + k0);
        parts.push('+x_0=' + x0, '+y_0=' + y0);

        if (gcs === 4490 || gcs === 4269) parts.push('+ellps=GRS80');
        else if (gcs === 4610) parts.push('+a=6378140 +rf=298.257');
        else if (gcs === 4214) parts.push('+ellps=krass');
        else if (keys.GeogSemiMajorAxisGeoKey && keys.GeogInvFlatteningGeoKey) {
          parts.push('+a=' + keys.GeogSemiMajorAxisGeoKey, '+rf=' + keys.GeogInvFlatteningGeoKey);
        } else {
          parts.push('+ellps=WGS84');
        }

        const unit = keys.ProjLinearUnitsGeoKey;
        if (unit === 9002) parts.push('+units=ft');
        else if (unit === 9003) parts.push('+units=us-ft');
        else parts.push('+units=m');
        parts.push('+no_defs');

        const projStr = parts.join(' ');
        const c = LP.parse(projStr);
        if (c && c.ok) return { crs: c, raw: projStr, label: cite || ('自定义投影（' + parts[0] + '）') };
      }
    }

    if (gcs && gcs !== 32767) {
      const c = LP.parse('EPSG:' + gcs);
      if (c && c.ok) return { crs: c, raw: 'EPSG:' + gcs, label: c.name || ('EPSG:' + gcs) };
    }
    return null;
  }

  /**
   * 由 6 参数仿射变换 + 可选 CRS 构造统一的地理参考对象（支持旋转、投影精确逆变换）。
   */
  function buildGeoFromAffine(gt, width, height, crsEntry, sourceLabel) {
    if (!gt || gt.length < 6) return null;
    const det = gt[1] * gt[5] - gt[2] * gt[4];
    if (!isFiniteNum(det) || Math.abs(det) < 1e-24) return null;

    const crs = crsEntry && crsEntry.crs && crsEntry.crs.ok ? crsEntry.crs : null;
    const isProjected = !!(crs && !crs.geographic);
    const toLonLat = (mx, my) => {
      if (isProjected && window.LEProj) return window.LEProj.toWgs84(crs, mx, my);
      return [mx, my];
    };
    const fromLonLat = (lon, lat) => {
      if (isProjected && window.LEProj && typeof window.LEProj.fromWgs84 === 'function') {
        return window.LEProj.fromWgs84(crs, lon, lat);
      }
      return [lon, lat];
    };

    const pxToMap = (px, py) => [
      gt[0] + px * gt[1] + py * gt[2],
      gt[3] + px * gt[4] + py * gt[5],
    ];
    const mapToPx = (mx, my) => {
      const dx = mx - gt[0];
      const dy = my - gt[3];
      return [
        (gt[5] * dx - gt[2] * dy) / det,
        (-gt[4] * dx + gt[1] * dy) / det,
      ];
    };

    // 沿四边采样 32 点求 WGS84 外接矩形
    let west = Infinity, south = Infinity, east = -Infinity, north = -Infinity;
    let ok = 0;
    const N = 16;
    for (let i = 0; i <= N; i++) {
      const t = i / N;
      const samples = [
        [t * width, 0], [t * width, height],
        [0, t * height], [width, t * height],
      ];
      for (const [sx, sy] of samples) {
        const [mx, my] = pxToMap(sx, sy);
        const ll = toLonLat(mx, my);
        if (!ll || !isFiniteNum(ll[0]) || !isFiniteNum(ll[1])) continue;
        ok++;
        if (ll[0] < west) west = ll[0];
        if (ll[0] > east) east = ll[0];
        if (ll[1] < south) south = ll[1];
        if (ll[1] > north) north = ll[1];
      }
    }
    if (!ok) return null;

    const rotated = Math.abs(gt[2]) > 1e-12 || Math.abs(gt[4]) > 1e-12;
    const looksDeg = Math.abs(west) <= 180.5 && Math.abs(east) <= 180.5 &&
                     Math.abs(south) <= 90.5 && Math.abs(north) <= 90.5;
    if (!looksDeg) {
      return {
        invalidDegrees: true,
        rawBounds: [west, south, east, north],
        crsLabel: crsEntry ? crsEntry.label : null,
      };
    }

    return {
      mode: 'affine',
      west: clamp(west, -180, 180),
      south: clamp(south, -90, 90),
      east: clamp(east, -180, 180),
      north: clamp(north, -90, 90),
      gt: gt.slice(0, 6),
      rotated: rotated,
      projected: isProjected,
      crs: isProjected ? crs : null,
      crsInfo: crsEntry ? {
        source: crsEntry.label || (crs ? crs.name : null),
        wkt: crsEntry.raw || null,
        epsg: (crs && (crs.epsg || crs.code)) || null,
        geographic: !isProjected,
        applied: isProjected,
      } : { source: 'WGS84', wkt: null, epsg: 4326, geographic: true, applied: false },
      origin: (!rotated) ? { x: gt[0], y: gt[3], px: 0, py: 0, sx: gt[1], sy: gt[5] } : null,
      toLonLat: (sx, sy) => {
        const [mx, my] = pxToMap(sx, sy);
        return toLonLat(mx, my);
      },
      toPixel: (lon, lat) => {
        const mp = fromLonLat(lon, lat);
        if (!mp || !isFiniteNum(mp[0]) || !isFiniteNum(mp[1])) return null;
        return mapToPx(mp[0], mp[1]);
      },
      source: sourceLabel || (isProjected ? ('投影仿射（' + (crsEntry.label || 'CRS') + '）') : '仿射变换'),
    };
  }

  /* ================================================================== *
   * 色彩拉伸、单幅栅格渲染与重投影画布构建
   * ================================================================== */

  function isNoData(v, nodata) {
    if (!isFiniteNum(v)) return true;
    if (nodata != null && isFiniteNum(nodata)) {
      if (Math.abs(v - nodata) <= Math.max(1e-6, Math.abs(nodata) * 1e-6)) return true;
    }
    return false;
  }

  function stretchBand(arr, nodata, opts) {
    opts = opts || {};
    if (!arr || !arr.length) return { min: 0, max: 1, passthrough: false };
    const isU8 = arr instanceof Uint8Array || arr instanceof Uint8ClampedArray;
    const n = arr.length;
    const step = Math.max(1, Math.floor(n / 20000));
    const skipZero = !!opts.zeroTransparent;
    const vals = [];
    for (let i = 0; i < n; i += step) {
      const v = arr[i];
      if (isNoData(v, nodata)) continue;
      if (skipZero && v === 0) continue;
      vals.push(v);
    }
    if (!vals.length && skipZero) {
      for (let i = 0; i < n; i += step) {
        const v = arr[i];
        if (!isNoData(v, nodata)) vals.push(v);
      }
    }
    if (!vals.length) return { min: 0, max: 1, passthrough: false };
    vals.sort((a, b) => a - b);
    const lo = vals[Math.floor(vals.length * 0.02)];
    const hi = vals[Math.floor(vals.length * 0.98)];
    if (isU8 && !opts.forceStretch && hi >= 190) {
      // 8-bit 正常满量程真彩图保持原色，避免单通道强行拉伸造成偏色
      return { min: 0, max: 255, passthrough: true };
    }
    if (!isFiniteNum(lo) || !isFiniteNum(hi) || hi <= lo) {
      const mn = vals[0], mx = vals[vals.length - 1];
      return { min: mn, max: mx === mn ? mn + 1 : mx, passthrough: false };
    }
    return { min: lo, max: hi, passthrough: false };
  }

  function elevationPalette(t) {
    // 地形/单波段高程青→绿→黄→棕→白自然色带
    const stops = [
      [0.00, 32, 96, 152],
      [0.25, 64, 168, 128],
      [0.50, 174, 208, 102],
      [0.75, 214, 150, 74],
      [1.00, 245, 240, 232],
    ];
    const u = clamp(t, 0, 1);
    for (let i = 0; i < stops.length - 1; i++) {
      const a = stops[i], b = stops[i + 1];
      if (u >= a[0] && u <= b[0]) {
        const f = (u - a[0]) / (b[0] - a[0] || 1);
        return [
          Math.round(a[1] + (b[1] - a[1]) * f),
          Math.round(a[2] + (b[2] - a[2]) * f),
          Math.round(a[3] + (b[3] - a[3]) * f),
        ];
      }
    }
    return [245, 240, 232];
  }

  /**
   * 把解码后的栅格对象渲染成对齐 WGS84 经纬度的 RGBA Canvas 并挂载为 Cesium 图层。
   */
  async function renderRasterToLayer(le, src, opts) {
    opts = opts || {};
    const geo = src.geo;
    if (!geo) throw new Error('栅格缺少地理参考信息，无法确定地球位置');
    if (geo.invalidDegrees) {
      throw new Error(
        '栅格坐标超出经纬度范围（' +
        geo.rawBounds.map((v) => Math.round(v)).join(', ') +
        '），缺少有效的投影坐标系定义（请补充同名 .prj 或 .aux.xml 文件）'
      );
    }

    const srcW = src.width;
    const srcH = src.height;
    const nodata = src.nodata != null ? src.nodata : null;
    const invertGray = !!src.invertGray;
    const colorizeSingle = !!src.colorizeSingle;
    const hasAlphaBand = !!(src.alphaBand || (src.bands && src.bands.length >= 4 && src.hasAlpha));
    const useRGB = !!(src.rgbaDirect || (src.bands && src.bands.length >= 3));
    const isMultiSpectral = !hasAlphaBand && (src.samplesPerPixel || 0) >= 4;

    // 检测多波段非 Alpha 栅格的四角是否均为全 0（镶嵌裁剪黑边）
    let zeroAsTransparent = !!src.zeroAsTransparent;
    if (!zeroAsTransparent && !src.rgbaDirect && !hasAlphaBand && nodata == null && useRGB && src.bands && src.bands.length >= 3 && srcW >= 4 && srcH >= 4) {
      const corners = [0, srcW - 1, (srcH - 1) * srcW, srcH * srcW - 1];
      let zeroCorners = 0;
      for (const idx of corners) {
        if (src.bands[0][idx] === 0 && src.bands[1][idx] === 0 && src.bands[2][idx] === 0) zeroCorners++;
      }
      if (zeroCorners >= 3) zeroAsTransparent = true;
    }

    const rgbZeroTransparent = !src.rgbaDirect && !hasAlphaBand && useRGB && (nodata === 0 || zeroAsTransparent);
    const isU8Bands = !src.rgbaDirect && src.bands && src.bands[0] &&
      (src.bands[0] instanceof Uint8Array || src.bands[0] instanceof Uint8ClampedArray);
    let stretches = null;
    let luts = null;
    if (!src.rgbaDirect) {
      if (useRGB) {
        const resSt = computeGeoTiffStretches(src.bands, src.auxInfo || null, {
          useRGB: true,
          dtype: isU8Bands ? 'u8' : 'f32',
          nodata,
          zeroAsTransparent,
          isMultiSpectral,
          wantBands: [0, 1, 2],
        });
        stretches = resSt.stretches;
        luts = resSt.luts;
      } else {
        stretches = (src.bands || []).slice(0, 1).map((b) => stretchBand(b, nodata, { forceStretch: isMultiSpectral, zeroTransparent: zeroAsTransparent }));
      }
    }
    const alphaBand = src.alphaBand || (hasAlphaBand ? src.bands[3] : null);
    const alphaStretch = alphaBand ? stretchBand(alphaBand, null) : null;

    const needsWarp = geo.mode === 'rpc' || geo.projected || geo.rotated;
    const kx = src.pxScaleX != null ? src.pxScaleX : (srcW / (src.sourceWidth || srcW));
    const ky = src.pxScaleY != null ? src.pxScaleY : (srcH / (src.sourceHeight || srcH));
    const directGeo = !needsWarp;
    const lonSpan = Math.max(1e-12, geo.east - geo.west);
    const latSpan = Math.max(1e-12, geo.north - geo.south);
    const degPerPx = Math.min(lonSpan / Math.max(1, srcW), latSpan / Math.max(1, srcH));

    function lonLatToMemPx(lon, lat) {
      if (directGeo) {
        return [((lon - geo.west) / lonSpan) * srcW - 0.5, ((geo.north - lat) / latSpan) * srcH - 0.5];
      }
      if (geo.mode === 'rpc') {
        const p = window.LERpc.forward(geo.rpc, lon, lat, 0);
        return p ? [p.x * kx - 0.5, p.y * ky - 0.5] : null;
      }
      const p = geo.toPixel(lon, lat);
      return p ? [p[0] * kx - 0.5, p[1] * ky - 0.5] : null;
    }

    // 旋转黑边遥感小/中图同样启用四边拟合去彩边羽化 + 跨景自动重叠匀色
    let edgeModel = null;
    if (rgbZeroTransparent && src.bands && src.bands.length >= 3 && srcW >= 64 && srcH >= 64) {
      try {
        edgeModel = await fitRotatedFootprintEdges({ width: srcW, height: srcH, bands: src.bands }, srcW, srcH, null);
      } catch (_) { edgeModel = null; }
    }
    let memRemoved = false;
    let harmonized = false;
    let mosaicRec = null;
    if (useRGB && isU8Bands && !hasAlphaBand && luts && src.bands && src.bands.length >= 3) {
      mosaicRec = {
        geo, srcW, srcH, degPerPx, edgeModel, luts,
        refGrid: { width: srcW, height: srcH, bands: src.bands },
        lonLatToSrcPx: lonLatToMemPx,
        isRemoved: () => memRemoved,
      };
      try { harmonized = harmonizeStreamingLutsWithPeers(mosaicRec); } catch (_) { harmonized = false; }
      activeStreamingMosaicRegistry.push(mosaicRec);
    }

    const sampleAt = (sx, sy) => {
      if (sx < -0.5 || sy < -0.5 || sx > srcW - 0.5 || sy > srcH - 0.5) return [0, 0, 0, 0];
      const eA = edgeModel ? evalEdgeAlpha(edgeModel, sx, sy) : 255;
      if (eA <= 0) return [0, 0, 0, 0];
      const x0 = Math.floor(sx), y0 = Math.floor(sy);
      const fx = sx - x0, fy = sy - y0;
      const cx = (v) => clamp(v, 0, srcW - 1);
      const cy = (v) => clamp(v, 0, srcH - 1);

      if (src.rgbaDirect) {
        const r = src.rgbaDirect;
        const out = [0, 0, 0, 0];
        for (let dy = 0; dy <= 1; dy++) {
          const yy = cy(y0 + dy), wy = dy ? fy : 1 - fy;
          for (let dx = 0; dx <= 1; dx++) {
            const xx = cx(x0 + dx), wx = dx ? fx : 1 - fx;
            const w = wx * wy;
            const p = (yy * srcW + xx) * 4;
            out[0] += r[p] * w;
            out[1] += r[p + 1] * w;
            out[2] += r[p + 2] * w;
            out[3] += r[p + 3] * w;
          }
        }
        return [Math.round(out[0]), Math.round(out[1]), Math.round(out[2]), Math.round((out[3] * eA) / 255)];
      }

      const ncx = cx(Math.round(sx)), ncy = cy(Math.round(sy));
      const ncIdx = ncy * srcW + ncx;
      const b0Val = src.bands[0][ncIdx];
      if (rgbZeroTransparent) {
        if (b0Val === 0 && src.bands[1][ncIdx] === 0 && src.bands[2][ncIdx] === 0) return [0, 0, 0, 0];
      } else {
        if (isNoData(b0Val, nodata)) return [0, 0, 0, 0];
        if (zeroAsTransparent && useRGB && b0Val === 0 && src.bands[1][ncIdx] === 0 && src.bands[2][ncIdx] === 0) {
          return [0, 0, 0, 0];
        }
      }

      const nCh = useRGB ? 3 : 1;
      const chOut = [0, 0, 0];
      for (let b = 0; b < nCh; b++) {
        const arr = src.bands[b];
        const st = stretches[b];
        const lut = luts ? luts[b] : null;
        let acc = 0, wsum = 0;
        for (let dy = 0; dy <= 1; dy++) {
          const yy = cy(y0 + dy), wy = dy ? fy : 1 - fy;
          for (let dx = 0; dx <= 1; dx++) {
            const xx = cx(x0 + dx), wx = dx ? fx : 1 - fx;
            const pIdx = yy * srcW + xx;
            const v = arr[pIdx];
            if (rgbZeroTransparent && src.bands[0][pIdx] === 0 && src.bands[1][pIdx] === 0 && src.bands[2][pIdx] === 0) continue;
            if (!rgbZeroTransparent && isNoData(v, nodata)) continue;
            const w = wx * wy;
            acc += w * v;
            wsum += w;
          }
        }
        if (wsum <= 0.001) return [0, 0, 0, 0];
        const meanV = acc / wsum;
        if (lut) {
          chOut[b] = lut[clamp((meanV + 0.5) | 0, 0, 255)] / 255;
        } else {
          let norm = clamp((meanV - st.min) / Math.max(1e-6, st.max - st.min), 0, 1);
          if (st.gamma && st.gamma !== 1.0) norm = Math.pow(norm, st.gamma);
          if (!useRGB && invertGray) norm = 1 - norm;
          chOut[b] = norm;
        }
      }

      let aOut = eA;
      if (alphaBand) {
        const av = alphaBand[ncy * srcW + ncx];
        let ba = 255;
        if (!isFiniteNum(av)) ba = 0;
        else if (alphaStretch && alphaStretch.passthrough) ba = Math.round(clamp(av, 0, 255));
        else ba = Math.round(clamp((av - alphaStretch.min) / (alphaStretch.max - alphaStretch.min), 0, 1) * 255);
        aOut = Math.round((ba * eA) / 255);
      }

      if (!useRGB) {
        if (colorizeSingle) {
          const rgb = elevationPalette(chOut[0]);
          return [rgb[0], rgb[1], rgb[2], aOut];
        }
        const g = Math.round(chOut[0] * 255);
        return [g, g, g, aOut];
      }
      return [
        Math.round(chOut[0] * 255),
        Math.round(chOut[1] * 255),
        Math.round(chOut[2] * 255),
        aOut,
      ];
    };

    // 自适应多级瓦片渲染：凡超过 1024px 或需投影/旋转/RPC 重采样，不再硬压成 2048 单图，按视口直出 1:1 原生分辨率
    if (!opts.forceSingleTile && (srcW > 1024 || srcH > 1024 || needsWarp)) {
      const TILE = 256;
      const tilingScheme = directGeo ? new C.GeographicTilingScheme() : new C.WebMercatorTilingScheme();
      const baseDegPerPx = directGeo ? (180 / 256) : (360 / 256);
      const maxLevel = clamp(Math.ceil(Math.log2(baseDegPerPx / Math.max(1e-9, degPerPx))) + 1, 8, 21);

      const fetchMemTile = async (x, y, zLevel) => {
        if (memRemoved) return blankTileCanvas();
        const rect = tilingScheme.tileXYToRectangle(x, y, zLevel);
        const tW = C.Math.toDegrees(rect.west), tS = C.Math.toDegrees(rect.south);
        const tE = C.Math.toDegrees(rect.east), tN = C.Math.toDegrees(rect.north);
        if (tE <= geo.west || tW >= geo.east || tN <= geo.south || tS >= geo.north) return blankTileCanvas();

        const cW = Math.max(tW, geo.west), cE = Math.min(tE, geo.east);
        const cS = Math.max(tS, geo.south), cN = Math.min(tN, geo.north);
        const corners = [
          lonLatToMemPx(cW, cN), lonLatToMemPx(cE, cN),
          lonLatToMemPx(cW, cS), lonLatToMemPx(cE, cS),
        ].filter(Boolean);
        let boxHalf = 0;
        if (corners.length >= 2) {
          let sxMin = Infinity, sxMax = -Infinity, syMin = Infinity, syMax = -Infinity;
          for (const [px, py] of corners) {
            if (px < sxMin) sxMin = px;
            if (px > sxMax) sxMax = px;
            if (py < syMin) syMin = py;
            if (py > syMax) syMax = py;
          }
          const fracW = Math.max(1 / TILE, (cE - cW) / Math.max(1e-12, tE - tW));
          const fracH = Math.max(1 / TILE, (cN - cS) / Math.max(1e-12, tN - tS));
          const ratio = Math.max((sxMax - sxMin) / (TILE * fracW), (syMax - syMin) / (TILE * fracH));
          if (ratio >= 2.4) boxHalf = Math.min(2, Math.max(1, Math.floor(ratio * 0.38)));
        }

        const cv = document.createElement('canvas');
        cv.width = TILE; cv.height = TILE;
        const ctx = cv.getContext('2d');
        const imgData = ctx.createImageData(TILE, TILE);
        const dst = imgData.data;

        for (let j = 0; j < TILE; j++) {
          const lat = tN - ((j + 0.5) / TILE) * (tN - tS);
          if (lat < geo.south || lat > geo.north) continue;
          const dRow = j * TILE;
          for (let i = 0; i < TILE; i++) {
            const lon = tW + ((i + 0.5) / TILE) * (tE - tW);
            if (lon < geo.west || lon > geo.east) continue;
            const sp = lonLatToMemPx(lon, lat);
            if (!sp) continue;
            const dIdx = (dRow + i) << 2;
            if (!boxHalf) {
              const c = sampleAt(sp[0], sp[1]);
              if (c[3] <= 0) continue;
              dst[dIdx] = c[0]; dst[dIdx + 1] = c[1]; dst[dIdx + 2] = c[2]; dst[dIdx + 3] = c[3];
            } else {
              let rAcc = 0, gAcc = 0, bAcc = 0, aAcc = 0, cnt = 0;
              const step = boxHalf >= 2 ? 2 : 1;
              for (let dy = -boxHalf; dy <= boxHalf; dy += step) {
                for (let dx = -boxHalf; dx <= boxHalf; dx += step) {
                  const c = sampleAt(sp[0] + dx, sp[1] + dy);
                  if (c[3] <= 0) continue;
                  rAcc += c[0]; gAcc += c[1]; bAcc += c[2]; aAcc += c[3]; cnt++;
                }
              }
              if (!cnt) continue;
              dst[dIdx] = Math.round(rAcc / cnt);
              dst[dIdx + 1] = Math.round(gAcc / cnt);
              dst[dIdx + 2] = Math.round(bAcc / cnt);
              dst[dIdx + 3] = Math.round(aAcc / cnt);
            }
          }
        }
        ctx.putImageData(imgData, 0, 0);
        return cv;
      };

      const crsBase = (geo.crsInfo && geo.crsInfo.source) ? geo.crsInfo.source : 'WGS84';
      const tags = ['原画多级瓦片 ' + srcW + '×' + srcH];
      if (edgeModel) tags.push('去彩边羽化');
      if (harmonized) tags.push('重叠匀色');
      const res = registerTileLayer(le, {
        name: opts.name || '影像图层',
        geographic: directGeo,
        tilingScheme: tilingScheme,
        bounds: [geo.west, geo.south, geo.east, geo.north],
        minLevel: 0,
        maxLevel: maxLevel,
        tileWidth: TILE,
        tileHeight: TILE,
        tileCount: (src.sourceWidth || srcW) * (src.sourceHeight || srcH),
        format: opts.format || src.kind || 'raster',
        opacity: opts.opacity,
        crsLabel: crsBase + '（' + tags.join(' · ') + '）',
        fetchTile: fetchMemTile,
        onRemove: () => {
          memRemoved = true;
          if (mosaicRec) {
            const idx = activeStreamingMosaicRegistry.indexOf(mosaicRec);
            if (idx >= 0) activeStreamingMosaicRegistry.splice(idx, 1);
            mosaicRec.refGrid = null;
          }
        },
      });
      res.kind = 'raster';
      res.count = (src.sourceWidth || srcW) * (src.sourceHeight || srcH);
      res.warnings = src.warnings || [];
      res.crsInfo = geo.crsInfo || res.crsInfo;
      return res;
    }

    let outW = srcW, outH = srcH;
    const maxCanvas = opts.maxCanvas || 2048;
    if (!needsWarp && !src.rgbaDirect) {
      const scale = Math.min(1, maxCanvas / Math.max(srcW, srcH));
      outW = Math.max(1, Math.round(srcW * scale));
      outH = Math.max(1, Math.round(srcH * scale));
    } else if (!needsWarp && src.rgbaDirect) {
      outW = srcW;
      outH = srcH;
    } else {
      const midLat = (geo.north + geo.south) / 2;
      const cosLat = Math.max(0.1, Math.cos((midLat * Math.PI) / 180));
      const aspect = (lonSpan * cosLat) / latSpan;
      const baseMax = Math.min(maxCanvas, Math.max(srcW, srcH, 256));
      if (aspect >= 1) {
        outW = baseMax;
        outH = Math.max(16, Math.round(baseMax / aspect));
      } else {
        outH = baseMax;
        outW = Math.max(16, Math.round(baseMax * aspect));
      }
      outW = clamp(outW, 16, maxCanvas);
      outH = clamp(outH, 16, maxCanvas);
    }

    const canvas = document.createElement('canvas');
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext('2d');
    const imgData = ctx.createImageData(outW, outH);
    const dst = imgData.data;

    if (!needsWarp && src.rgbaDirect && !edgeModel && outW === srcW && outH === srcH) {
      dst.set(src.rgbaDirect);
    } else {
      for (let j = 0; j < outH; j++) {
        const lat = geo.north - ((j + 0.5) / outH) * latSpan;
        for (let i = 0; i < outW; i++) {
          const o = (j * outW + i) * 4;
          const lon = geo.west + ((i + 0.5) / outW) * lonSpan;
          const sp = lonLatToMemPx(lon, lat);
          if (!sp) { dst[o + 3] = 0; continue; }
          const c = sampleAt(sp[0], sp[1]);
          dst[o] = c[0]; dst[o + 1] = c[1]; dst[o + 2] = c[2]; dst[o + 3] = c[3];
        }
      }
    }

    ctx.putImageData(imgData, 0, 0);
    const dataUrl = canvas.toDataURL('image/png');
    const rectangle = C.Rectangle.fromDegrees(geo.west, geo.south, geo.east, geo.north);
    const provider = new C.SingleTileImageryProvider({
      url: dataUrl,
      rectangle: rectangle,
      tileWidth: outW,
      tileHeight: outH,
      credit: new C.Credit(opts.name || '本地影像'),
    });
    const imageryLayer = le.viewer.imageryLayers.addImageryProvider(provider);
    if (opts.opacity != null) imageryLayer.alpha = clamp(Number(opts.opacity), 0, 1);

    const entry = le.registerLayer({
      name: opts.name || '影像图层',
      type: 'imagery',
      imageryLayer: imageryLayer,
      crs: geo.crsInfo ? geo.crsInfo.source : null,
      crsWkt: geo.crsInfo ? geo.crsInfo.wkt : null,
      crsEpsg: geo.crsInfo ? geo.crsInfo.epsg : null,
      reprojected: !!(geo.crsInfo && geo.crsInfo.applied),
      remove: () => {
        memRemoved = true;
        if (mosaicRec) {
          const idx = activeStreamingMosaicRegistry.indexOf(mosaicRec);
          if (idx >= 0) activeStreamingMosaicRegistry.splice(idx, 1);
          mosaicRec.refGrid = null;
        }
        le.viewer.imageryLayers.remove(imageryLayer, true);
      },
      zoomTo: () => le.flyTo({ rectangle }),
      flyTo: () => le.flyTo({ rectangle }),
    });
    if (window.LELayerOrder) window.LELayerOrder.addUser(entry);
    if (le.requestRender) le.requestRender();

    return {
      ok: true,
      name: opts.name || '影像图层',
      count: (src.sourceWidth || outW) * (src.sourceHeight || outH),
      kind: 'raster',
      format: opts.format || src.kind || 'raster',
      warnings: src.warnings || [],
      entry: entry,
      crsInfo: geo.crsInfo || null,
      range: formatRange(geo.west, geo.south, geo.east, geo.north),
    };
  }

  function fmtDeg(v) {
    if (!isFiniteNum(v)) return '?';
    return Number(v.toFixed(4)).toString();
  }

  function formatRange(west, south, east, north) {
    const ok = Math.abs(west) <= 180.5 && Math.abs(east) <= 180.5 &&
               Math.abs(south) <= 90.5 && Math.abs(north) <= 90.5;
    return {
      ok: ok,
      west: west, south: south, east: east, north: north,
      text: '经度 ' + fmtDeg(west) + ' ~ ' + fmtDeg(east) +
        ' · 纬度 ' + fmtDeg(south) + ' ~ ' + fmtDeg(north),
    };
  }

  /* ================================================================== *
   * 多版本 GeoTIFF / BigTIFF 解码器
   * ================================================================== */

  async function readTiffTag(fd, nameOrId, numericId) {
    if (!fd) return null;
    try {
      if (typeof fd.hasTag === 'function') {
        if (fd.hasTag(nameOrId)) {
          return typeof fd.loadValue === 'function' ? await fd.loadValue(nameOrId) : fd.getValue(nameOrId);
        }
        if (numericId != null && fd.hasTag(numericId)) {
          return typeof fd.loadValue === 'function' ? await fd.loadValue(numericId) : fd.getValue(numericId);
        }
        return null;
      }
      if (fd[nameOrId] != null) return fd[nameOrId];
      if (numericId != null && fd[numericId] != null) return fd[numericId];
    } catch (_) { /* ignore */ }
    return null;
  }

  async function decodeGeoTiffToRaster(file, sidecars, opts) {
    opts = opts || {};
    const GeoTIFF = window.GeoTIFF;
    if (!GeoTIFF) throw new Error('GeoTIFF 解析器未加载');

    const tiff = file
      ? await GeoTIFF.fromBlob(file)
      : await GeoTIFF.fromUrl(opts.url, { allowFullFile: true });
    const img0 = await tiff.getImage(0);
    const srcW = img0.getWidth();
    const srcH = img0.getHeight();
    const spp = img0.getSamplesPerPixel ? img0.getSamplesPerPixel() : 1;
    const fd = img0.fileDirectory || {};
    const warnings = [];

    // 旁挂信息读取
    const sc = sidecars || new Map();
    const prjText = opts.prjText || (sc.has('prj') ? await readText(sc.get('prj')) : null);
    const auxText = sc.has('aux.xml') ? await readText(sc.get('aux.xml')) : (sc.has('aux') ? await readText(sc.get('aux')) : null);
    const auxInfo = auxText ? parseAuxXml(auxText) : null;
    const wldText = sc.has('wld') ? await readText(sc.get('wld')) : null;
    const tabText = sc.has('tab') ? await readText(sc.get('tab')) : null;

    // 1) 提取 6 参数仿射变换
    let gt = null;
    let geoSource = 'GeoTIFF 仿射变换';
    const modelTrans = await readTiffTag(fd, 'ModelTransformation', 34264);
    if (modelTrans && modelTrans.length >= 16) {
      gt = [modelTrans[3], modelTrans[0], modelTrans[1], modelTrans[7], modelTrans[4], modelTrans[5]];
      geoSource = 'GeoTIFF ModelTransformation';
    } else {
      let origin = null, res = null;
      try { origin = img0.getOrigin(); res = img0.getResolution(); } catch (_) { /* ignore */ }
      if (origin && res && isFiniteNum(origin[0]) && isFiniteNum(origin[1]) && isFiniteNum(res[0]) && isFiniteNum(res[1])) {
        gt = [origin[0], res[0], 0, origin[1], 0, res[1]];
      }
    }
    if (!gt && wldText) {
      gt = parseWorldFile(wldText);
      if (gt) geoSource = 'World File（.tfw/.wld）';
    }
    if (!gt && auxInfo && auxInfo.geoTransform) {
      gt = auxInfo.geoTransform;
      geoSource = 'PAM .aux.xml GeoTransform';
    }
    if (!gt && tabText) {
      const tab = parseMapInfoTab(tabText);
      if (tab) { gt = tab.geoTransform; geoSource = tab.source; }
    }
    const modelTiepoint = !gt ? await readTiffTag(fd, 'ModelTiepoint', 33922) : null;
    if (!gt && modelTiepoint && modelTiepoint.length >= 18) {
      const tp = modelTiepoint;
      const gcps = [];
      for (let i = 0; i + 5 < tp.length; i += 6) {
        gcps.push({ px: tp[i], py: tp[i + 1], x: tp[i + 3], y: tp[i + 4] });
      }
      gt = fitAffineFromGcps(gcps);
      if (gt) {
        geoSource = 'GeoTIFF 控制点拟合（' + gcps.length + ' GCP）';
        warnings.push('使用 ' + gcps.length + ' 个控制点拟合仿射定位');
      }
    }

    // 2) 提取坐标系
    const geoKeys = typeof img0.getGeoKeys === 'function' ? img0.getGeoKeys() : null;
    const crsEntry = crsFromGeoKeys(geoKeys, prjText || (auxInfo && auxInfo.srs) || null);
    let geo = gt ? buildGeoFromAffine(gt, srcW, srcH, crsEntry, geoSource) : null;

    // 3) 若无仿射定位，尝试多版本 RPC（旁挂 .rpb / _rpc.txt / .aux.xml / 内嵌 Tag 50844）
    if (!geo || geo.invalidDegrees) {
      let rpc = opts.rpc || null;
      if (!rpc && window.LERpc) {
        if (opts.rpcText) rpc = window.LERpc.parse(opts.rpcText);
        if (!rpc && sc.has('rpb')) rpc = window.LERpc.parse(await readText(sc.get('rpb')));
        if (!rpc && sc.has('rpc')) rpc = window.LERpc.parse(await readText(sc.get('rpc')));
        if (!rpc && auxInfo && auxInfo.rpc) rpc = auxInfo.rpc;
        if (!rpc && typeof window.LERpc.fromGeoTiffTag === 'function') {
          const rpcTag = await readTiffTag(fd, 'RPCCoefficientTag', 50844);
          if (rpcTag) rpc = window.LERpc.fromGeoTiffTag(rpcTag);
        }
      }
      if (rpc && window.LERpc) {
        const fp = window.LERpc.footprint(rpc, srcW, srcH);
        if (fp) {
          geo = {
            mode: 'rpc',
            west: fp.west, south: fp.south, east: fp.east, north: fp.north,
            rpc: rpc,
            crsInfo: { source: 'RPC（' + (rpc.source || 'rpb') + '）', wkt: null, epsg: 4326, geographic: true, applied: false },
            source: 'RPC（' + (rpc.source || 'rpb') + '）',
          };
        }
      }
    }

    // 4) 智能选择 Overview 金字塔（含旁挂 .ovr 外部金字塔）或窗口降采样读取
    const maxSide = opts.maxSide || 4096;
    const scale = Math.min(1, maxSide / Math.max(srcW, srcH));
    let targetW = Math.max(1, Math.round(srcW * scale));
    let targetH = Math.max(1, Math.round(srcH * scale));
    let readImg = img0;
    let useDirectOverview = false;

    async function pickBestOverview(tiffObj, startIdx) {
      const count = await tiffObj.getImageCount();
      if (count <= startIdx) return null;
      const ratio0 = srcW / (srcH || 1);
      let bestImg = null, bestW = Infinity;
      for (let idx = startIdx; idx < count; idx++) {
        const ov = await tiffObj.getImage(idx);
        const ow = ov.getWidth(), oh = ov.getHeight();
        const r = ow / (oh || 1);
        if (Math.abs(r - ratio0) / ratio0 > 0.05) continue;
        if (ow >= targetW * 0.5 && ow < bestW && ow <= maxSide * 1.25) {
          bestW = ow;
          bestImg = ov;
        }
      }
      if (!bestImg && count > startIdx) {
        // 回退选不超上限的最大金字塔
        let maxW = 0;
        for (let idx = startIdx; idx < count; idx++) {
          const ov = await tiffObj.getImage(idx);
          const ow = ov.getWidth(), oh = ov.getHeight();
          const r = ow / (oh || 1);
          if (Math.abs(r - ratio0) / ratio0 > 0.05) continue;
          if (ow <= maxSide * 1.25 && ow > maxW) {
            maxW = ow;
            bestImg = ov;
          }
        }
      }
      return bestImg;
    }

    if (scale < 1) {
      try {
        const bestInternal = await pickBestOverview(tiff, 1);
        if (bestInternal) {
          readImg = bestInternal;
          targetW = bestInternal.getWidth();
          targetH = bestInternal.getHeight();
          useDirectOverview = true;
        }
      } catch (_) { /* 无内部金字塔时忽略 */ }
      if (!useDirectOverview && sc.has('ovr')) {
        try {
          const ovrFile = sc.get('ovr');
          const ovrMagic = sniffMagic(await readHead(ovrFile, 16));
          if (isTiffMagic(ovrMagic)) {
            const ovrTiff = await GeoTIFF.fromBlob(ovrFile);
            const bestOvr = await pickBestOverview(ovrTiff, 0);
            if (bestOvr) {
              readImg = bestOvr;
              targetW = bestOvr.getWidth();
              targetH = bestOvr.getHeight();
              useDirectOverview = true;
            }
          }
        } catch (_) { /* 外部 .ovr 读取失败时回退主文件 */ }
      }
    }

    // 5) NoData 与色彩模型解码
    let nodata = null;
    try {
      if (typeof img0.getGDALNoData === 'function') {
        const nd = img0.getGDALNoData();
        if (isFiniteNum(nd)) nodata = nd;
      }
    } catch (_) { /* ignore */ }
    if (nodata == null) {
      const ndRaw = await readTiffTag(fd, 'GDAL_NODATA', 42113);
      if (ndRaw != null) {
        const nd = Number(String(ndRaw).replace(/\0/g, '').trim());
        if (isFiniteNum(nd)) nodata = nd;
      }
    }
    if (nodata == null && auxInfo && auxInfo.nodata != null) nodata = auxInfo.nodata;

    const sampleFmtRaw = await readTiffTag(fd, 'SampleFormat', 339);
    const sampleFmt = sampleFmtRaw ? (Array.isArray(sampleFmtRaw) || ArrayBuffer.isView(sampleFmtRaw) ? sampleFmtRaw[0] : sampleFmtRaw) : 1;
    const isSignedOrFloat = sampleFmt === 2 || sampleFmt === 3;
    if (nodata == null && spp === 1 && isSignedOrFloat && auxInfo && auxInfo.histMin != null && auxInfo.histGap) {
      if (auxInfo.histMin === -999 || auxInfo.histMin === -9999 || auxInfo.histMin === -32768 || auxInfo.histMin <= -999) {
        nodata = auxInfo.histMin;
      }
    }

    const photo = await readTiffTag(fd, 'PhotometricInterpretation', 262);
    const extraSamples = await readTiffTag(fd, 'ExtraSamples', 338);
    const hasExtraAlpha = Array.isArray(extraSamples) || ArrayBuffer.isView(extraSamples)
      ? Array.from(extraSamples).some((v) => v === 1 || v === 2)
      : (extraSamples === 1 || extraSamples === 2);
    const bpsRaw = await readTiffTag(fd, 'BitsPerSample', 258);
    const bps = bpsRaw ? (Array.isArray(bpsRaw) || ArrayBuffer.isView(bpsRaw) ? bpsRaw[0] : bpsRaw) : 8;
    const readArgs = useDirectOverview
      ? { interleave: false }
      : { interleave: false, width: targetW, height: targetH, resampleMethod: 'bilinear' };

    /**
     * 超大无金字塔 GeoTIFF 分条带窗口降采样读取，避免一次分配数百 MB 全图数组。
     */
    async function readRastersSafe(wantSamples) {
      if (useDirectOverview || (srcW * srcH <= 25000000)) {
        return Array.from(await readImg.readRasters(Object.assign({}, readArgs, { samples: wantSamples })));
      }
      const stripSrcH = Math.max(256, Math.min(1024, Math.floor(16000000 / Math.max(1, srcW))));
      const outBands = null;
      let resultBands = null;
      let dstRow = 0;
      for (let sy0 = 0; sy0 < srcH && dstRow < targetH; sy0 += stripSrcH) {
        const sy1 = Math.min(srcH, sy0 + stripSrcH);
        const nextDstRow = sy1 >= srcH ? targetH : Math.min(targetH, Math.round((sy1 / srcH) * targetH));
        const chunkH = nextDstRow - dstRow;
        if (chunkH <= 0) continue;
        const part = await readImg.readRasters({
          interleave: false,
          samples: wantSamples,
          window: [0, sy0, srcW, sy1],
          width: targetW,
          height: chunkH,
          resampleMethod: 'bilinear',
        });
        if (!resultBands) {
          resultBands = Array.from(part).map((arr) => new arr.constructor(targetW * targetH));
        }
        for (let b = 0; b < resultBands.length; b++) {
          resultBands[b].set(part[b], dstRow * targetW);
        }
        dstRow = nextDstRow;
      }
      return resultBands || [];
    }

    let bands = null;
    let rgbaDirect = null;
    let hasAlpha = false;
    let invertGray = photo === 0;

    const colorMap = (photo === 3 || spp === 1) ? await readTiffTag(fd, 'ColorMap', 320) : null;
    if (colorMap && colorMap.length >= 6) {
      // 调色板索引色（Palette ColorMap，兼容 photo=3 及 GDAL photo=1 附带 ColorMap）
      const cmap = colorMap;
      const nColors = Math.floor(cmap.length / 3);
      const raw = await readImg.readRasters(Object.assign({}, readArgs, { samples: [0] }));
      const idxArr = raw[0];
      const rgba = new Uint8ClampedArray(targetW * targetH * 4);
      for (let i = 0; i < idxArr.length; i++) {
        const idx = idxArr[i];
        const o = i * 4;
        if (isNoData(idx, nodata) || idx < 0 || idx >= nColors) {
          rgba[o + 3] = 0;
          continue;
        }
        rgba[o] = Math.round(cmap[idx] / 257);
        rgba[o + 1] = Math.round(cmap[nColors + idx] / 257);
        rgba[o + 2] = Math.round(cmap[2 * nColors + idx] / 257);
        rgba[o + 3] = 255;
      }
      rgbaDirect = rgba;
      bands = [idxArr];
    } else if ((photo === 5 || photo === 6 || photo === 8) && typeof readImg.readRGB === 'function') {
      // YCbCr / CMYK / CIELab → 自动转 RGB
      const rgb = await readImg.readRGB(readArgs);
      bands = [rgb[0], rgb[1], rgb[2]];
    } else {
      // 判别 RGBA 航拍正射 vs 4波段多光谱卫星
      const isRgba = spp === 4 && (hasExtraAlpha || (photo === 2 && bps === 8));
      let want;
      if (opts.bands && opts.bands.length) {
        want = opts.bands.slice(0, spp);
      } else if (isRgba) {
        want = [0, 1, 2, 3];
        hasAlpha = true;
      } else if (spp >= 4) {
        want = [2, 1, 0];
      } else if (spp === 3) {
        want = [0, 1, 2];
      } else if (spp === 2 && hasExtraAlpha) {
        want = [0, 1];
        hasAlpha = true;
      } else {
        want = [0];
      }
      bands = await readRastersSafe(want);
      // 单波段有符号整型/浮点且未显式声明 nodata 时，检测四角常见无效哨兵值（-999 / -9999 / -32768）
      if (nodata == null && spp === 1 && isSignedOrFloat && bands[0] && bands[0].length >= 16) {
        const b0 = bands[0];
        const corners = [0, targetW - 1, (targetH - 1) * targetW, targetW * targetH - 1];
        for (const cand of [-9999, -32768, -999]) {
          if (corners.some((idx) => b0[idx] === cand)) {
            nodata = cand;
            break;
          }
        }
      }
      if (spp === 2 && hasExtraAlpha && bands.length === 2) {
        // 灰度 + Alpha
        return {
          kind: 'geotiff',
          bands: [bands[0]],
          alphaBand: bands[1],
          hasAlpha: true,
          invertGray: invertGray,
          width: targetW,
          height: targetH,
          sourceWidth: srcW,
          sourceHeight: srcH,
          pxScaleX: targetW / srcW,
          pxScaleY: targetH / srcH,
          samplesPerPixel: spp,
          usedSamples: want,
          nodata: nodata,
          geo: geo,
          warnings: warnings,
        };
      }
    }

    return {
      kind: 'geotiff',
      bands: bands,
      rgbaDirect: rgbaDirect,
      hasAlpha: hasAlpha,
      invertGray: invertGray,
      width: targetW,
      height: targetH,
      sourceWidth: srcW,
      sourceHeight: srcH,
      pxScaleX: targetW / srcW,
      pxScaleY: targetH / srcH,
      samplesPerPixel: spp,
      colorizeSingle: spp === 1 && isSignedOrFloat && photo !== 3,
      nodata: nodata,
      geo: geo,
      warnings: warnings,
    };
  }

  /* ================================================================== *
   * 超大 GeoTIFF / BigTIFF 按需流式多级瓦片引擎（原生 1:1 满分辨率 + 多源金字塔）
   * ================================================================== */

  function tiffDtypeFromTags(bps, sampleFmt) {
    if (sampleFmt === 3) return bps >= 64 ? 'f64' : 'f32';
    if (sampleFmt === 2) {
      if (bps <= 8) return 's8';
      if (bps <= 16) return 's16';
      return 's32';
    }
    if (bps <= 8) return 'u8';
    if (bps <= 16) return 'u16';
    return 'u32';
  }

  /**
   * 全局共享块级 LRU 缓存（自动带并发去重 In-Flight Map，严控浏览器内存占用）。
   */
  function createBlockLruCache(maxBytes) {
    const limit = maxBytes || (48 * 1024 * 1024);
    const map = new Map();
    const inflight = new Map();
    let totalBytes = 0;

    function get(key) {
      const hit = map.get(key);
      if (hit) {
        map.delete(key);
        map.set(key, hit);
        return hit;
      }
      return null;
    }

    function fetch(key, loader) {
      const hit = get(key);
      if (hit) return Promise.resolve(hit);
      const pend = inflight.get(key);
      if (pend) return pend;
      const p = Promise.resolve().then(loader).then((val) => {
        inflight.delete(key);
        if (val != null) {
          const sz = val.byteSize || 65536;
          map.set(key, val);
          totalBytes += sz;
          while (totalBytes > limit && map.size > 16) {
            const oldestKey = map.keys().next().value;
            const old = map.get(oldestKey);
            map.delete(oldestKey);
            totalBytes -= (old && old.byteSize) || 65536;
          }
        }
        return val;
      }, (err) => {
        inflight.delete(key);
        throw err;
      });
      inflight.set(key, p);
      return p;
    }

    function clear() {
      map.clear();
      inflight.clear();
      totalBytes = 0;
    }

    return { get, fetch, clear };
  }

  /**
   * 按需零全量内存解析 ERDAS IMAGINE .rrd 外部金字塔（仅用 File.slice 读节点树与命中的 64×64 块）。
   */
  async function openErdasRrdPyramids(rrdFile, wantBands, srcW, srcH, sharedCache) {
    if (!rrdFile || (rrdFile.size || 0) < 64) return [];
    const head = await sliceBytes(rrdFile, 0, 24);
    if (asciiAt(head, 0, 15) !== 'EHFA_HEADER_TAG') return [];
    const hdv = new DataView(head.buffer, head.byteOffset, head.byteLength);
    const headerPtr = hdv.getUint32(16, true);
    if (!headerPtr || headerPtr + 20 > rrdFile.size) return [];

    const ehfa = await sliceBytes(rrdFile, headerPtr, 20);
    if (ehfa.length < 20) return [];
    const edv = new DataView(ehfa.buffer, ehfa.byteOffset, ehfa.byteLength);
    const rootEntryPtr = edv.getUint32(8, true);
    if (!rootEntryPtr || rootEntryPtr + 124 > rrdFile.size) return [];

    const visited = new Set();
    const MAX_NODES = 320;
    async function readEntry(ptr) {
      if (!ptr || visited.has(ptr) || visited.size >= MAX_NODES || ptr + 124 > rrdFile.size) return null;
      visited.add(ptr);
      const u8 = await sliceBytes(rrdFile, ptr, 128);
      if (u8.length < 124) return null;
      const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
      return {
        ptr,
        next: dv.getUint32(0, true),
        child: dv.getUint32(12, true),
        data: dv.getUint32(16, true),
        dataSize: dv.getUint32(20, true),
        name: readNullStr(u8, 24, 64),
        type: readNullStr(u8, 88, 32),
      };
    }

    // 遍历顶层及 Eimg_Layer → Eimg_Layer_SubSample → Edms_State（RasterDMS）
    const hfaDtype = { 3: 'u8', 4: 's8', 5: 'u16', 6: 's16', 7: 'u32', 8: 's32', 9: 'f32', 10: 'f64' };
    const layerNodes = [];
    const rootNode = await readEntry(rootEntryPtr);
    if (!rootNode) return [];

    async function collectLayerNodes(startPtr, depth) {
      let ptr = startPtr;
      while (ptr && visited.size < MAX_NODES) {
        const node = await readEntry(ptr);
        if (!node) break;
        if (node.type === 'Eimg_Layer') {
          layerNodes.push(node);
        } else if (node.child && depth < 2) {
          await collectLayerNodes(node.child, depth + 1);
        }
        ptr = node.next;
      }
    }
    if (rootNode.type === 'Eimg_Layer') layerNodes.push(rootNode);
    if (rootNode.child) await collectLayerNodes(rootNode.child, 1);
    if (rootNode.next) await collectLayerNodes(rootNode.next, 0);
    if (!layerNodes.length) return [];

    // 把 Layer_N 映射到 0-based 波段索引
    const bandLayerMap = new Map();
    for (let idx = 0; idx < layerNodes.length; idx++) {
      const ln = layerNodes[idx];
      const m = /(?:^|_)(\d+)$/.exec(ln.name || '');
      const bIdx = m ? (parseInt(m[1], 10) - 1) : idx;
      if (!bandLayerMap.has(bIdx)) bandLayerMap.set(bIdx, ln);
    }

    const neededBandNodes = [];
    for (let ch = 0; ch < wantBands.length; ch++) {
      const b = wantBands[ch];
      const ln = bandLayerMap.get(b) || layerNodes[b];
      if (!ln) return [];
      neededBandNodes.push(ln);
    }

    // 为每个需要的波段提取其全部 Eimg_Layer_SubSample 节点与对应 RasterDMS 位置
    const perBandSubs = [];
    for (let ch = 0; ch < neededBandNodes.length; ch++) {
      const subs = new Map();
      let subPtr = neededBandNodes[ch].child;
      while (subPtr && visited.size < MAX_NODES) {
        const sn = await readEntry(subPtr);
        if (!sn) break;
        if (sn.type === 'Eimg_Layer_SubSample' && sn.data && sn.data + 20 <= rrdFile.size) {
          const sbuf = await sliceBytes(rrdFile, sn.data, 24);
          if (sbuf.length >= 20) {
            const sdv = new DataView(sbuf.buffer, sbuf.byteOffset, sbuf.byteLength);
            const w = sdv.getUint32(0, true);
            const h = sdv.getUint32(4, true);
            const pixelType = sdv.getUint16(10, true);
            const bw = sdv.getUint32(12, true) || 64;
            const bh = sdv.getUint32(16, true) || 64;
            const dtype = hfaDtype[pixelType];
            // 找子节点中的 RasterDMS (Edms_State)
            let dmsNode = null;
            let cPtr = sn.child;
            while (cPtr && visited.size < MAX_NODES) {
              const cn = await readEntry(cPtr);
              if (!cn) break;
              if (cn.type === 'Edms_State' && cn.data && cn.data + 22 <= rrdFile.size) {
                dmsNode = cn;
                break;
              }
              cPtr = cn.next;
            }
            if (dtype && w >= 32 && h >= 32 && bw > 0 && bh > 0 && dmsNode) {
              subs.set(w + 'x' + h, { w, h, bw, bh, dtype, dmsData: dmsNode.data, dmsSize: dmsNode.dataSize });
            }
          }
        }
        subPtr = sn.next;
      }
      perBandSubs.push(subs);
    }

    const ratio0 = srcW / Math.max(1, srcH);
    const levels = [];
    const firstKeys = Array.from(perBandSubs[0].keys());
    for (const dimKey of firstKeys) {
      const infos = perBandSubs.map((m) => m.get(dimKey));
      if (infos.some((x) => !x)) continue;
      const ref = infos[0];
      const r = ref.w / Math.max(1, ref.h);
      if (Math.abs(r - ratio0) / ratio0 > 0.06) continue;
      if (ref.w >= srcW * 0.92 && ref.h >= srcH * 0.92) continue;

      const w = ref.w, h = ref.h, bw = ref.bw, bh = ref.bh, dtype = ref.dtype;
      const bpp = bytesPerDtype(dtype);
      const blocksX = Math.ceil(w / bw);
      const blocksY = Math.ceil(h / bh);
      const nBlocksExpected = blocksX * blocksY;
      const minBlkBytes = bw * bh * bpp;
      const nCh = infos.length;
      const levelId = 'rrd:' + dimKey;

      let tablesPromise = null;
      let bandTables = null;
      let broken = false;

      function ensureTables() {
        if (bandTables) return Promise.resolve(bandTables);
        if (broken) return Promise.resolve(null);
        if (tablesPromise) return tablesPromise;
        tablesPromise = (async () => {
          const tbls = [];
          for (let ch = 0; ch < nCh; ch++) {
            const inf = infos[ch];
            const hdr = await sliceBytes(rrdFile, inf.dmsData, 24);
            if (hdr.length < 22) { broken = true; return null; }
            const hdv2 = new DataView(hdr.buffer, hdr.byteOffset, hdr.byteLength);
            const nblk = hdv2.getUint32(14, true);
            const arrPtr = hdv2.getUint32(18, true);
            const useN = Math.min(nblk, nBlocksExpected);
            if (!useN || !arrPtr || arrPtr + useN * 14 > rrdFile.size) { broken = true; return null; }
            const rawArr = await sliceBytes(rrdFile, arrPtr, useN * 14);
            if (rawArr.length < useN * 14) { broken = true; return null; }
            const rdv = new DataView(rawArr.buffer, rawArr.byteOffset, rawArr.byteLength);
            const offs = new Uint32Array(nBlocksExpected);
            const sizes = new Uint32Array(nBlocksExpected);
            let validUncomp = 0, compressed = 0;
            for (let bi = 0; bi < useN; bi++) {
              const p = bi * 14;
              const off = rdv.getUint32(p + 2, true);
              const sz = rdv.getUint32(p + 6, true);
              const logValid = rdv.getUint16(p + 10, true);
              const compType = rdv.getUint16(p + 12, true);
              if (logValid && off > 0 && sz >= minBlkBytes && off + sz <= rrdFile.size) {
                if (compType === 0) {
                  offs[bi] = off;
                  sizes[bi] = sz;
                  validUncomp++;
                } else {
                  compressed++;
                }
              }
            }
            if (!validUncomp || (compressed > 0 && validUncomp === 0)) {
              broken = true;
              return null;
            }
            tbls.push({ offs, sizes });
          }
          bandTables = tbls;
          return tbls;
        })().catch(() => { broken = true; return null; });
        return tablesPromise;
      }

      async function prefetchRect(px0, py0, px1, py1) {
        const tbls = await ensureTables();
        if (!tbls) return null;
        const bx0 = clamp(Math.floor(px0 / bw), 0, blocksX - 1);
        const bx1 = clamp(Math.floor(px1 / bw), 0, blocksX - 1);
        const by0 = clamp(Math.floor(py0 / bh), 0, blocksY - 1);
        const by1 = clamp(Math.floor(py1 / bh), 0, blocksY - 1);
        const loaded = new Map();
        const jobs = [];
        for (let by = by0; by <= by1; by++) {
          for (let bx = bx0; bx <= bx1; bx++) {
            const bi = by * blocksX + bx;
            for (let ch = 0; ch < nCh; ch++) {
              const off = tbls[ch].offs[bi];
              const sz = tbls[ch].sizes[bi];
              if (!off || !sz) continue;
              const cacheKey = levelId + ':' + ch + ':' + bx + ':' + by;
              const localKey = ch + ':' + bx + ':' + by;
              jobs.push(
                sharedCache.fetch(cacheKey, async () => {
                  const u8 = await sliceBytes(rrdFile, off, sz);
                  return {
                    u8,
                    dv: dtype === 'u8' ? null : new DataView(u8.buffer, u8.byteOffset, u8.byteLength),
                    stride: bw,
                    byteSize: u8.byteLength + 64,
                  };
                }).then((blk) => { if (blk) loaded.set(localKey, blk); })
              );
            }
          }
        }
        await Promise.all(jobs);
        return loaded;
      }

      function readPixel(loaded, ch, px, py) {
        const bx = (px / bw) | 0;
        const by = (py / bh) | 0;
        const blk = loaded.get(ch + ':' + bx + ':' + by);
        if (!blk) return NaN;
        const lx = px - bx * bw;
        const ly = py - by * bh;
        const idx = ly * blk.stride + lx;
        if (dtype === 'u8') return idx < blk.u8.length ? blk.u8[idx] : NaN;
        const off = idx * bpp;
        return off + bpp <= blk.u8.byteLength ? readSampleValue(blk.dv, off, dtype, true) : NaN;
      }

      levels.push({
        source: 'rrd',
        w, h, bw, bh, blocksX, blocksY,
        scaleX: w / srcW,
        scaleY: h / srcH,
        dtype, bpp,
        fastU8Planar: dtype === 'u8',
        prefetchRect,
        readPixel,
        isBroken: () => broken,
      });
    }
    return levels;
  }

  /**
   * 为任意 TIFF / BigTIFF IFD（原始满分辨率、内建金字塔或外部 .ovr）构造按需块缓存读取器。
   */
  async function createTiffLevelSource(file, tiffImg, wantBands, srcW, srcH, sharedCache, levelTag, srcOpts) {
    srcOpts = srcOpts || {};
    const w = tiffImg.getWidth();
    const h = tiffImg.getHeight();
    const spp = tiffImg.getSamplesPerPixel ? tiffImg.getSamplesPerPixel() : 1;
    const fd = tiffImg.fileDirectory || {};
    const comp = (await readTiffTag(fd, 'Compression', 259)) || 1;
    const planar = (await readTiffTag(fd, 'PlanarConfiguration', 284)) || (tiffImg.planarConfiguration || 1);
    const photoLvl = await readTiffTag(fd, 'PhotometricInterpretation', 262);
    const paletteTable = srcOpts.paletteTable || null;
    const useReadRgb = !paletteTable && !!(srcOpts.useReadRgb || photoLvl === 5 || photoLvl === 6 || photoLvl === 8);
    const bpsRaw = await readTiffTag(fd, 'BitsPerSample', 258);
    const bps = bpsRaw ? (Array.isArray(bpsRaw) || ArrayBuffer.isView(bpsRaw) ? bpsRaw[0] : bpsRaw) : 8;
    const sfRaw = await readTiffTag(fd, 'SampleFormat', 339);
    const sampleFmt = sfRaw ? (Array.isArray(sfRaw) || ArrayBuffer.isView(sfRaw) ? sfRaw[0] : sfRaw) : 1;
    const rawDtype = tiffDtypeFromTags(bps, sampleFmt);
    const dtype = (useReadRgb || paletteTable) ? 'u8' : rawDtype;
    const bpp = bytesPerDtype(paletteTable ? rawDtype : dtype);
    const littleEndian = tiffImg.littleEndian !== false;
    const isTiled = !!tiffImg.isTiled;
    const nCh = paletteTable ? 3 : wantBands.length;
    const readSamples = paletteTable ? [0] : wantBands;

    // 快路径：无压缩分块标准 RGB/灰度/调色板 TIFF（直接 File.slice 读取原始 256×256 块，零解压开销！）
    if (!useReadRgb && !paletteTable && file && comp === 1 && isTiled) {
      const tw = tiffImg.getTileWidth ? tiffImg.getTileWidth() : (await readTiffTag(fd, 'TileWidth', 322));
      const th = tiffImg.getTileHeight ? tiffImg.getTileHeight() : (await readTiffTag(fd, 'TileLength', 323));
      const offsets = await readTiffTag(fd, 'TileOffsets', 324);
      const byteCounts = await readTiffTag(fd, 'TileByteCounts', 325);
      if (tw > 0 && th > 0 && offsets && byteCounts && offsets.length > 0) {
        const blocksX = Math.ceil(w / tw);
        const blocksY = Math.ceil(h / th);
        const tilesPerPlane = blocksX * blocksY;
        const isPlanarSep = planar === 2;
        const needCount = isPlanarSep ? (tilesPerPlane * spp) : tilesPerPlane;
        if (offsets.length >= needCount) {
          async function prefetchRect(px0, py0, px1, py1) {
            const bx0 = clamp(Math.floor(px0 / tw), 0, blocksX - 1);
            const bx1 = clamp(Math.floor(px1 / tw), 0, blocksX - 1);
            const by0 = clamp(Math.floor(py0 / th), 0, blocksY - 1);
            const by1 = clamp(Math.floor(py1 / th), 0, blocksY - 1);
            const loaded = new Map();
            const jobs = [];
            for (let by = by0; by <= by1; by++) {
              for (let bx = bx0; bx <= bx1; bx++) {
                if (isPlanarSep) {
                  for (let ch = 0; ch < nCh; ch++) {
                    const bandIdx = wantBands[ch];
                    const tIdx = bandIdx * tilesPerPlane + by * blocksX + bx;
                    const off = Number(offsets[tIdx]);
                    const sz = Number(byteCounts[tIdx]);
                    if (!(off >= 0 && sz > 0)) continue;
                    const cacheKey = levelTag + ':p:' + bandIdx + ':' + bx + ':' + by;
                    const localKey = ch + ':' + bx + ':' + by;
                    jobs.push(
                      sharedCache.fetch(cacheKey, async () => {
                        const u8 = await sliceBytes(file, off, sz);
                        return {
                          u8,
                          dv: dtype === 'u8' ? null : new DataView(u8.buffer, u8.byteOffset, u8.byteLength),
                          stride: tw,
                          byteSize: u8.byteLength + 64,
                        };
                      }).then((blk) => { if (blk) loaded.set(localKey, blk); })
                    );
                  }
                } else {
                  const tIdx = by * blocksX + bx;
                  const off = Number(offsets[tIdx]);
                  const sz = Number(byteCounts[tIdx]);
                  if (!(off >= 0 && sz > 0)) continue;
                  const cacheKey = levelTag + ':c:' + bx + ':' + by;
                  const localKey = 'c:' + bx + ':' + by;
                  jobs.push(
                    sharedCache.fetch(cacheKey, async () => {
                      const u8 = await sliceBytes(file, off, sz);
                      return {
                        u8,
                        dv: dtype === 'u8' ? null : new DataView(u8.buffer, u8.byteOffset, u8.byteLength),
                        stride: tw,
                        byteSize: u8.byteLength + 64,
                      };
                    }).then((blk) => { if (blk) loaded.set(localKey, blk); })
                  );
                }
              }
            }
            await Promise.all(jobs);
            return loaded;
          }

          function readPixel(loaded, ch, px, py) {
            const bx = (px / tw) | 0;
            const by = (py / th) | 0;
            const lx = px - bx * tw;
            const ly = py - by * th;
            if (isPlanarSep) {
              const blk = loaded.get(ch + ':' + bx + ':' + by);
              if (!blk) return NaN;
              const idx = ly * tw + lx;
              if (dtype === 'u8') return idx < blk.u8.length ? blk.u8[idx] : NaN;
              const off = idx * bpp;
              return off + bpp <= blk.u8.byteLength ? readSampleValue(blk.dv, off, dtype, littleEndian) : NaN;
            }
            const blk = loaded.get('c:' + bx + ':' + by);
            if (!blk) return NaN;
            const bandIdx = wantBands[ch];
            const idx = (ly * tw + lx) * spp + bandIdx;
            if (dtype === 'u8') return idx < blk.u8.length ? blk.u8[idx] : NaN;
            const off = idx * bpp;
            return off + bpp <= blk.u8.byteLength ? readSampleValue(blk.dv, off, dtype, littleEndian) : NaN;
          }

          /** 极速稀疏行采样（仅读目标块内 2 行像素，不污染热缓存，供无金字塔超大单图亚秒级首屏统计与概览）。 */
          async function sampleFastGrid(gw, gh, maxSampleBlocks) {
            const cap = maxSampleBlocks || 260;
            const outB = Array.from({ length: nCh }, () => (dtype === 'u8' ? new Uint8Array(gw * gh) : new Float32Array(gw * gh)));
            // 按稀疏块步长控制总读取块数 <= cap，每个选中块仅读取中心 2 行做局部 2×2 均值
            const strideB = Math.max(1, Math.ceil(Math.sqrt((blocksX * blocksY) / cap)));
            const selBx = [];
            for (let bx = 0; bx < blocksX; bx += strideB) selBx.push(bx);
            if (selBx[selBx.length - 1] !== blocksX - 1 && blocksX > 1) selBx.push(blocksX - 1);
            const selBy = [];
            for (let by = 0; by < blocksY; by += strideB) selBy.push(by);
            if (selBy[selBy.length - 1] !== blocksY - 1 && blocksY > 1) selBy.push(blocksY - 1);

            const sw = selBx.length, sh = selBy.length;
            const mini = Array.from({ length: nCh }, () => new Float32Array(sw * sh));
            const midRow = Math.min(th - 2, Math.max(0, (th >> 1) - 1));
            const rowBytes = (isPlanarSep ? tw : tw * spp) * bpp;
            const readLen = rowBytes * 2;
            const tasks = [];
            for (let sy = 0; sy < sh; sy++) {
              const by = selBy[sy];
              const actH = Math.min(th, h - by * th);
              const r0 = Math.min(Math.max(0, actH - 1), midRow);
              const rCount = r0 + 1 < actH ? 2 : 1;
              for (let sx = 0; sx < sw; sx++) {
                const bx = selBx[sx];
                const actW = Math.min(tw, w - bx * tw);
                tasks.push({ sx, sy, bx, by, r0, rCount, actW });
              }
            }
            const BATCH = 48;
            for (let k = 0; k < tasks.length; k += BATCH) {
              const part = tasks.slice(k, k + BATCH);
              await Promise.all(part.map(async (t) => {
                const idxOut = t.sy * sw + t.sx;
                const c0 = Math.max(0, Math.min(t.actW - 1, (t.actW >> 1) - 2));
                const c1 = Math.min(t.actW - 1, c0 + 3);
                if (isPlanarSep) {
                  for (let ch = 0; ch < nCh; ch++) {
                    const bandIdx = wantBands[ch];
                    const tIdx = bandIdx * tilesPerPlane + t.by * blocksX + t.bx;
                    const off = Number(offsets[tIdx]);
                    const sz = Number(byteCounts[tIdx]);
                    if (!(off >= 0 && sz > 0)) continue;
                    const sliceOff = off + t.r0 * rowBytes;
                    const u8 = await sliceBytes(file, sliceOff, Math.min(readLen, sz - t.r0 * rowBytes));
                    if (!u8.length) continue;
                    const dv = dtype === 'u8' ? null : new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
                    let acc = 0, cnt = 0;
                    for (let ry = 0; ry < t.rCount; ry++) {
                      for (let cx = c0; cx <= c1; cx++) {
                        const p = ry * tw + cx;
                        const v = dtype === 'u8'
                          ? (p < u8.length ? u8[p] : NaN)
                          : ((p * bpp + bpp <= u8.byteLength) ? readSampleValue(dv, p * bpp, dtype, littleEndian) : NaN);
                        if (isFiniteNum(v)) { acc += v; cnt++; }
                      }
                    }
                    mini[ch][idxOut] = cnt ? (acc / cnt) : 0;
                  }
                } else {
                  const tIdx = t.by * blocksX + t.bx;
                  const off = Number(offsets[tIdx]);
                  const sz = Number(byteCounts[tIdx]);
                  if (!(off >= 0 && sz > 0)) return;
                  const sliceOff = off + t.r0 * rowBytes;
                  const u8 = await sliceBytes(file, sliceOff, Math.min(readLen, sz - t.r0 * rowBytes));
                  if (!u8.length) return;
                  const dv = dtype === 'u8' ? null : new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
                  for (let ch = 0; ch < nCh; ch++) {
                    const bandIdx = wantBands[ch];
                    let acc = 0, cnt = 0;
                    for (let ry = 0; ry < t.rCount; ry++) {
                      for (let cx = c0; cx <= c1; cx++) {
                        const p = (ry * tw + cx) * spp + bandIdx;
                        const v = dtype === 'u8'
                          ? (p < u8.length ? u8[p] : NaN)
                          : ((p * bpp + bpp <= u8.byteLength) ? readSampleValue(dv, p * bpp, dtype, littleEndian) : NaN);
                        if (isFiniteNum(v)) { acc += v; cnt++; }
                      }
                    }
                    mini[ch][idxOut] = cnt ? (acc / cnt) : 0;
                  }
                }
              }));
            }
            // 双线性放大到 (gw, gh)：过滤全 0 镶嵌黑边块，避免在边界混出虚假低值灰边拉低去雾统计
            const miniValid = new Uint8Array(sw * sh);
            for (let k = 0; k < sw * sh; k++) {
              if (nCh >= 3) {
                miniValid[k] = (mini[0][k] > 0 || mini[1][k] > 0 || mini[2][k] > 0) ? 1 : 0;
              } else {
                miniValid[k] = isFiniteNum(mini[0][k]) ? 1 : 0;
              }
            }
            for (let j = 0; j < gh; j++) {
              const fyAll = ((j + 0.5) / gh) * sh - 0.5;
              const y0 = clamp(Math.floor(fyAll), 0, sh - 1);
              const y1 = clamp(y0 + 1, 0, sh - 1);
              const fy = clamp(fyAll - y0, 0, 1);
              for (let i = 0; i < gw; i++) {
                const fxAll = ((i + 0.5) / gw) * sw - 0.5;
                const x0 = clamp(Math.floor(fxAll), 0, sw - 1);
                const x1 = clamp(x0 + 1, 0, sw - 1);
                const fx = clamp(fxAll - x0, 0, 1);
                const k00 = y0 * sw + x0, k10 = y0 * sw + x1, k01 = y1 * sw + x0, k11 = y1 * sw + x1;
                const w00 = miniValid[k00] ? (1 - fx) * (1 - fy) : 0;
                const w10 = miniValid[k10] ? fx * (1 - fy) : 0;
                const w01 = miniValid[k01] ? (1 - fx) * fy : 0;
                const w11 = miniValid[k11] ? fx * fy : 0;
                const wSum = w00 + w10 + w01 + w11;
                if (wSum < 0.25) continue;
                const invW = 1 / wSum;
                const dstIdx = j * gw + i;
                for (let ch = 0; ch < nCh; ch++) {
                  const m = mini[ch];
                  const v = (m[k00] * w00 + m[k10] * w10 + m[k01] * w01 + m[k11] * w11) * invW;
                  outB[ch][dstIdx] = dtype === 'u8' ? clamp(Math.round(v), 0, 255) : v;
                }
              }
            }
            return { width: gw, height: gh, bands: outB, rawBands: mini };
          }

          return {
            source: levelTag,
            w, h, bw: tw, bh: th, blocksX, blocksY,
            scaleX: w / srcW,
            scaleY: h / srcH,
            dtype, bpp,
            fastU8Planar: isPlanarSep && dtype === 'u8',
            prefetchRect,
            readPixel,
            sampleFastGrid,
          };
        }
      }
    }

    // 通用路径：压缩分块（LZW / Deflate / JPEG / ZSTD / PackBits）或条带 TIFF，按逻辑块窗口通过 geotiff.js 解码 + 缓存
    const rps = !isTiled ? (await readTiffTag(fd, 'RowsPerStrip', 278)) : null;
    const bw = isTiled ? Math.max(64, tiffImg.getTileWidth ? tiffImg.getTileWidth() : 256) : Math.min(w, 512);
    const bh = isTiled ? Math.max(64, tiffImg.getTileHeight ? tiffImg.getTileHeight() : 256) : Math.max(64, Math.min(512, rps || 256));
    const blocksX = Math.ceil(w / bw);
    const blocksY = Math.ceil(h / bh);

    async function prefetchRect(px0, py0, px1, py1) {
      const bx0 = clamp(Math.floor(px0 / bw), 0, blocksX - 1);
      const bx1 = clamp(Math.floor(px1 / bw), 0, blocksX - 1);
      const by0 = clamp(Math.floor(py0 / bh), 0, blocksY - 1);
      const by1 = clamp(Math.floor(py1 / bh), 0, blocksY - 1);
      const loaded = new Map();
      const jobs = [];
      for (let by = by0; by <= by1; by++) {
        for (let bx = bx0; bx <= bx1; bx++) {
          const cacheKey = levelTag + ':g:' + bx + ':' + by;
          const localKey = 'g:' + bx + ':' + by;
          const x0 = bx * bw, y0 = by * bh;
          const x1 = Math.min(w, x0 + bw), y1 = Math.min(h, y0 + bh);
          jobs.push(
            sharedCache.fetch(cacheKey, async () => {
              const rasters = (useReadRgb && typeof tiffImg.readRGB === 'function')
                ? await tiffImg.readRGB({ window: [x0, y0, x1, y1], interleave: false })
                : await tiffImg.readRasters({
                    window: [x0, y0, x1, y1],
                    samples: readSamples,
                    interleave: false,
                  });
              const arrs = Array.from(rasters);
              let byteSize = 128;
              for (const a of arrs) byteSize += (a && a.byteLength) || 0;
              return { bands: arrs, stride: x1 - x0, byteSize };
            }).then((blk) => { if (blk) loaded.set(localKey, blk); })
          );
        }
      }
      await Promise.all(jobs);
      return loaded;
    }

    function readPixel(loaded, ch, px, py) {
      const bx = (px / bw) | 0;
      const by = (py / bh) | 0;
      const blk = loaded.get('g:' + bx + ':' + by);
      if (!blk) return NaN;
      const lx = px - bx * bw;
      const ly = py - by * bh;
      const idx = ly * blk.stride + lx;
      if (paletteTable) {
        const b0 = blk.bands[0];
        if (!b0 || idx >= b0.length) return NaN;
        const ci = b0[idx];
        if (ci < 0 || ci >= paletteTable.len) return NaN;
        return ch === 0 ? paletteTable.r[ci] : (ch === 1 ? paletteTable.g[ci] : paletteTable.b[ci]);
      }
      if (!blk.bands[ch]) return NaN;
      return idx < blk.bands[ch].length ? blk.bands[ch][idx] : NaN;
    }

    /** 压缩/条带无金字塔 TIFF 极速稀疏块采样（最多解压 <=36 块并在块内做 4×4 采样，兼复用共享缓存）。 */
    async function sampleFastGrid(gw, gh, maxSampleBlocks) {
      const cap = Math.min(maxSampleBlocks || 36, 36);
      const strideB = Math.max(1, Math.ceil(Math.sqrt((blocksX * blocksY) / cap)));
      const selBx = [];
      for (let bx = 0; bx < blocksX; bx += strideB) selBx.push(bx);
      if (selBx[selBx.length - 1] !== blocksX - 1 && blocksX > 1) selBx.push(blocksX - 1);
      const selBy = [];
      for (let by = 0; by < blocksY; by += strideB) selBy.push(by);
      if (selBy[selBy.length - 1] !== blocksY - 1 && blocksY > 1) selBy.push(blocksY - 1);

      const loaded = new Map();
      const tasks = [];
      for (let sj = 0; sj < selBy.length; sj++) {
        for (let si = 0; si < selBx.length; si++) {
          tasks.push([selBx[si], selBy[sj]]);
        }
      }
      const BATCH = 8;
      for (let k = 0; k < tasks.length; k += BATCH) {
        await Promise.all(tasks.slice(k, k + BATCH).map(async ([bx, by]) => {
          const m = await prefetchRect(bx * bw, by * bh, bx * bw, by * bh);
          if (m) m.forEach((v, kk) => loaded.set(kk, v));
        }));
      }

      const sub = 4;
      const sw = selBx.length * sub;
      const sh = selBy.length * sub;
      const mini = Array.from({ length: nCh }, () => new Float32Array(sw * sh));
      const miniValid = new Uint8Array(sw * sh);
      for (let sj = 0; sj < selBy.length; sj++) {
        const by = selBy[sj];
        const yBase = by * bh;
        const bHActual = Math.min(bh, h - yBase);
        for (let si = 0; si < selBx.length; si++) {
          const bx = selBx[si];
          const xBase = bx * bw;
          const bWActual = Math.min(bw, w - xBase);
          for (let sy = 0; sy < sub; sy++) {
            const py = clamp(yBase + Math.floor(((sy + 0.5) / sub) * bHActual), 0, h - 1);
            for (let sx = 0; sx < sub; sx++) {
              const px = clamp(xBase + Math.floor(((sx + 0.5) / sub) * bWActual), 0, w - 1);
              const pos = (sj * sub + sy) * sw + (si * sub + sx);
              let anyValid = false;
              for (let ch = 0; ch < nCh; ch++) {
                const v = readPixel(loaded, ch, px, py);
                if (isFiniteNum(v)) {
                  mini[ch][pos] = v;
                  if (v !== 0) anyValid = true;
                }
              }
              miniValid[pos] = (nCh >= 3 ? (anyValid ? 1 : 0) : (isFiniteNum(mini[0][pos]) ? 1 : 0));
            }
          }
        }
      }

      const outB = Array.from({ length: nCh }, () => (dtype === 'u8' ? new Uint8Array(gw * gh) : new Float32Array(gw * gh)));
      for (let j = 0; j < gh; j++) {
        const fyAll = ((j + 0.5) / gh) * sh - 0.5;
        const y0 = clamp(Math.floor(fyAll), 0, sh - 1), y1 = clamp(y0 + 1, 0, sh - 1);
        const fy = clamp(fyAll - y0, 0, 1);
        for (let i = 0; i < gw; i++) {
          const fxAll = ((i + 0.5) / gw) * sw - 0.5;
          const x0 = clamp(Math.floor(fxAll), 0, sw - 1), x1 = clamp(x0 + 1, 0, sw - 1);
          const fx = clamp(fxAll - x0, 0, 1);
          const k00 = y0 * sw + x0, k10 = y0 * sw + x1, k01 = y1 * sw + x0, k11 = y1 * sw + x1;
          const w00 = miniValid[k00] ? (1 - fx) * (1 - fy) : 0;
          const w10 = miniValid[k10] ? fx * (1 - fy) : 0;
          const w01 = miniValid[k01] ? (1 - fx) * fy : 0;
          const w11 = miniValid[k11] ? fx * fy : 0;
          const wSum = w00 + w10 + w01 + w11;
          if (wSum < 0.25) continue;
          const invW = 1 / wSum;
          const dstIdx = j * gw + i;
          for (let ch = 0; ch < nCh; ch++) {
            const m = mini[ch];
            const v = (m[k00] * w00 + m[k10] * w10 + m[k01] * w01 + m[k11] * w11) * invW;
            outB[ch][dstIdx] = dtype === 'u8' ? clamp(Math.round(v), 0, 255) : v;
          }
        }
      }
      return { width: gw, height: gh, bands: outB, rawBands: mini };
    }

    return {
      source: levelTag,
      w, h, bw, bh, blocksX, blocksY,
      scaleX: w / srcW,
      scaleY: h / srcH,
      dtype, bpp,
      fastU8Planar: false,
      prefetchRect,
      readPixel,
      sampleFastGrid,
    };
  }

  /**
   * 基于 .aux.xml 全局直方图或抽样数据计算防偏色拉伸参数与 8-bit LUT。
   */
  function computeGeoTiffStretches(sampleBands, auxInfo, cfg) {
    const nColorCh = cfg.useRGB ? 3 : 1;
    const dtype = cfg.dtype || 'u8';
    const isU8 = dtype === 'u8';
    const nodata = cfg.nodata;
    const zeroAsTransparent = !!cfg.zeroAsTransparent;
    const wantBands = cfg.wantBands || [0, 1, 2];

    const stats = [];
    for (let ch = 0; ch < nColorCh; ch++) {
      const bandIdx = wantBands[ch];
      const auxBand = auxInfo && auxInfo.bandStats && auxInfo.bandStats[bandIdx];
      if (auxBand && isFiniteNum(auxBand.p05) && isFiniteNum(auxBand.p50) && isFiniteNum(auxBand.p995) && auxBand.p995 > auxBand.p05) {
        stats.push({ p05: auxBand.p05, p50: auxBand.p50, p995: auxBand.p995 });
        continue;
      }
      const arr = sampleBands && sampleBands[ch];
      if (!arr || !arr.length) {
        stats.push({ p05: 0, p50: 128, p995: 255 });
        continue;
      }
      const vals = [];
      const step = Math.max(1, Math.floor(arr.length / 30000));
      const b0 = sampleBands[0], b1 = cfg.useRGB ? sampleBands[1] : null, b2 = cfg.useRGB ? sampleBands[2] : null;
      for (let i = 0; i < arr.length; i += step) {
        const v = arr[i];
        if (cfg.useRGB && (nodata === 0 || zeroAsTransparent)) {
          if (b0[i] === 0 && b1[i] === 0 && b2[i] === 0) continue;
        } else {
          if (isNoData(v, nodata)) continue;
        }
        if (isFiniteNum(v)) vals.push(v);
      }
      if (!vals.length) {
        stats.push({ p05: 0, p50: 128, p995: 255 });
        continue;
      }
      vals.sort((a, b) => a - b);
      stats.push({
        p05: vals[Math.floor(vals.length * 0.005)],
        p50: vals[Math.floor(vals.length * 0.50)],
        p995: vals[Math.floor(vals.length * 0.995)],
      });
    }

    // 正常满量程 8-bit 真彩航拍正射（或调色板专题图）保持原色 passthrough，避免强拉偏色
    const isFullRangeRgb = !!cfg.forcePassthrough || (isU8 && cfg.useRGB && !cfg.isMultiSpectral &&
      Math.max(stats[0].p995, stats[1].p995, stats[2].p995) >= 210 &&
      Math.min(stats[0].p05, stats[1].p05, stats[2].p05) <= 15 &&
      ((stats[0].p50 + stats[1].p50 + stats[2].p50) / 3) >= 75);

    const stretches = [];
    const luts = isU8 ? [] : null;
    if (isFullRangeRgb) {
      for (let ch = 0; ch < nColorCh; ch++) {
        stretches.push({ min: 0, max: 255, gamma: 1.0 });
        if (luts) {
          const lut = new Uint8Array(256);
          for (let v = 0; v < 256; v++) lut[v] = v;
          luts.push(lut);
        }
      }
      return { stretches, luts };
    }

    // 计算各通道基线（去大气雾霾）与跨度；3 波段 RGB 加入通道增益均衡保护，杜绝窄方差蓝波段溢出偏色
    const los = [];
    const rawSpans = [];
    for (let ch = 0; ch < nColorCh; ch++) {
      const s = stats[ch];
      const lo = isU8 ? Math.max(0, s.p05 - 1) : s.p05;
      const hi = isU8 ? Math.min(255, Math.max(s.p995, lo + 18)) : Math.max(s.p995, lo + 1e-6);
      los.push(lo);
      rawSpans.push(Math.max(1e-6, hi - lo));
    }
    const maxSpan = cfg.useRGB ? Math.max(rawSpans[0], rawSpans[1], rawSpans[2]) : rawSpans[0];
    let avgMidNorm = 0;
    const effSpans = [];
    for (let ch = 0; ch < nColorCh; ch++) {
      // 限制窄方差通道的最大额外增益不超过主通道的 1.25×（保护 8-bit 融合遥感图不发冷发蓝）
      const span = cfg.useRGB ? Math.max(rawSpans[ch], maxSpan * 0.80) : rawSpans[ch];
      effSpans.push(span);
      avgMidNorm += clamp((stats[ch].p50 - los[ch]) / span, 0, 1);
    }
    avgMidNorm /= nColorCh;
    const gamma = (isU8 && avgMidNorm > 0.03 && avgMidNorm < 0.36) ? 0.84 : 1.0;

    for (let ch = 0; ch < nColorCh; ch++) {
      const lo = los[ch];
      const hi = lo + effSpans[ch];
      stretches.push({ min: lo, max: hi, gamma });
      if (luts) {
        const lut = new Uint8Array(256);
        const inv = 1 / Math.max(1e-6, hi - lo);
        for (let v = 0; v < 256; v++) {
          let t = clamp((v - lo) * inv, 0, 1);
          if (gamma !== 1.0) t = Math.pow(t, gamma);
          lut[v] = Math.round(t * 255);
        }
        luts.push(lut);
      }
    }
    return { stretches, luts };
  }

  /** 已挂载的 3 波段流式遥感图层注册表（用于多景重叠区自动辐射匀色，卸载时自动清理）。 */
  const activeStreamingMosaicRegistry = [];

  /** 2D 凸包（Andrew Monotone Chain），返回逆时针有序顶点数组 [[x,y], ...]。 */
  function convexHull2D(pts) {
    if (!pts || pts.length < 3) return pts || [];
    const sorted = pts.slice().sort((a, b) => (a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1]));
    const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
    const lower = [];
    for (let i = 0; i < sorted.length; i++) {
      const p = sorted[i];
      while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
      lower.push(p);
    }
    const upper = [];
    for (let i = sorted.length - 1; i >= 0; i--) {
      const p = sorted[i];
      while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
      upper.push(p);
    }
    lower.pop();
    upper.pop();
    return lower.concat(upper);
  }

  /**
   * 针对带旋转 0 值镶嵌黑边的遥感卫星景，拟合四条有效倾斜边界并精修到原始像元级精度，
   * 输出 O(1) 像素距离模型用于自动切除波段错位彩边（荧光绿/暗晕）+ Smoothstep 柔和羽化。
   * 对不规则裁剪多边形（如行政区）自动校验跳过，绝不误切有效数据。
   */
  async function fitRotatedFootprintEdges(maskDec, srcW, srcH, level0) {
    if (!maskDec || !maskDec.bands || maskDec.bands.length < 3) return null;
    const gw = maskDec.width, gh = maskDec.height;
    if (gw < 24 || gh < 24) return null;
    const b0 = maskDec.bands[0], b1 = maskDec.bands[1], b2 = maskDec.bands[2];
    const isVal = (i, j) => {
      const idx = j * gw + i;
      return b0[idx] > 0 || b1[idx] > 0 || b2[idx] > 0;
    };

    const sxStep = srcW / gw;
    const syStep = srcH / gh;
    const boundaryPts = [];
    let validCount = 0;
    let cxAcc = 0, cyAcc = 0;

    for (let j = 0; j < gh; j++) {
      let first = -1, last = -1;
      for (let i = 0; i < gw; i++) {
        if (isVal(i, j)) {
          if (first < 0) first = i;
          last = i;
          validCount++;
          cxAcc += (i + 0.5) * sxStep;
          cyAcc += (j + 0.5) * syStep;
        }
      }
      if (first >= 0 && last > first) {
        boundaryPts.push([(first + 0.5) * sxStep, (j + 0.5) * syStep]);
        boundaryPts.push([(last + 0.5) * sxStep, (j + 0.5) * syStep]);
      }
    }
    if (validCount < gw * gh * 0.25 || boundaryPts.length < 24) return null;
    // 如果有效像素已几乎占满整个外接矩形（>98.5%，如无黑边航拍图），说明不是倾斜黑边景
    if (validCount > gw * gh * 0.985) return null;

    const cx = cxAcc / validCount;
    const cy = cyAcc / validCount;

    const hull = convexHull2D(boundaryPts);
    if (hull.length < 4) return null;

    // 合并近似共线的相邻凸包边（夹角 < 4.5°）
    const segs = [];
    for (let i = 0; i < hull.length; i++) {
      const a = hull[i], b = hull[(i + 1) % hull.length];
      const dx = b[0] - a[0], dy = b[1] - a[1];
      const len = Math.hypot(dx, dy);
      if (len < Math.max(sxStep, syStep) * 0.5) continue;
      const ux = dx / len, uy = dy / len;
      if (segs.length && (segs[segs.length - 1].ux * ux + segs[segs.length - 1].uy * uy) > 0.9969) {
        const prev = segs[segs.length - 1];
        prev.b = b;
        const ndx = prev.b[0] - prev.a[0], ndy = prev.b[1] - prev.a[1];
        prev.len = Math.hypot(ndx, ndy);
        prev.ux = ndx / prev.len;
        prev.uy = ndy / prev.len;
      } else {
        segs.push({ a, b, len, ux, uy });
      }
    }
    if (segs.length >= 2 && (segs[0].ux * segs[segs.length - 1].ux + segs[0].uy * segs[segs.length - 1].uy) > 0.9969) {
      segs[0].a = segs[segs.length - 1].a;
      const ndx = segs[0].b[0] - segs[0].a[0], ndy = segs[0].b[1] - segs[0].a[1];
      segs[0].len = Math.hypot(ndx, ndy);
      segs[0].ux = ndx / segs[0].len;
      segs[0].uy = ndy / segs[0].len;
      segs.pop();
    }
    if (segs.length < 4) return null;

    const totalPerim = segs.reduce((s, e) => s + e.len, 0);
    const top4 = segs.slice().sort((a, b) => b.len - a.len).slice(0, 4);
    const top4Perim = top4.reduce((s, e) => s + e.len, 0);
    // 校验 1：四条主直边必须占整个凸包周长 >= 92%（排除不规则裁剪行政区/多边形）
    if (top4Perim / Math.max(1, totalPerim) < 0.92) return null;

    // 计算凸包面积与实际有效面积比，过滤掉带大缺口/不规则形状
    let hullArea = 0;
    for (let i = 0; i < hull.length; i++) {
      const p1 = hull[i], p2 = hull[(i + 1) % hull.length];
      hullArea += p1[0] * p2[1] - p2[0] * p1[1];
    }
    hullArea = Math.abs(hullArea) * 0.5;
    const validArea = validCount * sxStep * syStep;
    if (hullArea <= 0 || hullArea / Math.max(1, validArea) > 1.08) return null;

    // 构造 4 条单位内向法线方程：d = nx * sx + ny * sy + c >= 0 表示位于有效区内
    const edges = top4.map((seg) => {
      let nx = -seg.uy, ny = seg.ux;
      const mx = 0.5 * (seg.a[0] + seg.b[0]), my = 0.5 * (seg.a[1] + seg.b[1]);
      if (nx * (cx - mx) + ny * (cy - my) < 0) { nx = -nx; ny = -ny; }
      return {
        a: seg.a, b: seg.b, len: seg.len,
        nx, ny,
        c: -(nx * seg.a[0] + ny * seg.a[1]),
      };
    });

    // 精修每条边到原始 1:1 像元精度（4 条边 × 5 个中段探测点并发预取，仅 ~10-20 块，亚秒级完成）
    let refined = false;
    if (level0 && level0.w === srcW && level0.h === srcH && typeof level0.prefetchRect === 'function') {
      try {
        const searchHalf = Math.max(64, Math.ceil(Math.max(sxStep, syStep) * 1.8));
        const probeTs = [0.20, 0.35, 0.50, 0.65, 0.80];
        await Promise.all(edges.map(async (e) => {
          const hitPts = (await Promise.all(probeTs.map(async (t) => {
            const px = e.a[0] + (e.b[0] - e.a[0]) * t;
            const py = e.a[1] + (e.b[1] - e.a[1]) * t;
            const x0 = clamp(Math.floor(px - Math.abs(e.nx) * searchHalf - 2), 0, srcW - 1);
            const x1 = clamp(Math.ceil(px + Math.abs(e.nx) * searchHalf + 2), 0, srcW - 1);
            const y0 = clamp(Math.floor(py - Math.abs(e.ny) * searchHalf - 2), 0, srcH - 1);
            const y1 = clamp(Math.ceil(py + Math.abs(e.ny) * searchHalf + 2), 0, srcH - 1);
            const loaded = await level0.prefetchRect(x0, y0, x1, y1);
            if (!loaded || !loaded.size) return null;
            // 沿外→内（d 从 -searchHalf 到 +searchHalf）找第一个有效非 0 像素跳变点
            let firstValidD = null;
            let sawZero = false;
            for (let d = -searchHalf; d <= searchHalf; d++) {
              const qx = clamp(Math.round(px + e.nx * d), 0, srcW - 1);
              const qy = clamp(Math.round(py + e.ny * d), 0, srcH - 1);
              const v0 = level0.readPixel(loaded, 0, qx, qy);
              const v1 = level0.readPixel(loaded, 1, qx, qy);
              const v2 = level0.readPixel(loaded, 2, qx, qy);
              const nz = (v0 > 0 || v1 > 0 || v2 > 0);
              if (!nz) {
                sawZero = true;
              } else if (sawZero) {
                firstValidD = d;
                break;
              }
            }
            return firstValidD != null ? [px + e.nx * firstValidD, py + e.ny * firstValidD] : null;
          }))).filter(Boolean);
          if (hitPts.length >= 3) {
            let mx = 0, my = 0;
            for (const p of hitPts) { mx += p[0]; my += p[1]; }
            mx /= hitPts.length; my /= hitPts.length;
            let sxx = 0, sxy = 0, syy = 0;
            for (const p of hitPts) {
              const dx = p[0] - mx, dy = p[1] - my;
              sxx += dx * dx; sxy += dx * dy; syy += dy * dy;
            }
            const angle = 0.5 * Math.atan2(2 * sxy, sxx - syy);
            const ux = Math.cos(angle), uy = Math.sin(angle);
            let nx = -uy, ny = ux;
            if (nx * e.nx + ny * e.ny < 0) { nx = -nx; ny = -ny; }
            let maxProj = -Infinity;
            for (const p of hitPts) {
              const proj = nx * p[0] + ny * p[1];
              if (proj > maxProj) maxProj = proj;
            }
            e.nx = nx;
            e.ny = ny;
            e.c = -maxProj;
            refined = true;
          }
        }));
      } catch (_) { /* 精修失败时安全沿用粗网格拟合 */ }
    }

    // 若未能精修到 1:1 像元，则把粗网格步长误差安全内缩进裁剪宽度
    const baseTrim = refined ? 16 : Math.max(16, Math.ceil(Math.max(sxStep, syStep) * 0.85) + 12);
    const featherPx = clamp(Math.round(Math.min(srcW, srcH) * 0.012), 48, 210);
    return {
      edges,
      trimPx: baseTrim,
      featherPx: featherPx,
      invFeather: 1 / featherPx,
      trimPlusFeather: baseTrim + featherPx,
      refined,
    };
  }

  /** 计算原图坐标 (sx, sy) 处受斜边裁切与三次 Smoothstep 羽化后的不透明度 [0..255]。 */
  function evalEdgeAlpha(edgeModel, sx, sy) {
    const es = edgeModel.edges;
    const d0 = es[0].nx * sx + es[0].ny * sy + es[0].c;
    if (d0 <= edgeModel.trimPx) return 0;
    const d1 = es[1].nx * sx + es[1].ny * sy + es[1].c;
    if (d1 <= edgeModel.trimPx) return 0;
    const d2 = es[2].nx * sx + es[2].ny * sy + es[2].c;
    if (d2 <= edgeModel.trimPx) return 0;
    const d3 = es[3].nx * sx + es[3].ny * sy + es[3].c;
    if (d3 <= edgeModel.trimPx) return 0;
    let d = d0 < d1 ? d0 : d1;
    if (d2 < d) d = d2;
    if (d3 < d) d = d3;
    if (d >= edgeModel.trimPlusFeather) return 255;
    const u = (d - edgeModel.trimPx) * edgeModel.invFeather;
    return Math.round((u * u * (3 - 2 * u)) * 255);
  }

  /** 从参考网格中双线性读取原始 DN 值（供多景重叠匀色零磁盘 I/O 采样）。 */
  function sampleRefGridRgb(grid, srcW, srcH, sx, sy) {
    if (!grid || !grid.bands || grid.bands.length < 3) return null;
    const gw = grid.width, gh = grid.height;
    const gx = (sx + 0.5) * (gw / srcW) - 0.5;
    const gy = (sy + 0.5) * (gh / srcH) - 0.5;
    if (gx < 0 || gy < 0 || gx > gw - 1 || gy > gh - 1) return null;
    const x0 = Math.floor(gx), y0 = Math.floor(gy);
    const x1 = Math.min(gw - 1, x0 + 1), y1 = Math.min(gh - 1, y0 + 1);
    const fx = gx - x0, fy = gy - y0;
    const b0 = grid.bands[0], b1 = grid.bands[1], b2 = grid.bands[2];
    const i00 = y0 * gw + x0, i10 = y0 * gw + x1, i01 = y1 * gw + x0, i11 = y1 * gw + x1;
    const v00 = b0[i00] || b1[i00] || b2[i00];
    const v10 = b0[i10] || b1[i10] || b2[i10];
    const v01 = b0[i01] || b1[i01] || b2[i01];
    const v11 = b0[i11] || b1[i11] || b2[i11];
    if (!v00 || !v10 || !v01 || !v11) return null;
    const w00 = (1 - fx) * (1 - fy), w10 = fx * (1 - fy), w01 = (1 - fx) * fy, w11 = fx * fy;
    return [
      b0[i00] * w00 + b0[i10] * w10 + b0[i01] * w01 + b0[i11] * w11,
      b1[i00] * w00 + b1[i10] * w10 + b1[i01] * w01 + b1[i11] * w11,
      b2[i00] * w00 + b2[i10] * w10 + b2[i01] * w01 + b2[i11] * w11,
    ];
  }

  /**
   * 检测当前流式 3 波段 RGB 遥感图与已挂载相邻景的重叠区，
   * 在纯净重叠区采同位像素做均值/标准差辐射配准，把匀色变换直接烘焙进当前景 256 级 LUT。
   */
  function harmonizeStreamingLutsWithPeers(curRec) {
    if (!curRec || !curRec.luts || curRec.luts.length < 3 || !curRec.refGrid) return false;
    // 清理已移除图层
    for (let i = activeStreamingMosaicRegistry.length - 1; i >= 0; i--) {
      if (activeStreamingMosaicRegistry[i].isRemoved()) activeStreamingMosaicRegistry.splice(i, 1);
    }
    if (!activeStreamingMosaicRegistry.length) return false;

    const g1 = curRec.geo;
    const curVals = [[], [], []];
    const refVals = [[], [], []];

    for (let pi = 0; pi < activeStreamingMosaicRegistry.length; pi++) {
      const peer = activeStreamingMosaicRegistry[pi];
      if (!peer || !peer.luts || peer.luts.length < 3 || !peer.refGrid) continue;
      // 仅对空间分辨率相近（0.25x~4x）的同类遥感影像做重叠匀色
      const resRatio = curRec.degPerPx / Math.max(1e-12, peer.degPerPx);
      if (resRatio < 0.25 || resRatio > 4.0) continue;

      const g2 = peer.geo;
      const oW = Math.max(g1.west, g2.west), oE = Math.min(g1.east, g2.east);
      const oS = Math.max(g1.south, g2.south), oN = Math.min(g1.north, g2.north);
      if (oE <= oW || oN <= oS) continue;

      const N = 28;
      for (let j = 0; j < N; j++) {
        const lat = oS + ((j + 0.5) / N) * (oN - oS);
        for (let i = 0; i < N; i++) {
          const lon = oW + ((i + 0.5) / N) * (oE - oW);
          const p1 = curRec.lonLatToSrcPx(lon, lat);
          const p2 = peer.lonLatToSrcPx(lon, lat);
          if (!p1 || !p2) continue;
          // 跳过边缘 48px 彩边/羽化带，只采双方纯净内部有效像素
          if (curRec.edgeModel && evalEdgeAlpha(curRec.edgeModel, p1[0], p1[1]) < 245) continue;
          if (peer.edgeModel && evalEdgeAlpha(peer.edgeModel, p2[0], p2[1]) < 245) continue;
          const rgb1 = sampleRefGridRgb(curRec.refGrid, curRec.srcW, curRec.srcH, p1[0], p1[1]);
          const rgb2 = sampleRefGridRgb(peer.refGrid, peer.srcW, peer.srcH, p2[0], p2[1]);
          if (!rgb1 || !rgb2) continue;
          for (let ch = 0; ch < 3; ch++) {
            const v1 = curRec.luts[ch][clamp(Math.round(rgb1[ch]), 0, 255)] / 255;
            const v2 = peer.luts[ch][clamp(Math.round(rgb2[ch]), 0, 255)] / 255;
            // 剔除饱和死白/死黑点避免统计偏斜
            if (v1 > 0.01 && v1 < 0.99 && v2 > 0.01 && v2 < 0.99) {
              curVals[ch].push(v1);
              refVals[ch].push(v2);
            }
          }
        }
      }
    }

    if (curVals[0].length < 24 || curVals[1].length < 24 || curVals[2].length < 24) return false;

    for (let ch = 0; ch < 3; ch++) {
      const a = curVals[ch], b = refVals[ch];
      const n = a.length;
      let ma = 0, mb = 0;
      for (let i = 0; i < n; i++) { ma += a[i]; mb += b[i]; }
      ma /= n; mb /= n;
      let va = 0, vb = 0;
      for (let i = 0; i < n; i++) {
        const da = a[i] - ma, db = b[i] - mb;
        va += da * da; vb += db * db;
      }
      const sda = Math.sqrt(va / n), sdb = Math.sqrt(vb / n);
      const gain = clamp(sdb / Math.max(0.03, sda), 0.72, 1.40);
      const lut = curRec.luts[ch];
      for (let v = 0; v < 256; v++) {
        const t = lut[v] / 255;
        // 按 0.92 权重平滑对齐重叠区均值与对比度，保持色彩高度统一且自然
        const aligned = (t - ma) * gain + mb;
        const blended = t * 0.08 + aligned * 0.92;
        lut[v] = clamp(Math.round(blended * 255), 0, 255);
      }
    }
    return true;
  }

  /**
   * 尝试以「按需多级流式瓦片引擎」挂载超大 GeoTIFF / BigTIFF。
   * 仅对超大尺寸（>2048px 或 >64MB）且具备有效定位的标准遥感/航拍图生效；
   * 小图或特殊色彩模型（调色板 / YCbCr / CMYK）返回 null 回退单图解码。
   */
  async function mountStreamingGeoTiff(le, file, sidecars, name, opts) {
    opts = opts || {};
    if (!file || typeof file.slice !== 'function') return null;
    const GeoTIFF = window.GeoTIFF;
    if (!GeoTIFF) return null;

    const tiff = await GeoTIFF.fromBlob(file);
    const img0 = await tiff.getImage(0);
    const srcW = img0.getWidth();
    const srcH = img0.getHeight();
    const isLarge = srcW > 2048 || srcH > 2048 || (file.size || 0) > 64 * 1024 * 1024;
    if (!isLarge) return null;

    const fd = img0.fileDirectory || {};
    const photo = await readTiffTag(fd, 'PhotometricInterpretation', 262);
    const spp = img0.getSamplesPerPixel ? img0.getSamplesPerPixel() : 1;
    const rawColorMap = (photo === 3 || spp === 1) ? await readTiffTag(fd, 'ColorMap', 320) : null;
    let paletteTable = null;
    if (rawColorMap && rawColorMap.length >= 6) {
      const nColors = Math.floor(rawColorMap.length / 3);
      const palR = new Uint8Array(nColors);
      const palG = new Uint8Array(nColors);
      const palB = new Uint8Array(nColors);
      for (let i = 0; i < nColors; i++) {
        palR[i] = clamp(Math.round(rawColorMap[i] / 257), 0, 255);
        palG[i] = clamp(Math.round(rawColorMap[nColors + i] / 257), 0, 255);
        palB[i] = clamp(Math.round(rawColorMap[2 * nColors + i] / 257), 0, 255);
      }
      paletteTable = { r: palR, g: palG, b: palB, len: nColors };
    }
    const isPalette = !!paletteTable;
    const isSpecialRgb = isPalette || (photo === 5 || photo === 6 || photo === 8);
    if (!isPalette && isSpecialRgb && typeof img0.readRGB !== 'function') return null;

    const sc = sidecars || new Map();
    const prjText = opts.prjText || (sc.has('prj') ? await readText(sc.get('prj')) : null);
    const auxText = sc.has('aux.xml') ? await readText(sc.get('aux.xml')) : (sc.has('aux') ? await readText(sc.get('aux')) : null);
    const auxInfo = auxText ? parseAuxXml(auxText) : null;
    const wldText = sc.has('wld') ? await readText(sc.get('wld')) : null;
    const tabText = sc.has('tab') ? await readText(sc.get('tab')) : null;

    // 1) 提取地理参考（仿射 / ModelTransformation / WorldFile / aux.xml / tab / GCPs / RPC）
    let gt = null;
    let geoSource = 'GeoTIFF 仿射变换';
    const modelTrans = await readTiffTag(fd, 'ModelTransformation', 34264);
    if (modelTrans && modelTrans.length >= 16) {
      gt = [modelTrans[3], modelTrans[0], modelTrans[1], modelTrans[7], modelTrans[4], modelTrans[5]];
      geoSource = 'GeoTIFF ModelTransformation';
    } else {
      let origin = null, res = null;
      try { origin = img0.getOrigin(); res = img0.getResolution(); } catch (_) { /* ignore */ }
      if (origin && res && isFiniteNum(origin[0]) && isFiniteNum(origin[1]) && isFiniteNum(res[0]) && isFiniteNum(res[1])) {
        gt = [origin[0], res[0], 0, origin[1], 0, res[1]];
      }
    }
    if (!gt && wldText) {
      gt = parseWorldFile(wldText);
      if (gt) geoSource = 'World File（.tfw/.wld）';
    }
    if (!gt && auxInfo && auxInfo.geoTransform) {
      gt = auxInfo.geoTransform;
      geoSource = 'PAM .aux.xml GeoTransform';
    }
    if (!gt && tabText) {
      const tab = parseMapInfoTab(tabText);
      if (tab) { gt = tab.geoTransform; geoSource = tab.source; }
    }
    const modelTiepoint = !gt ? await readTiffTag(fd, 'ModelTiepoint', 33922) : null;
    if (!gt && modelTiepoint && modelTiepoint.length >= 18) {
      const tp = modelTiepoint;
      const gcps = [];
      for (let i = 0; i + 5 < tp.length; i += 6) {
        gcps.push({ px: tp[i], py: tp[i + 1], x: tp[i + 3], y: tp[i + 4] });
      }
      gt = fitAffineFromGcps(gcps);
      if (gt) geoSource = 'GeoTIFF 控制点拟合（' + gcps.length + ' GCP）';
    }

    const geoKeys = typeof img0.getGeoKeys === 'function' ? img0.getGeoKeys() : null;
    const crsEntry = crsFromGeoKeys(geoKeys, prjText || (auxInfo && auxInfo.srs) || null);
    let geo = gt ? buildGeoFromAffine(gt, srcW, srcH, crsEntry, geoSource) : null;

    if (!geo || geo.invalidDegrees) {
      let rpc = opts.rpc || null;
      if (!rpc && window.LERpc) {
        if (opts.rpcText) rpc = window.LERpc.parse(opts.rpcText);
        if (!rpc && sc.has('rpb')) rpc = window.LERpc.parse(await readText(sc.get('rpb')));
        if (!rpc && sc.has('rpc')) rpc = window.LERpc.parse(await readText(sc.get('rpc')));
        if (!rpc && auxInfo && auxInfo.rpc) rpc = auxInfo.rpc;
        if (!rpc && typeof window.LERpc.fromGeoTiffTag === 'function') {
          const rpcTag = await readTiffTag(fd, 'RPCCoefficientTag', 50844);
          if (rpcTag) rpc = window.LERpc.fromGeoTiffTag(rpcTag);
        }
      }
      if (rpc && window.LERpc) {
        const fp = window.LERpc.footprint(rpc, srcW, srcH);
        if (fp) {
          geo = {
            mode: 'rpc',
            west: fp.west, south: fp.south, east: fp.east, north: fp.north,
            rpc: rpc,
            crsInfo: { source: 'RPC（' + (rpc.source || 'rpb') + '）', wkt: null, epsg: 4326, geographic: true, applied: false },
            source: 'RPC（' + (rpc.source || 'rpb') + '）',
          };
        }
      }
    }
    if (!geo || geo.invalidDegrees) return null;

    // 2) 波段、数据类型与 NoData
    let nodata = null;
    try {
      if (typeof img0.getGDALNoData === 'function') {
        const nd = img0.getGDALNoData();
        if (isFiniteNum(nd)) nodata = nd;
      }
    } catch (_) { /* ignore */ }
    if (nodata == null) {
      const ndRaw = await readTiffTag(fd, 'GDAL_NODATA', 42113);
      if (ndRaw != null) {
        const nd = Number(String(ndRaw).replace(/\0/g, '').trim());
        if (isFiniteNum(nd)) nodata = nd;
      }
    }
    if (nodata == null && auxInfo && auxInfo.nodata != null) nodata = auxInfo.nodata;

    const extraSamples = await readTiffTag(fd, 'ExtraSamples', 338);
    const hasExtraAlpha = Array.isArray(extraSamples) || ArrayBuffer.isView(extraSamples)
      ? Array.from(extraSamples).some((v) => v === 1 || v === 2)
      : (extraSamples === 1 || extraSamples === 2);
    const bpsRaw = await readTiffTag(fd, 'BitsPerSample', 258);
    const bps = bpsRaw ? (Array.isArray(bpsRaw) || ArrayBuffer.isView(bpsRaw) ? bpsRaw[0] : bpsRaw) : 8;
    const sfRaw = await readTiffTag(fd, 'SampleFormat', 339);
    const sampleFmt = sfRaw ? (Array.isArray(sfRaw) || ArrayBuffer.isView(sfRaw) ? sfRaw[0] : sfRaw) : 1;
    const isSignedOrFloat = !isSpecialRgb && (sampleFmt === 2 || sampleFmt === 3);
    const dtype = isSpecialRgb ? 'u8' : tiffDtypeFromTags(bps, sampleFmt);
    const invertGray = photo === 0;

    const isRgba = !isSpecialRgb && spp === 4 && (hasExtraAlpha || (photo === 2 && bps === 8));
    let wantBands;
    let hasAlpha = false;
    if (isSpecialRgb) {
      wantBands = [0, 1, 2];
    } else if (opts.bands && opts.bands.length) {
      wantBands = opts.bands.slice(0, spp);
    } else if (isRgba) {
      wantBands = [0, 1, 2, 3];
      hasAlpha = true;
    } else if (spp >= 4) {
      wantBands = [2, 1, 0];
    } else if (spp === 3) {
      wantBands = [0, 1, 2];
    } else if (spp === 2 && hasExtraAlpha) {
      wantBands = [0, 1];
      hasAlpha = true;
    } else {
      wantBands = [0];
    }
    const useRGB = wantBands.length >= 3;
    const alphaCh = hasAlpha ? (useRGB ? 3 : 1) : -1;
    const isMultiSpectral = !isSpecialRgb && !hasAlpha && spp >= 4;
    const colorizeSingle = !useRGB && isSignedOrFloat;

    // 3) 发现多源金字塔层级：Level 0 原图 + 内建 IFD + 外部 TIFF .ovr + 外部 ERDAS .rrd
    const sharedCache = createBlockLruCache(48 * 1024 * 1024);
    const lvlOpts = { useReadRgb: !isPalette && isSpecialRgb, paletteTable: paletteTable };
    const level0 = await createTiffLevelSource(file, img0, wantBands, srcW, srcH, sharedCache, 'tif0', lvlOpts);
    const allLevels = [level0];
    const ratio0 = srcW / Math.max(1, srcH);
    let pyramidTag = '';

    // 3A) 内建 TIFF 金字塔（IFD 1..N）
    try {
      const ifdCount = await tiff.getImageCount();
      for (let idx = 1; idx < ifdCount; idx++) {
        const ovImg = await tiff.getImage(idx);
        const ow = ovImg.getWidth(), oh = ovImg.getHeight();
        if (ow < 32 || oh < 32 || ow >= srcW * 0.92) continue;
        if (Math.abs(ow / Math.max(1, oh) - ratio0) / ratio0 > 0.06) continue;
        const lv = await createTiffLevelSource(file, ovImg, wantBands, srcW, srcH, sharedCache, 'ifd' + idx, lvlOpts);
        allLevels.push(lv);
      }
      if (allLevels.length > 1) pyramidTag = '内建金字塔';
    } catch (_) { /* ignore */ }

    // 3B) 外部金字塔（按真实魔数区分 TIFF .ovr 与 ERDAS HFA .rrd）
    if (sc.has('ovr')) {
      try {
        const ovrFile = sc.get('ovr');
        const ovrMagic = sniffMagic(await readHead(ovrFile, 20));
        if (isTiffMagic(ovrMagic)) {
          const ovrTiff = await GeoTIFF.fromBlob(ovrFile);
          const cnt = await ovrTiff.getImageCount();
          for (let idx = 0; idx < cnt; idx++) {
            const ovImg = await ovrTiff.getImage(idx);
            const ow = ovImg.getWidth(), oh = ovImg.getHeight();
            if (ow < 32 || oh < 32 || ow >= srcW * 0.92) continue;
            if (Math.abs(ow / Math.max(1, oh) - ratio0) / ratio0 > 0.06) continue;
            const lv = await createTiffLevelSource(ovrFile, ovImg, wantBands, srcW, srcH, sharedCache, 'ovr' + idx, lvlOpts);
            allLevels.push(lv);
          }
          if (allLevels.length > 1 && !pyramidTag) pyramidTag = '外部 .ovr 金字塔';
        } else if (ovrMagic === 'erdas-hfa') {
          const rrdLevels = await openErdasRrdPyramids(ovrFile, wantBands, srcW, srcH, sharedCache);
          for (const lv of rrdLevels) allLevels.push(lv);
          if (rrdLevels.length) pyramidTag = '.rrd 金字塔（' + rrdLevels.length + ' 级）';
        }
      } catch (_) { /* 外部金字塔解析失败时自动仅使用原图 */ }
    }

    // 按宽度从粗到细排序（末尾保证是 level0 原图）
    allLevels.sort((a, b) => a.w - b.w);

    // 4) 自动计算瓦片方案、坐标换算与初始抽样（兼用于拉伸统计、斜边拟合、多景匀色与远景概览）
    const directGeo = geo.mode === 'affine' && !geo.projected && !geo.rotated;
    const tilingScheme = directGeo ? new C.GeographicTilingScheme() : new C.WebMercatorTilingScheme();
    const degPerPx = Math.min(
      Math.abs(geo.east - geo.west) / Math.max(1, srcW),
      Math.abs(geo.north - geo.south) / Math.max(1, srcH)
    );
    const baseDegPerPx = directGeo ? (180 / 256) : (360 / 256);
    const maxLevel = clamp(Math.ceil(Math.log2(baseDegPerPx / Math.max(1e-9, degPerPx))) + 1, 8, 21);
    const affGt = geo.gt;
    const invGx = directGeo ? (1 / affGt[1]) : 0;
    const invGy = directGeo ? (1 / affGt[5]) : 0;

    function lonLatToSrcPx(lon, lat) {
      if (directGeo) {
        return [(lon - affGt[0]) * invGx - 0.5, (lat - affGt[3]) * invGy - 0.5];
      }
      if (geo.mode === 'rpc') {
        const p = window.LERpc.forward(geo.rpc, lon, lat, 0);
        return p ? [p.x - 0.5, p.y - 0.5] : null;
      }
      const p = geo.toPixel(lon, lat);
      return p ? [p[0] - 0.5, p[1] - 0.5] : null;
    }

    const coarsest = allLevels[0];
    const hasCoarsePyramid = coarsest !== level0 && Math.max(coarsest.w, coarsest.h) <= 1024;
    let sampleBands = null;
    let ovW = 0, ovH = 0, ovRgba = null;
    let zeroAsTransparent = false;

    async function sampleGridFromLevel(lv, maxDim, maxSampleBlocks) {
      const scf = Math.min(1, maxDim / Math.max(lv.w, lv.h));
      const gw = Math.max(16, Math.round(lv.w * scf));
      const gh = Math.max(16, Math.round(lv.h * scf));
      const cap = maxSampleBlocks || 260;
      if (typeof lv.sampleFastGrid === 'function' && lv.blocksX * lv.blocksY > cap) {
        return lv.sampleFastGrid(gw, gh, cap);
      }
      const nCh = wantBands.length;
      const outB = Array.from({ length: nCh }, () => (lv.dtype === 'u8' ? new Uint8Array(gw * gh) : new Float32Array(gw * gh)));

      // 先计算需要用到的离散块，若块总数过多则自动降稀疏步长避免整盘扫描
      const blockCoords = new Map();
      const rowPy = new Int32Array(gh);
      const colPx = new Int32Array(gw);
      for (let j = 0; j < gh; j++) rowPy[j] = clamp(Math.floor(((j + 0.5) / gh) * lv.h), 0, lv.h - 1);
      for (let i = 0; i < gw; i++) colPx[i] = clamp(Math.floor(((i + 0.5) / gw) * lv.w), 0, lv.w - 1);
      for (let j = 0; j < gh; j++) {
        const by = (rowPy[j] / lv.bh) | 0;
        for (let i = 0; i < gw; i++) {
          const bx = (colPx[i] / lv.bw) | 0;
          const k = bx + ':' + by;
          if (!blockCoords.has(k)) blockCoords.set(k, [bx, by]);
        }
      }
      if (blockCoords.size > cap) {
        // 压缩/条带超大无金字塔 TIFF：缩小采样网格使总读取块数 <= cap
        const shrink = Math.sqrt(cap / blockCoords.size);
        return sampleGridFromLevel(lv, Math.max(32, Math.floor(maxDim * shrink)), cap * 2);
      }
      const loaded = new Map();
      const allBlks = Array.from(blockCoords.values());
      const BATCH = 24;
      for (let b = 0; b < allBlks.length; b += BATCH) {
        const slice = allBlks.slice(b, b + BATCH);
        await Promise.all(slice.map(async ([bx, by]) => {
          const m = await lv.prefetchRect(bx * lv.bw, by * lv.bh, bx * lv.bw, by * lv.bh);
          if (m) m.forEach((v, k) => loaded.set(k, v));
        }));
      }
      // 在命中块内部做 2×2 局部平均，避免远景抽样锯齿
      for (let j = 0; j < gh; j++) {
        const py0 = rowPy[j];
        const py1 = ((py0 + 1) % lv.bh === 0 || py0 + 1 >= lv.h) ? py0 : py0 + 1;
        for (let i = 0; i < gw; i++) {
          const px0 = colPx[i];
          const px1 = ((px0 + 1) % lv.bw === 0 || px0 + 1 >= lv.w) ? px0 : px0 + 1;
          const dstIdx = j * gw + i;
          for (let ch = 0; ch < nCh; ch++) {
            const v00 = lv.readPixel(loaded, ch, px0, py0);
            const v10 = lv.readPixel(loaded, ch, px1, py0);
            const v01 = lv.readPixel(loaded, ch, px0, py1);
            const v11 = lv.readPixel(loaded, ch, px1, py1);
            let sum = 0, cnt = 0;
            if (isFiniteNum(v00)) { sum += v00; cnt++; }
            if (isFiniteNum(v10)) { sum += v10; cnt++; }
            if (isFiniteNum(v01)) { sum += v01; cnt++; }
            if (isFiniteNum(v11)) { sum += v11; cnt++; }
            outB[ch][dstIdx] = cnt ? (lv.dtype === 'u8' ? ((sum / cnt + 0.5) | 0) : (sum / cnt)) : 0;
          }
        }
      }
      return { width: gw, height: gh, bands: outB };
    }

    const needAuxFallback = !(auxInfo && auxInfo.bandStats && wantBands.slice(0, useRGB ? 3 : 1).every((b) => auxInfo.bandStats[b] && auxInfo.bandStats[b].p995 != null));
    let initSample = null;
    if (!hasCoarsePyramid) {
      // 无粗金字塔：无压缩分块采 <=260 块中心 2 行；压缩/YCbCr 分块采 <=36 稀疏块 4×4 网格（均 1~3 秒秒开）
      const initCap = coarsest.fastU8Planar ? 260 : 36;
      initSample = await sampleGridFromLevel(coarsest, 256, initCap);
      sampleBands = initSample.rawBands || initSample.bands;
    } else {
      // 有现成粗金字塔（如 .rrd _ss_64_ / _ss_32_）：毫秒级取一份 ~320px 粗网格用于斜边拟合、多景匀色与黑边探测
      let maskLv = coarsest;
      for (let i = 0; i < allLevels.length; i++) {
        const cand = allLevels[i];
        if (cand !== level0 && cand.w >= 240 && cand.w <= 900) { maskLv = cand; break; }
      }
      initSample = await sampleGridFromLevel(maskLv, 320, 260);
      if (needAuxFallback) sampleBands = initSample.rawBands || initSample.bands;
    }

    if (useRGB && !hasAlpha && nodata == null && initSample && initSample.width >= 4 && initSample.height >= 4) {
      const sw = initSample.width, sh = initSample.height;
      const b0 = initSample.bands[0], b1 = initSample.bands[1], b2 = initSample.bands[2];
      const corners = [0, sw - 1, (sh - 1) * sw, sw * sh - 1];
      let zc = 0;
      for (const idx of corners) {
        if (b0[idx] === 0 && b1[idx] === 0 && b2[idx] === 0) zc++;
      }
      if (zc >= 2) zeroAsTransparent = true;
    }
    const rgbZeroTransparent = useRGB && !hasAlpha && (nodata === 0 || zeroAsTransparent);

    // 4B) 倾斜遥感景：自动拟合四条有效斜边 + 切除波段错位绿边/暗晕 + 平滑羽化模型
    let edgeModel = null;
    if (rgbZeroTransparent && initSample) {
      try {
        edgeModel = await fitRotatedFootprintEdges(initSample, srcW, srcH, level0);
      } catch (_) { edgeModel = null; }
    }

    const { stretches, luts } = computeGeoTiffStretches(sampleBands, isSpecialRgb ? null : auxInfo, {
      useRGB, dtype, nodata, zeroAsTransparent, isMultiSpectral, wantBands,
      forcePassthrough: isPalette,
    });

    // 4C) 多景重叠区自动辐射匀色（让同区域相邻/重叠的多景遥感影像在接缝处色彩亮度自然一致；专题调色板图保持原图例色不匀色）
    let removed = false;
    let harmonized = false;
    let mosaicRec = null;
    if (useRGB && dtype === 'u8' && !hasAlpha && !isPalette && luts && initSample) {
      mosaicRec = {
        geo, srcW, srcH, degPerPx, edgeModel, luts,
        refGrid: initSample,
        lonLatToSrcPx,
        isRemoved: () => removed,
      };
      try {
        harmonized = harmonizeStreamingLutsWithPeers(mosaicRec);
      } catch (_) { harmonized = false; }
      activeStreamingMosaicRegistry.push(mosaicRec);
    }

    const lut0 = luts ? luts[0] : null;
    const lut1 = (luts && useRGB) ? luts[1] : null;
    const lut2 = (luts && useRGB) ? luts[2] : null;

    function mapChannelByte(ch, v) {
      if (luts) return luts[ch][clamp((v + 0.5) | 0, 0, 255)];
      const st = stretches[ch];
      let t = clamp((v - st.min) / (st.max - st.min), 0, 1);
      if (st.gamma !== 1.0) t = Math.pow(t, st.gamma);
      if (!useRGB && invertGray) t = 1 - t;
      return Math.round(t * 255);
    }

    function writeMappedPixel(dst, dIdx, v0, v1, v2, vA, edgeAlpha) {
      const eA = edgeAlpha == null ? 255 : edgeAlpha;
      if (eA <= 0) return;
      if (useRGB) {
        if (!isFiniteNum(v0) || !isFiniteNum(v1) || !isFiniteNum(v2)) return;
        if (rgbZeroTransparent && v0 === 0 && v1 === 0 && v2 === 0) return;
        if (!rgbZeroTransparent && nodata != null && isNoData(v0, nodata)) return;
        let a = eA;
        if (alphaCh >= 0) {
          if (!isFiniteNum(vA) || vA <= 0) return;
          const ba = dtype === 'u8' ? clamp(Math.round(vA), 0, 255) : clamp(Math.round(vA * 255), 0, 255);
          a = Math.round((ba * eA) / 255);
          if (a <= 0) return;
        }
        dst[dIdx] = lut0 ? lut0[clamp((v0 + 0.5) | 0, 0, 255)] : mapChannelByte(0, v0);
        dst[dIdx + 1] = lut1 ? lut1[clamp((v1 + 0.5) | 0, 0, 255)] : mapChannelByte(1, v1);
        dst[dIdx + 2] = lut2 ? lut2[clamp((v2 + 0.5) | 0, 0, 255)] : mapChannelByte(2, v2);
        dst[dIdx + 3] = a;
      } else {
        if (isNoData(v0, nodata)) return;
        let a = eA;
        if (alphaCh >= 0) {
          if (!isFiniteNum(vA) || vA <= 0) return;
          const ba = dtype === 'u8' ? clamp(Math.round(vA), 0, 255) : clamp(Math.round(vA * 255), 0, 255);
          a = Math.round((ba * eA) / 255);
          if (a <= 0) return;
        }
        const st = stretches[0];
        let t = clamp((v0 - st.min) / (st.max - st.min), 0, 1);
        if (st.gamma !== 1.0) t = Math.pow(t, st.gamma);
        if (invertGray) t = 1 - t;
        if (colorizeSingle) {
          const rgb = elevationPalette(t);
          dst[dIdx] = rgb[0]; dst[dIdx + 1] = rgb[1]; dst[dIdx + 2] = rgb[2]; dst[dIdx + 3] = a;
        } else {
          const g = Math.round(t * 255);
          dst[dIdx] = g; dst[dIdx + 1] = g; dst[dIdx + 2] = g; dst[dIdx + 3] = a;
        }
      }
    }

    function buildOverviewRgba(dec) {
      const w = dec.width, h = dec.height;
      const rgba = new Uint8ClampedArray(w * h * 4);
      const b0 = dec.bands[0];
      const b1 = useRGB ? dec.bands[1] : null;
      const b2 = useRGB ? dec.bands[2] : null;
      const bA = alphaCh >= 0 ? dec.bands[alphaCh] : null;
      const sxK = srcW / w, syK = srcH / h;
      for (let j = 0; j < h; j++) {
        const sy = (j + 0.5) * syK - 0.5;
        const rowOff = j * w;
        for (let i = 0; i < w; i++) {
          const idx = rowOff + i;
          const eA = edgeModel ? evalEdgeAlpha(edgeModel, (i + 0.5) * sxK - 0.5, sy) : 255;
          if (eA <= 0) continue;
          writeMappedPixel(rgba, idx << 2, b0[idx], b1 ? b1[idx] : 0, b2 ? b2[idx] : 0, bA ? bA[idx] : 255, eA);
        }
      }
      return rgba;
    }

    if (!hasCoarsePyramid && initSample) {
      ovW = initSample.width;
      ovH = initSample.height;
      ovRgba = buildOverviewRgba(initSample);
      // 仅对无压缩分块在后台静默升级 384px 概览，避免压缩大图后台反复解压拖慢前台切片
      if (coarsest.fastU8Planar && typeof coarsest.sampleFastGrid === 'function' && coarsest.blocksX * coarsest.blocksY > 260) {
        setTimeout(() => {
          if (removed) return;
          coarsest.sampleFastGrid(384, Math.max(16, Math.round(384 * (coarsest.h / Math.max(1, coarsest.w)))), 1200)
            .then((hiSample) => {
              if (removed || !hiSample) return;
              ovW = hiSample.width;
              ovH = hiSample.height;
              ovRgba = buildOverviewRgba(hiSample);
              if (le && typeof le.requestRender === 'function') le.requestRender();
            }).catch(() => { /* ignore */ });
        }, 60);
      }
    }

    const TILE = 256;

    function pickBestLevel(ratio) {
      // 近景强制直读 Level 0 原始满分辨率
      if (ratio <= 1.65) return level0;
      let chosen = level0;
      for (let i = 0; i < allLevels.length; i++) {
        const lv = allLevels[i];
        if (lv.isBroken && lv.isBroken()) continue;
        const lvFactor = srcW / Math.max(1, lv.w);
        if (lvFactor <= ratio * 1.18) {
          chosen = lv;
          break;
        }
      }
      return chosen;
    }

    async function fetchTile(x, y, zLevel) {
      if (removed) return blankTileCanvas();
      const rect = tilingScheme.tileXYToRectangle(x, y, zLevel);
      const tW = C.Math.toDegrees(rect.west);
      const tS = C.Math.toDegrees(rect.south);
      const tE = C.Math.toDegrees(rect.east);
      const tN = C.Math.toDegrees(rect.north);
      if (tE <= geo.west || tW >= geo.east || tN <= geo.south || tS >= geo.north) {
        return blankTileCanvas();
      }

      const cW = Math.max(tW, geo.west), cE = Math.min(tE, geo.east);
      const cS = Math.max(tS, geo.south), cN = Math.min(tN, geo.north);
      const sampleCorners = [
        lonLatToSrcPx(cW, cN),
        lonLatToSrcPx(cE, cN),
        lonLatToSrcPx(cW, cS),
        lonLatToSrcPx(cE, cS),
      ].filter(Boolean);
      if (!sampleCorners.length) return blankTileCanvas();

      let sxMin = Infinity, sxMax = -Infinity, syMin = Infinity, syMax = -Infinity;
      for (const [px, py] of sampleCorners) {
        if (px < sxMin) sxMin = px;
        if (px > sxMax) sxMax = px;
        if (py < syMin) syMin = py;
        if (py > syMax) syMax = py;
      }
      const srcSpanX = Math.max(1, sxMax - sxMin);
      const srcSpanY = Math.max(1, syMax - syMin);
      const fracW = Math.max(1 / TILE, (cE - cW) / Math.max(1e-12, tE - tW));
      const fracH = Math.max(1 / TILE, (cN - cS) / Math.max(1e-12, tN - tS));
      const ratio = Math.max(srcSpanX / (TILE * fracW), srcSpanY / (TILE * fracH));

      const cv = document.createElement('canvas');
      cv.width = TILE;
      cv.height = TILE;
      const ctx = cv.getContext('2d');
      const imgData = ctx.createImageData(TILE, TILE);
      const dst = imgData.data;

      let lv = pickBestLevel(ratio);
      let lPx0 = clamp(Math.floor((sxMin + 0.5) * lv.scaleX - 1.5), 0, lv.w - 1);
      let lPx1 = clamp(Math.ceil((sxMax + 0.5) * lv.scaleX + 1.5), 0, lv.w - 1);
      let lPy0 = clamp(Math.floor((syMin + 0.5) * lv.scaleY - 1.5), 0, lv.h - 1);
      let lPy1 = clamp(Math.ceil((syMax + 0.5) * lv.scaleY + 1.5), 0, lv.h - 1);
      let estBlocks = (Math.floor(lPx1 / lv.bw) - Math.floor(lPx0 / lv.bw) + 1) *
                      (Math.floor(lPy1 / lv.bh) - Math.floor(lPy0 / lv.bh) + 1);

      // 无粗金字塔且极远景需跨太多源块时，走纯内存抗锯齿概览图（1ms 直出、不卡 I/O）
      if (ovRgba && estBlocks > 64) {
        const curSX = ovW / srcW, curSY = ovH / srcH;
        const maxX = ovW - 1, maxY = ovH - 1;
        for (let j = 0; j < TILE; j++) {
          const lat = tN - ((j + 0.5) / TILE) * (tN - tS);
          if (lat < geo.south || lat > geo.north) continue;
          const dRow = j * TILE;
          for (let i = 0; i < TILE; i++) {
            const lon = tW + ((i + 0.5) / TILE) * (tE - tW);
            if (lon < geo.west || lon > geo.east) continue;
            const sp = lonLatToSrcPx(lon, lat);
            if (!sp) continue;
            const eA = edgeModel ? evalEdgeAlpha(edgeModel, sp[0], sp[1]) : 255;
            if (eA <= 0) continue;
            const ox = (sp[0] + 0.5) * curSX - 0.5;
            const oy = (sp[1] + 0.5) * curSY - 0.5;
            if (ox < -0.5 || oy < -0.5 || ox > ovW - 0.5 || oy > ovH - 0.5) continue;
            const x0 = clamp(Math.floor(ox), 0, maxX), y0 = clamp(Math.floor(oy), 0, maxY);
            const x1 = clamp(x0 + 1, 0, maxX), y1 = clamp(y0 + 1, 0, maxY);
            const fx = clamp(ox - x0, 0, 1), fy = clamp(oy - y0, 0, 1);
            const i00 = (y0 * ovW + x0) << 2, i10 = (y0 * ovW + x1) << 2;
            const i01 = (y1 * ovW + x0) << 2, i11 = (y1 * ovW + x1) << 2;
            const w00 = ovRgba[i00 + 3] ? (1 - fx) * (1 - fy) : 0;
            const w10 = ovRgba[i10 + 3] ? fx * (1 - fy) : 0;
            const w01 = ovRgba[i01 + 3] ? (1 - fx) * fy : 0;
            const w11 = ovRgba[i11 + 3] ? fx * fy : 0;
            const wSum = w00 + w10 + w01 + w11;
            if (wSum < 0.25) continue;
            const invW = 1 / wSum;
            const dIdx = (dRow + i) << 2;
            dst[dIdx] = (ovRgba[i00] * w00 + ovRgba[i10] * w10 + ovRgba[i01] * w01 + ovRgba[i11] * w11) * invW + 0.5;
            dst[dIdx + 1] = (ovRgba[i00 + 1] * w00 + ovRgba[i10 + 1] * w10 + ovRgba[i01 + 1] * w01 + ovRgba[i11 + 1] * w11) * invW + 0.5;
            dst[dIdx + 2] = (ovRgba[i00 + 2] * w00 + ovRgba[i10 + 2] * w10 + ovRgba[i01 + 2] * w01 + ovRgba[i11 + 2] * w11) * invW + 0.5;
            dst[dIdx + 3] = eA;
          }
        }
        ctx.putImageData(imgData, 0, 0);
        return cv;
      }

      // 预取选中金字塔（或原图）视口覆盖的原始分块（若外部 .rrd 该层不可用自动回退原图）
      let loaded = await lv.prefetchRect(lPx0, lPy0, lPx1, lPy1);
      if (!loaded && lv !== level0) {
        lv = level0;
        lPx0 = clamp(Math.floor(sxMin - 1.5), 0, lv.w - 1);
        lPx1 = clamp(Math.ceil(sxMax + 1.5), 0, lv.w - 1);
        lPy0 = clamp(Math.floor(syMin - 1.5), 0, lv.h - 1);
        lPy1 = clamp(Math.ceil(syMax + 1.5), 0, lv.h - 1);
        loaded = await lv.prefetchRect(lPx0, lPy0, lPx1, lPy1);
      }
      if (!loaded || !loaded.size) return blankTileCanvas();

      const lw = lv.w, lh = lv.h, lbw = lv.bw, lbh = lv.bh;
      const maxLX = lw - 1, maxLY = lh - 1;
      const lvlRatio = ratio * Math.max(lv.scaleX, lv.scaleY);
      const useBoxFilter = lvlRatio >= 2.3;
      const boxHalf = useBoxFilter ? Math.min(2, Math.max(1, Math.floor(lvlRatio * 0.4))) : 0;

      // 极速零分配快路径：directGeo + u8 分平面 3 波段 RGB（同时覆盖高分一号原图 .tif 和 .rrd 全 8 级！）
      if (directGeo && lv.fastU8Planar && useRGB && alphaCh < 0 && lut0 && !useBoxFilter) {
        const sX = lv.scaleX, sY = lv.scaleY;
        const colSrcX = new Float32Array(TILE);
        const colX0 = new Int32Array(TILE);
        const colX1 = new Int32Array(TILE);
        const colNx = new Int32Array(TILE);
        const colFx = new Float32Array(TILE);
        const colOk = new Uint8Array(TILE);
        for (let i = 0; i < TILE; i++) {
          const lon = tW + ((i + 0.5) / TILE) * (tE - tW);
          if (lon < geo.west || lon > geo.east) continue;
          const sxRaw = (lon - affGt[0]) * invGx;
          const lx = sxRaw * sX - 0.5;
          if (lx < -0.5 || lx > lw - 0.5) continue;
          const x0 = lx < 0 ? 0 : (lx > maxLX ? maxLX : (lx | 0));
          colSrcX[i] = sxRaw - 0.5;
          colX0[i] = x0;
          colX1[i] = x0 < maxLX ? x0 + 1 : maxLX;
          colNx[i] = clamp(Math.round(lx), 0, maxLX);
          colFx[i] = lx < 0 ? 0 : (lx > maxLX ? 0 : (lx - x0));
          colOk[i] = 1;
        }
        const eModel = edgeModel;
        for (let j = 0; j < TILE; j++) {
          const lat = tN - ((j + 0.5) / TILE) * (tN - tS);
          if (lat < geo.south || lat > geo.north) continue;
          const syRaw = (lat - affGt[3]) * invGy;
          const sySrc = syRaw - 0.5;
          const ly = syRaw * sY - 0.5;
          if (ly < -0.5 || ly > lh - 0.5) continue;
          const y0 = ly < 0 ? 0 : (ly > maxLY ? maxLY : (ly | 0));
          const y1 = y0 < maxLY ? y0 + 1 : maxLY;
          const ny = clamp(Math.round(ly), 0, maxLY);
          const fy = ly < 0 ? 0 : (ly > maxLY ? 0 : (ly - y0));
          const ify = 1 - fy;

          const by0 = (y0 / lbh) | 0, by1 = (y1 / lbh) | 0, byN = (ny / lbh) | 0;
          const ry0 = (y0 - by0 * lbh) * lbw;
          const ry1 = (y1 - by1 * lbh) * lbw;
          const ryN = (ny - byN * lbh) * lbw;
          const dRow = j * TILE;

          let cachedBx = -1;
          let r0B = null, g0B = null, b0B = null;
          let r1B = null, g1B = null, b1B = null;
          let rNB = null, gNB = null, bNB = null;

          for (let i = 0; i < TILE; i++) {
            if (!colOk[i]) continue;
            const eA = eModel ? evalEdgeAlpha(eModel, colSrcX[i], sySrc) : 255;
            if (eA <= 0) continue;
            const x0 = colX0[i], x1 = colX1[i], nx = colNx[i];
            const bx0 = (x0 / lbw) | 0, bx1 = (x1 / lbw) | 0, bxN = (nx / lbw) | 0;

            if (bx0 !== cachedBx) {
              cachedBx = bx0;
              const k0 = bx0 + ':' + by0;
              r0B = loaded.get('0:' + k0); g0B = loaded.get('1:' + k0); b0B = loaded.get('2:' + k0);
              if (by1 === by0) { r1B = r0B; g1B = g0B; b1B = b0B; }
              else { const k1 = bx0 + ':' + by1; r1B = loaded.get('0:' + k1); g1B = loaded.get('1:' + k1); b1B = loaded.get('2:' + k1); }
              if (byN === by0) { rNB = r0B; gNB = g0B; bNB = b0B; }
              else if (byN === by1) { rNB = r1B; gNB = g1B; bNB = b1B; }
              else { const kN = bx0 + ':' + byN; rNB = loaded.get('0:' + kN); gNB = loaded.get('1:' + kN); bNB = loaded.get('2:' + kN); }
            }
            if (!r0B || !g0B || !b0B) continue;

            // 最近邻有效性检测（三通道全 0 镶嵌边直接透明）
            let nR, nG, nB;
            if (bxN === bx0 && rNB) {
              const pN = ryN + (nx - bx0 * lbw);
              nR = rNB.u8[pN]; nG = gNB.u8[pN]; nB = bNB.u8[pN];
            } else {
              const kN2 = bxN + ':' + byN;
              const rn2 = loaded.get('0:' + kN2), gn2 = loaded.get('1:' + kN2), bn2 = loaded.get('2:' + kN2);
              if (!rn2 || !gn2 || !bn2) continue;
              const pN = ryN + (nx - bxN * lbw);
              nR = rn2.u8[pN]; nG = gn2.u8[pN]; nB = bn2.u8[pN];
            }
            if (rgbZeroTransparent && nR === 0 && nG === 0 && nB === 0) continue;

            const lx0 = x0 - bx0 * lbw;
            const p00 = ry0 + lx0;
            const r00 = r0B.u8[p00], g00 = g0B.u8[p00], b00 = b0B.u8[p00];

            let r10, g10, b10, r01, g01, b01, r11, g11, b11;
            if (bx1 === bx0) {
              const lx1 = x1 - bx0 * lbw;
              const p10 = ry0 + lx1;
              r10 = r0B.u8[p10]; g10 = g0B.u8[p10]; b10 = b0B.u8[p10];
              if (r1B) {
                const p01 = ry1 + lx0, p11 = ry1 + lx1;
                r01 = r1B.u8[p01]; g01 = g1B.u8[p01]; b01 = b1B.u8[p01];
                r11 = r1B.u8[p11]; g11 = g1B.u8[p11]; b11 = b1B.u8[p11];
              } else {
                r01 = r00; g01 = g00; b01 = b00; r11 = r10; g11 = g10; b11 = b10;
              }
            } else {
              const lx1 = x1 - bx1 * lbw;
              const r0R = loaded.get('0:' + bx1 + ':' + by0);
              const g0R = loaded.get('1:' + bx1 + ':' + by0);
              const b0R = loaded.get('2:' + bx1 + ':' + by0);
              if (r0R && g0R && b0R) {
                const p10 = ry0 + lx1;
                r10 = r0R.u8[p10]; g10 = g0R.u8[p10]; b10 = b0R.u8[p10];
              } else { r10 = r00; g10 = g00; b10 = b00; }
              if (r1B) {
                const p01 = ry1 + lx0;
                r01 = r1B.u8[p01]; g01 = g1B.u8[p01]; b01 = b1B.u8[p01];
              } else { r01 = r00; g01 = g00; b01 = b00; }
              const r1R = by1 === by0 ? r0R : loaded.get('0:' + bx1 + ':' + by1);
              const g1R = by1 === by0 ? g0R : loaded.get('1:' + bx1 + ':' + by1);
              const b1R = by1 === by0 ? b0R : loaded.get('2:' + bx1 + ':' + by1);
              if (r1R && g1R && b1R) {
                const p11 = ry1 + lx1;
                r11 = r1R.u8[p11]; g11 = g1R.u8[p11]; b11 = b1R.u8[p11];
              } else { r11 = r10; g11 = g10; b11 = b10; }
            }

            const fx = colFx[i], ifx = 1 - fx;
            let w00 = ifx * ify, w10 = fx * ify, w01 = ifx * fy, w11 = fx * fy;
            if (rgbZeroTransparent) {
              if (r00 === 0 && g00 === 0 && b00 === 0) w00 = 0;
              if (r10 === 0 && g10 === 0 && b10 === 0) w10 = 0;
              if (r01 === 0 && g01 === 0 && b01 === 0) w01 = 0;
              if (r11 === 0 && g11 === 0 && b11 === 0) w11 = 0;
            }
            const wSum = w00 + w10 + w01 + w11;
            const dIdx = (dRow + i) << 2;
            if (wSum <= 0.001) {
              dst[dIdx] = lut0[nR]; dst[dIdx + 1] = lut1[nG]; dst[dIdx + 2] = lut2[nB]; dst[dIdx + 3] = eA;
            } else {
              const invW = 1 / wSum;
              const rv = ((r00 * w00 + r10 * w10 + r01 * w01 + r11 * w11) * invW + 0.5) | 0;
              const gv = ((g00 * w00 + g10 * w10 + g01 * w01 + g11 * w11) * invW + 0.5) | 0;
              const bv = ((b00 * w00 + b10 * w10 + b01 * w01 + b11 * w11) * invW + 0.5) | 0;
              dst[dIdx] = lut0[rv]; dst[dIdx + 1] = lut1[gv]; dst[dIdx + 2] = lut2[bv]; dst[dIdx + 3] = eA;
            }
          }
        }
        ctx.putImageData(imgData, 0, 0);
        return cv;
      }

      // 通用高质量路径（支持压缩 TIFF / 16-bit / Float32 / RGBA / 投影旋转 / RPC / 盒式抗锯齿）
      const isValidPx = (px, py) => {
        const v0 = lv.readPixel(loaded, 0, px, py);
        if (!isFiniteNum(v0)) return false;
        if (rgbZeroTransparent) {
          const v1 = lv.readPixel(loaded, 1, px, py);
          const v2 = lv.readPixel(loaded, 2, px, py);
          if (v0 === 0 && v1 === 0 && v2 === 0) return false;
        } else if (isNoData(v0, nodata)) {
          return false;
        }
        if (alphaCh >= 0) {
          const vA = lv.readPixel(loaded, alphaCh, px, py);
          if (!isFiniteNum(vA) || vA <= 0) return false;
        }
        return true;
      };

      for (let j = 0; j < TILE; j++) {
        const lat = tN - ((j + 0.5) / TILE) * (tN - tS);
        if (lat < geo.south || lat > geo.north) continue;
        const dRow = j * TILE;
        for (let i = 0; i < TILE; i++) {
          const lon = tW + ((i + 0.5) / TILE) * (tE - tW);
          if (lon < geo.west || lon > geo.east) continue;
          const sp = lonLatToSrcPx(lon, lat);
          if (!sp) continue;
          const eA = edgeModel ? evalEdgeAlpha(edgeModel, sp[0], sp[1]) : 255;
          if (eA <= 0) continue;
          const lx = (sp[0] + 0.5) * lv.scaleX - 0.5;
          const ly = (sp[1] + 0.5) * lv.scaleY - 0.5;
          if (lx < -0.5 || ly < -0.5 || lx > lw - 0.5 || ly > lh - 0.5) continue;

          const dIdx = (dRow + i) << 2;
          if (useBoxFilter) {
            const cx = clamp(Math.round(lx), 0, maxLX);
            const cy = clamp(Math.round(ly), 0, maxLY);
            const xA = Math.max(0, cx - boxHalf), xB = Math.min(maxLX, cx + boxHalf);
            const yA = Math.max(0, cy - boxHalf), yB = Math.min(maxLY, cy + boxHalf);
            let s0 = 0, s1 = 0, s2 = 0, sA = 0, cnt = 0;
            for (let yy = yA; yy <= yB; yy++) {
              for (let xx = xA; xx <= xB; xx++) {
                if (!isValidPx(xx, yy)) continue;
                s0 += lv.readPixel(loaded, 0, xx, yy);
                if (useRGB) {
                  s1 += lv.readPixel(loaded, 1, xx, yy);
                  s2 += lv.readPixel(loaded, 2, xx, yy);
                }
                if (alphaCh >= 0) sA += lv.readPixel(loaded, alphaCh, xx, yy);
                cnt++;
              }
            }
            if (!cnt) continue;
            writeMappedPixel(dst, dIdx, s0 / cnt, useRGB ? s1 / cnt : 0, useRGB ? s2 / cnt : 0, alphaCh >= 0 ? sA / cnt : 255, eA);
          } else {
            const nx = clamp(Math.round(lx), 0, maxLX);
            const ny = clamp(Math.round(ly), 0, maxLY);
            if (!isValidPx(nx, ny)) continue;
            const x0 = clamp(Math.floor(lx), 0, maxLX), y0 = clamp(Math.floor(ly), 0, maxLY);
            const x1 = clamp(x0 + 1, 0, maxLX), y1 = clamp(y0 + 1, 0, maxLY);
            const fx = clamp(lx - x0, 0, 1), fy = clamp(ly - y0, 0, 1);
            const w00 = (1 - fx) * (1 - fy) * (isValidPx(x0, y0) ? 1 : 0);
            const w10 = fx * (1 - fy) * (isValidPx(x1, y0) ? 1 : 0);
            const w01 = (1 - fx) * fy * (isValidPx(x0, y1) ? 1 : 0);
            const w11 = fx * fy * (isValidPx(x1, y1) ? 1 : 0);
            const wSum = w00 + w10 + w01 + w11;
            if (wSum <= 0.001) {
              writeMappedPixel(
                dst, dIdx,
                lv.readPixel(loaded, 0, nx, ny),
                useRGB ? lv.readPixel(loaded, 1, nx, ny) : 0,
                useRGB ? lv.readPixel(loaded, 2, nx, ny) : 0,
                alphaCh >= 0 ? lv.readPixel(loaded, alphaCh, nx, ny) : 255,
                eA
              );
            } else {
              const bilerp = (ch) => (
                (w00 ? lv.readPixel(loaded, ch, x0, y0) * w00 : 0) +
                (w10 ? lv.readPixel(loaded, ch, x1, y0) * w10 : 0) +
                (w01 ? lv.readPixel(loaded, ch, x0, y1) * w01 : 0) +
                (w11 ? lv.readPixel(loaded, ch, x1, y1) * w11 : 0)
              ) / wSum;
              writeMappedPixel(
                dst, dIdx,
                bilerp(0),
                useRGB ? bilerp(1) : 0,
                useRGB ? bilerp(2) : 0,
                alphaCh >= 0 ? bilerp(alphaCh) : 255,
                eA
              );
            }
          }
        }
      }
      ctx.putImageData(imgData, 0, 0);
      return cv;
    }

    const crsBase = (geo.crsInfo && geo.crsInfo.source) ? geo.crsInfo.source : 'WGS84';
    const modeTags = ['流式原画 ' + srcW + '×' + srcH];
    if (pyramidTag) modeTags.push(pyramidTag);
    if (edgeModel) modeTags.push('去彩边羽化');
    if (harmonized) modeTags.push('重叠匀色');
    const modeLabel = modeTags.join(' · ');
    const res = registerTileLayer(le, {
      name: name,
      geographic: directGeo,
      tilingScheme: tilingScheme,
      bounds: [geo.west, geo.south, geo.east, geo.north],
      minLevel: 0,
      maxLevel: maxLevel,
      tileWidth: TILE,
      tileHeight: TILE,
      tileCount: srcW * srcH,
      format: opts.format || 'raster',
      crsLabel: crsBase + '（' + modeLabel + '）',
      fetchTile: fetchTile,
      onRemove: () => {
        removed = true;
        sharedCache.clear();
        ovRgba = null;
        if (mosaicRec) {
          const idx = activeStreamingMosaicRegistry.indexOf(mosaicRec);
          if (idx >= 0) activeStreamingMosaicRegistry.splice(idx, 1);
          mosaicRec.refGrid = null;
        }
      },
    });
    res.kind = 'raster';
    res.count = srcW * srcH;
    res.crsInfo = geo.crsInfo || res.crsInfo;
    return res;
  }

  async function addGeoTiffEnhanced(le, opts) {
    if (opts && opts.file) {
      try {
        const streamed = await mountStreamingGeoTiff(
          le, opts.file, opts.sidecars, opts.name || opts.file.name || 'GeoTIFF 图层', opts
        );
        if (streamed && streamed.entry) return streamed.entry;
      } catch (_) { /* 流式挂载不支持时平滑回退单图解码 */ }
    }
    const src = await decodeGeoTiffToRaster(opts.file, opts.sidecars, opts);
    const res = await renderRasterToLayer(le, src, {
      name: opts.name || (opts.file ? opts.file.name : 'GeoTIFF 图层'),
      format: 'raster',
    });
    return res.entry;
  }

  /* ================================================================== *
   * ZIP32 / ZIP64 按需切片归档读取器（零全量解压）
   * ================================================================== */

  async function inflateRaw(u8) {
    if (typeof DecompressionStream !== 'function') {
      throw new Error('当前浏览器不支持 DecompressionStream(deflate-raw)，无法解压压缩包');
    }
    const stream = new Blob([u8]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  async function gunzipBytes(u8) {
    if (typeof DecompressionStream !== 'function') {
      throw new Error('当前浏览器不支持 DecompressionStream(gzip)，无法解压 gzip 数据');
    }
    const stream = new Blob([u8]).stream().pipeThrough(new DecompressionStream('gzip'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  function readUint64LE(dv, off) {
    const lo = dv.getUint32(off, true);
    const hi = dv.getUint32(off + 4, true);
    return lo + hi * 4294967296;
  }

  async function openZipArchive(file) {
    const size = file.size;
    const tailLen = Math.min(size, 65558);
    const tailBuf = new Uint8Array(await file.slice(size - tailLen, size).arrayBuffer());
    const tailDv = new DataView(tailBuf.buffer, tailBuf.byteOffset, tailBuf.byteLength);

    let eocdPos = -1;
    for (let i = tailLen - 22; i >= 0; i--) {
      if (tailDv.getUint32(i, true) === 0x06054b50) {
        eocdPos = i;
        break;
      }
    }
    if (eocdPos < 0) throw new Error('ZIP 文件缺少中央目录结束标记（EOCD）');

    let cdSize = tailDv.getUint32(eocdPos + 12, true);
    let cdOffset = tailDv.getUint32(eocdPos + 16, true);
    let totalEntries = tailDv.getUint16(eocdPos + 10, true);

    // ZIP64 支持
    if (cdOffset === 0xFFFFFFFF || cdSize === 0xFFFFFFFF || totalEntries === 0xFFFF) {
      const locPos = eocdPos - 20;
      if (locPos >= 0 && tailDv.getUint32(locPos, true) === 0x07064b50) {
        const z64EocdOff = readUint64LE(tailDv, locPos + 8);
        const z64Buf = new Uint8Array(await file.slice(z64EocdOff, z64EocdOff + 56).arrayBuffer());
        const z64Dv = new DataView(z64Buf.buffer, z64Buf.byteOffset, z64Buf.byteLength);
        if (z64Dv.getUint32(0, true) === 0x06064b50) {
          totalEntries = readUint64LE(z64Dv, 32);
          cdSize = readUint64LE(z64Dv, 40);
          cdOffset = readUint64LE(z64Dv, 48);
        }
      }
    }

    const cdBuf = new Uint8Array(await file.slice(cdOffset, cdOffset + cdSize).arrayBuffer());
    const cdDv = new DataView(cdBuf.buffer, cdBuf.byteOffset, cdBuf.byteLength);
    const entries = new Map();
    const list = [];
    const utf8 = new TextDecoder('utf-8', { fatal: false });

    let p = 0;
    while (p + 46 <= cdBuf.length) {
      if (cdDv.getUint32(p, true) !== 0x02014b50) break;
      const compMethod = cdDv.getUint16(p + 10, true);
      let compSize = cdDv.getUint32(p + 20, true);
      let uncompSize = cdDv.getUint32(p + 24, true);
      const nameLen = cdDv.getUint16(p + 28, true);
      const extraLen = cdDv.getUint16(p + 30, true);
      const commentLen = cdDv.getUint16(p + 32, true);
      let localOff = cdDv.getUint32(p + 42, true);

      const name = utf8.decode(cdBuf.subarray(p + 46, p + 46 + nameLen)).replace(/\\/g, '/');
      if (extraLen > 0 && (compSize === 0xFFFFFFFF || uncompSize === 0xFFFFFFFF || localOff === 0xFFFFFFFF)) {
        let ep = p + 46 + nameLen;
        const eEnd = ep + extraLen;
        while (ep + 4 <= eEnd) {
          const eid = cdDv.getUint16(ep, true);
          const esz = cdDv.getUint16(ep + 2, true);
          ep += 4;
          if (eid === 0x0001) {
            let z = ep;
            if (uncompSize === 0xFFFFFFFF && z + 8 <= ep + esz) { uncompSize = readUint64LE(cdDv, z); z += 8; }
            if (compSize === 0xFFFFFFFF && z + 8 <= ep + esz) { compSize = readUint64LE(cdDv, z); z += 8; }
            if (localOff === 0xFFFFFFFF && z + 8 <= ep + esz) { localOff = readUint64LE(cdDv, z); z += 8; }
          }
          ep += esz;
        }
      }

      if (!name.endsWith('/')) {
        const item = { name, lower: name.toLowerCase(), compMethod, compSize, uncompSize, localOff };
        entries.set(item.lower, item);
        list.push(item);
      }
      p += 46 + nameLen + extraLen + commentLen;
    }

    async function readBytes(entry) {
      const lh = new Uint8Array(await file.slice(entry.localOff, entry.localOff + 30).arrayBuffer());
      const ldv = new DataView(lh.buffer, lh.byteOffset, lh.byteLength);
      if (ldv.getUint32(0, true) !== 0x04034b50) throw new Error('ZIP 条目本地头损坏：' + entry.name);
      const fnLen = ldv.getUint16(26, true);
      const exLen = ldv.getUint16(28, true);
      const dataStart = entry.localOff + 30 + fnLen + exLen;
      const raw = new Uint8Array(await file.slice(dataStart, dataStart + entry.compSize).arrayBuffer());
      if (entry.compMethod === 0) return raw;
      if (entry.compMethod === 8) return inflateRaw(raw);
      throw new Error('不支持的 ZIP 压缩方式（' + entry.compMethod + '）：' + entry.name);
    }

    async function readEntryText(entry) {
      const b = await readBytes(entry);
      return new TextDecoder('utf-8', { fatal: false }).decode(b);
    }

    return { entries, list, readBytes, readText: readEntryText };
  }

  /* ================================================================== *
   * 统一自定义 Cesium 瓦片图层构建器
   * ================================================================== */

  let _blankCanvas = null;
  function blankTileCanvas() {
    if (!_blankCanvas) {
      _blankCanvas = document.createElement('canvas');
      _blankCanvas.width = 1;
      _blankCanvas.height = 1;
    }
    return _blankCanvas;
  }

  function mimeFromImageBytes(u8) {
    if (!u8 || u8.length < 4) return 'image/png';
    if (u8[0] === 0x89 && u8[1] === 0x50) return 'image/png';
    if (u8[0] === 0xFF && u8[1] === 0xD8) return 'image/jpeg';
    if (u8[0] === 0x52 && u8[1] === 0x49 && u8.length >= 12 && asciiAt(u8, 8, 4) === 'WEBP') return 'image/webp';
    return 'image/png';
  }

  function bytesToHtmlImage(u8) {
    if (!u8 || !u8.length) return Promise.resolve(blankTileCanvas());
    return new Promise((resolve) => {
      const blob = new Blob([u8], { type: mimeFromImageBytes(u8) });
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = () => { URL.revokeObjectURL(url); resolve(blankTileCanvas()); };
      img.src = url;
    });
  }

  function registerTileLayer(le, spec) {
    const geographic = !!spec.geographic;
    const tilingScheme = spec.tilingScheme || (geographic
      ? new C.GeographicTilingScheme()
      : new C.WebMercatorTilingScheme());
    const bounds = spec.bounds;
    const rectangle = (bounds && bounds.length === 4 && bounds.every(isFiniteNum))
      ? C.Rectangle.fromDegrees(
          clamp(bounds[0], -180, 180),
          clamp(bounds[1], -90, 90),
          clamp(bounds[2], -180, 180),
          clamp(bounds[3], -90, 90)
        )
      : tilingScheme.rectangle;

    const minLevel = isFiniteNum(spec.minLevel) ? spec.minLevel : 0;
    const maxLevel = isFiniteNum(spec.maxLevel) ? spec.maxLevel : 18;
    const errorEvent = new C.Event();
    const provider = {
      ready: true,
      readyPromise: Promise.resolve(true),
      tileWidth: spec.tileWidth || 256,
      tileHeight: spec.tileHeight || 256,
      minimumLevel: minLevel,
      maximumLevel: maxLevel,
      tilingScheme: tilingScheme,
      rectangle: rectangle,
      errorEvent: errorEvent,
      credit: new C.Credit(spec.credit || spec.name || '本地瓦片图层'),
      hasAlphaChannel: true,
      proxy: undefined,
      tileDiscardPolicy: undefined,
      getTileCredits() { return undefined; },
      pickFeatures() { return undefined; },
      requestImage(x, y, level) {
        try {
          const p = spec.fetchTile(x, y, level);
          return Promise.resolve(p)
            .then((res) => {
              if (le && typeof le.requestRender === 'function') le.requestRender();
              return res || blankTileCanvas();
            })
            .catch(() => blankTileCanvas());
        } catch (_) {
          return Promise.resolve(blankTileCanvas());
        }
      },
    };

    const imageryLayer = le.viewer.imageryLayers.addImageryProvider(provider);
    imageryLayer.alpha = spec.opacity != null ? clamp(Number(spec.opacity), 0, 1) : 1.0;
    try {
      if (C.TextureMagnificationFilter) imageryLayer.magnificationFilter = C.TextureMagnificationFilter.LINEAR;
      if (C.TextureMinificationFilter) imageryLayer.minificationFilter = C.TextureMinificationFilter.LINEAR;
    } catch (_) { /* ignore */ }

    const entry = le.registerLayer({
      name: spec.name || '本地瓦片图层',
      type: 'imagery',
      imageryLayer: imageryLayer,
      crs: spec.crsLabel || (geographic ? 'EPSG:4326' : 'EPSG:3857'),
      remove: () => {
        try { le.viewer.imageryLayers.remove(imageryLayer, true); } catch (_) { /* ignore */ }
        if (typeof spec.onRemove === 'function') {
          try { spec.onRemove(); } catch (_) { /* ignore */ }
        }
      },
      zoomTo: () => le.flyTo({ rectangle }),
      flyTo: () => le.flyTo({ rectangle }),
    });
    if (window.LELayerOrder) window.LELayerOrder.addUser(entry);
    if (le.requestRender) le.requestRender();

    const range = formatRange(
      C.Math.toDegrees(rectangle.west),
      C.Math.toDegrees(rectangle.south),
      C.Math.toDegrees(rectangle.east),
      C.Math.toDegrees(rectangle.north)
    );
    return {
      ok: true,
      name: spec.name || '本地瓦片图层',
      count: spec.tileCount != null ? spec.tileCount : (maxLevel - minLevel + 1),
      kind: 'tiles',
      format: spec.format || 'tiles',
      minZoom: minLevel,
      maxZoom: maxLevel,
      warnings: spec.warnings || [],
      entry: entry,
      crsInfo: { source: spec.crsLabel || (geographic ? 'EPSG:4326' : 'EPSG:3857'), wkt: null, epsg: geographic ? 4326 : 3857, geographic: geographic, applied: false },
      range: range,
    };
  }

  /* ================================================================== *
   * SQLite 多版本瓦片容器（MBTiles / GeoPackage 栅格 / RMaps / PEK）
   * ================================================================== */

  async function loadSqlJs() {
    if (typeof window.initSqlJs === 'function') {
      return window.initSqlJs({ locateFile: (f) => 'vendor/sqljs/' + f });
    }
    throw new Error('SQLite 引擎未加载（vendor/sqljs/sql-wasm.js）');
  }

  function sqlAll(db, sql, params) {
    const stmt = db.prepare(sql);
    if (params) stmt.bind(params);
    const rows = [];
    while (stmt.step()) rows.push(stmt.getAsObject());
    stmt.free();
    return rows;
  }

  function sqlOneBlob(db, sql, params) {
    const stmt = db.prepare(sql);
    if (params) stmt.bind(params);
    let blob = null;
    if (stmt.step()) {
      const row = stmt.get();
      if (row && row[0] != null) blob = row[0];
    }
    stmt.free();
    return blob instanceof Uint8Array ? blob : (blob ? new Uint8Array(blob) : null);
  }

  async function inspectSqlite(file) {
    const head = await readHead(file, 16);
    if (sniffMagic(head) !== 'sqlite') return null;
    const SQL = await loadSqlJs();
    const bytes = new Uint8Array(await file.arrayBuffer());
    const db = new SQL.Database(bytes);
    try {
      const tables = sqlAll(db, "SELECT name FROM sqlite_master WHERE type IN ('table','view')").map((r) => r.name);
      const tset = new Set(tables.map((n) => String(n).toLowerCase()));
      let hasGpkgTiles = false, hasGpkgFeatures = false;
      if (tset.has('gpkg_contents')) {
        const rows = sqlAll(db, 'SELECT data_type FROM gpkg_contents');
        hasGpkgTiles = rows.some((r) => r.data_type === 'tiles' || r.data_type === '2d-gridded-coverage');
        hasGpkgFeatures = rows.some((r) => r.data_type === 'features');
      }
      const hasMbtiles = tset.has('tiles') && tset.has('metadata');
      return { tables, hasGpkgTiles, hasGpkgFeatures, hasMbtiles };
    } finally {
      db.close();
    }
  }

  function webMercatorToLonLat(x, y) {
    const lon = (x / 20037508.342789244) * 180;
    let lat = (y / 20037508.342789244) * 180;
    lat = (180 / Math.PI) * (2 * Math.atan(Math.exp((lat * Math.PI) / 180)) - Math.PI / 2);
    return [lon, lat];
  }

  function tileBoundsFromZXY(minX, maxX, minY, maxY, z, geographic, isTms) {
    const scheme = geographic ? new C.GeographicTilingScheme() : new C.WebMercatorTilingScheme();
    const yMaxTiles = 1 << z;
    const y0 = isTms ? (yMaxTiles - 1 - maxY) : minY;
    const y1 = isTms ? (yMaxTiles - 1 - minY) : maxY;
    const r0 = scheme.tileXYToRectangle(minX, clamp(y0, 0, yMaxTiles - 1), z);
    const r1 = scheme.tileXYToRectangle(maxX, clamp(y1, 0, yMaxTiles - 1), z);
    return [
      C.Math.toDegrees(Math.min(r0.west, r1.west)),
      C.Math.toDegrees(Math.min(r0.south, r1.south)),
      C.Math.toDegrees(Math.max(r0.east, r1.east)),
      C.Math.toDegrees(Math.max(r0.north, r1.north)),
    ];
  }

  async function importSqliteImagery(le, file, name, formatTag) {
    const SQL = await loadSqlJs();
    const bytes = new Uint8Array(await file.arrayBuffer());
    const db = new SQL.Database(bytes);

    const tables = sqlAll(db, "SELECT name FROM sqlite_master WHERE type IN ('table','view')").map((r) => r.name);
    const tset = new Set(tables.map((n) => String(n).toLowerCase()));

    // --- 分支 A：OGC GeoPackage 栅格瓦片 / 2D 网格覆盖 ---
    if (tset.has('gpkg_contents')) {
      const tileTables = sqlAll(
        db,
        "SELECT table_name, data_type, identifier, min_x, min_y, max_x, max_y, srs_id FROM gpkg_contents WHERE data_type IN ('tiles','2d-gridded-coverage')"
      );
      if (tileTables.length) {
        const t = tileTables[0];
        const tName = t.table_name;
        const safeTbl = '"' + String(tName).replace(/"/g, '""') + '"';
        const srsRows = tset.has('gpkg_spatial_ref_sys')
          ? sqlAll(db, 'SELECT srs_id, organization, organization_coordsys_id, definition FROM gpkg_spatial_ref_sys WHERE srs_id=?', [t.srs_id])
          : [];
        const srs = srsRows[0] || null;
        const epsg = srs && String(srs.organization || '').toUpperCase() === 'EPSG' ? Number(srs.organization_coordsys_id) : Number(t.srs_id);
        const tmsRows = tset.has('gpkg_tile_matrix_set')
          ? sqlAll(db, 'SELECT * FROM gpkg_tile_matrix_set WHERE table_name=?', [tName])
          : [];
        const tms = tmsRows[0] || null;
        const matrices = tset.has('gpkg_tile_matrix')
          ? sqlAll(db, 'SELECT * FROM gpkg_tile_matrix WHERE table_name=? ORDER BY zoom_level ASC', [tName])
          : [];

        // 计算经纬度范围
        let bounds = null;
        const rawMinX = isFiniteNum(t.min_x) ? t.min_x : (tms ? tms.min_x : null);
        const rawMinY = isFiniteNum(t.min_y) ? t.min_y : (tms ? tms.min_y : null);
        const rawMaxX = isFiniteNum(t.max_x) ? t.max_x : (tms ? tms.max_x : null);
        const rawMaxY = isFiniteNum(t.max_y) ? t.max_y : (tms ? tms.max_y : null);
        const isGeographic = epsg === 4326 || epsg === 4490;
        const isWebMerc = epsg === 3857 || epsg === 900913 || epsg === 102100;

        if (isFiniteNum(rawMinX) && isFiniteNum(rawMaxX)) {
          if (isGeographic) {
            bounds = [rawMinX, rawMinY, rawMaxX, rawMaxY];
          } else if (isWebMerc) {
            const sw = webMercatorToLonLat(rawMinX, rawMinY);
            const ne = webMercatorToLonLat(rawMaxX, rawMaxY);
            bounds = [sw[0], sw[1], ne[0], ne[1]];
          } else if (window.LEProj) {
            const def = (srs && srs.definition && srs.definition !== 'undefined') ? srs.definition : ('EPSG:' + epsg);
            const c = window.LEProj.parse(def);
            if (c && c.ok) {
              const pts = [
                window.LEProj.toWgs84(c, rawMinX, rawMinY),
                window.LEProj.toWgs84(c, rawMaxX, rawMinY),
                window.LEProj.toWgs84(c, rawMinX, rawMaxY),
                window.LEProj.toWgs84(c, rawMaxX, rawMaxY),
              ].filter(Boolean);
              if (pts.length) {
                bounds = [
                  Math.min(...pts.map((p) => p[0])),
                  Math.min(...pts.map((p) => p[1])),
                  Math.max(...pts.map((p) => p[0])),
                  Math.max(...pts.map((p) => p[1])),
                ];
              }
            }
          }
        }

        // 判断是否为标准全球瓦片网格
        const isGlobalWebMerc = isWebMerc && tms && Math.abs(tms.min_x + 20037508.34) < 500000 && Math.abs(tms.max_x - 20037508.34) < 500000;
        const isGlobalGeo = isGeographic && tms && Math.abs(tms.min_x + 180) < 5 && Math.abs(tms.max_x - 180) < 5;

        if ((isGlobalWebMerc || isGlobalGeo) && t.data_type === 'tiles') {
          const zStats = sqlAll(db, 'SELECT MIN(zoom_level) AS mn, MAX(zoom_level) AS mx, COUNT(*) AS cnt FROM ' + safeTbl)[0] || {};
          // 依据 matrix_width 建立 cesiumLevel -> gpkgZoom 映射
          const levelMap = new Map();
          for (const m of matrices) {
            const cz = isGlobalGeo
              ? Math.round(Math.log2(Math.max(1, m.matrix_width / 2)))
              : Math.round(Math.log2(Math.max(1, m.matrix_width)));
            levelMap.set(cz, m.zoom_level);
          }
          const cLevels = levelMap.size ? Array.from(levelMap.keys()) : [zStats.mn || 0, zStats.mx || 18];
          const minZ = Math.min(...cLevels);
          const maxZ = Math.max(...cLevels);
          const tw = (matrices[0] && matrices[0].tile_width) || 256;
          const th = (matrices[0] && matrices[0].tile_height) || 256;
          return registerTileLayer(le, {
            name: t.identifier || name,
            geographic: isGlobalGeo,
            bounds: bounds,
            minLevel: minZ,
            maxLevel: maxZ,
            tileWidth: tw,
            tileHeight: th,
            tileCount: zStats.cnt || 0,
            format: formatTag || 'gpkg-tiles',
            crsLabel: 'EPSG:' + (epsg || (isGlobalGeo ? 4326 : 3857)),
            fetchTile: (x, y, level) => {
              const gz = levelMap.size ? levelMap.get(level) : level;
              if (gz == null) return blankTileCanvas();
              const blob = sqlOneBlob(
                db,
                'SELECT tile_data FROM ' + safeTbl + ' WHERE zoom_level=? AND tile_column=? AND tile_row=? LIMIT 1',
                [gz, x, y]
              );
              return blob ? bytesToHtmlImage(blob) : blankTileCanvas();
            },
            onRemove: () => { try { db.close(); } catch (_) { /* ignore */ } },
          });
        }

        // 局部原点或投影坐标系 GeoPackage 栅格：拼合合适层级瓦片并重投影上球
        try {
          let chosen = matrices[matrices.length - 1] || null;
          for (let i = matrices.length - 1; i >= 0; i--) {
            const m = matrices[i];
            if (m.matrix_width * m.tile_width <= 4096 && m.matrix_height * m.tile_height <= 4096) {
              chosen = m;
              break;
            }
          }
          if (!chosen) throw new Error('GeoPackage 缺少 gpkg_tile_matrix 元数据');
          const tw = chosen.tile_width || 256;
          const th = chosen.tile_height || 256;
          const rows = sqlAll(
            db,
            'SELECT tile_column, tile_row, tile_data FROM ' + safeTbl + ' WHERE zoom_level=?',
            [chosen.zoom_level]
          );
          if (!rows.length) throw new Error('GeoPackage 栅格表为空');
          let minC = Infinity, maxC = -Infinity, minR = Infinity, maxR = -Infinity;
          for (const r of rows) {
            if (r.tile_column < minC) minC = r.tile_column;
            if (r.tile_column > maxC) maxC = r.tile_column;
            if (r.tile_row < minR) minR = r.tile_row;
            if (r.tile_row > maxR) maxR = r.tile_row;
          }
          const mosaicW = (maxC - minC + 1) * tw;
          const mosaicH = (maxR - minR + 1) * th;
          const cv = document.createElement('canvas');
          cv.width = mosaicW;
          cv.height = mosaicH;
          const ctx = cv.getContext('2d');
          for (const r of rows) {
            const blob = r.tile_data instanceof Uint8Array ? r.tile_data : new Uint8Array(r.tile_data);
            const img = await bytesToHtmlImage(blob);
            ctx.drawImage(img, (r.tile_column - minC) * tw, (r.tile_row - minR) * th, tw, th);
          }
          const imgData = ctx.getImageData(0, 0, mosaicW, mosaicH);
          const ox = (tms ? tms.min_x : rawMinX) + minC * tw * chosen.pixel_x_size;
          const oy = (tms ? tms.max_y : rawMaxY) - minR * th * chosen.pixel_y_size;
          const gt = [ox, chosen.pixel_x_size, 0, oy, 0, -chosen.pixel_y_size];
          const crsDef = (srs && srs.definition && srs.definition !== 'undefined') ? srs.definition : ('EPSG:' + epsg);
          const crsParsed = window.LEProj ? window.LEProj.parse(crsDef) : null;
          const crsEntry = crsParsed && crsParsed.ok ? { crs: crsParsed, raw: crsDef, label: crsParsed.name || ('EPSG:' + epsg) } : null;
          const geo = buildGeoFromAffine(gt, mosaicW, mosaicH, crsEntry, 'GeoPackage 栅格瓦片');
          return await renderRasterToLayer(le, {
            kind: 'gpkg-tiles',
            rgbaDirect: imgData.data,
            width: mosaicW,
            height: mosaicH,
            sourceWidth: mosaicW,
            sourceHeight: mosaicH,
            geo: geo,
          }, { name: t.identifier || name, format: formatTag || 'gpkg-tiles' });
        } finally {
          db.close();
        }
      }
    }

    // --- 分支 B：标准 MBTiles（metadata + tiles）---
    if (tset.has('tiles') && tset.has('metadata')) {
      const meta = {};
      for (const r of sqlAll(db, 'SELECT name, value FROM metadata')) {
        if (r && r.name) meta[String(r.name).toLowerCase()] = r.value;
      }
      const stat = sqlAll(db, 'SELECT MIN(zoom_level) AS mn, MAX(zoom_level) AS mx, COUNT(*) AS cnt FROM tiles')[0] || {};
      const minZ = isFiniteNum(Number(meta.minzoom)) ? Number(meta.minzoom) : (stat.mn != null ? Number(stat.mn) : 0);
      const maxZ = isFiniteNum(Number(meta.maxzoom)) ? Number(meta.maxzoom) : (stat.mx != null ? Number(stat.mx) : 18);
      const geographic = /4326|4490|geographic/i.test(String(meta.crs || meta.srs || ''));
      const isXyz = /^xyz$/i.test(String(meta.scheme || 'tms'));
      let bounds = null;
      if (meta.bounds) {
        const b = String(meta.bounds).split(',').map(Number);
        if (b.length === 4 && b.every(isFiniteNum)) bounds = b;
      }
      if (!bounds && stat.mx != null) {
        const mm = sqlAll(
          db,
          'SELECT MIN(tile_column) AS minX, MAX(tile_column) AS maxX, MIN(tile_row) AS minY, MAX(tile_row) AS maxY FROM tiles WHERE zoom_level=?',
          [stat.mx]
        )[0];
        if (mm && mm.minX != null) {
          bounds = tileBoundsFromZXY(mm.minX, mm.maxX, mm.minY, mm.maxY, stat.mx, geographic, !isXyz);
        }
      }
      const isVector = /^(pbf|mvt)$/i.test(String(meta.format || ''));
      return registerTileLayer(le, {
        name: meta.name || name,
        geographic: geographic,
        bounds: bounds,
        minLevel: minZ,
        maxLevel: maxZ,
        tileCount: stat.cnt || 0,
        format: formatTag || 'mbtiles',
        crsLabel: geographic ? 'EPSG:4326（MBTiles）' : 'EPSG:3857（MBTiles）',
        fetchTile: async (x, y, level) => {
          const row = isXyz ? y : ((1 << level) - 1 - y);
          let blob = sqlOneBlob(
            db,
            'SELECT tile_data FROM tiles WHERE zoom_level=? AND tile_column=? AND tile_row=? LIMIT 1',
            [level, x, row]
          );
          if (!blob) return blankTileCanvas();
          if (isVector && window.MVT && typeof window.MVT.parse === 'function') {
            if (blob.length >= 2 && blob[0] === 0x1F && blob[1] === 0x8B) {
              blob = await gunzipBytes(blob);
            }
            return renderSimpleMvt(blob, 256);
          }
          return bytesToHtmlImage(blob);
        },
        onRemove: () => { try { db.close(); } catch (_) { /* ignore */ } },
      });
    }

    // --- 分支 C：RMaps / BigPlanet / Orux / 国产自定义 SQLite 瓦片表（含 .pek/.sqlitedb/.db）---
    for (const tbl of tables) {
      if (/^sqlite_|^android_metadata$|^info$|^rtree_|^gpkg_/i.test(tbl)) continue;
      const safeTbl = '"' + String(tbl).replace(/"/g, '""') + '"';
      let cols;
      try {
        cols = sqlAll(db, 'PRAGMA table_info(' + safeTbl + ')').map((c) => String(c.name));
      } catch (_) {
        continue;
      }
      const findCol = (re) => cols.find((c) => re.test(c));
      const zCol = findCol(/^(z|zoom|zoom_level|level|lv)$/i);
      const xCol = findCol(/^(x|col|tile_column|column|tx)$/i);
      const yCol = findCol(/^(y|row|tile_row|ty)$/i);
      const dCol = findCol(/^(image|tile_data|data|tile|img|blob|content)$/i);
      if (!zCol || !xCol || !yCol || !dCol) continue;

      const stat = sqlAll(
        db,
        'SELECT MIN("' + zCol + '") AS mn, MAX("' + zCol + '") AS mx, COUNT(*) AS cnt FROM ' + safeTbl
      )[0] || {};
      if (!stat.cnt) continue;

      // 自动判定 BigPlanet/RMaps 倒序 z（realZoom = 17 - z）
      const probeRow = sqlAll(
        db,
        'SELECT "' + zCol + '" AS z, MAX("' + xCol + '") AS mx FROM ' + safeTbl + ' GROUP BY "' + zCol + '" ORDER BY "' + zCol + '" ASC LIMIT 1'
      )[0];
      let bigPlanet = false;
      if (probeRow) {
        const z0 = Number(probeRow.z), mx0 = Number(probeRow.mx);
        if (z0 < 0 || (z0 <= 16 && mx0 >= (1 << Math.max(0, z0)) && mx0 < (1 << Math.max(1, 17 - z0)))) {
          bigPlanet = true;
        }
      }
      const minZ = bigPlanet ? Math.max(0, 17 - Number(stat.mx)) : Number(stat.mn);
      const maxZ = bigPlanet ? Math.max(0, 17 - Number(stat.mn)) : Number(stat.mx);
      const dbMaxZ = bigPlanet ? (17 - maxZ) : maxZ;
      const mm = sqlAll(
        db,
        'SELECT MIN("' + xCol + '") AS minX, MAX("' + xCol + '") AS maxX, MIN("' + yCol + '") AS minY, MAX("' + yCol + '") AS maxY FROM ' + safeTbl + ' WHERE "' + zCol + '"=?',
        [dbMaxZ]
      )[0];
      const bounds = (mm && mm.minX != null)
        ? tileBoundsFromZXY(mm.minX, mm.maxX, mm.minY, mm.maxY, maxZ, false, false)
        : null;

      return registerTileLayer(le, {
        name: name,
        geographic: false,
        bounds: bounds,
        minLevel: minZ,
        maxLevel: maxZ,
        tileCount: stat.cnt,
        format: formatTag || 'sqlitedb',
        crsLabel: 'EPSG:3857（SQLite 离线瓦片库）',
        fetchTile: (x, y, level) => {
          const qz = bigPlanet ? (17 - level) : level;
          const blob = sqlOneBlob(
            db,
            'SELECT "' + dCol + '" FROM ' + safeTbl + ' WHERE "' + zCol + '"=? AND "' + xCol + '"=? AND "' + yCol + '"=? LIMIT 1',
            [qz, x, y]
          );
          return blob ? bytesToHtmlImage(blob) : blankTileCanvas();
        },
        onRemove: () => { try { db.close(); } catch (_) { /* ignore */ } },
      });
    }

    db.close();
    throw new Error('SQLite 文件中没有发现受支持的瓦片表或影像表');
  }

  function renderSimpleMvt(u8, size) {
    const cv = document.createElement('canvas');
    cv.width = cv.height = size;
    try {
      const tile = window.MVT.parse(u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength));
      const ctx = cv.getContext('2d');
      ctx.strokeStyle = 'rgba(110, 195, 240, 0.85)';
      ctx.fillStyle = 'rgba(80, 150, 210, 0.35)';
      ctx.lineWidth = 1;
      for (const layer of (tile.layers || [])) {
        const s = size / (layer.extent || 4096);
        for (const f of (layer.features || [])) {
          if (f.type === 'polygon' || f.type === 'line') {
            ctx.beginPath();
            for (const part of f.geometry) {
              if (!part.length) continue;
              ctx.moveTo(part[0][0] * s, part[0][1] * s);
              for (let i = 1; i < part.length; i++) ctx.lineTo(part[i][0] * s, part[i][1] * s);
              if (f.type === 'polygon') ctx.closePath();
            }
            if (f.type === 'polygon') ctx.fill();
            ctx.stroke();
          }
        }
      }
    } catch (_) { /* ignore */ }
    return cv;
  }

  /* ================================================================== *
   * ArcGIS Compact Cache V1（.tpk）与 V2（.tpkx）双版本引擎
   * ================================================================== */

  function parseArcGisConfXml(xmlText) {
    const tag = (n) => {
      const m = new RegExp('<' + n + '[^>]*>([\\s\\S]*?)<\\/' + n + '>', 'i').exec(xmlText);
      return m ? m[1].trim() : null;
    };
    const wkid = Number(tag('LatestWKID') || tag('WKID') || 3857);
    const tileCols = Number(tag('TileCols') || 256);
    const tileRows = Number(tag('TileRows') || 256);
    const lods = [];
    const lodRe = /<LODInfo\b[^>]*>([\s\S]*?)<\/LODInfo>/gi;
    let m;
    while ((m = lodRe.exec(xmlText)) !== null) {
      const b = m[1];
      const idM = /<LevelID>(\d+)<\/LevelID>/i.exec(b);
      const resM = /<Resolution>([^<]+)<\/Resolution>/i.exec(b);
      if (idM && resM) lods.push({ level: Number(idM[1]), resolution: Number(resM[1]) });
    }
    return { wkid, tileCols, tileRows, lods };
  }

  function parseArcGisBoundsXml(cdiText) {
    const num = (n) => {
      const m = new RegExp('<' + n + '>([^<]+)<\\/' + n + '>', 'i').exec(cdiText);
      return m ? Number(m[1].trim()) : NaN;
    };
    const xmin = num('XMin'), ymin = num('YMin'), xmax = num('XMax'), ymax = num('YMax');
    if ([xmin, ymin, xmax, ymax].every(isFiniteNum)) return [xmin, ymin, xmax, ymax];
    return null;
  }

  function normalizeArcGisBounds(raw, geographic) {
    if (!raw || raw.length !== 4 || !raw.every(isFiniteNum)) return null;
    if (geographic || (Math.abs(raw[0]) <= 180.5 && Math.abs(raw[2]) <= 180.5 && Math.abs(raw[1]) <= 90.5 && Math.abs(raw[3]) <= 90.5)) {
      return raw;
    }
    const sw = webMercatorToLonLat(raw[0], raw[1]);
    const ne = webMercatorToLonLat(raw[2], raw[3]);
    return [sw[0], sw[1], ne[0], ne[1]];
  }

  /**
   * 统一读取 ZIP 内的 .tpk/.tpkx 或目录内的 ArcGIS Compact Cache（V1 & V2）。
   * @param {object} source { listNames(), readBytes(lowerName), readText(lowerName) }
   */
  async function mountArcGisBundleCache(le, source, name, formatTag) {
    const names = source.listNames();
    const bundleRe = /(?:^|\/)l(\d+)\/r([0-9a-f]+)c([0-9a-f]+)\.bundle$/i;
    const bundleMap = new Map(); // "level/rGroup/cGroup" -> { bundleName, bundlxName }
    const bundlxSet = new Set(names.filter((n) => n.endsWith('.bundlx')));
    const levelsPresent = new Set();

    for (const lower of names) {
      const m = bundleRe.exec(lower);
      if (!m) continue;
      const lv = parseInt(m[1], 10);
      const rGroup = parseInt(m[2], 16);
      const cGroup = parseInt(m[3], 16);
      levelsPresent.add(lv);
      const lx = lower.slice(0, -7) + '.bundlx';
      bundleMap.set(lv + '/' + rGroup + '/' + cGroup, {
        bundleName: lower,
        bundlxName: bundlxSet.has(lx) ? lx : null,
      });
    }
    if (!bundleMap.size) throw new Error('切片包中未找到有效的 .bundle 瓦片块');

    let wkid = 3857, tileCols = 256, tileRows = 256, lods = [], rawBounds = null;
    const rootJsonName = names.find((n) => n === 'root.json' || n.endsWith('/root.json'));
    const confXmlName = names.find((n) => n === 'conf.xml' || n.endsWith('/conf.xml'));
    const confCdiName = names.find((n) => n === 'conf.cdi' || n.endsWith('/conf.cdi'));

    if (rootJsonName) {
      try {
        const root = JSON.parse(await source.readText(rootJsonName));
        const sr = root.spatialReference || (root.tileInfo && root.tileInfo.spatialReference) || {};
        wkid = Number(sr.latestWkid || sr.wkid || 3857);
        if (root.tileInfo) {
          tileCols = Number(root.tileInfo.cols || 256);
          tileRows = Number(root.tileInfo.rows || 256);
          if (Array.isArray(root.tileInfo.lods)) {
            lods = root.tileInfo.lods.map((l) => ({ level: Number(l.level), resolution: Number(l.resolution) }));
          }
        }
        const ext = root.initialExtent || root.fullExtent;
        if (ext && isFiniteNum(ext.xmin)) rawBounds = [ext.xmin, ext.ymin, ext.xmax, ext.ymax];
      } catch (_) { /* ignore */ }
    } else if (confXmlName) {
      try {
        const cfg = parseArcGisConfXml(await source.readText(confXmlName));
        wkid = cfg.wkid; tileCols = cfg.tileCols; tileRows = cfg.tileRows; lods = cfg.lods;
      } catch (_) { /* ignore */ }
    }
    if (!rawBounds && confCdiName) {
      try { rawBounds = parseArcGisBoundsXml(await source.readText(confCdiName)); } catch (_) { /* ignore */ }
    }

    const geographic = wkid === 4326 || wkid === 4490 || wkid === 4214 || wkid === 4610;
    const cesiumToCacheLevel = new Map();
    if (lods.length) {
      for (const l of lods) {
        if (!levelsPresent.has(l.level) || !(l.resolution > 0)) continue;
        const baseRes = geographic ? (180 / tileCols) : 156543.03392804097;
        const cz = Math.max(0, Math.round(Math.log2(baseRes / l.resolution)));
        cesiumToCacheLevel.set(cz, l.level);
      }
    }
    if (!cesiumToCacheLevel.size) {
      for (const lv of levelsPresent) cesiumToCacheLevel.set(lv, lv);
    }

    const cLevels = Array.from(cesiumToCacheLevel.keys());
    const minLevel = Math.min(...cLevels);
    const maxLevel = Math.max(...cLevels);
    let bounds = normalizeArcGisBounds(rawBounds, geographic);
    if (!bounds) {
      // 由最大层级存在的 bundle 块估算范围
      const maxCacheLv = cesiumToCacheLevel.get(maxLevel);
      let minC = Infinity, maxC = -Infinity, minR = Infinity, maxR = -Infinity;
      for (const k of bundleMap.keys()) {
        const parts = k.split('/').map(Number);
        if (parts[0] !== maxCacheLv) continue;
        minR = Math.min(minR, parts[1]); maxR = Math.max(maxR, parts[1] + 127);
        minC = Math.min(minC, parts[2]); maxC = Math.max(maxC, parts[2] + 127);
      }
      if (isFiniteNum(minC)) {
        const maxCols = geographic ? (2 << maxLevel) : (1 << maxLevel);
        const maxRows = 1 << maxLevel;
        bounds = tileBoundsFromZXY(
          clamp(minC, 0, maxCols - 1), clamp(maxC, 0, maxCols - 1),
          clamp(minR, 0, maxRows - 1), clamp(maxR, 0, maxRows - 1),
          maxLevel, geographic, false
        );
      }
    }

    // 轻量 LRU 缓存（最多保留 8 个活跃 bundle，防止反复解压）
    const cache = new Map();
    async function loadBundle(info) {
      const hit = cache.get(info.bundleName);
      if (hit) return hit;
      const bBytes = await source.readBytes(info.bundleName);
      const lxBytes = info.bundlxName ? await source.readBytes(info.bundlxName) : null;
      const rec = { bBytes, lxBytes };
      cache.set(info.bundleName, rec);
      if (cache.size > 8) {
        const oldest = cache.keys().next().value;
        cache.delete(oldest);
      }
      return rec;
    }

    function readTileFromBundle(rec, localRow, localCol) {
      const b = rec.bBytes;
      if (!b || b.length < 64) return null;
      const bdv = new DataView(b.buffer, b.byteOffset, b.byteLength);

      // Compact Cache V1（带 .bundlx，列主序）
      if (rec.lxBytes && rec.lxBytes.length >= 16 + 16384 * 5) {
        const lx = rec.lxBytes;
        const idx = 16 + 5 * (localCol * 128 + localRow);
        const off = lx[idx] + lx[idx + 1] * 256 + lx[idx + 2] * 65536 +
                    lx[idx + 3] * 16777216 + lx[idx + 4] * 4294967296;
        if (off + 4 > b.length) return null;
        const sz = bdv.getUint32(off, true);
        if (!sz || off + 4 + sz > b.length) return null;
        return b.subarray(off + 4, off + 4 + sz);
      }

      // Compact Cache V2（单 .bundle，version===3，64 字节头 + 16384×8B 行主序索引）
      if (bdv.getUint32(0, true) === 3 && b.length >= 64 + 16384 * 8) {
        const slot = localRow * 128 + localCol;
        const p = 64 + slot * 8;
        const lo = bdv.getUint32(p, true);
        const hi = bdv.getUint32(p + 4, true);
        const tileOffset = lo + (hi & 0xFF) * 4294967296;
        const tileSize = hi >>> 8;
        if (!tileSize || tileOffset + tileSize > b.length) return null;
        return b.subarray(tileOffset, tileOffset + tileSize);
      }
      return null;
    }

    const isV2 = !bundlxSet.size;
    return registerTileLayer(le, {
      name: name,
      geographic: geographic,
      bounds: bounds,
      minLevel: minLevel,
      maxLevel: maxLevel,
      tileWidth: tileCols,
      tileHeight: tileRows,
      tileCount: bundleMap.size,
      format: formatTag || (isV2 ? 'tpkx' : 'tpk'),
      crsLabel: 'EPSG:' + wkid + '（ArcGIS Compact Cache ' + (isV2 ? 'V2' : 'V1') + '）',
      fetchTile: async (x, y, level) => {
        const lv = cesiumToCacheLevel.get(level);
        if (lv == null) return blankTileCanvas();
        const rGroup = Math.floor(y / 128) * 128;
        const cGroup = Math.floor(x / 128) * 128;
        const info = bundleMap.get(lv + '/' + rGroup + '/' + cGroup);
        if (!info) return blankTileCanvas();
        const rec = await loadBundle(info);
        const tileBytes = readTileFromBundle(rec, y - rGroup, x - cGroup);
        return tileBytes ? bytesToHtmlImage(tileBytes) : blankTileCanvas();
      },
      onRemove: () => cache.clear(),
    });
  }

  /* ================================================================== *
   * PMTiles v2 / v3 单文件切片归档（按字节区间读取）
   * ================================================================== */

  function readVarint(u8, state) {
    let val = 0, shift = 1;
    while (state.p < u8.length) {
      const b = u8[state.p++];
      val += (b & 0x7F) * shift;
      if ((b & 0x80) === 0) return val;
      shift *= 128;
    }
    return val;
  }

  function zxyToTileId(z, x, y) {
    if (z === 0) return 0;
    let base = 0;
    for (let i = 0; i < z; i++) base += Math.pow(4, i);
    const n = 1 << z;
    let rx, ry, d = 0;
    let tx = x, ty = y;
    for (let s = n >> 1; s > 0; s >>= 1) {
      rx = (tx & s) > 0 ? 1 : 0;
      ry = (ty & s) > 0 ? 1 : 0;
      d += s * s * ((3 * rx) ^ ry);
      if (ry === 0) {
        if (rx === 1) { tx = s - 1 - tx; ty = s - 1 - ty; }
        const t = tx; tx = ty; ty = t;
      }
    }
    return base + d;
  }

  function decodePmDir(u8) {
    const st = { p: 0 };
    const n = readVarint(u8, st);
    const entries = new Array(n);
    let lastId = 0;
    for (let i = 0; i < n; i++) {
      lastId += readVarint(u8, st);
      entries[i] = { tileId: lastId, offset: 0, length: 0, runLength: 0 };
    }
    for (let i = 0; i < n; i++) entries[i].runLength = readVarint(u8, st);
    for (let i = 0; i < n; i++) entries[i].length = readVarint(u8, st);
    for (let i = 0; i < n; i++) {
      const tmp = readVarint(u8, st);
      if (i > 0 && tmp === 0) entries[i].offset = entries[i - 1].offset + entries[i - 1].length;
      else entries[i].offset = tmp - 1;
    }
    return entries;
  }

  function findPmEntry(entries, tileId) {
    let lo = 0, hi = entries.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const e = entries[mid];
      if (tileId < e.tileId) hi = mid - 1;
      else if (e.runLength > 0 && tileId >= e.tileId + e.runLength) lo = mid + 1;
      else if (e.runLength === 0 && tileId > e.tileId) lo = mid + 1;
      else return e;
    }
    // 检查叶节点覆盖（runLength === 0 时，目标可能落在前一个叶目录）
    if (hi >= 0 && entries[hi].runLength === 0) return entries[hi];
    return null;
  }

  async function importPmtiles(le, file, name, formatTag) {
    const hdrBuf = new Uint8Array(await file.slice(0, 127).arrayBuffer());
    const dv = new DataView(hdrBuf.buffer, hdrBuf.byteOffset, hdrBuf.byteLength);
    if (asciiAt(hdrBuf, 0, 7) !== 'PMTiles' || hdrBuf[7] !== 3) {
      throw new Error('暂仅支持 PMTiles v3 规范文件（检测到版本 ' + hdrBuf[7] + '）');
    }
    const rootDirOff = readUint64LE(dv, 8);
    const rootDirLen = readUint64LE(dv, 16);
    const leafDirsOff = readUint64LE(dv, 40);
    const tileDataOff = readUint64LE(dv, 56);
    const internalComp = hdrBuf[97];
    const tileComp = hdrBuf[98];
    const tileType = hdrBuf[99];
    const minZoom = hdrBuf[100];
    const maxZoom = hdrBuf[101];
    const minLon = dv.getInt32(102, true) / 1e7;
    const minLat = dv.getInt32(106, true) / 1e7;
    const maxLon = dv.getInt32(110, true) / 1e7;
    const maxLat = dv.getInt32(114, true) / 1e7;

    async function readDir(off, len) {
      let raw = new Uint8Array(await file.slice(off, off + len).arrayBuffer());
      if (internalComp === 2) raw = await gunzipBytes(raw);
      return decodePmDir(raw);
    }

    const rootDir = await readDir(rootDirOff, rootDirLen);
    const leafCache = new Map();

    async function lookupTile(tileId) {
      let dir = rootDir;
      for (let depth = 0; depth < 4; depth++) {
        const e = findPmEntry(dir, tileId);
        if (!e) return null;
        if (e.runLength > 0) return e;
        const key = e.offset + ':' + e.length;
        dir = leafCache.get(key);
        if (!dir) {
          dir = await readDir(leafDirsOff + e.offset, e.length);
          leafCache.set(key, dir);
        }
      }
      return null;
    }

    const bounds = (maxLon > minLon && maxLat > minLat) ? [minLon, minLat, maxLon, maxLat] : [-180, -85, 180, 85];
    return registerTileLayer(le, {
      name: name,
      geographic: false,
      bounds: bounds,
      minLevel: minZoom,
      maxLevel: maxZoom,
      tileCount: rootDir.length,
      format: formatTag || 'pmtiles',
      crsLabel: 'EPSG:3857（PMTiles v3）',
      fetchTile: async (x, y, level) => {
        const tid = zxyToTileId(level, x, y);
        const e = await lookupTile(tid);
        if (!e || !e.length) return blankTileCanvas();
        let bytes = new Uint8Array(await file.slice(tileDataOff + e.offset, tileDataOff + e.offset + e.length).arrayBuffer());
        if (tileComp === 2) bytes = await gunzipBytes(bytes);
        if (tileType === 1 && window.MVT) return renderSimpleMvt(bytes, 256);
        return bytesToHtmlImage(bytes);
      },
      onRemove: () => leafCache.clear(),
    });
  }

  /* ================================================================== *
   * PEK 显式二进制金字塔包与 ZIP 瓦片/混合包引擎
   * ================================================================== */

  async function importPekBinary(le, file, name) {
    // 显式 PEK1/PEK2/PEKP 容器：4B 魔数 + 4B uint32LE JSON 头长度 + UTF-8 JSON + 二进制数据区
    const head = new Uint8Array(await file.slice(0, 8).arrayBuffer());
    const dv = new DataView(head.buffer, head.byteOffset, head.byteLength);
    const jsonLen = dv.getUint32(4, true);
    if (!jsonLen || jsonLen > 16 * 1024 * 1024 || 8 + jsonLen > file.size) {
      throw new Error('PEK 二进制包头长度异常');
    }
    const metaBytes = new Uint8Array(await file.slice(8, 8 + jsonLen).arrayBuffer());
    const meta = JSON.parse(new TextDecoder('utf-8').decode(metaBytes));
    const dataBase = 8 + jsonLen;

    if (meta.type === 'tiles' || Array.isArray(meta.tiles)) {
      const tileMap = new Map();
      let minZ = Infinity, maxZ = -Infinity;
      for (const t of (meta.tiles || [])) {
        tileMap.set(t.z + '/' + t.x + '/' + t.y, t);
        if (t.z < minZ) minZ = t.z;
        if (t.z > maxZ) maxZ = t.z;
      }
      const geographic = /4326|4490|geographic/i.test(String(meta.crs || meta.scheme || ''));
      const isTms = /^tms$/i.test(String(meta.scheme || ''));
      return registerTileLayer(le, {
        name: meta.name || name,
        geographic: geographic,
        bounds: Array.isArray(meta.bounds) ? meta.bounds : null,
        minLevel: isFiniteNum(meta.minzoom) ? meta.minzoom : (isFiniteNum(minZ) ? minZ : 0),
        maxLevel: isFiniteNum(meta.maxzoom) ? meta.maxzoom : (isFiniteNum(maxZ) ? maxZ : 18),
        tileCount: tileMap.size,
        format: 'pek',
        crsLabel: (meta.crs || (geographic ? 'EPSG:4326' : 'EPSG:3857')) + '（PEK 影像包）',
        fetchTile: async (x, y, level) => {
          const qy = isTms ? ((1 << level) - 1 - y) : y;
          const t = tileMap.get(level + '/' + x + '/' + qy);
          if (!t || !t.length) return blankTileCanvas();
          const off = t.absoluteOffset ? t.offset : (dataBase + t.offset);
          const bytes = new Uint8Array(await file.slice(off, off + t.length).arrayBuffer());
          return bytesToHtmlImage(bytes);
        },
      });
    }
    throw new Error('PEK 二进制包缺少可识别的瓦片索引表');
  }

  /**
   * 解析 ZIP 归档（含 .pek / .tpk / .tpkx / .pak / .pkg / .zip）：
   *   1) ArcGIS Compact Cache V1 / V2（.bundle）
   *   2) XYZ / TMS 瓦片目录包（{z}/{x}/{y}.png|jpg|webp）
   *   3) KML GroundOverlay 影像包（doc.kml + 图像）
   *   4) 打包的 GeoTIFF / 栅格 / Shapefile（解出虚拟 File[] 交回管线）
   */
  async function importZipOrPackage(le, file, name, formatTag) {
    const zip = await openZipArchive(file);
    const names = zip.list.map((e) => e.lower);

    // 1) ArcGIS Compact Cache V1/V2
    if (names.some((n) => /(?:^|\/)l\d+\/r[0-9a-f]+c[0-9a-f]+\.bundle$/i.test(n))) {
      return mountArcGisBundleCache(le, {
        listNames: () => names,
        readBytes: (ln) => zip.readBytes(zip.entries.get(ln)),
        readText: (ln) => zip.readText(zip.entries.get(ln)),
      }, name, formatTag);
    }

    // 2) XYZ / TMS 瓦片目录包
    const tileRe = /(?:^|\/)(\d+)\/(\d+)\/(\d+)\.(png|jpg|jpeg|webp)$/i;
    const tileMap = new Map();
    let minZ = Infinity, maxZ = -Infinity;
    for (const e of zip.list) {
      const m = tileRe.exec(e.lower);
      if (!m) continue;
      const z = parseInt(m[1], 10), x = parseInt(m[2], 10), y = parseInt(m[3], 10);
      tileMap.set(z + '/' + x + '/' + y, e);
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
    if (tileMap.size >= 1) {
      let isTms = false, geographic = false, bounds = null;
      const metaEntry = zip.list.find((e) => /(?:^|\/)(?:metadata|imagery|layer|pek)\.json$/i.test(e.lower));
      if (metaEntry) {
        try {
          const mj = JSON.parse(await zip.readText(metaEntry));
          if (/^tms$/i.test(String(mj.scheme || ''))) isTms = true;
          if (/4326|4490|geographic/i.test(String(mj.crs || mj.scheme || ''))) geographic = true;
          if (Array.isArray(mj.bounds) && mj.bounds.length === 4) bounds = mj.bounds.map(Number);
        } catch (_) { /* ignore */ }
      }
      const tmrEntry = zip.list.find((e) => /(?:^|\/)tilemapresource\.xml$/i.test(e.lower));
      if (tmrEntry) {
        try {
          const txt = await zip.readText(tmrEntry);
          isTms = true;
          if (/4326|geodetic/i.test(txt)) geographic = true;
          const bb = /<BoundingBox\s+minx=["']([^"']+)["']\s+miny=["']([^"']+)["']\s+maxx=["']([^"']+)["']\s+maxy=["']([^"']+)["']/i.exec(txt);
          if (bb) bounds = [Number(bb[1]), Number(bb[2]), Number(bb[3]), Number(bb[4])];
        } catch (_) { /* ignore */ }
      }
      if (!bounds) {
        let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
        for (const k of tileMap.keys()) {
          const p = k.split('/').map(Number);
          if (p[0] !== maxZ) continue;
          minX = Math.min(minX, p[1]); maxX = Math.max(maxX, p[1]);
          minY = Math.min(minY, p[2]); maxY = Math.max(maxY, p[2]);
        }
        if (isFiniteNum(minX)) {
          bounds = tileBoundsFromZXY(minX, maxX, minY, maxY, maxZ, geographic, isTms);
        }
      }
      return registerTileLayer(le, {
        name: name,
        geographic: geographic,
        bounds: bounds,
        minLevel: minZ,
        maxLevel: maxZ,
        tileCount: tileMap.size,
        format: formatTag || 'zip-tiles',
        crsLabel: (geographic ? 'EPSG:4326' : 'EPSG:3857') + '（' + (isTms ? 'TMS' : 'XYZ') + ' 瓦片包）',
        fetchTile: async (x, y, level) => {
          const qy = isTms ? ((1 << level) - 1 - y) : y;
          const e = tileMap.get(level + '/' + x + '/' + qy);
          if (!e) return blankTileCanvas();
          return bytesToHtmlImage(await zip.readBytes(e));
        },
      });
    }

    // 3) KML GroundOverlay 包
    const kmlEntry = zip.list.find((e) => e.lower.endsWith('.kml'));
    if (kmlEntry) {
      const overlays = await extractGroundOverlaysFromZip(zip, kmlEntry, le, name);
      if (overlays) return overlays;
    }

    // 4) 打包的栅格/矢量文件（解压出虚拟 File 列表递归交回统一管线）
    const innerFiles = [];
    for (const e of zip.list) {
      if (e.lower.startsWith('__macosx/') || e.uncompSize === 0) continue;
      const bytes = await zip.readBytes(e);
      const shortName = e.name.split('/').pop();
      const f = new File([bytes], shortName, { type: 'application/octet-stream' });
      try { Object.defineProperty(f, 'relativePath', { value: e.name }); } catch (_) { /* ignore */ }
      innerFiles.push(f);
    }
    if (!innerFiles.length) throw new Error('压缩包为空或不含可识别的影像/地理数据');
    if (!window.LEImportPipeline) throw new Error('导入管线未就绪');
    const groups = window.LEImportPipeline.groupFiles(innerFiles);
    let firstRes = null;
    for (const g of groups) {
      if (!g.primary) continue;
      const r = await window.LEImportPipeline.buildLayer(le, g);
      if (!firstRes) firstRes = r;
    }
    if (firstRes) return firstRes;
    throw new Error('压缩包中没有可导入的影像或矢量图层');
  }

  /* ================================================================== *
   * KML / KMZ GroundOverlay 地面叠加影像提取
   * ================================================================== */

  function parseGroundOverlaysFromKmlText(kmlText) {
    const out = [];
    if (!kmlText || !/<GroundOverlay\b/i.test(kmlText)) return out;
    const re = /<GroundOverlay\b[^>]*>([\s\S]*?)<\/GroundOverlay>/gi;
    let m;
    while ((m = re.exec(kmlText)) !== null) {
      const blk = m[1];
      const nameM = /<name[^>]*>([\s\S]*?)<\/name>/i.exec(blk);
      const hrefM = /<href[^>]*>([\s\S]*?)<\/href>/i.exec(blk);
      if (!hrefM) continue;
      const href = hrefM[1].trim().replace(/\\/g, '/');
      if (/^https?:\/\//i.test(href)) continue; // 离线模式不请求外网

      let bounds = null;
      const boxM = /<LatLonBox[^>]*>([\s\S]*?)<\/LatLonBox>/i.exec(blk);
      if (boxM) {
        const b = boxM[1];
        const gn = (t) => {
          const tm = new RegExp('<' + t + '[^>]*>([^<]+)<\\/' + t + '>', 'i').exec(b);
          return tm ? Number(tm[1].trim()) : NaN;
        };
        const north = gn('north'), south = gn('south'), east = gn('east'), west = gn('west');
        if ([west, south, east, north].every(isFiniteNum)) bounds = [west, south, east, north];
      }
      if (!bounds) {
        const quadM = /<gx:LatLonQuad[^>]*>[\s\S]*?<coordinates[^>]*>([\s\S]*?)<\/coordinates>/i.exec(blk);
        if (quadM) {
          const pts = quadM[1].trim().split(/\s+/).map((s) => s.split(',').map(Number)).filter((p) => p.length >= 2 && isFiniteNum(p[0]) && isFiniteNum(p[1]));
          if (pts.length >= 3) {
            bounds = [
              Math.min(...pts.map((p) => p[0])),
              Math.min(...pts.map((p) => p[1])),
              Math.max(...pts.map((p) => p[0])),
              Math.max(...pts.map((p) => p[1])),
            ];
          }
        }
      }
      if (bounds) {
        out.push({ name: nameM ? nameM[1].trim() : null, href: href, bounds: bounds });
      }
    }
    return out;
  }

  async function extractGroundOverlaysFromZip(zip, kmlEntry, le, baseName) {
    const kmlText = await zip.readText(kmlEntry);
    const overlays = parseGroundOverlaysFromKmlText(kmlText);
    if (!overlays.length) return null;

    const kmlDir = kmlEntry.lower.includes('/') ? kmlEntry.lower.slice(0, kmlEntry.lower.lastIndexOf('/') + 1) : '';
    let firstEntry = null;
    let west = Infinity, south = Infinity, east = -Infinity, north = -Infinity;
    let added = 0;

    for (const ov of overlays) {
      const target = ov.href.replace(/^\.\//, '').toLowerCase();
      const cand = zip.entries.get(kmlDir + target) || zip.entries.get(target) ||
        zip.list.find((e) => e.lower.endsWith('/' + target) || e.lower === target);
      if (!cand) continue;
      const imgBytes = await zip.readBytes(cand);
      const blob = new Blob([imgBytes], { type: mimeFromImageBytes(imgBytes) });
      const dataUrl = await new Promise((resolve, reject) => {
        const fr = new FileReader();
        fr.onload = () => resolve(fr.result);
        fr.onerror = () => reject(new Error('GroundOverlay 图片编码失败'));
        fr.readAsDataURL(blob);
      });
      const b = ov.bounds;
      west = Math.min(west, b[0]); south = Math.min(south, b[1]);
      east = Math.max(east, b[2]); north = Math.max(north, b[3]);
      const entry = window.LELayers.addImageOverlay(le, {
        url: dataUrl,
        rectangle: b,
        name: ov.name || (baseName + (overlays.length > 1 ? (' #' + (added + 1)) : '')),
        opacity: 1,
      });
      if (!firstEntry) firstEntry = entry;
      added++;
    }
    if (!added) return null;
    return {
      ok: true,
      name: baseName,
      count: added,
      kind: 'raster',
      format: 'kmz-overlay',
      warnings: [],
      entry: firstEntry,
      crsInfo: { source: 'WGS84（KML GroundOverlay）', wkt: null, epsg: 4326, geographic: true, applied: false },
      range: formatRange(west, south, east, north),
    };
  }

  async function extractKmlGroundOverlays(le, file, name, sidecars) {
    const head = await readHead(file, 4);
    const magic = sniffMagic(head);
    if (magic === 'zip') {
      const zip = await openZipArchive(file);
      const kmlEntry = zip.list.find((e) => e.lower.endsWith('.kml'));
      if (!kmlEntry) return null;
      return extractGroundOverlaysFromZip(zip, kmlEntry, le, name);
    }
    const text = await readText(file);
    const overlays = parseGroundOverlaysFromKmlText(text);
    if (!overlays.length || !sidecars || !sidecars.size) return null;
    // 普通 .kml 配同组图片文件
    let added = 0, firstEntry = null;
    let west = Infinity, south = Infinity, east = -Infinity, north = -Infinity;
    for (const ov of overlays) {
      const baseHref = ov.href.split('/').pop().toLowerCase();
      let imgFile = null;
      sidecars.forEach((f) => {
        if (f && f.name && f.name.toLowerCase() === baseHref) imgFile = f;
      });
      if (!imgFile) continue;
      const dataUrl = await new Promise((resolve, reject) => {
        const fr = new FileReader();
        fr.onload = () => resolve(fr.result);
        fr.onerror = () => reject(new Error('图片读取失败'));
        fr.readAsDataURL(imgFile);
      });
      const b = ov.bounds;
      west = Math.min(west, b[0]); south = Math.min(south, b[1]);
      east = Math.max(east, b[2]); north = Math.max(north, b[3]);
      const entry = window.LELayers.addImageOverlay(le, {
        url: dataUrl, rectangle: b, name: ov.name || name, opacity: 1,
      });
      if (!firstEntry) firstEntry = entry;
      added++;
    }
    if (!added) return null;
    return {
      ok: true, name: name, count: added, kind: 'raster', format: 'kml-overlay',
      warnings: [], entry: firstEntry,
      crsInfo: { source: 'WGS84（KML GroundOverlay）', wkt: null, epsg: 4326, geographic: true, applied: false },
      range: formatRange(west, south, east, north),
    };
  }

  /* ================================================================== *
   * 专业遥感与科学栅格多版本解码器
   * ================================================================== */

  /** 读二进制 TypedArray / 标量辅助。 */
  function readSampleValue(dv, off, dtype, le) {
    switch (dtype) {
      case 'u8': return dv.getUint8(off);
      case 's8': return dv.getInt8(off);
      case 'u16': return dv.getUint16(off, le);
      case 's16': return dv.getInt16(off, le);
      case 'u32': return dv.getUint32(off, le);
      case 's32': return dv.getInt32(off, le);
      case 'f32': return dv.getFloat32(off, le);
      case 'f64': return dv.getFloat64(off, le);
      default: return dv.getUint8(off);
    }
  }

  function bytesPerDtype(dtype) {
    if (dtype === 'u8' || dtype === 's8') return 1;
    if (dtype === 'u16' || dtype === 's16') return 2;
    if (dtype === 'u32' || dtype === 's32' || dtype === 'f32') return 4;
    if (dtype === 'f64') return 8;
    return 1;
  }

  /** 安全按字节区间读取（支持 >4GB 文件，绝不使用 32 位位运算）。 */
  async function sliceBytes(file, offset, length) {
    const start = Math.max(0, Math.floor(offset));
    const end = Math.min(file.size || 0, Math.floor(offset + length));
    if (end <= start) return new Uint8Array(0);
    const ab = await file.slice(start, end).arrayBuffer();
    return new Uint8Array(ab);
  }

  /**
   * 通用多波段二进制交织（BSQ / BIL / BIP）按需分片降采样解码（零全量 arrayBuffer，支持 >4GB 文件）。
   */
  async function decodeInterleavedRawFromFile(file, cfg) {
    const srcW = cfg.width, srcH = cfg.height, nBands = cfg.bands || 1;
    const dtype = cfg.dtype || 'u8';
    const bpp = bytesPerDtype(dtype);
    const littleEndian = cfg.littleEndian !== false;
    const interleave = String(cfg.interleave || 'bsq').toLowerCase();
    const headerOffset = cfg.headerOffset || 0;

    const maxSide = cfg.maxSide || 2048;
    const scale = Math.min(1, maxSide / Math.max(srcW, srcH));
    const outW = Math.max(1, Math.round(srcW * scale));
    const outH = Math.max(1, Math.round(srcH * scale));
    const want = (cfg.wantBands && cfg.wantBands.length)
      ? cfg.wantBands.filter((b) => b >= 0 && b < nBands)
      : (nBands >= 3 ? [0, 1, 2] : [0]);
    const useWant = want.length ? want : [0];
    const ArrCtor = dtype === 'u8' ? Uint8Array : Float32Array;
    const outBands = useWant.map(() => new ArrCtor(outW * outH));
    const planeBytes = srcW * srcH * bpp;
    const rowBandBytes = srcW * bpp;

    // 预计算水平采样列索引
    const sxCols = new Int32Array(outW);
    for (let i = 0; i < outW; i++) {
      sxCols[i] = Math.min(srcW - 1, Math.floor(((i + 0.5) * srcW) / outW));
    }

    // 小文件（<= 32 MB）一次性读入更快；大文件按行分片读取避免爆内存
    if ((file.size || 0) <= 32 * 1024 * 1024) {
      const buf = new Uint8Array(await file.arrayBuffer());
      return decodeInterleavedRaw(buf, cfg);
    }

    const BATCH = 96;
    if (interleave === 'bsq') {
      for (let bi = 0; bi < useWant.length; bi++) {
        const b = useWant[bi];
        const bandBase = headerOffset + b * planeBytes;
        const dstBand = outBands[bi];
        for (let j0 = 0; j0 < outH; j0 += BATCH) {
          const jobs = [];
          const jEnd = Math.min(outH, j0 + BATCH);
          for (let j = j0; j < jEnd; j++) {
            const sy = Math.min(srcH - 1, Math.floor(((j + 0.5) * srcH) / outH));
            jobs.push(sliceBytes(file, bandBase + sy * rowBandBytes, rowBandBytes));
          }
          const rows = await Promise.all(jobs);
          for (let k = 0; k < rows.length; k++) {
            const rowU8 = rows[k];
            const dstRowOff = (j0 + k) * outW;
            if (dtype === 'u8') {
              for (let i = 0; i < outW; i++) {
                const sx = sxCols[i];
                dstBand[dstRowOff + i] = sx < rowU8.length ? rowU8[sx] : 0;
              }
            } else {
              const dv = new DataView(rowU8.buffer, rowU8.byteOffset, rowU8.byteLength);
              for (let i = 0; i < outW; i++) {
                const off = sxCols[i] * bpp;
                dstBand[dstRowOff + i] = off + bpp <= rowU8.byteLength ? readSampleValue(dv, off, dtype, littleEndian) : 0;
              }
            }
          }
        }
      }
    } else {
      // BIL 或 BIP：同一源行包含所有波段，按行批量 slice
      const fullRowBytes = srcW * nBands * bpp;
      for (let j0 = 0; j0 < outH; j0 += BATCH) {
        const jobs = [];
        const jEnd = Math.min(outH, j0 + BATCH);
        for (let j = j0; j < jEnd; j++) {
          const sy = Math.min(srcH - 1, Math.floor(((j + 0.5) * srcH) / outH));
          jobs.push(sliceBytes(file, headerOffset + sy * fullRowBytes, fullRowBytes));
        }
        const rows = await Promise.all(jobs);
        for (let k = 0; k < rows.length; k++) {
          const rowU8 = rows[k];
          const dv = new DataView(rowU8.buffer, rowU8.byteOffset, rowU8.byteLength);
          const dstRowOff = (j0 + k) * outW;
          for (let bi = 0; bi < useWant.length; bi++) {
            const b = useWant[bi];
            const dstBand = outBands[bi];
            if (interleave === 'bil') {
              const bOff = b * rowBandBytes;
              for (let i = 0; i < outW; i++) {
                const off = bOff + sxCols[i] * bpp;
                dstBand[dstRowOff + i] = off + bpp <= rowU8.byteLength ? readSampleValue(dv, off, dtype, littleEndian) : 0;
              }
            } else {
              for (let i = 0; i < outW; i++) {
                const off = (sxCols[i] * nBands + b) * bpp;
                dstBand[dstRowOff + i] = off + bpp <= rowU8.byteLength ? readSampleValue(dv, off, dtype, littleEndian) : 0;
              }
            }
          }
        }
      }
    }

    return {
      bands: outBands,
      width: outW,
      height: outH,
      sourceWidth: srcW,
      sourceHeight: srcH,
      pxScaleX: outW / srcW,
      pxScaleY: outH / srcH,
      samplesPerPixel: nBands,
    };
  }

  /**
   * 通用多波段二进制交织（BSQ / BIL / BIP）内存数组降采样解码（用于小文件）。
   */
  function decodeInterleavedRaw(buf, cfg) {
    const srcW = cfg.width, srcH = cfg.height, nBands = cfg.bands || 1;
    const dtype = cfg.dtype || 'u8';
    const bpp = bytesPerDtype(dtype);
    const littleEndian = cfg.littleEndian !== false;
    const interleave = String(cfg.interleave || 'bsq').toLowerCase();
    const headerOffset = cfg.headerOffset || 0;
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);

    const maxSide = cfg.maxSide || 2048;
    const scale = Math.min(1, maxSide / Math.max(srcW, srcH));
    const outW = Math.max(1, Math.round(srcW * scale));
    const outH = Math.max(1, Math.round(srcH * scale));
    const want = (cfg.wantBands && cfg.wantBands.length)
      ? cfg.wantBands.filter((b) => b >= 0 && b < nBands)
      : (nBands >= 3 ? [0, 1, 2] : [0]);
    const useWant = want.length ? want : [0];
    const ArrCtor = dtype === 'u8' ? Uint8Array : Float32Array;
    const outBands = useWant.map(() => new ArrCtor(outW * outH));
    const planeBytes = srcW * srcH * bpp;
    const rowBandBytes = srcW * bpp;

    for (let j = 0; j < outH; j++) {
      const sy = Math.min(srcH - 1, Math.floor((j + 0.5) * srcH / outH));
      for (let i = 0; i < outW; i++) {
        const sx = Math.min(srcW - 1, Math.floor((i + 0.5) * srcW / outW));
        const dstIdx = j * outW + i;
        for (let bi = 0; bi < useWant.length; bi++) {
          const b = useWant[bi];
          let off;
          if (interleave === 'bsq') {
            off = headerOffset + b * planeBytes + (sy * srcW + sx) * bpp;
          } else if (interleave === 'bil') {
            off = headerOffset + (sy * nBands + b) * rowBandBytes + sx * bpp;
          } else {
            // bip
            off = headerOffset + ((sy * srcW + sx) * nBands + b) * bpp;
          }
          if (off + bpp <= buf.byteLength) {
            outBands[bi][dstIdx] = readSampleValue(dv, off, dtype, littleEndian);
          }
        }
      }
    }
    return {
      bands: outBands,
      width: outW,
      height: outH,
      sourceWidth: srcW,
      sourceHeight: srcH,
      pxScaleX: outW / srcW,
      pxScaleY: outH / srcH,
      samplesPerPixel: nBands,
    };
  }

  /* --- 1. ENVI 标准栅格（.hdr + .img/.dat/.bsq/.bil/.bip/.raw）--- */
  function parseEnviHeader(text) {
    if (!text || !/^\s*ENVI\b/i.test(text)) return null;
    const fields = {};
    const lines = text.split(/\r?\n/);
    let i = 0;
    while (i < lines.length) {
      const line = lines[i].trim();
      i++;
      if (!line || line.charAt(0) === ';' || /^ENVI$/i.test(line)) continue;
      const eq = line.indexOf('=');
      if (eq < 0) continue;
      const key = line.slice(0, eq).trim().toLowerCase();
      let val = line.slice(eq + 1).trim();
      if (val.startsWith('{') && !val.includes('}')) {
        while (i < lines.length) {
          val += ' ' + lines[i].trim();
          const done = lines[i].includes('}');
          i++;
          if (done) break;
        }
      }
      fields[key] = val.replace(/^\{/, '').replace(/\}$/, '').trim();
    }
    return fields;
  }

  async function parseEnviMeta(file, hdrText, sidecars) {
    const h = parseEnviHeader(hdrText);
    if (!h) throw new Error('ENVI .hdr 头文件无效');
    const width = parseInt(h.samples, 10);
    const height = parseInt(h.lines, 10);
    const bands = parseInt(h.bands, 10) || 1;
    if (!width || !height) throw new Error('ENVI .hdr 缺少 samples / lines');

    const dtMap = { 1: 'u8', 2: 's16', 3: 's32', 4: 'f32', 5: 'f64', 12: 'u16', 13: 'u32' };
    const dtype = dtMap[parseInt(h['data type'], 10)] || 'u8';
    const interleave = (h.interleave || 'bsq').toLowerCase();
    const littleEndian = parseInt(h['byte order'], 10) !== 1;
    const headerOffset = parseInt(h['header offset'], 10) || 0;
    const nodata = h['data ignore value'] != null ? Number(h['data ignore value']) : null;

    let wantBands = null;
    if (h['default bands']) {
      const db = h['default bands'].split(/[,\s]+/).map((s) => parseInt(s, 10) - 1).filter((n) => n >= 0 && n < bands);
      if (db.length >= 3) wantBands = db.slice(0, 3);
      else if (db.length === 1) wantBands = [db[0]];
    }
    if (!wantBands) wantBands = bands >= 4 ? [2, 1, 0] : (bands === 3 ? [0, 1, 2] : [0]);

    // 定位与投影
    let gt = null, crsEntry = null, geo = null;
    const prjText = (sidecars && sidecars.has('prj')) ? await readText(sidecars.get('prj')) : null;
    const crsWkt = prjText || h['coordinate system string'] || null;
    if (crsWkt && window.LEProj) {
      const c = window.LEProj.parse(crsWkt);
      if (c && c.ok) crsEntry = { crs: c, raw: crsWkt, label: c.name || 'ENVI 投影' };
    }
    if (h['map info']) {
      const parts = h['map info'].split(',').map((s) => s.trim());
      if (parts.length >= 7) {
        const projName = parts[0];
        const refX = Number(parts[1]), refY = Number(parts[2]);
        const easting = Number(parts[3]), northing = Number(parts[4]);
        const xSize = Number(parts[5]), ySize = Number(parts[6]);
        if ([refX, refY, easting, northing, xSize, ySize].every(isFiniteNum)) {
          const ox = easting - (refX - 1) * xSize;
          const oy = northing + (refY - 1) * ySize;
          gt = [ox, xSize, 0, oy, 0, -Math.abs(ySize)];
          if (!crsEntry && window.LEProj) {
            if (/geographic/i.test(projName)) {
              const c = window.LEProj.parse('EPSG:4326');
              if (c && c.ok) crsEntry = { crs: c, raw: 'EPSG:4326', label: 'WGS84' };
            } else if (/utm/i.test(projName) && parts.length >= 9) {
              const zone = parseInt(parts[7], 10);
              const south = /south/i.test(parts[8]);
              if (zone >= 1 && zone <= 60) {
                const code = (south ? 32700 : 32600) + zone;
                const c = window.LEProj.parse('EPSG:' + code);
                if (c && c.ok) crsEntry = { crs: c, raw: 'EPSG:' + code, label: 'UTM ' + zone + (south ? 'S' : 'N') };
              }
            }
          }
        }
      }
    }
    if (gt) geo = buildGeoFromAffine(gt, width, height, crsEntry, 'ENVI .hdr map info');
    if (!geo && h['rpc info'] && window.LERpc) {
      const nums = h['rpc info'].split(/[,\s]+/).map(Number).filter(isFiniteNum);
      if (nums.length >= 90) {
        const rpc = window.LERpc.fromGeoTiffTag([0, 0].concat(nums.slice(0, 90)));
        if (rpc) {
          const fp = window.LERpc.footprint(rpc, width, height);
          if (fp) {
            geo = {
              mode: 'rpc', west: fp.west, south: fp.south, east: fp.east, north: fp.north, rpc,
              crsInfo: { source: 'RPC（ENVI .hdr）', wkt: null, epsg: 4326, geographic: true, applied: false },
              source: 'ENVI .hdr RPC',
            };
          }
        }
      }
    }
    return {
      kind: 'envi',
      width, height, bands, dtype, interleave, littleEndian, headerOffset, wantBands,
      nodata: isFiniteNum(nodata) ? nodata : null,
      colorizeSingle: bands === 1 && (dtype === 'f32' || dtype === 's16' || dtype === 'f64'),
      geo: geo,
    };
  }

  async function decodeEnviRaster(file, hdrText, sidecars, opts) {
    const meta = await parseEnviMeta(file, hdrText, sidecars);
    const dec = await decodeInterleavedRawFromFile(file, {
      width: meta.width, height: meta.height, bands: meta.bands,
      dtype: meta.dtype, interleave: meta.interleave,
      littleEndian: meta.littleEndian, headerOffset: meta.headerOffset,
      wantBands: meta.wantBands,
      maxSide: (opts && opts.maxSide) || 2048,
    });
    return Object.assign(dec, {
      kind: 'envi',
      nodata: meta.nodata,
      colorizeSingle: meta.colorizeSingle,
      geo: meta.geo,
      warnings: [],
    });
  }

  /* --- 2. Esri BIL / BIP / BSQ / GridFloat（非 ENVI 键值的 .hdr）--- */
  function parseEsriHeader(text) {
    if (!text || /^\s*ENVI\b/i.test(text)) return null;
    const h = {};
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const m = /^([A-Za-z_][A-Za-z0-9_]*)\s+(.+)$/.exec(line);
      if (m) h[m[1].toLowerCase()] = m[2].trim();
    }
    if (!h.ncols || !h.nrows) return null;
    return h;
  }

  async function parseEsriMeta(file, hdrText, sidecars) {
    const h = parseEsriHeader(hdrText);
    if (!h) throw new Error('Esri .hdr 头文件缺少 NCOLS / NROWS');
    const width = parseInt(h.ncols, 10);
    const height = parseInt(h.nrows, 10);
    const bands = parseInt(h.nbands, 10) || 1;
    const isFlt = extOf(file.name) === 'flt' || h.byteorder === 'lsbfirst' || h.byteorder === 'msbfirst';
    const nbits = parseInt(h.nbits, 10) || (isFlt ? 32 : 8);
    const ptype = String(h.pixeltype || (isFlt ? 'FLOAT' : 'UNSIGNEDINT')).toUpperCase();
    let dtype = 'u8';
    if (ptype.includes('FLOAT')) dtype = nbits >= 64 ? 'f64' : 'f32';
    else if (ptype.includes('SIGNED') && !ptype.includes('UNSIGNED')) {
      dtype = nbits >= 32 ? 's32' : (nbits >= 16 ? 's16' : 's8');
    } else {
      dtype = nbits >= 32 ? 'u32' : (nbits >= 16 ? 'u16' : 'u8');
    }
    const bo = String(h.byteorder || 'I').toLowerCase();
    const littleEndian = !(bo === 'm' || bo === 'msbfirst' || bo === 'big');
    const interleave = String(h.layout || 'bil').toLowerCase();
    const headerOffset = parseInt(h.skipbytes, 10) || 0;
    const nodata = h.nodata != null ? Number(h.nodata) : (h.nodata_value != null ? Number(h.nodata_value) : null);
    const wantBands = bands >= 4 ? [2, 1, 0] : (bands === 3 ? [0, 1, 2] : [0]);

    let gt = null;
    if (h.ulxmap != null && h.ulymap != null && h.xdim != null && h.ydim != null) {
      const xd = Number(h.xdim), yd = Number(h.ydim);
      gt = [Number(h.ulxmap) - 0.5 * xd, xd, 0, Number(h.ulymap) + 0.5 * yd, 0, -yd];
    } else if (h.cellsize != null && (h.xllcorner != null || h.xllcenter != null)) {
      const cs = Number(h.cellsize);
      const x0 = h.xllcorner != null ? Number(h.xllcorner) : (Number(h.xllcenter) - 0.5 * cs);
      const y0 = h.yllcorner != null ? Number(h.yllcorner) : (Number(h.yllcenter) - 0.5 * cs);
      gt = [x0, cs, 0, y0 + height * cs, 0, -cs];
    } else if (sidecars && sidecars.has('wld')) {
      gt = parseWorldFile(await readText(sidecars.get('wld')));
    }

    const prjText = (sidecars && sidecars.has('prj')) ? await readText(sidecars.get('prj')) : null;
    let crsEntry = null;
    if (prjText && window.LEProj) {
      const c = window.LEProj.parse(prjText);
      if (c && c.ok) crsEntry = { crs: c, raw: prjText, label: c.name || '.prj 投影' };
    }
    const geo = gt ? buildGeoFromAffine(gt, width, height, crsEntry, 'Esri .hdr 定位') : null;
    return {
      kind: isFlt ? 'esri-flt' : 'esri-bil',
      width, height, bands, dtype, interleave, littleEndian, headerOffset, wantBands,
      nodata: isFiniteNum(nodata) ? nodata : null,
      colorizeSingle: bands === 1 && (dtype === 'f32' || dtype === 's16' || dtype === 'f64'),
      geo: geo,
    };
  }

  async function decodeEsriRawRaster(file, hdrText, sidecars, opts) {
    const meta = await parseEsriMeta(file, hdrText, sidecars);
    const dec = await decodeInterleavedRawFromFile(file, {
      width: meta.width, height: meta.height, bands: meta.bands,
      dtype: meta.dtype, interleave: meta.interleave,
      littleEndian: meta.littleEndian, headerOffset: meta.headerOffset,
      wantBands: meta.wantBands,
      maxSide: (opts && opts.maxSide) || 2048,
    });
    return Object.assign(dec, {
      kind: meta.kind,
      nodata: meta.nodata,
      colorizeSingle: meta.colorizeSingle,
      geo: meta.geo,
      warnings: [],
    });
  }

  /**
   * 超大未压缩多波段栅格（如 6.46 GB ENVI PEK）三级零马赛克高清流式瓦片引擎：
   *   1) 轻抽样 320 行计算全局 0.5%–99.5% + 自适应 gamma 256 级查找表（LUT）并生成高空概览缓冲；
   *   2) 远空（level <= 7）：使用双线性插值从概览缓冲 0ms 瞬时渲染；
   *   3) 中空（level 8~11，如 37km 视角）：通过带 In-Flight 去重的全宽扫描线 LRU 缓存直读原文件 + 盒式抗锯齿；
   *   4) 近景（level 12~16，ySpan <= 1024）：通过连续条带块 LRU 缓存顺序读盘 + 2×2 双线性插值渲染原始 5m 细节。
   */
  async function mountStreamingRawRaster(le, file, meta, name, formatTag) {
    const geo = meta.geo;
    if (!geo || geo.invalidDegrees) {
      throw new Error('栅格缺少有效的地理参考信息，无法流式挂载');
    }
    const srcW = meta.width, srcH = meta.height, nBands = meta.bands || 1;
    const dtype = meta.dtype || 'u8';
    const bpp = bytesPerDtype(dtype);
    const littleEndian = meta.littleEndian !== false;
    const interleave = String(meta.interleave || 'bsq').toLowerCase();
    const headerOffset = meta.headerOffset || 0;
    const nodata = meta.nodata != null ? meta.nodata : null;
    const useWant = (meta.wantBands && meta.wantBands.length) ? meta.wantBands : (nBands >= 3 ? [0, 1, 2] : [0]);
    const useRGB = useWant.length >= 3;
    const colorizeSingle = !!meta.colorizeSingle;
    const planeBytes = srcW * srcH * bpp;
    const rowBandBytes = srcW * bpp;
    const fullRowBytes = srcW * nBands * bpp;
    const nCh = useRGB ? 3 : 1;

    // 1) 极速同步首屏抽样（扁平并发抽样，同时用于统计、斜边拟合与多景重叠匀色）
    const initMaxSide = Math.max(128, Math.min(220, Math.round((srcW / Math.max(1, srcH)) * 160)));
    const ovDec = await decodeInterleavedRawFromFile(file, {
      width: srcW, height: srcH, bands: nBands, dtype, interleave, littleEndian, headerOffset,
      wantBands: useWant, maxSide: initMaxSide,
    });
    let ovW = ovDec.width, ovH = ovDec.height;
    let zeroAsTransparent = false;
    if (nodata == null && useRGB && ovW >= 4 && ovH >= 4) {
      const corners = [0, ovW - 1, (ovH - 1) * ovW, ovW * ovH - 1];
      let zc = 0;
      for (const idx of corners) {
        if (ovDec.bands[0][idx] === 0 && ovDec.bands[1][idx] === 0 && ovDec.bands[2][idx] === 0) zc++;
      }
      if (zc >= 2) zeroAsTransparent = true;
    }

    // 统一确定瓦片坐标系、分辨率与像素映射（前置以供多景匀色与羽化模型共用）
    const directGeo = !geo.projected && !geo.rotated;
    const tilingScheme = directGeo ? new C.GeographicTilingScheme() : new C.WebMercatorTilingScheme();
    const degPerPx = Math.min(
      Math.abs(geo.east - geo.west) / Math.max(1, srcW),
      Math.abs(geo.north - geo.south) / Math.max(1, srcH)
    );
    const baseDegPerPx = directGeo ? (180 / 256) : (360 / 256);
    const maxLevel = clamp(Math.ceil(Math.log2(baseDegPerPx / Math.max(1e-9, degPerPx))) + 1, 8, 21);
    const gt = geo.gt;

    function lonLatToSrcPx(lon, lat) {
      if (directGeo) {
        return [(lon - gt[0]) / gt[1] - 0.5, (lat - gt[3]) / gt[5] - 0.5];
      }
      const p = geo.toPixel(lon, lat);
      return p ? [p[0] - 0.5, p[1] - 0.5] : null;
    }

    // 统一防偏色拉伸（通道增益均衡保护 + 柔和 Gamma）
    const { stretches, luts } = computeGeoTiffStretches(ovDec.bands, null, {
      useRGB,
      dtype,
      nodata,
      zeroAsTransparent,
      isMultiSpectral: nBands >= 4,
      wantBands: useWant,
    });

    // 倾斜有效足迹自动去彩边与 Smoothstep 羽化模型
    const rgbZeroTransparent = useRGB && (nodata === 0 || zeroAsTransparent);
    let edgeModel = null;
    if (rgbZeroTransparent && ovDec) {
      try {
        edgeModel = await fitRotatedFootprintEdges(ovDec, srcW, srcH, null);
      } catch (_) { edgeModel = null; }
    }

    // 多景重叠区自动辐射匀色
    let removed = false;
    let harmonized = false;
    let mosaicRec = null;
    if (useRGB && dtype === 'u8' && luts && ovDec) {
      mosaicRec = {
        geo, srcW, srcH, degPerPx, edgeModel, luts,
        refGrid: ovDec,
        lonLatToSrcPx,
        isRemoved: () => removed,
      };
      try {
        harmonized = harmonizeStreamingLutsWithPeers(mosaicRec);
      } catch (_) { harmonized = false; }
      activeStreamingMosaicRegistry.push(mosaicRec);
    }

    function mapChannelByte(ch, v) {
      if (luts) return luts[ch][clamp(Math.round(v), 0, 255)];
      const st = stretches[ch];
      let t = clamp((v - st.min) / (st.max - st.min), 0, 1);
      if (st.gamma !== 1.0) t = Math.pow(t, st.gamma);
      return Math.round(t * 255);
    }

    function buildOverviewRgba(dec) {
      const w = dec.width, h = dec.height;
      const rgba = new Uint8ClampedArray(w * h * 4);
      const b0 = dec.bands[0];
      const b1 = useRGB ? dec.bands[1] : null;
      const b2 = useRGB ? dec.bands[2] : null;
      const lut0 = luts ? luts[0] : null;
      const lut1 = (luts && useRGB) ? luts[1] : null;
      const lut2 = (luts && useRGB) ? luts[2] : null;
      const sxK = srcW / w, syK = srcH / h;
      for (let j = 0; j < h; j++) {
        const sy = (j + 0.5) * syK - 0.5;
        const rowOff = j * w;
        for (let i = 0; i < w; i++) {
          const idx = rowOff + i;
          const o = idx * 4;
          const eA = edgeModel ? evalEdgeAlpha(edgeModel, (i + 0.5) * sxK - 0.5, sy) : 255;
          if (eA <= 0) continue;
          const v0 = b0[idx];
          if (isNoData(v0, nodata)) { rgba[o + 3] = 0; continue; }
          if (useRGB) {
            const v1 = b1[idx], v2 = b2[idx];
            if (rgbZeroTransparent && v0 === 0 && v1 === 0 && v2 === 0) { rgba[o + 3] = 0; continue; }
            if (lut0) {
              rgba[o] = lut0[v0]; rgba[o + 1] = lut1[v1]; rgba[o + 2] = lut2[v2];
            } else {
              rgba[o] = mapChannelByte(0, v0); rgba[o + 1] = mapChannelByte(1, v1); rgba[o + 2] = mapChannelByte(2, v2);
            }
            rgba[o + 3] = eA;
          } else {
            const t = clamp((v0 - stretches[0].min) / (stretches[0].max - stretches[0].min), 0, 1);
            if (colorizeSingle) {
              const rgb = elevationPalette(t);
              rgba[o] = rgb[0]; rgba[o + 1] = rgb[1]; rgba[o + 2] = rgb[2]; rgba[o + 3] = eA;
            } else {
              const g = Math.round(t * 255);
              rgba[o] = g; rgba[o + 1] = g; rgba[o + 2] = g; rgba[o + 3] = eA;
            }
          }
        }
      }
      return rgba;
    }

    // 2) 生成初始垫底概览 RGBA，并异步在后台静默升级为 1024×800 高清内存金字塔（0 阻塞导入）
    let ovRgba = buildOverviewRgba(ovDec);
    let ovScaleX = ovW / srcW;
    let ovScaleY = ovH / srcH;
    let ovHiResReady = false;

    setTimeout(() => {
      if (removed) return;
      decodeInterleavedRawFromFile(file, {
        width: srcW, height: srcH, bands: nBands, dtype, interleave, littleEndian, headerOffset,
        wantBands: useWant, maxSide: 1024,
      }).then((hiDec) => {
        if (removed || !hiDec) return;
        ovRgba = buildOverviewRgba(hiDec);
        ovW = hiDec.width;
        ovH = hiDec.height;
        ovScaleX = ovW / srcW;
        ovScaleY = ovH / srcH;
        ovHiResReady = true;
        if (le && typeof le.requestRender === 'function') le.requestRender();
      }).catch(() => { /* 后台预热失败不影响正常按需切片 */ });
    }, 30);

    // 3A) 中空全宽扫描线缓存（带 In-Flight 并发去重与 LRU，同一排多张横向瓦片 100% 共享读盘）
    const scanlineCache = new Map();
    const scanlineInflight = new Map();
    const MAX_SCANLINES = interleave === 'bsq' ? 2400 : 800;
    const scanRowBytes = interleave === 'bsq' ? rowBandBytes : fullRowBytes;

    function getScanline(bandIdx, sy) {
      const key = (interleave === 'bsq' ? bandIdx : 'all') + ':' + sy;
      const hit = scanlineCache.get(key);
      if (hit) {
        scanlineCache.delete(key);
        scanlineCache.set(key, hit);
        return Promise.resolve(hit);
      }
      const pend = scanlineInflight.get(key);
      if (pend) return pend;
      const off = interleave === 'bsq'
        ? (headerOffset + bandIdx * planeBytes + sy * rowBandBytes)
        : (headerOffset + sy * fullRowBytes);
      const p = sliceBytes(file, off, scanRowBytes).then((u8) => {
        const rec = { u8, dv: dtype === 'u8' ? null : new DataView(u8.buffer, u8.byteOffset, u8.byteLength) };
        scanlineInflight.delete(key);
        scanlineCache.set(key, rec);
        while (scanlineCache.size > MAX_SCANLINES) {
          const oldest = scanlineCache.keys().next().value;
          scanlineCache.delete(oldest);
        }
        return rec;
      }, (err) => {
        scanlineInflight.delete(key);
        throw err;
      });
      scanlineInflight.set(key, p);
      return p;
    }

    function readFromScanline(rec, sx, bandIdx) {
      if (!rec || sx < 0 || sx >= srcW) return NaN;
      if (interleave === 'bsq') {
        if (dtype === 'u8') return sx < rec.u8.length ? rec.u8[sx] : NaN;
        const off = sx * bpp;
        return off + bpp <= rec.u8.byteLength ? readSampleValue(rec.dv, off, dtype, littleEndian) : NaN;
      }
      if (interleave === 'bil') {
        const off = bandIdx * rowBandBytes + sx * bpp;
        if (dtype === 'u8') return off < rec.u8.length ? rec.u8[off] : NaN;
        return off + bpp <= rec.u8.byteLength ? readSampleValue(rec.dv, off, dtype, littleEndian) : NaN;
      }
      const off = (sx * nBands + bandIdx) * bpp;
      if (dtype === 'u8') return off < rec.u8.length ? rec.u8[off] : NaN;
      return off + bpp <= rec.u8.byteLength ? readSampleValue(rec.dv, off, dtype, littleEndian) : NaN;
    }

    // 3B) 近景连续条带块缓存（每块 <= 3 MB，最多缓存 96 块 ≈ 2048 行三波段，彻底杜绝缓存颠簸！）
    const stripBytesPerRow = interleave === 'bsq' ? rowBandBytes : fullRowBytes;
    const stripRows = Math.max(8, Math.min(64, Math.floor((3 * 1024 * 1024) / Math.max(1, stripBytesPerRow))));
    const stripCache = new Map();
    const stripInflight = new Map();
    const MAX_CACHE_STRIPS = 96;

    function getStrip(bandIdx, stripIdx) {
      const key = (interleave === 'bsq' ? bandIdx : 'all') + ':' + stripIdx;
      const hit = stripCache.get(key);
      if (hit) {
        stripCache.delete(key);
        stripCache.set(key, hit);
        return Promise.resolve(hit);
      }
      const pend = stripInflight.get(key);
      if (pend) return pend;
      const y0 = stripIdx * stripRows;
      const rows = Math.min(stripRows, srcH - y0);
      if (rows <= 0) return Promise.resolve(null);
      const off = interleave === 'bsq'
        ? (headerOffset + bandIdx * planeBytes + y0 * rowBandBytes)
        : (headerOffset + y0 * fullRowBytes);
      const p = sliceBytes(file, off, rows * stripBytesPerRow).then((u8) => {
        const rec = { y0, rows, u8, dv: dtype === 'u8' ? null : new DataView(u8.buffer, u8.byteOffset, u8.byteLength) };
        stripInflight.delete(key);
        stripCache.set(key, rec);
        while (stripCache.size > MAX_CACHE_STRIPS) {
          const oldest = stripCache.keys().next().value;
          stripCache.delete(oldest);
        }
        return rec;
      }, (err) => {
        stripInflight.delete(key);
        throw err;
      });
      stripInflight.set(key, p);
      return p;
    }

    function readFromStrip(rec, localY, sx, bandIdx) {
      if (!rec || localY < 0 || localY >= rec.rows || sx < 0 || sx >= srcW) return NaN;
      if (interleave === 'bsq') {
        if (dtype === 'u8') return rec.u8[localY * srcW + sx];
        const off = (localY * srcW + sx) * bpp;
        return off + bpp <= rec.u8.byteLength ? readSampleValue(rec.dv, off, dtype, littleEndian) : NaN;
      }
      if (interleave === 'bil') {
        const off = (localY * nBands + bandIdx) * rowBandBytes + sx * bpp;
        if (dtype === 'u8') return off < rec.u8.length ? rec.u8[off] : NaN;
        return off + bpp <= rec.u8.byteLength ? readSampleValue(rec.dv, off, dtype, littleEndian) : NaN;
      }
      const off = ((localY * srcW + sx) * nBands + bandIdx) * bpp;
      if (dtype === 'u8') return off < rec.u8.length ? rec.u8[off] : NaN;
      return off + bpp <= rec.u8.byteLength ? readSampleValue(rec.dv, off, dtype, littleEndian) : NaN;
    }

    // 4) 瓦片渲染参数与通用像元输出函数
    const TILE = 256;
    const isBsqU8Rgb = interleave === 'bsq' && dtype === 'u8' && useRGB && nodata == null;
    const lut0 = luts ? luts[0] : null;
    const lut1 = (luts && useRGB) ? luts[1] : null;
    const lut2 = (luts && useRGB) ? luts[2] : null;

    // 写入单个 RGB/单波段渲染像素的辅助函数（通用路径，支持羽化不透明度）
    function writeMappedPixel(dst, dIdx, v0, v1, v2, edgeAlpha) {
      const eA = edgeAlpha == null ? 255 : edgeAlpha;
      if (eA <= 0) return;
      if (isNoData(v0, nodata)) return;
      if (useRGB) {
        if (rgbZeroTransparent && v0 === 0 && v1 === 0 && v2 === 0) return;
        dst[dIdx] = mapChannelByte(0, v0);
        dst[dIdx + 1] = mapChannelByte(1, v1);
        dst[dIdx + 2] = mapChannelByte(2, v2);
        dst[dIdx + 3] = eA;
      } else {
        const t = clamp((v0 - stretches[0].min) / (stretches[0].max - stretches[0].min), 0, 1);
        if (colorizeSingle) {
          const rgb = elevationPalette(t);
          dst[dIdx] = rgb[0]; dst[dIdx + 1] = rgb[1]; dst[dIdx + 2] = rgb[2]; dst[dIdx + 3] = eA;
        } else {
          const g = Math.round(t * 255);
          dst[dIdx] = g; dst[dIdx + 1] = g; dst[dIdx + 2] = g; dst[dIdx + 3] = eA;
        }
      }
    }

    async function fetchTile(x, y, level) {
      const rect = tilingScheme.tileXYToRectangle(x, y, level);
      const tW = C.Math.toDegrees(rect.west);
      const tS = C.Math.toDegrees(rect.south);
      const tE = C.Math.toDegrees(rect.east);
      const tN = C.Math.toDegrees(rect.north);
      if (tE <= geo.west || tW >= geo.east || tN <= geo.south || tS >= geo.north) {
        return blankTileCanvas();
      }

      const sampleCorners = [
        lonLatToSrcPx(Math.max(tW, geo.west), Math.min(tN, geo.north)),
        lonLatToSrcPx(Math.min(tE, geo.east), Math.min(tN, geo.north)),
        lonLatToSrcPx(Math.max(tW, geo.west), Math.max(tS, geo.south)),
        lonLatToSrcPx(Math.min(tE, geo.east), Math.max(tS, geo.south)),
      ].filter(Boolean);
      if (!sampleCorners.length) return blankTileCanvas();

      let sxMin = Infinity, sxMax = -Infinity, syMin = Infinity, syMax = -Infinity;
      for (const [px, py] of sampleCorners) {
        if (px < sxMin) sxMin = px;
        if (px > sxMax) sxMax = px;
        if (py < syMin) syMin = py;
        if (py > syMax) syMax = py;
      }
      const srcSpanX = Math.abs(sxMax - sxMin);
      const srcSpanY = Math.abs(syMax - syMin);

      const cv = document.createElement('canvas');
      cv.width = TILE;
      cv.height = TILE;
      const ctx = cv.getContext('2d');
      const imgData = ctx.createImageData(TILE, TILE);
      const dst = imgData.data;

      // === 第 1 级：内存高清概览金字塔（高清就绪后覆盖 z0~z9，1ms 纯内存双线性直出，0 磁盘 I/O）===
      const useOverview = ovHiResReady
        ? (level <= 9 || srcSpanY > 4200)
        : (level <= 7 && (srcSpanX > srcW * 0.45 || srcSpanY > srcH * 0.45));

      if (useOverview) {
        const curRgba = ovRgba;
        const curW = ovW, curH = ovH, curSX = ovScaleX, curSY = ovScaleY;
        const maxX = curW - 1, maxY = curH - 1;
        if (directGeo) {
          const invGx = 1 / gt[1], invGy = 1 / gt[5];
          const colOx = new Float32Array(TILE);
          const colSrcX = new Float32Array(TILE);
          const colValid = new Uint8Array(TILE);
          for (let i = 0; i < TILE; i++) {
            const lon = tW + ((i + 0.5) / TILE) * (tE - tW);
            if (lon >= geo.west && lon <= geo.east) {
              const sx = (lon - gt[0]) * invGx - 0.5;
              const ox = sx * curSX;
              if (ox >= -0.5 && ox <= curW - 0.5) { colOx[i] = ox; colSrcX[i] = sx; colValid[i] = 1; }
            }
          }
          for (let j = 0; j < TILE; j++) {
            const lat = tN - ((j + 0.5) / TILE) * (tN - tS);
            if (lat < geo.south || lat > geo.north) continue;
            const sy = (lat - gt[3]) * invGy - 0.5;
            const oy = sy * curSY;
            if (oy < -0.5 || oy > curH - 0.5) continue;
            const y0 = oy < 0 ? 0 : (oy > maxY ? maxY : (oy | 0));
            const y1 = y0 < maxY ? y0 + 1 : maxY;
            const fy = oy < 0 ? 0 : (oy > maxY ? 0 : (oy - y0));
            const ify = 1 - fy;
            const row0 = y0 * curW;
            const row1 = y1 * curW;
            const dRow = j * TILE;
            for (let i = 0; i < TILE; i++) {
              if (!colValid[i]) continue;
              const eA = edgeModel ? evalEdgeAlpha(edgeModel, colSrcX[i], sy) : 255;
              if (eA <= 0) continue;
              const ox = colOx[i];
              const x0 = ox < 0 ? 0 : (ox > maxX ? maxX : (ox | 0));
              const x1 = x0 < maxX ? x0 + 1 : maxX;
              const fx = ox < 0 ? 0 : (ox > maxX ? 0 : (ox - x0));
              const ifx = 1 - fx;
              const i00 = (row0 + x0) << 2;
              const i10 = (row0 + x1) << 2;
              const i01 = (row1 + x0) << 2;
              const i11 = (row1 + x1) << 2;
              const w00 = curRgba[i00 + 3] ? ifx * ify : 0;
              const w10 = curRgba[i10 + 3] ? fx * ify : 0;
              const w01 = curRgba[i01 + 3] ? ifx * fy : 0;
              const w11 = curRgba[i11 + 3] ? fx * fy : 0;
              const wSum = w00 + w10 + w01 + w11;
              if (wSum < 0.25) continue;
              const invW = 1 / wSum;
              const dIdx = (dRow + i) << 2;
              dst[dIdx] = (curRgba[i00] * w00 + curRgba[i10] * w10 + curRgba[i01] * w01 + curRgba[i11] * w11) * invW + 0.5;
              dst[dIdx + 1] = (curRgba[i00 + 1] * w00 + curRgba[i10 + 1] * w10 + curRgba[i01 + 1] * w01 + curRgba[i11 + 1] * w11) * invW + 0.5;
              dst[dIdx + 2] = (curRgba[i00 + 2] * w00 + curRgba[i10 + 2] * w10 + curRgba[i01 + 2] * w01 + curRgba[i11 + 2] * w11) * invW + 0.5;
              dst[dIdx + 3] = eA;
            }
          }
        } else {
          for (let j = 0; j < TILE; j++) {
            const lat = tN - ((j + 0.5) / TILE) * (tN - tS);
            if (lat < geo.south || lat > geo.north) continue;
            for (let i = 0; i < TILE; i++) {
              const lon = tW + ((i + 0.5) / TILE) * (tE - tW);
              if (lon < geo.west || lon > geo.east) continue;
              const sp = lonLatToSrcPx(lon, lat);
              if (!sp) continue;
              const eA = edgeModel ? evalEdgeAlpha(edgeModel, sp[0], sp[1]) : 255;
              if (eA <= 0) continue;
              const ox = sp[0] * curSX, oy = sp[1] * curSY;
              if (ox < -0.5 || oy < -0.5 || ox > curW - 0.5 || oy > curH - 0.5) continue;
              const x0 = clamp(Math.floor(ox), 0, maxX), y0 = clamp(Math.floor(oy), 0, maxY);
              const x1 = clamp(x0 + 1, 0, maxX), y1 = clamp(y0 + 1, 0, maxY);
              const fx = clamp(ox - x0, 0, 1), fy = clamp(oy - y0, 0, 1);
              const i00 = (y0 * curW + x0) << 2, i10 = (y0 * curW + x1) << 2;
              const i01 = (y1 * curW + x0) << 2, i11 = (y1 * curW + x1) << 2;
              const w00 = curRgba[i00 + 3] ? (1 - fx) * (1 - fy) : 0;
              const w10 = curRgba[i10 + 3] ? fx * (1 - fy) : 0;
              const w01 = curRgba[i01 + 3] ? (1 - fx) * fy : 0;
              const w11 = curRgba[i11 + 3] ? fx * fy : 0;
              const wSum = w00 + w10 + w01 + w11;
              if (wSum < 0.25) continue;
              const dIdx = (j * TILE + i) << 2;
              dst[dIdx] = Math.round((curRgba[i00] * w00 + curRgba[i10] * w10 + curRgba[i01] * w01 + curRgba[i11] * w11) / wSum);
              dst[dIdx + 1] = Math.round((curRgba[i00 + 1] * w00 + curRgba[i10 + 1] * w10 + curRgba[i01 + 1] * w01 + curRgba[i11 + 1] * w11) / wSum);
              dst[dIdx + 2] = Math.round((curRgba[i00 + 2] * w00 + curRgba[i10 + 2] * w10 + curRgba[i01 + 2] * w01 + curRgba[i11 + 2] * w11) / wSum);
              dst[dIdx + 3] = eA;
            }
          }
        }
        ctx.putImageData(imgData, 0, 0);
        return cv;
      }

      // === 第 2 级：中空全宽扫描线共享缓存层（level 10~11，如 37 km 视角，零 Map 查找快路径）===
      if (srcSpanY > 1024 && directGeo) {
        const rowStride = srcSpanY > 4000 ? 4 : 2;
        const sampleJs = [];
        const rowSyMap = new Map();
        const uniqueSys = new Set();
        for (let j = 0; j < TILE; j += rowStride) {
          const lat = tN - ((j + 0.5) / TILE) * (tN - tS);
          if (lat < geo.south || lat > geo.north) continue;
          const sy = clamp(Math.round((lat - gt[3]) / gt[5] - 0.5), 0, srcH - 1);
          sampleJs.push(j);
          rowSyMap.set(j, sy);
          uniqueSys.add(sy);
        }
        if (rowStride > 1 && sampleJs.length && sampleJs[sampleJs.length - 1] !== TILE - 1) {
          const latLast = tN - ((TILE - 0.5) / TILE) * (tN - tS);
          if (latLast >= geo.south && latLast <= geo.north) {
            const syLast = clamp(Math.round((latLast - gt[3]) / gt[5] - 0.5), 0, srcH - 1);
            sampleJs.push(TILE - 1);
            rowSyMap.set(TILE - 1, syLast);
            uniqueSys.add(syLast);
          }
        }
        if (!uniqueSys.size) return blankTileCanvas();

        const loadedRows = new Map();
        const jobs = [];
        for (const sy of uniqueSys) {
          if (interleave === 'bsq') {
            for (let ch = 0; ch < nCh; ch++) {
              const b = useWant[ch];
              jobs.push(getScanline(b, sy).then((r) => loadedRows.set(b + ':' + sy, r)));
            }
          } else {
            jobs.push(getScanline(0, sy).then((r) => loadedRows.set('all:' + sy, r)));
          }
        }
        await Promise.all(jobs);

        const pxPerOutX = Math.max(1, srcSpanX / TILE);
        const boxHalf = pxPerOutX >= 4 ? Math.min(3, Math.floor(pxPerOutX * 0.35)) : 0;

        const colSx = new Int32Array(TILE);
        colSx.fill(-1);
        for (let i = 0; i < TILE; i++) {
          const lon = tW + ((i + 0.5) / TILE) * (tE - tW);
          if (lon < geo.west || lon > geo.east) continue;
          const sx = Math.round((lon - gt[0]) / gt[1] - 0.5);
          if (sx >= 0 && sx < srcW) colSx[i] = sx;
        }

        if (isBsqU8Rgb) {
          const b0 = useWant[0], b1 = useWant[1], b2 = useWant[2];
          for (let si = 0; si < sampleJs.length; si++) {
            const j = sampleJs[si];
            const sy = rowSyMap.get(j);
            const u0 = loadedRows.get(b0 + ':' + sy).u8;
            const u1 = loadedRows.get(b1 + ':' + sy).u8;
            const u2 = loadedRows.get(b2 + ':' + sy).u8;
            const dRow = j * TILE;
            for (let i = 0; i < TILE; i++) {
              const sx = colSx[i];
              if (sx < 0) continue;
              const eA = edgeModel ? evalEdgeAlpha(edgeModel, sx, sy) : 255;
              if (eA <= 0) continue;
              let v0, v1, v2;
              if (!boxHalf) {
                v0 = u0[sx]; v1 = u1[sx]; v2 = u2[sx];
              } else {
                const xA = sx > boxHalf ? sx - boxHalf : 0;
                const xB = sx + boxHalf < srcW ? sx + boxHalf : srcW - 1;
                const step = xB - xA > 4 ? 2 : 1;
                let s0 = 0, s1 = 0, s2 = 0, cnt = 0;
                for (let xx = xA; xx <= xB; xx += step) {
                  s0 += u0[xx]; s1 += u1[xx]; s2 += u2[xx]; cnt++;
                }
                v0 = (s0 / cnt + 0.5) | 0;
                v1 = (s1 / cnt + 0.5) | 0;
                v2 = (s2 / cnt + 0.5) | 0;
              }
              if (rgbZeroTransparent && v0 === 0 && v1 === 0 && v2 === 0) continue;
              const dIdx = (dRow + i) << 2;
              dst[dIdx] = lut0[v0];
              dst[dIdx + 1] = lut1[v1];
              dst[dIdx + 2] = lut2[v2];
              dst[dIdx + 3] = eA;
            }
          }
        } else {
          const sampleRowVal = (rec, sx, b) => {
            if (!boxHalf) return readFromScanline(rec, sx, b);
            let acc = 0, cnt = 0;
            const xA = Math.max(0, sx - boxHalf);
            const xB = Math.min(srcW - 1, sx + boxHalf);
            const step = xB - xA > 4 ? 2 : 1;
            for (let xx = xA; xx <= xB; xx += step) {
              const v = readFromScanline(rec, xx, b);
              if (!isNoData(v, nodata)) { acc += v; cnt++; }
            }
            return cnt ? (acc / cnt) : NaN;
          };
          for (const j of sampleJs) {
            const sy = rowSyMap.get(j);
            const r0 = loadedRows.get((interleave === 'bsq' ? useWant[0] : 'all') + ':' + sy);
            const r1 = useRGB ? loadedRows.get((interleave === 'bsq' ? useWant[1] : 'all') + ':' + sy) : null;
            const r2 = useRGB ? loadedRows.get((interleave === 'bsq' ? useWant[2] : 'all') + ':' + sy) : null;
            for (let i = 0; i < TILE; i++) {
              const sx = colSx[i];
              if (sx < 0) continue;
              const eA = edgeModel ? evalEdgeAlpha(edgeModel, sx, sy) : 255;
              if (eA <= 0) continue;
              const dIdx = (j * TILE + i) << 2;
              const v0 = sampleRowVal(r0, sx, useWant[0]);
              const v1 = useRGB ? sampleRowVal(r1, sx, useWant[1]) : 0;
              const v2 = useRGB ? sampleRowVal(r2, sx, useWant[2]) : 0;
              writeMappedPixel(dst, dIdx, v0, v1, v2, eA);
            }
          }
        }

        // 若 rowStride > 1，在相邻采样行之间做竖向线性插值补全中间行（含羽化 Alpha 插值）
        if (rowStride > 1 && sampleJs.length >= 2) {
          for (let k = 0; k < sampleJs.length - 1; k++) {
            const jA = sampleJs[k], jB = sampleJs[k + 1];
            const span = jB - jA;
            if (span <= 1) continue;
            for (let j = jA + 1; j < jB; j++) {
              const t = (j - jA) / span;
              const it = 1 - t;
              const rowA = jA * TILE, rowB = jB * TILE, rowD = j * TILE;
              for (let i = 0; i < TILE; i++) {
                const aIdx = (rowA + i) << 2;
                const bIdx = (rowB + i) << 2;
                const aA = dst[aIdx + 3], aB = dst[bIdx + 3];
                if (!aA && !aB) continue;
                const dIdx = (rowD + i) << 2;
                if (aA && aB) {
                  dst[dIdx] = dst[aIdx] * it + dst[bIdx] * t + 0.5;
                  dst[dIdx + 1] = dst[aIdx + 1] * it + dst[bIdx + 1] * t + 0.5;
                  dst[dIdx + 2] = dst[aIdx + 2] * it + dst[bIdx + 2] * t + 0.5;
                  dst[dIdx + 3] = (aA * it + aB * t + 0.5) | 0;
                } else {
                  const srcIdx = aA ? aIdx : bIdx;
                  dst[dIdx] = dst[srcIdx]; dst[dIdx + 1] = dst[srcIdx + 1];
                  dst[dIdx + 2] = dst[srcIdx + 2]; dst[dIdx + 3] = Math.round((aA ? aA * it : aB * t));
                }
              }
            }
          }
        }
        ctx.putImageData(imgData, 0, 0);
        return cv;
      }

      // === 第 3 级：近景连续条带块缓存层（level 12~15，TypedArray 零分配 2×2 双线性快路径）===
      const yStart = clamp(Math.floor(syMin) - 1, 0, srcH - 1);
      const yEnd = clamp(Math.ceil(syMax) + 1, 0, srcH - 1);
      const sIdx0 = Math.floor(yStart / stripRows);
      const sIdx1 = Math.floor(yEnd / stripRows);
      const neededStrips = new Map();
      const loadJobs = [];
      for (let si = sIdx0; si <= sIdx1; si++) {
        if (interleave === 'bsq') {
          for (let ch = 0; ch < nCh; ch++) {
            const b = useWant[ch];
            loadJobs.push(getStrip(b, si).then((r) => neededStrips.set(b + ':' + si, r)));
          }
        } else {
          loadJobs.push(getStrip(0, si).then((r) => neededStrips.set('all:' + si, r)));
        }
      }
      await Promise.all(loadJobs);

      if (isBsqU8Rgb && directGeo) {
        // 零分配 BSQ Uint8 RGB 极速双线性路径（每张瓦片 < 2 ms！）
        const b0 = useWant[0], b1 = useWant[1], b2 = useWant[2];
        const invGx = 1 / gt[1], invGy = 1 / gt[5];
        const maxSX = srcW - 1, maxSY = srcH - 1;
        const colSrcX = new Float32Array(TILE);
        const colX0 = new Int32Array(TILE);
        const colX1 = new Int32Array(TILE);
        const colNx = new Int32Array(TILE);
        const colFx = new Float32Array(TILE);
        const colOk = new Uint8Array(TILE);
        for (let i = 0; i < TILE; i++) {
          const lon = tW + ((i + 0.5) / TILE) * (tE - tW);
          if (lon < geo.west || lon > geo.east) continue;
          const sx = (lon - gt[0]) * invGx - 0.5;
          if (sx < -0.5 || sx > srcW - 0.5) continue;
          const x0 = sx < 0 ? 0 : (sx > maxSX ? maxSX : (sx | 0));
          colSrcX[i] = sx;
          colX0[i] = x0;
          colX1[i] = x0 < maxSX ? x0 + 1 : maxSX;
          colNx[i] = clamp(Math.round(sx), 0, maxSX);
          colFx[i] = sx < 0 ? 0 : (sx > maxSX ? 0 : (sx - x0));
          colOk[i] = 1;
        }
        for (let j = 0; j < TILE; j++) {
          const lat = tN - ((j + 0.5) / TILE) * (tN - tS);
          if (lat < geo.south || lat > geo.north) continue;
          const sy = (lat - gt[3]) * invGy - 0.5;
          if (sy < -0.5 || sy > srcH - 0.5) continue;
          const y0 = sy < 0 ? 0 : (sy > maxSY ? maxSY : (sy | 0));
          const y1 = y0 < maxSY ? y0 + 1 : maxSY;
          const ny = clamp(Math.round(sy), 0, maxSY);
          const fy = sy < 0 ? 0 : (sy > maxSY ? 0 : (sy - y0));
          const ify = 1 - fy;

          const si0 = Math.floor(y0 / stripRows);
          const si1 = Math.floor(y1 / stripRows);
          const sin = Math.floor(ny / stripRows);
          const r0A = neededStrips.get(b0 + ':' + si0), g0A = neededStrips.get(b1 + ':' + si0), bl0A = neededStrips.get(b2 + ':' + si0);
          const r1A = si1 === si0 ? r0A : neededStrips.get(b0 + ':' + si1);
          const g1A = si1 === si0 ? g0A : neededStrips.get(b1 + ':' + si1);
          const bl1A = si1 === si0 ? bl0A : neededStrips.get(b2 + ':' + si1);
          const rNA = sin === si0 ? r0A : (sin === si1 ? r1A : neededStrips.get(b0 + ':' + sin));
          const gNA = sin === si0 ? g0A : (sin === si1 ? g1A : neededStrips.get(b1 + ':' + sin));
          const blNA = sin === si0 ? bl0A : (sin === si1 ? bl1A : neededStrips.get(b2 + ':' + sin));
          if (!r0A || !r1A || !rNA) continue;

          const uR0 = r0A.u8, uG0 = g0A.u8, uB0 = bl0A.u8;
          const uR1 = r1A.u8, uG1 = g1A.u8, uB1 = bl1A.u8;
          const uRN = rNA.u8, uGN = gNA.u8, uBN = blNA.u8;
          const off0 = (y0 - si0 * stripRows) * srcW;
          const off1 = (y1 - si1 * stripRows) * srcW;
          const offN = (ny - sin * stripRows) * srcW;
          const dRow = j * TILE;

          for (let i = 0; i < TILE; i++) {
            if (!colOk[i]) continue;
            const eA = edgeModel ? evalEdgeAlpha(edgeModel, colSrcX[i], sy) : 255;
            if (eA <= 0) continue;
            const nx = colNx[i];
            const pN = offN + nx;
            const nR = uRN[pN], nG = uGN[pN], nB = uBN[pN];
            if (rgbZeroTransparent && nR === 0 && nG === 0 && nB === 0) continue;

            const x0 = colX0[i], x1 = colX1[i];
            const fx = colFx[i], ifx = 1 - fx;
            const p00 = off0 + x0, p10 = off0 + x1;
            const p01 = off1 + x0, p11 = off1 + x1;

            const r00 = uR0[p00], g00 = uG0[p00], b00 = uB0[p00];
            const r10 = uR0[p10], g10 = uG0[p10], b10 = uB0[p10];
            const r01 = uR1[p01], g01 = uG1[p01], b01 = uB1[p01];
            const r11 = uR1[p11], g11 = uG1[p11], b11 = uB1[p11];

            let w00 = ifx * ify, w10 = fx * ify, w01 = ifx * fy, w11 = fx * fy;
            if (rgbZeroTransparent) {
              if (r00 === 0 && g00 === 0 && b00 === 0) w00 = 0;
              if (r10 === 0 && g10 === 0 && b10 === 0) w10 = 0;
              if (r01 === 0 && g01 === 0 && b01 === 0) w01 = 0;
              if (r11 === 0 && g11 === 0 && b11 === 0) w11 = 0;
            }
            const wSum = w00 + w10 + w01 + w11;
            const dIdx = (dRow + i) << 2;
            if (wSum <= 0.001) {
              dst[dIdx] = lut0[nR]; dst[dIdx + 1] = lut1[nG]; dst[dIdx + 2] = lut2[nB]; dst[dIdx + 3] = eA;
            } else {
              const invW = 1 / wSum;
              const rv = ((r00 * w00 + r10 * w10 + r01 * w01 + r11 * w11) * invW + 0.5) | 0;
              const gv = ((g00 * w00 + g10 * w10 + g01 * w01 + g11 * w11) * invW + 0.5) | 0;
              const bv = ((b00 * w00 + b10 * w10 + b01 * w01 + b11 * w11) * invW + 0.5) | 0;
              dst[dIdx] = lut0[rv]; dst[dIdx + 1] = lut1[gv]; dst[dIdx + 2] = lut2[bv]; dst[dIdx + 3] = eA;
            }
          }
        }
        ctx.putImageData(imgData, 0, 0);
        return cv;
      }

      // 通用路径（支持 s16 / f32 / bil / bip / 投影旋转）
      const getVal = (ch, sx, sy) => {
        const b = useWant[ch];
        const si = Math.floor(sy / stripRows);
        const rec = neededStrips.get((interleave === 'bsq' ? b : 'all') + ':' + si);
        return readFromStrip(rec, sy - si * stripRows, sx, b);
      };
      const isPixelValid = (px, py) => {
        const v0 = getVal(0, px, py);
        if (isNoData(v0, nodata)) return false;
        if (rgbZeroTransparent && useRGB && v0 === 0 && getVal(1, px, py) === 0 && getVal(2, px, py) === 0) return false;
        return true;
      };
      for (let j = 0; j < TILE; j++) {
        const lat = tN - ((j + 0.5) / TILE) * (tN - tS);
        if (lat < geo.south || lat > geo.north) continue;
        for (let i = 0; i < TILE; i++) {
          const lon = tW + ((i + 0.5) / TILE) * (tE - tW);
          if (lon < geo.west || lon > geo.east) continue;
          const sp = lonLatToSrcPx(lon, lat);
          if (!sp) continue;
          const sx = sp[0], sy = sp[1];
          if (sx < -0.5 || sy < -0.5 || sx > srcW - 0.5 || sy > srcH - 0.5) continue;
          const eA = edgeModel ? evalEdgeAlpha(edgeModel, sx, sy) : 255;
          if (eA <= 0) continue;
          const nx = clamp(Math.round(sx), 0, srcW - 1);
          const ny = clamp(Math.round(sy), 0, srcH - 1);
          if (!isPixelValid(nx, ny)) continue;

          const x0 = clamp(Math.floor(sx), 0, srcW - 1), y0 = clamp(Math.floor(sy), 0, srcH - 1);
          const x1 = clamp(x0 + 1, 0, srcW - 1), y1 = clamp(y0 + 1, 0, srcH - 1);
          const fx = clamp(sx - x0, 0, 1), fy = clamp(sy - y0, 0, 1);
          const w00 = (1 - fx) * (1 - fy) * (isPixelValid(x0, y0) ? 1 : 0);
          const w10 = fx * (1 - fy) * (isPixelValid(x1, y0) ? 1 : 0);
          const w01 = (1 - fx) * fy * (isPixelValid(x0, y1) ? 1 : 0);
          const w11 = fx * fy * (isPixelValid(x1, y1) ? 1 : 0);
          const wSum = w00 + w10 + w01 + w11;
          const dIdx = (j * TILE + i) << 2;
          if (wSum <= 0.001) {
            writeMappedPixel(dst, dIdx, getVal(0, nx, ny), useRGB ? getVal(1, nx, ny) : 0, useRGB ? getVal(2, nx, ny) : 0, eA);
            continue;
          }
          const bilerp = (ch) => (
            (w00 ? getVal(ch, x0, y0) * w00 : 0) +
            (w10 ? getVal(ch, x1, y0) * w10 : 0) +
            (w01 ? getVal(ch, x0, y1) * w01 : 0) +
            (w11 ? getVal(ch, x1, y1) * w11 : 0)
          ) / wSum;
          writeMappedPixel(dst, dIdx, bilerp(0), useRGB ? bilerp(1) : 0, useRGB ? bilerp(2) : 0, eA);
        }
      }
      ctx.putImageData(imgData, 0, 0);
      return cv;
    }

    const seamTags = [];
    if (edgeModel) seamTags.push('去彩边羽化');
    if (harmonized) seamTags.push('重叠匀色');
    const res = registerTileLayer(le, {
      name: name,
      geographic: directGeo,
      tilingScheme: tilingScheme,
      bounds: [geo.west, geo.south, geo.east, geo.north],
      minLevel: 0,
      maxLevel: maxLevel,
      tileWidth: TILE,
      tileHeight: TILE,
      tileCount: srcW * srcH,
      format: formatTag || meta.kind || 'envi',
      crsLabel: (geo.crsInfo && geo.crsInfo.source ? geo.crsInfo.source : 'WGS84') + '（流式原画切片 ' + srcW + '×' + srcH + (seamTags.length ? ' · ' + seamTags.join('+') : '') + '）',
      fetchTile: fetchTile,
      onRemove: () => {
        removed = true;
        stripCache.clear();
        scanlineCache.clear();
        if (mosaicRec) {
          const idx = activeStreamingMosaicRegistry.indexOf(mosaicRec);
          if (idx >= 0) activeStreamingMosaicRegistry.splice(idx, 1);
        }
      },
    });
    res.kind = 'raster';
    res.count = srcW * srcH;
    res.crsInfo = geo.crsInfo || res.crsInfo;
    return res;
  }

  /* --- 3. ERDAS IMAGINE HFA（.img，魔数 EHFA_HEADER_TAG）--- */
  function readNullStr(u8, off, maxLen) {
    let s = '';
    for (let i = 0; i < maxLen && off + i < u8.length; i++) {
      if (u8[off + i] === 0) break;
      s += String.fromCharCode(u8[off + i]);
    }
    return s;
  }

  const HFA_DTYPE_MAP = { 3: 'u8', 4: 's8', 5: 'u16', 6: 's16', 7: 'u32', 8: 's32', 9: 'f32', 10: 'f64' };

  /** 解析 ERDAS HFA Eimg_Layer / Eimg_Layer_SubSample 头部（标准 20B <IIHHII，兼容旧 24B 对齐布局）。 */
  function parseHfaLayerHeader(dv, baseOff) {
    if (baseOff + 20 > dv.byteLength) return null;
    const w = dv.getUint32(baseOff, true);
    const h = dv.getUint32(baseOff + 4, true);
    let pixelType = dv.getUint16(baseOff + 10, true);
    let bw = dv.getUint32(baseOff + 12, true);
    let bh = dv.getUint32(baseOff + 16, true);
    if (!HFA_DTYPE_MAP[pixelType] && baseOff + 24 <= dv.byteLength) {
      const altPt = dv.getUint32(baseOff + 12, true);
      if (HFA_DTYPE_MAP[altPt]) {
        pixelType = altPt;
        bw = dv.getUint32(baseOff + 16, true);
        bh = dv.getUint32(baseOff + 20, true);
      }
    }
    const dtype = HFA_DTYPE_MAP[pixelType];
    if (!dtype || !w || !h) return null;
    return { w, h, bw: bw || w, bh: bh || h, dtype, bpp: bytesPerDtype(dtype) };
  }

  /** 从 Eprj_MapInfo 原始字节中提取仿射地理变换（支持标准 HFA 24B BASEDATA 子结构布局及 16B 扁平布局）。 */
  function parseHfaMapInfoGt(u8, imgW) {
    if (!u8 || u8.length < 56 || !imgW) return null;
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    // 1) 标准 ERDAS HFA / GDAL 布局：upperLeftCenter(24B: 8B BASEDATA头 + 2×f64), lowerRightCenter(24B), pixelSize(24B)
    for (let probe = 8; probe <= u8.length - 64; probe++) {
      const ulx = dv.getFloat64(probe, true);
      const uly = dv.getFloat64(probe + 8, true);
      const lrx = dv.getFloat64(probe + 24, true);
      const lry = dv.getFloat64(probe + 32, true);
      const pxw = dv.getFloat64(probe + 48, true);
      const pxh = dv.getFloat64(probe + 56, true);
      if ([ulx, uly, lrx, lry, pxw, pxh].every(isFiniteNum) && pxw > 0 && pxh > 0 &&
          Math.abs(ulx) < 1e9 && Math.abs(uly) < 1e9 &&
          Math.abs((lrx - ulx) - pxw * (imgW - 1)) <= pxw * 2.5) {
        return [ulx - 0.5 * pxw, pxw, 0, uly + 0.5 * pxh, 0, -pxh];
      }
    }
    // 2) 兜底兼容 6 个连续 f64 的扁平布局
    let strEnd = 0;
    const maxScan = Math.min(u8.length, 128);
    while (strEnd < maxScan && u8[strEnd] !== 0) strEnd++;
    for (let probe = strEnd + 1; probe <= u8.length - 48; probe++) {
      const ulx = dv.getFloat64(probe, true);
      const uly = dv.getFloat64(probe + 8, true);
      const lrx = dv.getFloat64(probe + 16, true);
      const lry = dv.getFloat64(probe + 24, true);
      const pxw = dv.getFloat64(probe + 32, true);
      const pxh = dv.getFloat64(probe + 40, true);
      if ([ulx, uly, lrx, lry, pxw, pxh].every(isFiniteNum) && pxw > 0 && pxh > 0 &&
          Math.abs((lrx - ulx) - pxw * (imgW - 1)) <= pxw * 2.5) {
        return [ulx - 0.5 * pxw, pxw, 0, uly + 0.5 * pxh, 0, -pxh];
      }
    }
    return null;
  }

  /** 为 ERDAS HFA 任意层级（主层或内建 SubSample 金字塔）构造零全量内存块缓存读取器。 */
  function createHfaLevelSource(hfaFile, bandDmsInfos, srcW, srcH, sharedCache, levelId) {
    const ref = bandDmsInfos[0];
    const w = ref.w, h = ref.h, bw = ref.bw, bh = ref.bh, dtype = ref.dtype;
    const bpp = bytesPerDtype(dtype);
    const blocksX = Math.ceil(w / bw);
    const blocksY = Math.ceil(h / bh);
    const nBlocksExpected = blocksX * blocksY;
    const minBlkBytes = bw * bh * bpp;
    const nCh = bandDmsInfos.length;

    let tablesPromise = null;
    let bandTables = null;
    let broken = false;

    function ensureTables() {
      if (bandTables) return Promise.resolve(bandTables);
      if (broken) return Promise.resolve(null);
      if (tablesPromise) return tablesPromise;
      tablesPromise = (async () => {
        const tbls = [];
        for (let ch = 0; ch < nCh; ch++) {
          const inf = bandDmsInfos[ch];
          const hdr = await sliceBytes(hfaFile, inf.dmsData, 24);
          if (hdr.length < 22) { broken = true; return null; }
          const hdv = new DataView(hdr.buffer, hdr.byteOffset, hdr.byteLength);
          const nblk = hdv.getUint32(14, true);
          const arrPtr = hdv.getUint32(18, true);
          const useN = Math.min(nblk, nBlocksExpected);
          if (!useN || !arrPtr || arrPtr + useN * 14 > hfaFile.size) { broken = true; return null; }
          const rawArr = await sliceBytes(hfaFile, arrPtr, useN * 14);
          if (rawArr.length < useN * 14) { broken = true; return null; }
          const rdv = new DataView(rawArr.buffer, rawArr.byteOffset, rawArr.byteLength);
          const offs = new Uint32Array(nBlocksExpected);
          const sizes = new Uint32Array(nBlocksExpected);
          let validUncomp = 0;
          for (let bi = 0; bi < useN; bi++) {
            const p = bi * 14;
            const fileCode = rdv.getUint16(p, true);
            const off = rdv.getUint32(p + 2, true);
            const sz = rdv.getUint32(p + 6, true);
            const logValid = rdv.getUint16(p + 10, true);
            const compType = rdv.getUint16(p + 12, true);
            if (fileCode === 0 && logValid && compType === 0 && off > 0 && sz >= minBlkBytes && off + sz <= hfaFile.size) {
              offs[bi] = off;
              sizes[bi] = sz;
              validUncomp++;
            }
          }
          if (!validUncomp) { broken = true; return null; }
          tbls.push({ offs, sizes });
        }
        bandTables = tbls;
        return tbls;
      })().catch(() => { broken = true; return null; });
      return tablesPromise;
    }

    async function prefetchRect(px0, py0, px1, py1) {
      const tbls = await ensureTables();
      if (!tbls) return null;
      const bx0 = clamp(Math.floor(px0 / bw), 0, blocksX - 1);
      const bx1 = clamp(Math.floor(px1 / bw), 0, blocksX - 1);
      const by0 = clamp(Math.floor(py0 / bh), 0, blocksY - 1);
      const by1 = clamp(Math.floor(py1 / bh), 0, blocksY - 1);
      const loaded = new Map();
      const jobs = [];
      for (let by = by0; by <= by1; by++) {
        for (let bx = bx0; bx <= bx1; bx++) {
          const bi = by * blocksX + bx;
          for (let ch = 0; ch < nCh; ch++) {
            const off = tbls[ch].offs[bi];
            const sz = tbls[ch].sizes[bi];
            if (!off || !sz) continue;
            const cacheKey = levelId + ':' + ch + ':' + bx + ':' + by;
            const localKey = ch + ':' + bx + ':' + by;
            jobs.push(
              sharedCache.fetch(cacheKey, async () => {
                const u8 = await sliceBytes(hfaFile, off, sz);
                return {
                  u8,
                  dv: dtype === 'u8' ? null : new DataView(u8.buffer, u8.byteOffset, u8.byteLength),
                  stride: bw,
                  byteSize: u8.byteLength + 64,
                };
              }).then((blk) => { if (blk) loaded.set(localKey, blk); })
            );
          }
        }
      }
      await Promise.all(jobs);
      return loaded;
    }

    function readPixel(loaded, ch, px, py) {
      const bx = (px / bw) | 0;
      const by = (py / bh) | 0;
      const blk = loaded.get(ch + ':' + bx + ':' + by);
      if (!blk) return NaN;
      const lx = px - bx * bw;
      const ly = py - by * bh;
      const idx = ly * blk.stride + lx;
      if (dtype === 'u8') return idx < blk.u8.length ? blk.u8[idx] : NaN;
      const off = idx * bpp;
      return off + bpp <= blk.u8.byteLength ? readSampleValue(blk.dv, off, dtype, true) : NaN;
    }

    /** 稀疏块中心采样（无内建金字塔的大 .img 亚秒级初始化）。 */
    async function sampleFastGrid(gw, gh, maxSampleBlocks) {
      const tbls = await ensureTables();
      if (!tbls) return null;
      const cap = maxSampleBlocks || 260;
      const strideB = Math.max(1, Math.ceil(Math.sqrt((blocksX * blocksY) / cap)));
      const selBx = [];
      for (let bx = 0; bx < blocksX; bx += strideB) selBx.push(bx);
      if (selBx[selBx.length - 1] !== blocksX - 1 && blocksX > 1) selBx.push(blocksX - 1);
      const selBy = [];
      for (let by = 0; by < blocksY; by += strideB) selBy.push(by);
      if (selBy[selBy.length - 1] !== blocksY - 1 && blocksY > 1) selBy.push(blocksY - 1);

      const sw = selBx.length, sh = selBy.length;
      const mini = Array.from({ length: nCh }, () => new Float32Array(sw * sh));
      const midRow = Math.min(bh - 1, Math.max(0, bh >> 1));
      const midCol = Math.min(bw - 1, Math.max(0, bw >> 1));
      const rowBytes = bw * bpp;
      const tasks = [];
      for (let sj = 0; sj < sh; sj++) {
        for (let si = 0; si < sw; si++) {
          tasks.push([si, sj, selBx[si], selBy[sj]]);
        }
      }
      const BATCH = 32;
      for (let k = 0; k < tasks.length; k += BATCH) {
        await Promise.all(tasks.slice(k, k + BATCH).map(async ([si, sj, bx, by]) => {
          const bi = by * blocksX + bx;
          const dPos = sj * sw + si;
          for (let ch = 0; ch < nCh; ch++) {
            const off = tbls[ch].offs[bi];
            const sz = tbls[ch].sizes[bi];
            if (!off || !sz) continue;
            const rOff = off + midRow * rowBytes;
            const rLen = Math.min(rowBytes, Math.max(0, off + sz - rOff));
            if (rLen < bpp) continue;
            const u8 = await sliceBytes(hfaFile, rOff, rLen);
            const dv = dtype === 'u8' ? null : new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
            const pxIdx = Math.min(midCol, Math.floor(u8.length / bpp) - 1);
            if (pxIdx >= 0) {
              mini[ch][dPos] = dtype === 'u8' ? u8[pxIdx] : readSampleValue(dv, pxIdx * bpp, dtype, true);
            }
          }
        }));
      }
      const outB = Array.from({ length: nCh }, () => (dtype === 'u8' ? new Uint8Array(gw * gh) : new Float32Array(gw * gh)));
      for (let j = 0; j < gh; j++) {
        const fy = (j + 0.5) / gh * Math.max(1, sh - 1);
        const y0 = Math.min(sh - 1, Math.floor(fy));
        const y1 = Math.min(sh - 1, y0 + 1);
        const wy = fy - y0;
        for (let i = 0; i < gw; i++) {
          const fx = (i + 0.5) / gw * Math.max(1, sw - 1);
          const x0 = Math.min(sw - 1, Math.floor(fx));
          const x1 = Math.min(sw - 1, x0 + 1);
          const wx = fx - x0;
          const i00 = y0 * sw + x0, i10 = y0 * sw + x1, i01 = y1 * sw + x0, i11 = y1 * sw + x1;
          const dIdx = j * gw + i;
          for (let ch = 0; ch < nCh; ch++) {
            const m = mini[ch];
            const v = (m[i00] * (1 - wx) + m[i10] * wx) * (1 - wy) + (m[i01] * (1 - wx) + m[i11] * wx) * wy;
            outB[ch][dIdx] = dtype === 'u8' ? ((v + 0.5) | 0) : v;
          }
        }
      }
      return { width: gw, height: gh, bands: outB, rawBands: mini };
    }

    return {
      source: 'hfa',
      w, h, bw, bh, blocksX, blocksY,
      scaleX: w / srcW,
      scaleY: h / srcH,
      dtype, bpp,
      fastU8Planar: dtype === 'u8',
      ensureTables,
      prefetchRect,
      readPixel,
      sampleFastGrid,
      isBroken: () => broken,
    };
  }

  /**
   * 零全量内存流式挂载大型 ERDAS IMAGINE HFA（.img，支持 >2048px 或 GB 级文件、内建 SubSample 与外部 .rrd 金字塔）。
   * 小图、无地理定位或压缩块不可直读时返回 null，交由 decodeErdasHfa 回退处理。
   */
  async function mountStreamingErdasHfa(le, file, sidecars, name, formatTag) {
    if (!file || (file.size || 0) < 128) return null;
    const head = await sliceBytes(file, 0, 24);
    if (asciiAt(head, 0, 15) !== 'EHFA_HEADER_TAG') return null;
    const hdv = new DataView(head.buffer, head.byteOffset, head.byteLength);
    const headerPtr = hdv.getUint32(16, true);
    if (!headerPtr || headerPtr + 20 > file.size) return null;

    const ehfa = await sliceBytes(file, headerPtr, 20);
    if (ehfa.length < 20) return null;
    const edv = new DataView(ehfa.buffer, ehfa.byteOffset, ehfa.byteLength);
    const rootEntryPtr = edv.getUint32(8, true);
    if (!rootEntryPtr || rootEntryPtr + 124 > file.size) return null;

    const visited = new Set();
    const MAX_NODES = 512;
    async function readEntry(ptr) {
      if (!ptr || visited.has(ptr) || visited.size >= MAX_NODES || ptr + 124 > file.size) return null;
      visited.add(ptr);
      const u8 = await sliceBytes(file, ptr, 128);
      if (u8.length < 124) return null;
      const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
      return {
        ptr,
        next: dv.getUint32(0, true),
        child: dv.getUint32(12, true),
        data: dv.getUint32(16, true),
        dataSize: dv.getUint32(20, true),
        name: readNullStr(u8, 24, 64),
        type: readNullStr(u8, 88, 32),
      };
    }

    const layerNodes = [];
    let mapInfoNode = null;
    let peStringText = null;
    async function walkPtr(startPtr, depth) {
      let ptr = startPtr;
      while (ptr && visited.size < MAX_NODES) {
        const node = await readEntry(ptr);
        if (!node) break;
        if (node.type === 'Eimg_Layer') layerNodes.push(node);
        if (node.type === 'Eprj_MapInfo' && !mapInfoNode) mapInfoNode = node;
        if (!peStringText && (node.name === 'Projection' || node.type === 'Ehfa_Data') && node.data && node.dataSize > 16 && node.dataSize <= 4096 && node.data + node.dataSize <= file.size) {
          const pBytes = await sliceBytes(file, node.data, Math.min(node.dataSize, 2048));
          const txt = readNullStr(pBytes, 0, pBytes.length);
          if (/^(?:PROJCS|GEOGCS)\[/i.test(txt)) peStringText = txt;
        }
        if (node.child && depth < 4) await walkPtr(node.child, depth + 1);
        ptr = node.next;
      }
    }
    await walkPtr(rootEntryPtr, 0);
    if (!layerNodes.length) return null;

    const useLayerNodes = layerNodes.length >= 3 ? layerNodes.slice(0, 3) : [layerNodes[0]];
    const useRGB = useLayerNodes.length >= 3;
    const nCh = useRGB ? 3 : 1;

    // 读取各主层波段头与 RasterDMS，并收集内建 Eimg_Layer_SubSample 金字塔
    const mainBandInfos = [];
    const perBandSubs = [];
    for (let ch = 0; ch < useLayerNodes.length; ch++) {
      const ln = useLayerNodes[ch];
      if (!ln.data || ln.data + 20 > file.size) return null;
      const lBytes = await sliceBytes(file, ln.data, 24);
      const lDv = new DataView(lBytes.buffer, lBytes.byteOffset, lBytes.byteLength);
      const lHdr = parseHfaLayerHeader(lDv, 0);
      if (!lHdr) return null;

      let dmsNode = null;
      const subs = new Map();
      const seenChild = new Set();
      let cPtr = ln.child;
      let childGuard = 0;
      while (cPtr && !seenChild.has(cPtr) && childGuard++ < 128) {
        seenChild.add(cPtr);
        const cnBytes = cPtr + 124 <= file.size ? await sliceBytes(file, cPtr, 128) : null;
        if (!cnBytes || cnBytes.length < 124) break;
        const cdv = new DataView(cnBytes.buffer, cnBytes.byteOffset, cnBytes.byteLength);
        const cn = {
          next: cdv.getUint32(0, true),
          child: cdv.getUint32(12, true),
          data: cdv.getUint32(16, true),
          dataSize: cdv.getUint32(20, true),
          type: readNullStr(cnBytes, 88, 32),
        };
        if (cn.type === 'Edms_State' && !dmsNode && cn.data && cn.data + 22 <= file.size) {
          dmsNode = cn;
        } else if (cn.type === 'Eimg_Layer_SubSample' && cn.data && cn.data + 20 <= file.size) {
          const sBytes = await sliceBytes(file, cn.data, 24);
          const sHdr = parseHfaLayerHeader(new DataView(sBytes.buffer, sBytes.byteOffset, sBytes.byteLength), 0);
          if (sHdr && sHdr.w >= 32 && sHdr.h >= 32) {
            let sdPtr = cn.child;
            let sDms = null;
            let guard = 0;
            while (sdPtr && guard++ < 64 && sdPtr + 124 <= file.size) {
              const sb = await sliceBytes(file, sdPtr, 128);
              if (sb.length < 124) break;
              const sdv = new DataView(sb.buffer, sb.byteOffset, sb.byteLength);
              const sType = readNullStr(sb, 88, 32);
              const sData = sdv.getUint32(16, true);
              if (sType === 'Edms_State' && sData && sData + 22 <= file.size) {
                sDms = { data: sData, dataSize: sdv.getUint32(20, true) };
                break;
              }
              sdPtr = sdv.getUint32(0, true);
            }
            if (sDms) subs.set(sHdr.w + 'x' + sHdr.h, Object.assign({}, sHdr, { dmsData: sDms.data, dmsSize: sDms.dataSize }));
          }
        }
        cPtr = cn.next;
      }
      if (!dmsNode) return null;
      mainBandInfos.push(Object.assign({}, lHdr, { dmsData: dmsNode.data, dmsSize: dmsNode.dataSize }));
      perBandSubs.push(subs);
    }

    const srcW = mainBandInfos[0].w;
    const srcH = mainBandInfos[0].h;
    const dtype = mainBandInfos[0].dtype;
    const isLarge = srcW > 2048 || srcH > 2048 || (file.size || 0) > 64 * 1024 * 1024;
    if (!isLarge) return null;

    // 地理参考解析（Eprj_MapInfo → World File → .aux.xml）
    const sc = sidecars || new Map();
    let gt = null;
    if (mapInfoNode && mapInfoNode.data && mapInfoNode.dataSize >= 56 && mapInfoNode.data + mapInfoNode.dataSize <= file.size) {
      const mBytes = await sliceBytes(file, mapInfoNode.data, Math.min(mapInfoNode.dataSize, 512));
      gt = parseHfaMapInfoGt(mBytes, srcW);
    }
    if (!gt && sc.has('wld')) gt = parseWorldFile(await readText(sc.get('wld')));
    const auxInfo = sc.has('aux.xml') ? parseAuxXml(await readText(sc.get('aux.xml'))) : null;
    if (!gt && auxInfo && auxInfo.geoTransform) gt = auxInfo.geoTransform;
    if (!gt) return null;

    const prjText = sc.has('prj') ? await readText(sc.get('prj')) : (peStringText || (auxInfo && auxInfo.srs) || null);
    let crsEntry = null;
    if (prjText && window.LEProj) {
      const c = window.LEProj.parse(prjText);
      if (c && c.ok) crsEntry = { crs: c, raw: prjText, label: c.name || 'ERDAS 投影' };
    }
    const geo = buildGeoFromAffine(gt, srcW, srcH, crsEntry, 'ERDAS IMAGINE HFA');
    if (!geo || geo.invalidDegrees) return null;

    // 构造主层 + 内建 SubSample + 外部 .rrd 多级块源
    const sharedCache = createBlockLruCache(48 * 1024 * 1024);
    const level0 = createHfaLevelSource(file, mainBandInfos, srcW, srcH, sharedCache, 'hfa0');
    const tblOk = await level0.ensureTables();
    if (!tblOk) return null;

    const allLevels = [level0];
    const ratio0 = srcW / Math.max(1, srcH);
    for (const dimKey of perBandSubs[0].keys()) {
      const infos = perBandSubs.map((m) => m.get(dimKey));
      if (infos.some((x) => !x)) continue;
      const r = infos[0].w / Math.max(1, infos[0].h);
      if (Math.abs(r - ratio0) / ratio0 > 0.06) continue;
      if (infos[0].w >= srcW * 0.92 && infos[0].h >= srcH * 0.92) continue;
      allLevels.push(createHfaLevelSource(file, infos, srcW, srcH, sharedCache, 'hfaSub:' + dimKey));
    }
    if (sc.has('rrd')) {
      try {
        const wantIdx = useRGB ? [0, 1, 2] : [0];
        const rrdLvls = await openErdasRrdPyramids(sc.get('rrd'), wantIdx, srcW, srcH, sharedCache);
        for (const lv of rrdLvls) allLevels.push(lv);
      } catch (_) { /* ignore */ }
    }
    allLevels.sort((a, b) => a.w - b.w);

    const coarsest = allLevels[0];
    const hasCoarsePyramid = coarsest !== level0 && coarsest.w <= Math.max(1024, srcW * 0.25);

    async function sampleGridFromHfaLevel(lv, maxDim) {
      const gw = Math.max(32, Math.min(lv.w, lv.w >= lv.h ? maxDim : Math.round(maxDim * (lv.w / Math.max(1, lv.h)))));
      const gh = Math.max(32, Math.min(lv.h, lv.h >= lv.w ? maxDim : Math.round(maxDim * (lv.h / Math.max(1, lv.w)))));
      if (typeof lv.sampleFastGrid === 'function' && lv.blocksX * lv.blocksY > 260) {
        const fast = await lv.sampleFastGrid(gw, gh, 260);
        if (fast) return fast;
      }
      const loaded = await lv.prefetchRect(0, 0, lv.w - 1, lv.h - 1);
      if (!loaded || !loaded.size) return null;
      const outB = Array.from({ length: nCh }, () => (lv.dtype === 'u8' ? new Uint8Array(gw * gh) : new Float32Array(gw * gh)));
      for (let j = 0; j < gh; j++) {
        const py = clamp(Math.floor(((j + 0.5) / gh) * lv.h), 0, lv.h - 1);
        for (let i = 0; i < gw; i++) {
          const px = clamp(Math.floor(((i + 0.5) / gw) * lv.w), 0, lv.w - 1);
          const idx = j * gw + i;
          for (let ch = 0; ch < nCh; ch++) {
            const v = lv.readPixel(loaded, ch, px, py);
            outB[ch][idx] = isFiniteNum(v) ? v : 0;
          }
        }
      }
      return { width: gw, height: gh, bands: outB };
    }

    const maskLv = hasCoarsePyramid ? coarsest : level0;
    const initSample = await sampleGridFromHfaLevel(maskLv, 256);
    if (!initSample) return null;

    let zeroAsTransparent = false;
    if (useRGB && initSample.width >= 4 && initSample.height >= 4) {
      const sw = initSample.width, sh = initSample.height;
      const b0 = initSample.bands[0], b1 = initSample.bands[1], b2 = initSample.bands[2];
      const corners = [0, sw - 1, (sh - 1) * sw, sw * sh - 1];
      let zc = 0;
      for (const idx of corners) {
        if (b0[idx] === 0 && b1[idx] === 0 && b2[idx] === 0) zc++;
      }
      if (zc >= 2) zeroAsTransparent = true;
    }

    const directGeo = !geo.projected && !geo.rotated;
    const tilingScheme = directGeo ? new C.GeographicTilingScheme() : new C.WebMercatorTilingScheme();
    const degPerPx = Math.min(
      Math.abs(geo.east - geo.west) / Math.max(1, srcW),
      Math.abs(geo.north - geo.south) / Math.max(1, srcH)
    );
    const baseDegPerPx = directGeo ? (180 / 256) : (360 / 256);
    const maxLevel = clamp(Math.ceil(Math.log2(baseDegPerPx / Math.max(1e-9, degPerPx))) + 1, 8, 21);
    const invGx = directGeo ? (1 / gt[1]) : 0;
    const invGy = directGeo ? (1 / gt[5]) : 0;

    function lonLatToSrcPx(lon, lat) {
      if (directGeo) return [(lon - gt[0]) * invGx - 0.5, (lat - gt[3]) * invGy - 0.5];
      const p = geo.toPixel(lon, lat);
      return p ? [p[0] - 0.5, p[1] - 0.5] : null;
    }

    let edgeModel = null;
    if (useRGB && zeroAsTransparent) {
      try {
        edgeModel = await fitRotatedFootprintEdges(initSample, srcW, srcH, level0);
      } catch (_) { edgeModel = null; }
    }

    const colorizeSingle = !useRGB && dtype !== 'u8';
    const { stretches, luts } = computeGeoTiffStretches(initSample.rawBands || initSample.bands, auxInfo, {
      useRGB, dtype, nodata: null, zeroAsTransparent, isMultiSpectral: layerNodes.length >= 4, wantBands: useRGB ? [0, 1, 2] : [0],
    });

    let removed = false;
    let harmonized = false;
    let mosaicRec = null;
    if (useRGB && dtype === 'u8' && luts) {
      mosaicRec = {
        geo, srcW, srcH, degPerPx, edgeModel, luts,
        refGrid: initSample,
        lonLatToSrcPx,
        isRemoved: () => removed,
      };
      try {
        harmonized = harmonizeStreamingLutsWithPeers(mosaicRec);
      } catch (_) { harmonized = false; }
      activeStreamingMosaicRegistry.push(mosaicRec);
    }

    const lut0 = luts ? luts[0] : null;
    const lut1 = (luts && useRGB) ? luts[1] : null;
    const lut2 = (luts && useRGB) ? luts[2] : null;

    function mapChannelByte(ch, v) {
      if (luts) return luts[ch][clamp((v + 0.5) | 0, 0, 255)];
      const st = stretches[ch];
      let t = clamp((v - st.min) / (st.max - st.min), 0, 1);
      if (st.gamma !== 1.0) t = Math.pow(t, st.gamma);
      return Math.round(t * 255);
    }

    function writeHfaPixel(dst, dIdx, v0, v1, v2, eA) {
      if (eA <= 0) return;
      if (useRGB) {
        if (!isFiniteNum(v0) || !isFiniteNum(v1) || !isFiniteNum(v2)) return;
        if (zeroAsTransparent && v0 === 0 && v1 === 0 && v2 === 0) return;
        dst[dIdx] = lut0 ? lut0[clamp((v0 + 0.5) | 0, 0, 255)] : mapChannelByte(0, v0);
        dst[dIdx + 1] = lut1 ? lut1[clamp((v1 + 0.5) | 0, 0, 255)] : mapChannelByte(1, v1);
        dst[dIdx + 2] = lut2 ? lut2[clamp((v2 + 0.5) | 0, 0, 255)] : mapChannelByte(2, v2);
        dst[dIdx + 3] = eA;
      } else {
        if (!isFiniteNum(v0)) return;
        const st = stretches[0];
        let t = clamp((v0 - st.min) / (st.max - st.min), 0, 1);
        if (st.gamma !== 1.0) t = Math.pow(t, st.gamma);
        if (colorizeSingle) {
          const rgb = elevationPalette(t);
          dst[dIdx] = rgb[0]; dst[dIdx + 1] = rgb[1]; dst[dIdx + 2] = rgb[2]; dst[dIdx + 3] = eA;
        } else {
          const g = Math.round(t * 255);
          dst[dIdx] = g; dst[dIdx + 1] = g; dst[dIdx + 2] = g; dst[dIdx + 3] = eA;
        }
      }
    }

    // 若无粗金字塔则准备一份内存概览 RGBA 用于极远景 1ms 直出
    let ovRgba = null, ovW = 0, ovH = 0;
    if (!hasCoarsePyramid) {
      ovW = initSample.width;
      ovH = initSample.height;
      ovRgba = new Uint8ClampedArray(ovW * ovH * 4);
      const sxK = srcW / ovW, syK = srcH / ovH;
      const b0 = initSample.bands[0], b1 = useRGB ? initSample.bands[1] : null, b2 = useRGB ? initSample.bands[2] : null;
      for (let j = 0; j < ovH; j++) {
        const sy = (j + 0.5) * syK - 0.5;
        for (let i = 0; i < ovW; i++) {
          const idx = j * ovW + i;
          const eA = edgeModel ? evalEdgeAlpha(edgeModel, (i + 0.5) * sxK - 0.5, sy) : 255;
          if (eA > 0) writeHfaPixel(ovRgba, idx << 2, b0[idx], b1 ? b1[idx] : 0, b2 ? b2[idx] : 0, eA);
        }
      }
    }

    const TILE = 256;
    function pickBestLevel(ratio) {
      if (ratio <= 1.65) return level0;
      let chosen = level0;
      for (let i = 0; i < allLevels.length; i++) {
        const lv = allLevels[i];
        if (lv.isBroken && lv.isBroken()) continue;
        if ((srcW / Math.max(1, lv.w)) <= ratio * 1.18) { chosen = lv; break; }
      }
      return chosen;
    }

    async function fetchTile(x, y, zLevel) {
      if (removed) return blankTileCanvas();
      const rect = tilingScheme.tileXYToRectangle(x, y, zLevel);
      const tW = C.Math.toDegrees(rect.west), tS = C.Math.toDegrees(rect.south);
      const tE = C.Math.toDegrees(rect.east), tN = C.Math.toDegrees(rect.north);
      if (tE <= geo.west || tW >= geo.east || tN <= geo.south || tS >= geo.north) return blankTileCanvas();

      const cW = Math.max(tW, geo.west), cE = Math.min(tE, geo.east);
      const cS = Math.max(tS, geo.south), cN = Math.min(tN, geo.north);
      const corners = [lonLatToSrcPx(cW, cN), lonLatToSrcPx(cE, cN), lonLatToSrcPx(cW, cS), lonLatToSrcPx(cE, cS)].filter(Boolean);
      if (!corners.length) return blankTileCanvas();

      let sxMin = Infinity, sxMax = -Infinity, syMin = Infinity, syMax = -Infinity;
      for (const [px, py] of corners) {
        if (px < sxMin) sxMin = px; if (px > sxMax) sxMax = px;
        if (py < syMin) syMin = py; if (py > syMax) syMax = py;
      }
      const srcSpanX = Math.max(1, sxMax - sxMin);
      const srcSpanY = Math.max(1, syMax - syMin);
      const fracW = Math.max(1 / TILE, (cE - cW) / Math.max(1e-12, tE - tW));
      const fracH = Math.max(1 / TILE, (cN - cS) / Math.max(1e-12, tN - tS));
      const ratio = Math.max(srcSpanX / (TILE * fracW), srcSpanY / (TILE * fracH));

      const cv = document.createElement('canvas');
      cv.width = TILE; cv.height = TILE;
      const ctx = cv.getContext('2d');
      const imgData = ctx.createImageData(TILE, TILE);
      const dst = imgData.data;

      let lv = pickBestLevel(ratio);
      let lPx0 = clamp(Math.floor((sxMin + 0.5) * lv.scaleX - 1.5), 0, lv.w - 1);
      let lPx1 = clamp(Math.ceil((sxMax + 0.5) * lv.scaleX + 1.5), 0, lv.w - 1);
      let lPy0 = clamp(Math.floor((syMin + 0.5) * lv.scaleY - 1.5), 0, lv.h - 1);
      let lPy1 = clamp(Math.ceil((syMax + 0.5) * lv.scaleY + 1.5), 0, lv.h - 1);
      const estBlocks = (Math.floor(lPx1 / lv.bw) - Math.floor(lPx0 / lv.bw) + 1) *
                        (Math.floor(lPy1 / lv.bh) - Math.floor(lPy0 / lv.bh) + 1);

      if (ovRgba && estBlocks > 64) {
        const curSX = ovW / srcW, curSY = ovH / srcH;
        const maxX = ovW - 1, maxY = ovH - 1;
        for (let j = 0; j < TILE; j++) {
          const lat = tN - ((j + 0.5) / TILE) * (tN - tS);
          if (lat < geo.south || lat > geo.north) continue;
          const dRow = j * TILE;
          for (let i = 0; i < TILE; i++) {
            const lon = tW + ((i + 0.5) / TILE) * (tE - tW);
            if (lon < geo.west || lon > geo.east) continue;
            const sp = lonLatToSrcPx(lon, lat);
            if (!sp) continue;
            const eA = edgeModel ? evalEdgeAlpha(edgeModel, sp[0], sp[1]) : 255;
            if (eA <= 0) continue;
            const ox = (sp[0] + 0.5) * curSX - 0.5, oy = (sp[1] + 0.5) * curSY - 0.5;
            if (ox < -0.5 || oy < -0.5 || ox > ovW - 0.5 || oy > ovH - 0.5) continue;
            const x0 = clamp(Math.floor(ox), 0, maxX), y0 = clamp(Math.floor(oy), 0, maxY);
            const x1 = clamp(x0 + 1, 0, maxX), y1 = clamp(y0 + 1, 0, maxY);
            const fx = clamp(ox - x0, 0, 1), fy = clamp(oy - y0, 0, 1);
            const i00 = (y0 * ovW + x0) << 2, i10 = (y0 * ovW + x1) << 2;
            const i01 = (y1 * ovW + x0) << 2, i11 = (y1 * ovW + x1) << 2;
            const w00 = ovRgba[i00 + 3] ? (1 - fx) * (1 - fy) : 0;
            const w10 = ovRgba[i10 + 3] ? fx * (1 - fy) : 0;
            const w01 = ovRgba[i01 + 3] ? (1 - fx) * fy : 0;
            const w11 = ovRgba[i11 + 3] ? fx * fy : 0;
            const wSum = w00 + w10 + w01 + w11;
            if (wSum < 0.25) continue;
            const invW = 1 / wSum;
            const dIdx = (dRow + i) << 2;
            dst[dIdx] = (ovRgba[i00] * w00 + ovRgba[i10] * w10 + ovRgba[i01] * w01 + ovRgba[i11] * w11) * invW + 0.5;
            dst[dIdx + 1] = (ovRgba[i00 + 1] * w00 + ovRgba[i10 + 1] * w10 + ovRgba[i01 + 1] * w01 + ovRgba[i11 + 1] * w11) * invW + 0.5;
            dst[dIdx + 2] = (ovRgba[i00 + 2] * w00 + ovRgba[i10 + 2] * w10 + ovRgba[i01 + 2] * w01 + ovRgba[i11 + 2] * w11) * invW + 0.5;
            dst[dIdx + 3] = eA;
          }
        }
        ctx.putImageData(imgData, 0, 0);
        return cv;
      }

      let loaded = await lv.prefetchRect(lPx0, lPy0, lPx1, lPy1);
      if ((!loaded || !loaded.size) && lv !== level0) {
        lv = level0;
        lPx0 = clamp(Math.floor(sxMin - 1.5), 0, lv.w - 1);
        lPx1 = clamp(Math.ceil(sxMax + 1.5), 0, lv.w - 1);
        lPy0 = clamp(Math.floor(syMin - 1.5), 0, lv.h - 1);
        lPy1 = clamp(Math.ceil(syMax + 1.5), 0, lv.h - 1);
        loaded = await lv.prefetchRect(lPx0, lPy0, lPx1, lPy1);
      }
      if (!loaded || !loaded.size) return blankTileCanvas();

      const lw = lv.w, lh = lv.h, maxLX = lw - 1, maxLY = lh - 1;
      const lvlRatio = ratio * Math.max(lv.scaleX, lv.scaleY);
      const boxHalf = lvlRatio >= 2.3 ? Math.min(2, Math.max(1, Math.floor(lvlRatio * 0.4))) : 0;

      const isPixValid = (px, py) => {
        const v0 = lv.readPixel(loaded, 0, px, py);
        if (!isFiniteNum(v0)) return false;
        if (zeroAsTransparent && useRGB && v0 === 0 && lv.readPixel(loaded, 1, px, py) === 0 && lv.readPixel(loaded, 2, px, py) === 0) return false;
        return true;
      };

      for (let j = 0; j < TILE; j++) {
        const lat = tN - ((j + 0.5) / TILE) * (tN - tS);
        if (lat < geo.south || lat > geo.north) continue;
        for (let i = 0; i < TILE; i++) {
          const lon = tW + ((i + 0.5) / TILE) * (tE - tW);
          if (lon < geo.west || lon > geo.east) continue;
          const sp = lonLatToSrcPx(lon, lat);
          if (!sp) continue;
          const eA = edgeModel ? evalEdgeAlpha(edgeModel, sp[0], sp[1]) : 255;
          if (eA <= 0) continue;
          const lx = (sp[0] + 0.5) * lv.scaleX - 0.5;
          const ly = (sp[1] + 0.5) * lv.scaleY - 0.5;
          if (lx < -0.5 || ly < -0.5 || lx > lw - 0.5 || ly > lh - 0.5) continue;
          const dIdx = (j * TILE + i) << 2;

          if (boxHalf > 0) {
            const cx = clamp(Math.round(lx), 0, maxLX), cy = clamp(Math.round(ly), 0, maxLY);
            const xA = Math.max(0, cx - boxHalf), xB = Math.min(maxLX, cx + boxHalf);
            const yA = Math.max(0, cy - boxHalf), yB = Math.min(maxLY, cy + boxHalf);
            let s0 = 0, s1 = 0, s2 = 0, cnt = 0;
            for (let yy = yA; yy <= yB; yy++) {
              for (let xx = xA; xx <= xB; xx++) {
                if (!isPixValid(xx, yy)) continue;
                s0 += lv.readPixel(loaded, 0, xx, yy);
                if (useRGB) { s1 += lv.readPixel(loaded, 1, xx, yy); s2 += lv.readPixel(loaded, 2, xx, yy); }
                cnt++;
              }
            }
            if (cnt > 0) writeHfaPixel(dst, dIdx, s0 / cnt, useRGB ? s1 / cnt : 0, useRGB ? s2 / cnt : 0, eA);
            continue;
          }

          const nx = clamp(Math.round(lx), 0, maxLX), ny = clamp(Math.round(ly), 0, maxLY);
          if (!isPixValid(nx, ny)) continue;
          const x0 = clamp(Math.floor(lx), 0, maxLX), y0 = clamp(Math.floor(ly), 0, maxLY);
          const x1 = clamp(x0 + 1, 0, maxLX), y1 = clamp(y0 + 1, 0, maxLY);
          const fx = clamp(lx - x0, 0, 1), fy = clamp(ly - y0, 0, 1);
          const w00 = (1 - fx) * (1 - fy) * (isPixValid(x0, y0) ? 1 : 0);
          const w10 = fx * (1 - fy) * (isPixValid(x1, y0) ? 1 : 0);
          const w01 = (1 - fx) * fy * (isPixValid(x0, y1) ? 1 : 0);
          const w11 = fx * fy * (isPixValid(x1, y1) ? 1 : 0);
          const wSum = w00 + w10 + w01 + w11;
          if (wSum <= 0.001) {
            writeHfaPixel(dst, dIdx, lv.readPixel(loaded, 0, nx, ny), useRGB ? lv.readPixel(loaded, 1, nx, ny) : 0, useRGB ? lv.readPixel(loaded, 2, nx, ny) : 0, eA);
          } else {
            const bl = (ch) => (
              (w00 ? lv.readPixel(loaded, ch, x0, y0) * w00 : 0) +
              (w10 ? lv.readPixel(loaded, ch, x1, y0) * w10 : 0) +
              (w01 ? lv.readPixel(loaded, ch, x0, y1) * w01 : 0) +
              (w11 ? lv.readPixel(loaded, ch, x1, y1) * w11 : 0)
            ) / wSum;
            writeHfaPixel(dst, dIdx, bl(0), useRGB ? bl(1) : 0, useRGB ? bl(2) : 0, eA);
          }
        }
      }
      ctx.putImageData(imgData, 0, 0);
      return cv;
    }

    const pyrDesc = allLevels.length > 1 ? (' · ' + (allLevels.length - 1) + '级金字塔') : '';
    const seamTags = [];
    if (edgeModel) seamTags.push('去彩边羽化');
    if (harmonized) seamTags.push('重叠匀色');
    const res = registerTileLayer(le, {
      name: name,
      geographic: directGeo,
      tilingScheme: tilingScheme,
      bounds: [geo.west, geo.south, geo.east, geo.north],
      minLevel: 0,
      maxLevel: maxLevel,
      tileWidth: TILE,
      tileHeight: TILE,
      tileCount: srcW * srcH,
      format: formatTag || 'erdas-img',
      crsLabel: (geo.crsInfo && geo.crsInfo.source ? geo.crsInfo.source : 'ERDAS HFA') + '（流式原画切片 ' + srcW + '×' + srcH + pyrDesc + (seamTags.length ? ' · ' + seamTags.join('+') : '') + '）',
      fetchTile: fetchTile,
      onRemove: () => {
        removed = true;
        sharedCache.clear();
        if (mosaicRec) {
          const idx = activeStreamingMosaicRegistry.indexOf(mosaicRec);
          if (idx >= 0) activeStreamingMosaicRegistry.splice(idx, 1);
        }
      },
    });
    res.kind = 'raster';
    res.count = srcW * srcH;
    res.crsInfo = geo.crsInfo || res.crsInfo;
    return res;
  }

  async function decodeErdasHfa(file, sidecars, opts) {
    if ((file.size || 0) > 256 * 1024 * 1024) {
      throw new Error(
        '该 ERDAS IMAGINE（.img）文件体积过大（' + ((file.size || 0) / (1024 * 1024 * 1024)).toFixed(2) +
        ' GB）且未能以未压缩分块流式挂载，建议导出为未压缩分块 .img 或 GeoTIFF 后导入'
      );
    }
    const buf = new Uint8Array(await file.arrayBuffer());
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    if (asciiAt(buf, 0, 15) !== 'EHFA_HEADER_TAG') throw new Error('不是有效的 ERDAS IMAGINE HFA 文件');

    const headerPtr = dv.getUint32(16, true);
    if (!headerPtr || headerPtr + 16 > buf.length) throw new Error('ERDAS HFA 头指针越界');
    const rootEntryPtr = dv.getUint32(headerPtr + 8, true);

    // 解析 Ehfa_Entry 节点树
    const visited = new Set();
    function readEntry(ptr) {
      if (!ptr || visited.has(ptr) || ptr + 124 > buf.length) return null;
      visited.add(ptr);
      const node = {
        ptr: ptr,
        next: dv.getUint32(ptr, true),
        prev: dv.getUint32(ptr + 4, true),
        parent: dv.getUint32(ptr + 8, true),
        child: dv.getUint32(ptr + 12, true),
        data: dv.getUint32(ptr + 16, true),
        dataSize: dv.getUint32(ptr + 20, true),
        name: readNullStr(buf, ptr + 24, 64),
        type: readNullStr(buf, ptr + 88, 32),
        children: [],
      };
      let cPtr = node.child;
      while (cPtr && !visited.has(cPtr)) {
        const ch = readEntry(cPtr);
        if (!ch) break;
        node.children.push(ch);
        cPtr = ch.next;
      }
      return node;
    }

    const root = readEntry(rootEntryPtr);
    if (!root) throw new Error('ERDAS HFA 根节点读取失败');

    const layers = [];
    let mapInfoNode = null;
    let peStringText = null;
    function walk(node) {
      if (!node) return;
      if (node.type === 'Eimg_Layer') layers.push(node);
      if (node.type === 'Eprj_MapInfo' && !mapInfoNode) mapInfoNode = node;
      if ((node.name === 'Projection' || node.type === 'Ehfa_Data') && node.data && node.dataSize > 16) {
        const txt = readNullStr(buf, node.data, Math.min(node.dataSize, 2048));
        if (/^(?:PROJCS|GEOGCS)\[/i.test(txt) && !peStringText) peStringText = txt;
      }
      for (const ch of node.children) walk(ch);
    }
    walk(root);
    let sib = root.next;
    while (sib && !visited.has(sib)) {
      const sNode = readEntry(sib);
      if (!sNode) break;
      walk(sNode);
      sib = sNode.next;
    }
    if (!layers.length) throw new Error('ERDAS HFA 文件中未找到 Eimg_Layer 图像波段');

    const useLayers = layers.length >= 3 ? layers.slice(0, 3) : [layers[0]];
    let imgW = 0, imgH = 0, firstDtype = 'u8';
    const outBands = [];

    for (const lyr of useLayers) {
      if (!lyr.data || lyr.data + 20 > buf.length) continue;
      const hdr = parseHfaLayerHeader(dv, lyr.data);
      if (!hdr) continue;
      const { w, h, bw, bh, dtype, bpp } = hdr;
      if (!imgW) { imgW = w; imgH = h; firstDtype = dtype; }

      const dmsNode = lyr.children.find((c) => c.type === 'Edms_State');
      if (!dmsNode || !dmsNode.data || dmsNode.data + 22 > buf.length) continue;

      const blocksX = Math.ceil(w / bw);
      const blocksY = Math.ceil(h / bh);
      const maxBlocks = blocksX * blocksY;
      const ArrCtor = dtype === 'u8' ? Uint8Array : Float32Array;
      const band = new ArrCtor(w * h);

      // 优先按标准 ERDAS HFA Edms_State（u32@14=nblk, u32@18=arrPtr, 每项 14B Edms_VirtualBlockInfo）读取
      const nblkStd = dv.getUint32(dmsNode.data + 14, true);
      const arrPtrStd = dv.getUint32(dmsNode.data + 18, true);
      const useStd14 = nblkStd > 0 && arrPtrStd > 0 && arrPtrStd + Math.min(nblkStd, maxBlocks) * 14 <= buf.length;
      let blocksDecoded = 0;

      if (useStd14) {
        const useN = Math.min(nblkStd, maxBlocks);
        for (let bi = 0; bi < useN; bi++) {
          const recOff = arrPtrStd + bi * 14;
          const fileCode = dv.getUint16(recOff, true);
          const blockOff = dv.getUint32(recOff + 2, true);
          const blockSz = dv.getUint32(recOff + 6, true);
          const logValid = dv.getUint16(recOff + 10, true);
          const compType = dv.getUint16(recOff + 12, true);
          if (fileCode !== 0 || !logValid || compType !== 0 || !blockOff || !blockSz || blockOff + blockSz > buf.length) continue;
          const bx = bi % blocksX;
          const by = Math.floor(bi / blocksX);
          for (let ry = 0; ry < bh; ry++) {
            const gy = by * bh + ry;
            if (gy >= h) break;
            for (let rx = 0; rx < bw; rx++) {
              const gx = bx * bw + rx;
              if (gx >= w) break;
              const p = blockOff + (ry * bw + rx) * bpp;
              if (p + bpp <= buf.length) {
                band[gy * w + gx] = readSampleValue(dv, p, dtype, true);
              }
            }
          }
          blocksDecoded++;
        }
      }

      // 兜底兼容旧假设的 24B 内联块目录布局
      if (!blocksDecoded && dmsNode.data + 20 <= buf.length) {
        const numBlocks = dv.getUint32(dmsNode.data + 16, true);
        const arrStart = dmsNode.data + 20;
        for (let bi = 0; bi < numBlocks && bi < maxBlocks; bi++) {
          const recOff = arrStart + bi * 24;
          if (recOff + 24 > buf.length) break;
          const fileValid = dv.getUint16(recOff, true);
          if (!fileValid) continue;
          const blockOff = dv.getUint32(recOff + 4, true);
          const blockSz = dv.getUint32(recOff + 8, true);
          const compType = dv.getUint16(recOff + 14, true);
          if (compType !== 0 || !blockOff || !blockSz || blockOff + blockSz > buf.length) continue;
          const bx = bi % blocksX;
          const by = Math.floor(bi / blocksX);
          for (let ry = 0; ry < bh; ry++) {
            const gy = by * bh + ry;
            if (gy >= h) break;
            for (let rx = 0; rx < bw; rx++) {
              const gx = bx * bw + rx;
              if (gx >= w) break;
              const p = blockOff + (ry * bw + rx) * bpp;
              if (p + bpp <= buf.length) {
                band[gy * w + gx] = readSampleValue(dv, p, dtype, true);
              }
            }
          }
        }
      }
      outBands.push(band);
    }

    if (!outBands.length || !imgW || !imgH) {
      throw new Error('ERDAS HFA 图像波段数据解码为空（可能使用了专有压缩）');
    }

    // 地理参考：Eprj_MapInfo → World File → .aux.xml
    let gt = null;
    if (mapInfoNode && mapInfoNode.data && mapInfoNode.dataSize >= 56 && mapInfoNode.data + mapInfoNode.dataSize <= buf.length) {
      gt = parseHfaMapInfoGt(buf.subarray(mapInfoNode.data, mapInfoNode.data + mapInfoNode.dataSize), imgW);
    }
    const sc = sidecars || new Map();
    if (!gt && sc.has('wld')) gt = parseWorldFile(await readText(sc.get('wld')));
    const auxInfo = sc.has('aux.xml') ? parseAuxXml(await readText(sc.get('aux.xml'))) : null;
    if (!gt && auxInfo && auxInfo.geoTransform) gt = auxInfo.geoTransform;

    const prjText = sc.has('prj') ? await readText(sc.get('prj')) : (peStringText || (auxInfo && auxInfo.srs) || null);
    let crsEntry = null;
    if (prjText && window.LEProj) {
      const c = window.LEProj.parse(prjText);
      if (c && c.ok) crsEntry = { crs: c, raw: prjText, label: c.name || 'ERDAS 投影' };
    }
    const geo = gt ? buildGeoFromAffine(gt, imgW, imgH, crsEntry, 'ERDAS IMAGINE HFA') : null;
    return {
      kind: 'erdas-img',
      bands: outBands,
      width: imgW,
      height: imgH,
      sourceWidth: imgW,
      sourceHeight: imgH,
      samplesPerPixel: outBands.length,
      colorizeSingle: outBands.length === 1 && firstDtype !== 'u8',
      geo: geo,
      warnings: [],
    };
  }

  /* --- 4. SRTM HGT（.hgt 与 .hgt.gz，大端 Int16）--- */
  async function decodeHgtRaster(file, opts) {
    let bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.length >= 2 && bytes[0] === 0x1F && bytes[1] === 0x8B) {
      bytes = await gunzipBytes(bytes);
    }
    const side = Math.round(Math.sqrt(bytes.byteLength / 2));
    if (!side || side * side * 2 > bytes.byteLength + 4) {
      throw new Error('HGT 文件大小不符合正方形高程网格（需为 N×N×2 字节）');
    }
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const maxSide = (opts && opts.maxSide) || 3601;
    const scale = Math.min(1, maxSide / side);
    const outSide = Math.max(2, Math.round(side * scale));
    const arr = new Float32Array(outSide * outSide);
    for (let j = 0; j < outSide; j++) {
      const sy = Math.min(side - 1, Math.floor((j + 0.5) * side / outSide));
      for (let i = 0; i < outSide; i++) {
        const sx = Math.min(side - 1, Math.floor((i + 0.5) * side / outSide));
        const h = dv.getInt16((sy * side + sx) * 2, false); // 大端字节序！
        arr[j * outSide + i] = h === -32768 ? NaN : h;
      }
    }
    const b = boundsFromFileName(file.name);
    if (!b) throw new Error('SRTM HGT 文件名需包含标准经纬度编号（如 N25E102.hgt）');
    const gt = [b.west, (b.east - b.west) / side, 0, b.north, 0, -(b.north - b.south) / side];
    const geo = buildGeoFromAffine(gt, side, side, null, 'SRTM HGT（' + b.source + '）');
    return {
      kind: 'hgt',
      bands: [arr],
      width: outSide,
      height: outSide,
      sourceWidth: side,
      sourceHeight: side,
      pxScaleX: outSide / side,
      pxScaleY: outSide / side,
      samplesPerPixel: 1,
      colorizeSingle: true,
      geo: geo,
      warnings: [],
    };
  }

  /* --- 5. Golden Software Surfer Grid（.grd：DSAA / DSBB / DSRB 三版本）--- */
  async function decodeSurferGrid(file, sidecars) {
    const buf = new Uint8Array(await file.arrayBuffer());
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const magic = asciiAt(buf, 0, 4);
    let nx = 0, ny = 0, xmin = 0, xmax = 0, ymin = 0, ymax = 0;
    let blank = 1.70141e38;
    let grid = null;

    if (magic === 'DSAA') {
      const tokens = new TextDecoder('utf-8', { fatal: false }).decode(buf).trim().split(/\s+/);
      nx = parseInt(tokens[1], 10); ny = parseInt(tokens[2], 10);
      xmin = Number(tokens[3]); xmax = Number(tokens[4]);
      ymin = Number(tokens[5]); ymax = Number(tokens[6]);
      grid = new Float32Array(nx * ny);
      for (let r = 0; r < ny; r++) {
        // Surfer 行序南→北，翻转成北→南
        const dstRow = ny - 1 - r;
        for (let c = 0; c < nx; c++) {
          const v = Number(tokens[9 + r * nx + c]);
          grid[dstRow * nx + c] = (!isFiniteNum(v) || v >= blank * 0.99) ? NaN : v;
        }
      }
    } else if (magic === 'DSBB') {
      nx = dv.getInt16(4, true); ny = dv.getInt16(6, true);
      xmin = dv.getFloat64(8, true); xmax = dv.getFloat64(16, true);
      ymin = dv.getFloat64(24, true); ymax = dv.getFloat64(32, true);
      grid = new Float32Array(nx * ny);
      let off = 56;
      for (let r = 0; r < ny; r++) {
        const dstRow = ny - 1 - r;
        for (let c = 0; c < nx; c++) {
          const v = dv.getFloat32(off, true); off += 4;
          grid[dstRow * nx + c] = (!isFiniteNum(v) || v >= blank * 0.99) ? NaN : v;
        }
      }
    } else if (magic === 'DSRB') {
      let p = 0;
      let dataOff = -1;
      while (p + 8 <= buf.length) {
        const tag = asciiAt(buf, p, 4);
        const sz = dv.getInt32(p + 4, true);
        p += 8;
        if (tag === 'GRID' && p + 72 <= buf.length) {
          ny = dv.getInt32(p, true);
          nx = dv.getInt32(p + 4, true);
          xmin = dv.getFloat64(p + 8, true);
          ymin = dv.getFloat64(p + 16, true);
          const xSize = dv.getFloat64(p + 24, true);
          const ySize = dv.getFloat64(p + 32, true);
          xmax = xmin + Math.max(1, nx - 1) * xSize;
          ymax = ymin + Math.max(1, ny - 1) * ySize;
          blank = dv.getFloat64(p + 64, true);
        } else if (tag === 'DATA') {
          dataOff = p;
        }
        p += Math.max(0, sz);
      }
      if (!nx || !ny || dataOff < 0) throw new Error('Surfer 7 (DSRB) 缺少 GRID/DATA 节');
      grid = new Float32Array(nx * ny);
      let off = dataOff;
      for (let r = 0; r < ny; r++) {
        const dstRow = ny - 1 - r;
        for (let c = 0; c < nx; c++) {
          const v = dv.getFloat64(off, true); off += 8;
          grid[dstRow * nx + c] = (!isFiniteNum(v) || v >= blank * 0.99) ? NaN : v;
        }
      }
    } else {
      throw new Error('不支持的 .grd 魔数：' + magic);
    }

    const prjText = (sidecars && sidecars.has('prj')) ? await readText(sidecars.get('prj')) : null;
    let crsEntry = null;
    if (prjText && window.LEProj) {
      const c = window.LEProj.parse(prjText);
      if (c && c.ok) crsEntry = { crs: c, raw: prjText, label: c.name || '.prj 投影' };
    }
    const gt = [xmin, (xmax - xmin) / nx, 0, ymax, 0, -(ymax - ymin) / ny];
    const geo = buildGeoFromAffine(gt, nx, ny, crsEntry, 'Surfer Grid（' + magic + '）');
    return {
      kind: 'surfer-grid',
      bands: [grid],
      width: nx,
      height: ny,
      sourceWidth: nx,
      sourceHeight: ny,
      samplesPerPixel: 1,
      colorizeSingle: true,
      geo: geo,
      warnings: [],
    };
  }

  /* --- 6. GDAL VRT 虚拟镶嵌栅格（.vrt）--- */
  async function importVrtRaster(le, file, name, sidecars, allFiles) {
    const text = await readText(file);
    const dsM = /<VRTDataset\b[^>]*rasterXSize=["'](\d+)["'][^>]*rasterYSize=["'](\d+)["']/i.exec(text);
    if (!dsM) throw new Error('VRT 文件缺少 VRTDataset 尺寸定义');
    const vrtW = parseInt(dsM[1], 10), vrtH = parseInt(dsM[2], 10);
    const auxInfo = parseAuxXml(text);
    if (!auxInfo.geoTransform) throw new Error('VRT 文件缺少 <GeoTransform>');
    const crsEntry = (auxInfo.srs && window.LEProj)
      ? (() => { const c = window.LEProj.parse(auxInfo.srs); return c && c.ok ? { crs: c, raw: auxInfo.srs, label: c.name || 'VRT SRS' } : null; })()
      : null;
    const geo = buildGeoFromAffine(auxInfo.geoTransform, vrtW, vrtH, crsEntry, 'GDAL VRT 虚拟栅格');

    // 收集同批次所有候选源文件
    const byName = new Map();
    for (const f of (allFiles || [])) {
      if (f && f.name) byName.set(f.name.toLowerCase(), f);
    }
    if (sidecars) sidecars.forEach((f) => { if (f && f.name) byName.set(f.name.toLowerCase(), f); });

    const srcRe = /<(?:SimpleSource|ComplexSource)\b[^>]*>([\s\S]*?)<\/(?:SimpleSource|ComplexSource)>/gi;
    const sources = [];
    const missing = new Set();
    let m;
    while ((m = srcRe.exec(text)) !== null) {
      const blk = m[1];
      const fnM = /<SourceFilename[^>]*>([\s\S]*?)<\/SourceFilename>/i.exec(blk);
      if (!fnM) continue;
      const base = fnM[1].trim().replace(/\\/g, '/').split('/').pop().toLowerCase();
      const dstM = /<DstRect\s+xOff=["']([^"']+)["']\s+yOff=["']([^"']+)["']\s+xSize=["']([^"']+)["']\s+ySize=["']([^"']+)["']/i.exec(blk);
      const f = byName.get(base);
      if (!f) { missing.add(base); continue; }
      sources.push({
        file: f,
        dst: dstM ? [Number(dstM[1]), Number(dstM[2]), Number(dstM[3]), Number(dstM[4])] : [0, 0, vrtW, vrtH],
      });
    }
    if (!sources.length) {
      throw new Error('VRT 缺少引用的源影像文件：' + Array.from(missing).join('、') + '（请把 .vrt 与源影像一起选中或以文件夹导入）');
    }

    // 超大 VRT（> 2048px）若引用的全是本地 GeoTIFF 子景，直接按多景高清流式原画无缝挂载（避免 1024/2048 降采糊图）
    if (Math.max(vrtW, vrtH) > 2048) {
      const uniqueFiles = [];
      const seenNames = new Set();
      let allTiff = true;
      for (const s of sources) {
        const fn = s.file.name.toLowerCase();
        if (seenNames.has(fn)) continue;
        seenNames.add(fn);
        const mg = sniffMagic(await readHead(s.file, 16));
        if (!isTiffMagic(mg)) { allTiff = false; break; }
        uniqueFiles.push(s.file);
      }
      if (allTiff && uniqueFiles.length) {
        const mounted = [];
        for (const f of uniqueFiles) {
          try {
            const r = await mountStreamingGeoTiff(le, f, null, baseNameOf(f.name), { format: 'vrt' });
            if (r) mounted.push(r);
          } catch (_) { /* 个别子景无法流式时跳过 */ }
        }
        if (mounted.length === uniqueFiles.length) {
          const first = mounted[0];
          first.claimedFiles = Array.from(seenNames);
          first.warnings = (first.warnings || []).concat(
            missing.size ? ['部分 VRT 源文件未选中：' + Array.from(missing).join('、')] : [],
            ['已将 VRT 引用的 ' + mounted.length + ' 景 GeoTIFF 升级为原生流式无缝镶嵌']
          );
          return first;
        }
      }
    }

    const scale = Math.min(1, 2048 / Math.max(vrtW, vrtH));
    const outW = Math.max(16, Math.round(vrtW * scale));
    const outH = Math.max(16, Math.round(vrtH * scale));
    const cv = document.createElement('canvas');
    cv.width = outW; cv.height = outH;
    const ctx = cv.getContext('2d');

    const drawn = new Set();
    for (const s of sources) {
      const key = s.file.name + '@' + s.dst.join(',');
      if (drawn.has(key)) continue;
      drawn.add(key);
      const head = await readHead(s.file, 16);
      const mg = sniffMagic(head);
      let imgEl = null;
      if (isBrowserImageMagic(mg)) {
        imgEl = await bytesToHtmlImage(new Uint8Array(await s.file.arrayBuffer()));
      } else if (isTiffMagic(mg)) {
        const sub = await decodeGeoTiffToRaster(s.file, null, { maxSide: 1024 });
        const scv = document.createElement('canvas');
        scv.width = sub.width; scv.height = sub.height;
        const sctx = scv.getContext('2d');
        const sd = sctx.createImageData(sub.width, sub.height);
        const sts = sub.bands.slice(0, 3).map((b) => stretchBand(b, sub.nodata));
        const useRgb = sub.bands.length >= 3;
        for (let k = 0; k < sub.width * sub.height; k++) {
          const o = k * 4;
          const v0 = sub.bands[0][k];
          if (isNoData(v0, sub.nodata)) { sd.data[o + 3] = 0; continue; }
          const n0 = clamp((v0 - sts[0].min) / (sts[0].max - sts[0].min), 0, 1);
          if (useRgb) {
            sd.data[o] = Math.round(n0 * 255);
            sd.data[o + 1] = Math.round(clamp((sub.bands[1][k] - sts[1].min) / (sts[1].max - sts[1].min), 0, 1) * 255);
            sd.data[o + 2] = Math.round(clamp((sub.bands[2][k] - sts[2].min) / (sts[2].max - sts[2].min), 0, 1) * 255);
          } else {
            const g = Math.round(n0 * 255);
            sd.data[o] = g; sd.data[o + 1] = g; sd.data[o + 2] = g;
          }
          sd.data[o + 3] = 255;
        }
        sctx.putImageData(sd, 0, 0);
        imgEl = scv;
      }
      if (imgEl) {
        ctx.drawImage(imgEl, s.dst[0] * scale, s.dst[1] * scale, s.dst[2] * scale, s.dst[3] * scale);
      }
    }
    const imgData = ctx.getImageData(0, 0, outW, outH);
    return renderRasterToLayer(le, {
      kind: 'vrt',
      rgbaDirect: imgData.data,
      width: outW,
      height: outH,
      sourceWidth: vrtW,
      sourceHeight: vrtH,
      pxScaleX: outW / vrtW,
      pxScaleY: outH / vrtH,
      geo: geo,
      warnings: missing.size ? ['部分 VRT 源文件未选中：' + Array.from(missing).join('、')] : [],
    }, { name: name, format: 'vrt' });
  }

  /** 提取普通地理配准图像（PNG/JPG/WebP/BMP/GIF）的地理参考对象。 */
  async function resolveWorldImageGeo(file, srcW, srcH, sidecars) {
    const sc = sidecars || new Map();
    const wldText = sc.has('wld') ? await readText(sc.get('wld')) : null;
    const auxText = sc.has('aux.xml') ? await readText(sc.get('aux.xml')) : (sc.has('aux') ? await readText(sc.get('aux')) : null);
    const auxInfo = auxText ? parseAuxXml(auxText) : null;
    const tabText = sc.has('tab') ? await readText(sc.get('tab')) : null;
    const mapText = sc.has('map') ? await readText(sc.get('map')) : null;
    const prjText = sc.has('prj') ? await readText(sc.get('prj')) : null;

    let gt = null, sourceLabel = null, extraCrs = null;
    if (wldText) { gt = parseWorldFile(wldText); sourceLabel = 'World File（.jgw/.pgw/.wld）'; }
    if (!gt && auxInfo && auxInfo.geoTransform) { gt = auxInfo.geoTransform; sourceLabel = 'PAM .aux.xml'; }
    if (!gt && tabText) {
      const tab = parseMapInfoTab(tabText);
      if (tab) { gt = tab.geoTransform; sourceLabel = tab.source; extraCrs = tab.crsText; }
    }
    if (!gt && mapText) {
      const mp = parseOziMap(mapText, srcW, srcH);
      if (mp) { gt = mp.geoTransform; sourceLabel = mp.source; extraCrs = mp.crsText; }
    }
    if (!gt) {
      const nb = boundsFromFileName(file.name);
      if (nb) {
        gt = [nb.west, (nb.east - nb.west) / srcW, 0, nb.north, 0, -(nb.north - nb.south) / srcH];
        sourceLabel = nb.source;
      }
    }

    let geo = null;
    if (gt) {
      const crsDef = prjText || (auxInfo && auxInfo.srs) || extraCrs || null;
      let crsEntry = null;
      if (crsDef && window.LEProj) {
        const c = window.LEProj.parse(crsDef);
        if (c && c.ok) crsEntry = { crs: c, raw: crsDef, label: c.name || '自定义投影' };
      }
      geo = buildGeoFromAffine(gt, srcW, srcH, crsEntry, sourceLabel);
    }
    if (!geo && window.LERpc && (sc.has('rpb') || sc.has('rpc'))) {
      const rpcText = await readText(sc.get('rpb') || sc.get('rpc'));
      const rpc = window.LERpc.parse(rpcText);
      if (rpc) {
        const fp = window.LERpc.footprint(rpc, srcW, srcH);
        if (fp) {
          geo = {
            mode: 'rpc', west: fp.west, south: fp.south, east: fp.east, north: fp.north, rpc,
            crsInfo: { source: 'RPC（旁挂）', wkt: null, epsg: 4326, geographic: true, applied: false },
            source: 'RPC 旁挂定位',
          };
        }
      }
    }
    if (!geo) {
      throw new Error(
        '该图片缺少地理配准信息。请一并选择同名配准文件（如 .jgw / .pgw / .wld / .tab / .map / .aux.xml 及 .prj）'
      );
    }
    if (geo.invalidDegrees) {
      throw new Error(
        '栅格坐标超出经纬度范围（' +
        geo.rawBounds.map((v) => Math.round(v)).join(', ') +
        '），缺少有效的投影坐标系定义（请补充同名 .prj 或 .aux.xml 文件）'
      );
    }
    return geo;
  }

  /**
   * 普通高分辨率配准图像（PNG/JPG/WebP/BMP）直出多级瓦片挂载：
   * 突破 2048/4096 上限，直接利用浏览器解码后的完整原图按视口硬件切片至 1:1 原始像素。
   */
  async function mountWorldImageTiled(le, file, sidecars, name, formatTag) {
    const img = await bytesToHtmlImage(new Uint8Array(await file.arrayBuffer()));
    const srcW = img.naturalWidth || img.width;
    const srcH = img.naturalHeight || img.height;
    if (!srcW || !srcH || (srcW === 1 && srcH === 1 && file.size > 1024)) {
      throw new Error('图像解码失败：' + file.name);
    }
    const geo = await resolveWorldImageGeo(file, srcW, srcH, sidecars);
    const directGeo = geo.mode === 'affine' && !geo.projected && !geo.rotated;

    // 极小直配图（<= 1024）直接快速回退 renderRasterToLayer
    if (directGeo && srcW <= 1024 && srcH <= 1024) {
      const cv = document.createElement('canvas');
      cv.width = srcW; cv.height = srcH;
      const ctx = cv.getContext('2d');
      ctx.drawImage(img, 0, 0, srcW, srcH);
      const data = ctx.getImageData(0, 0, srcW, srcH).data;
      return renderRasterToLayer(le, {
        kind: 'world-image', rgbaDirect: data, width: srcW, height: srcH,
        sourceWidth: srcW, sourceHeight: srcH, geo, warnings: [],
      }, { name, format: formatTag || 'world-image', forceSingleTile: true });
    }

    // 轻量概览（<= 512px）用于检测旋转黑边并可选拟合斜边羽化，同时作为高空抗锯齿垫底
    const ovScale = Math.min(1, 512 / Math.max(srcW, srcH));
    const ovW = Math.max(16, Math.round(srcW * ovScale));
    const ovH = Math.max(16, Math.round(srcH * ovScale));
    const ovCv = document.createElement('canvas');
    ovCv.width = ovW; ovCv.height = ovH;
    const ovCtx = ovCv.getContext('2d');
    ovCtx.imageSmoothingEnabled = true;
    ovCtx.imageSmoothingQuality = 'high';
    ovCtx.drawImage(img, 0, 0, ovW, ovH);
    const ovData = ovCtx.getImageData(0, 0, ovW, ovH).data;

    let hasTransparentAlpha = false;
    let zeroCorners = 0;
    const cornerIdx = [0, ovW - 1, (ovH - 1) * ovW, ovW * ovH - 1];
    for (const idx of cornerIdx) {
      const o = idx * 4;
      if (ovData[o + 3] < 250) hasTransparentAlpha = true;
      if (ovData[o] === 0 && ovData[o + 1] === 0 && ovData[o + 2] === 0) zeroCorners++;
    }
    const zeroAsTransparent = !hasTransparentAlpha && zeroCorners >= 3;
    let edgeModel = null;
    if (zeroAsTransparent && ovW >= 32 && ovH >= 32) {
      const rB = new Uint8Array(ovW * ovH), gB = new Uint8Array(ovW * ovH), bB = new Uint8Array(ovW * ovH);
      for (let i = 0; i < ovW * ovH; i++) {
        rB[i] = ovData[i * 4]; gB[i] = ovData[i * 4 + 1]; bB[i] = ovData[i * 4 + 2];
      }
      try {
        edgeModel = await fitRotatedFootprintEdges({ width: ovW, height: ovH, bands: [rB, gB, bB] }, srcW, srcH, null);
      } catch (_) { edgeModel = null; }
    }

    const TILE = 256;
    const tilingScheme = directGeo ? new C.GeographicTilingScheme() : new C.WebMercatorTilingScheme();
    const lonSpan = Math.max(1e-12, geo.east - geo.west);
    const latSpan = Math.max(1e-12, geo.north - geo.south);
    const degPerPx = Math.min(lonSpan / Math.max(1, srcW), latSpan / Math.max(1, srcH));
    const baseDegPerPx = directGeo ? (180 / 256) : (360 / 256);
    const maxLevel = clamp(Math.ceil(Math.log2(baseDegPerPx / Math.max(1e-9, degPerPx))) + 1, 8, 21);

    function lonLatToSrcPx(lon, lat) {
      if (directGeo) {
        return [((lon - geo.west) / lonSpan) * srcW - 0.5, ((geo.north - lat) / latSpan) * srcH - 0.5];
      }
      if (geo.mode === 'rpc') {
        const p = window.LERpc.forward(geo.rpc, lon, lat, 0);
        return p ? [p.x - 0.5, p.y - 0.5] : null;
      }
      const p = geo.toPixel(lon, lat);
      return p ? [p[0] - 0.5, p[1] - 0.5] : null;
    }

    // 复用临时子画布避免投影重采样高频分配
    const scratchCv = document.createElement('canvas');
    const scratchCtx = scratchCv.getContext('2d', { willReadFrequently: true });
    let removed = false;

    async function fetchImgTile(x, y, zLevel) {
      if (removed) return blankTileCanvas();
      const rect = tilingScheme.tileXYToRectangle(x, y, zLevel);
      const tW = C.Math.toDegrees(rect.west), tS = C.Math.toDegrees(rect.south);
      const tE = C.Math.toDegrees(rect.east), tN = C.Math.toDegrees(rect.north);
      if (tE <= geo.west || tW >= geo.east || tN <= geo.south || tS >= geo.north) return blankTileCanvas();

      const cv = document.createElement('canvas');
      cv.width = TILE; cv.height = TILE;
      const ctx = cv.getContext('2d');
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';

      if (directGeo) {
        // 硬件加速原生 drawImage 直接切取原图精确子区域（支持 8K/12K+ 零降采样！）
        const cW = Math.max(tW, geo.west), cE = Math.min(tE, geo.east);
        const cS = Math.max(tS, geo.south), cN = Math.min(tN, geo.north);
        const sx0 = ((cW - geo.west) / lonSpan) * srcW;
        const sx1 = ((cE - geo.west) / lonSpan) * srcW;
        const sy0 = ((geo.north - cN) / latSpan) * srcH;
        const sy1 = ((geo.north - cS) / latSpan) * srcH;
        const dx0 = ((cW - tW) / (tE - tW)) * TILE;
        const dx1 = ((cE - tW) / (tE - tW)) * TILE;
        const dy0 = ((tN - cN) / (tN - tS)) * TILE;
        const dy1 = ((tN - cS) / (tN - tS)) * TILE;
        const sw = sx1 - sx0, sh = sy1 - sy0, dw = dx1 - dx0, dh = dy1 - dy0;
        if (sw <= 0 || sh <= 0 || dw <= 0 || dh <= 0) return cv;
        // 极远景缩放比大时优先走高质量概览避免一次绘制超大整图掉帧
        if (Math.max(sw / dw, sh / dh) > 6 && ovW < srcW) {
          ctx.drawImage(ovCv, sx0 * ovScale, sy0 * ovScale, sw * ovScale, sh * ovScale, dx0, dy0, dw, dh);
        } else {
          ctx.drawImage(img, sx0, sy0, sw, sh, dx0, dy0, dw, dh);
        }
        if (edgeModel || zeroAsTransparent) {
          const id = ctx.getImageData(0, 0, TILE, TILE);
          const d = id.data;
          for (let j = 0; j < TILE; j++) {
            const lat = tN - ((j + 0.5) / TILE) * (tN - tS);
            const sy = ((geo.north - lat) / latSpan) * srcH - 0.5;
            for (let i = 0; i < TILE; i++) {
              const o = (j * TILE + i) << 2;
              if (d[o + 3] === 0) continue;
              if (zeroAsTransparent && d[o] === 0 && d[o + 1] === 0 && d[o + 2] === 0) { d[o + 3] = 0; continue; }
              if (edgeModel) {
                const lon = tW + ((i + 0.5) / TILE) * (tE - tW);
                const sx = ((lon - geo.west) / lonSpan) * srcW - 0.5;
                const eA = evalEdgeAlpha(edgeModel, sx, sy);
                if (eA < 255) d[o + 3] = Math.round((d[o + 3] * eA) / 255);
              }
            }
          }
          ctx.putImageData(id, 0, 0);
        }
        return cv;
      }

      // 投影 / 旋转 / RPC 配准大图：仅截取当前瓦片命中的原图局部窗口做双线性重采样
      const cW = Math.max(tW, geo.west), cE = Math.min(tE, geo.east);
      const cS = Math.max(tS, geo.south), cN = Math.min(tN, geo.north);
      const corners = [
        lonLatToSrcPx(cW, cN), lonLatToSrcPx(cE, cN),
        lonLatToSrcPx(cW, cS), lonLatToSrcPx(cE, cS),
      ].filter(Boolean);
      if (!corners.length) return cv;
      let sxMin = Infinity, sxMax = -Infinity, syMin = Infinity, syMax = -Infinity;
      for (const [px, py] of corners) {
        if (px < sxMin) sxMin = px;
        if (px > sxMax) sxMax = px;
        if (py < syMin) syMin = py;
        if (py > syMax) syMax = py;
      }
      const spanX = Math.max(1, sxMax - sxMin);
      const spanY = Math.max(1, syMax - syMin);
      // 把局部源窗口抽样至 <= 512px（近景自然为 1:1 原生分辨率，远景自带高质量抗锯齿缩放）
      const winX0 = clamp(Math.floor(sxMin) - 2, 0, srcW - 1);
      const winY0 = clamp(Math.floor(syMin) - 2, 0, srcH - 1);
      const winX1 = clamp(Math.ceil(sxMax) + 2, winX0 + 1, srcW);
      const winY1 = clamp(Math.ceil(syMax) + 2, winY0 + 1, srcH);
      const winW = winX1 - winX0, winH = winY1 - winY0;
      const winScale = Math.min(1, 512 / Math.max(winW, winH));
      const bufW = Math.max(2, Math.round(winW * winScale));
      const bufH = Math.max(2, Math.round(winH * winScale));
      scratchCv.width = bufW; scratchCv.height = bufH;
      scratchCtx.imageSmoothingEnabled = true;
      scratchCtx.imageSmoothingQuality = 'high';
      scratchCtx.clearRect(0, 0, bufW, bufH);
      if (Math.max(spanX, spanY) > 2048 && ovW < srcW) {
        scratchCtx.drawImage(ovCv, winX0 * ovScale, winY0 * ovScale, winW * ovScale, winH * ovScale, 0, 0, bufW, bufH);
      } else {
        scratchCtx.drawImage(img, winX0, winY0, winW, winH, 0, 0, bufW, bufH);
      }
      const sData = scratchCtx.getImageData(0, 0, bufW, bufH).data;
      const imgData = ctx.createImageData(TILE, TILE);
      const dst = imgData.data;
      const maxBX = bufW - 1, maxBY = bufH - 1;
      for (let j = 0; j < TILE; j++) {
        const lat = tN - ((j + 0.5) / TILE) * (tN - tS);
        if (lat < geo.south || lat > geo.north) continue;
        const dRow = j * TILE;
        for (let i = 0; i < TILE; i++) {
          const lon = tW + ((i + 0.5) / TILE) * (tE - tW);
          if (lon < geo.west || lon > geo.east) continue;
          const sp = lonLatToSrcPx(lon, lat);
          if (!sp) continue;
          const sx = sp[0], sy = sp[1];
          if (sx < -0.5 || sy < -0.5 || sx > srcW - 0.5 || sy > srcH - 0.5) continue;
          const eA = edgeModel ? evalEdgeAlpha(edgeModel, sx, sy) : 255;
          if (eA <= 0) continue;
          const bx = (sx - winX0 + 0.5) * (bufW / winW) - 0.5;
          const by = (sy - winY0 + 0.5) * (bufH / winH) - 0.5;
          if (bx < -0.5 || by < -0.5 || bx > bufW - 0.5 || by > bufH - 0.5) continue;
          const x0 = clamp(Math.floor(bx), 0, maxBX), y0 = clamp(Math.floor(by), 0, maxBY);
          const x1 = Math.min(maxBX, x0 + 1), y1 = Math.min(maxBY, y0 + 1);
          const fx = clamp(bx - x0, 0, 1), fy = clamp(by - y0, 0, 1);
          const i00 = (y0 * bufW + x0) << 2, i10 = (y0 * bufW + x1) << 2;
          const i01 = (y1 * bufW + x0) << 2, i11 = (y1 * bufW + x1) << 2;
          const w00 = (1 - fx) * (1 - fy), w10 = fx * (1 - fy), w01 = (1 - fx) * fy, w11 = fx * fy;
          const r = sData[i00] * w00 + sData[i10] * w10 + sData[i01] * w01 + sData[i11] * w11;
          const g = sData[i00 + 1] * w00 + sData[i10 + 1] * w10 + sData[i01 + 1] * w01 + sData[i11 + 1] * w11;
          const b = sData[i00 + 2] * w00 + sData[i10 + 2] * w10 + sData[i01 + 2] * w01 + sData[i11 + 2] * w11;
          const a = sData[i00 + 3] * w00 + sData[i10 + 3] * w10 + sData[i01 + 3] * w01 + sData[i11 + 3] * w11;
          if (a < 4 || (zeroAsTransparent && r < 1 && g < 1 && b < 1)) continue;
          const dIdx = (dRow + i) << 2;
          dst[dIdx] = Math.round(r);
          dst[dIdx + 1] = Math.round(g);
          dst[dIdx + 2] = Math.round(b);
          dst[dIdx + 3] = Math.round((a * eA) / 255);
        }
      }
      ctx.putImageData(imgData, 0, 0);
      return cv;
    }

    const crsBase = (geo.crsInfo && geo.crsInfo.source) ? geo.crsInfo.source : 'WGS84';
    const tags = ['原画多级瓦片 ' + srcW + '×' + srcH];
    if (edgeModel) tags.push('去彩边羽化');
    const res = registerTileLayer(le, {
      name: name,
      geographic: directGeo,
      tilingScheme: tilingScheme,
      bounds: [geo.west, geo.south, geo.east, geo.north],
      minLevel: 0,
      maxLevel: maxLevel,
      tileWidth: TILE,
      tileHeight: TILE,
      tileCount: srcW * srcH,
      format: formatTag || 'world-image',
      crsLabel: crsBase + '（' + tags.join(' · ') + '）',
      fetchTile: fetchImgTile,
      onRemove: () => { removed = true; },
    });
    res.kind = 'raster';
    res.count = srcW * srcH;
    res.crsInfo = geo.crsInfo || res.crsInfo;
    return res;
  }

  /* --- 7. 普通地理配准图像（PNG / JPG / WebP / BMP / GIF + WorldFile / .aux.xml / .tab / .map）--- */
  async function decodeWorldImage(file, sidecars) {
    const img = await bytesToHtmlImage(new Uint8Array(await file.arrayBuffer()));
    const srcW = img.naturalWidth || img.width;
    const srcH = img.naturalHeight || img.height;
    if (!srcW || !srcH || (srcW === 1 && srcH === 1 && file.size > 1024)) {
      throw new Error('图像解码失败：' + file.name);
    }
    const geo = await resolveWorldImageGeo(file, srcW, srcH, sidecars);

    const scale = Math.min(1, 4096 / Math.max(srcW, srcH));
    const outW = Math.max(1, Math.round(srcW * scale));
    const outH = Math.max(1, Math.round(srcH * scale));
    const cv = document.createElement('canvas');
    cv.width = outW; cv.height = outH;
    const ctx = cv.getContext('2d');
    ctx.drawImage(img, 0, 0, outW, outH);
    const imgData = ctx.getImageData(0, 0, outW, outH);

    // 同时拆出 R/G/B 波段以兼容数据仓库切片
    const nPx = outW * outH;
    const r = new Uint8Array(nPx), g = new Uint8Array(nPx), b = new Uint8Array(nPx);
    for (let i = 0; i < nPx; i++) {
      r[i] = imgData.data[i * 4];
      g[i] = imgData.data[i * 4 + 1];
      b[i] = imgData.data[i * 4 + 2];
    }
    return {
      kind: 'world-image',
      bands: [r, g, b],
      rgbaDirect: imgData.data,
      width: outW,
      height: outH,
      sourceWidth: srcW,
      sourceHeight: srcH,
      pxScaleX: outW / srcW,
      pxScaleY: outH / srcH,
      samplesPerPixel: 4,
      geo: geo,
      warnings: [],
    };
  }

  /* --- 8. GeoJP2 / GMLJP2 元数据探测与尝试解码 --- */
  async function importJp2Raster(le, file, name, sidecars) {
    const head = new Uint8Array(await file.slice(0, Math.min(file.size, 65536)).arrayBuffer());
    const dv = new DataView(head.buffer, head.byteOffset, head.byteLength);
    let jp2W = 0, jp2H = 0, jp2Bands = 0;
    let embeddedTiff = null;
    let p = 0;
    while (p + 8 <= head.length) {
      let len = dv.getUint32(p, false);
      const type = asciiAt(head, p + 4, 4);
      let hdrSz = 8;
      if (len === 1 && p + 16 <= head.length) {
        len = dv.getUint32(p + 12, false);
        hdrSz = 16;
      } else if (len === 0) {
        len = head.length - p;
      }
      if (len < hdrSz) break;
      if (type === 'jp2h') {
        // 深入扫描 ihdr
        let q = p + hdrSz;
        const end = Math.min(head.length, p + len);
        while (q + 8 <= end) {
          const slen = dv.getUint32(q, false);
          const stype = asciiAt(head, q + 4, 4);
          if (stype === 'ihdr' && q + 22 <= end) {
            jp2H = dv.getUint32(q + 8, false);
            jp2W = dv.getUint32(q + 12, false);
            jp2Bands = dv.getUint16(q + 16, false);
          }
          if (slen < 8) break;
          q += slen;
        }
      } else if (type === 'uuid' && p + hdrSz + 16 < head.length) {
        // GeoJP2 UUID: B1 4B F8 BD 08 3D 4B 43 A5 AE 8C D7 D5 A6 CE 03
        if (head[p + hdrSz] === 0xB1 && head[p + hdrSz + 1] === 0x4B && head[p + hdrSz + 2] === 0xF8) {
          embeddedTiff = head.slice(p + hdrSz + 16, Math.min(head.length, p + len));
        }
      }
      p += len;
    }

    // 尝试浏览器原生解码（若支持则结合 GeoJP2 或旁挂 World File 上球）
    try {
      const img = await bytesToHtmlImage(new Uint8Array(await file.arrayBuffer()));
      if (img && img.width > 1 && img.height > 1) {
        return await renderRasterToLayer(le, await decodeWorldImage(file, sidecars), { name, format: 'jp2' });
      }
    } catch (_) { /* Chromium 不原生支持 JP2 像素流 */ }

    const dimMsg = jp2W && jp2H ? ('（已识别尺寸 ' + jp2W + '×' + jp2H + '，' + jp2Bands + ' 波段' + (embeddedTiff ? '，含 GeoJP2 地理信息' : '') + '）') : '';
    throw new Error('检测到 JPEG2000（.jp2）影像' + dimMsg + '，但当前浏览器离线内核不支持直接解码 JP2 小波码流，建议先用 QGIS/GDAL 另存为 GeoTIFF（.tif）后导入');
  }

  /* --- 9. 整文件夹批量数据集探测（XYZ/TMS 瓦片目录 & ArcGIS Bundle 目录）--- */
  function detectBatchDataset(files) {
    const list = Array.from(files || []);
    if (list.length < 2) return null;

    // A) ArcGIS Compact Cache 目录（含 .bundle 文件）
    const bundleFiles = list.filter((f) => /(?:^|\/)l\d+\/r[0-9a-f]+c[0-9a-f]+\.bundle$/i.test(dirAndFile(f).full));
    if (bundleFiles.length) {
      const byLower = new Map();
      for (const f of list) byLower.set(dirAndFile(f).full.toLowerCase(), f);
      const rootName = dirAndFile(bundleFiles[0]).full.split('/')[0] || 'ArcGIS 切片目录';
      return {
        kind: 'arcgis-dir',
        name: rootName,
        consumeAll: true,
        importFn: (le) => mountArcGisBundleCache(le, {
          listNames: () => Array.from(byLower.keys()),
          readBytes: async (ln) => new Uint8Array(await byLower.get(ln).arrayBuffer()),
          readText: async (ln) => readText(byLower.get(ln)),
        }, rootName, 'tpk'),
      };
    }

    // B) XYZ / TMS 瓦片目录（>=2 张符合 z/x/y.(png|jpg|jpeg|webp)）
    const tileRe = /(?:^|\/)(\d+)\/(\d+)\/(\d+)\.(png|jpg|jpeg|webp)$/i;
    const tileMap = new Map();
    const consumed = new Set();
    let minZ = Infinity, maxZ = -Infinity, rootName = '本地瓦片目录';
    let metaFile = null, tmrFile = null;

    for (const f of list) {
      const info = dirAndFile(f);
      const lower = info.full.toLowerCase();
      const m = tileRe.exec(lower);
      if (m) {
        const z = parseInt(m[1], 10), x = parseInt(m[2], 10), y = parseInt(m[3], 10);
        if (z <= 24) {
          tileMap.set(z + '/' + x + '/' + y, f);
          consumed.add(f);
          if (z < minZ) minZ = z;
          if (z > maxZ) maxZ = z;
          if (info.dir) rootName = info.full.split('/')[0] || rootName;
        }
      } else if (/(?:^|\/)(?:metadata|imagery|layer)\.json$/i.test(lower)) {
        metaFile = f;
        consumed.add(f);
      } else if (/(?:^|\/)tilemapresource\.xml$/i.test(lower)) {
        tmrFile = f;
        consumed.add(f);
      }
    }

    if (tileMap.size >= 2) {
      return {
        kind: 'xyz-dir',
        name: rootName,
        consumed: consumed,
        importFn: async (le) => {
          let isTms = false, geographic = false, bounds = null;
          if (metaFile) {
            try {
              const mj = JSON.parse(await readText(metaFile));
              if (/^tms$/i.test(String(mj.scheme || ''))) isTms = true;
              if (/4326|4490|geographic/i.test(String(mj.crs || mj.scheme || ''))) geographic = true;
              if (Array.isArray(mj.bounds) && mj.bounds.length === 4) bounds = mj.bounds.map(Number);
            } catch (_) { /* ignore */ }
          }
          if (tmrFile) {
            try {
              const txt = await readText(tmrFile);
              isTms = true;
              if (/4326|geodetic/i.test(txt)) geographic = true;
              const bb = /<BoundingBox\s+minx=["']([^"']+)["']\s+miny=["']([^"']+)["']\s+maxx=["']([^"']+)["']\s+maxy=["']([^"']+)["']/i.exec(txt);
              if (bb) bounds = [Number(bb[1]), Number(bb[2]), Number(bb[3]), Number(bb[4])];
            } catch (_) { /* ignore */ }
          }
          if (!bounds) {
            let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
            for (const k of tileMap.keys()) {
              const p = k.split('/').map(Number);
              if (p[0] !== maxZ) continue;
              minX = Math.min(minX, p[1]); maxX = Math.max(maxX, p[1]);
              minY = Math.min(minY, p[2]); maxY = Math.max(maxY, p[2]);
            }
            if (isFiniteNum(minX)) bounds = tileBoundsFromZXY(minX, maxX, minY, maxY, maxZ, geographic, isTms);
          }
          return registerTileLayer(le, {
            name: rootName + '（z' + minZ + '–' + maxZ + '）',
            geographic: geographic,
            bounds: bounds,
            minLevel: minZ,
            maxLevel: maxZ,
            tileCount: tileMap.size,
            format: 'tiles',
            crsLabel: (geographic ? 'EPSG:4326' : 'EPSG:3857') + '（本地 ' + (isTms ? 'TMS' : 'XYZ') + ' 目录）',
            fetchTile: async (x, y, level) => {
              const qy = isTms ? ((1 << level) - 1 - y) : y;
              const f = tileMap.get(level + '/' + x + '/' + qy);
              if (!f) return blankTileCanvas();
              return bytesToHtmlImage(new Uint8Array(await f.arrayBuffer()));
            },
          });
        },
      };
    }
    return null;
  }

  /* ================================================================== *
   * 统一判断与分发入口（供 import-pipeline / vault / importers 共享）
   * ================================================================== */

  function canHandleExt(ext, fileName) {
    const e = String(ext || '').toLowerCase();
    if (IMAGERY_EXT.has(e) || PACKAGE_EXT.has(e)) return true;
    if (/\.hgt\.gz$/i.test(String(fileName || ''))) return true;
    return false;
  }

  async function canHandleGroup(group) {
    if (!group || !group.primary) return false;
    const name = group.primary.name || '';
    const ext = extOf(name);
    // .gpkg 已由 import-pipeline 单独按 inspectSqlite 分流矢量/栅格，这里不抢走纯矢量 .gpkg
    if (ext === 'gpkg') return false;
    if (canHandleExt(ext, name)) return true;
    if (group.sidecars && (group.sidecars.has('hdr') || group.sidecars.has('wld') || group.sidecars.has('rpb') || group.sidecars.has('rpc'))) {
      return true;
    }
    // 未知扩展名：按真实头部魔数嗅探
    try {
      const magic = sniffMagic(await readHead(group.primary, 64));
      if (isTiffMagic(magic) || magic === 'sqlite' || magic === 'zip' || magic === 'pmtiles-v3' ||
          magic === 'erdas-hfa' || magic === 'pek-bin' || magic === 'surfer-ascii' ||
          magic === 'surfer-6' || magic === 'surfer-7' || isBrowserImageMagic(magic) || magic === 'jp2') {
        return true;
      }
    } catch (_) { /* ignore */ }
    return false;
  }

  /**
   * 统一导入一个影像 / 瓦片包分组。
   */
  async function importGroup(le, group, opts) {
    opts = opts || {};
    const file = group.primary;
    const name = group.name || baseNameOf(file.name);
    const ext = extOf(file.name);
    const sc = group.sidecars || new Map();
    const head = await readHead(file, 64);
    const magic = sniffMagic(head);
    const formatTag = ext === 'pek' ? 'pek' : null;

    // 1) 多版本 GeoTIFF / BigTIFF（大图自动启用原生 1:1 流式多级瓦片引擎，小图/特殊色彩平滑回退单图）
    if (isTiffMagic(magic) || ext === 'tif' || ext === 'tiff' || ext === 'gtiff') {
      try {
        const streamed = await mountStreamingGeoTiff(le, file, sc, name, Object.assign({}, opts, { format: formatTag || 'raster' }));
        if (streamed) return streamed;
      } catch (_) { /* 流式引擎不适用或解析失败时无缝回退标准解码 */ }
      const src = await decodeGeoTiffToRaster(file, sc, opts);
      return renderRasterToLayer(le, src, { name: name, format: formatTag || 'raster' });
    }

    // 2) SQLite 容器（MBTiles / GeoPackage 栅格 / RMaps / SQLite 内核 .pek）
    if (magic === 'sqlite') {
      return importSqliteImagery(le, file, name, formatTag || (ext === 'mbtiles' ? 'mbtiles' : (ext === 'gpkg' ? 'gpkg-tiles' : 'sqlitedb')));
    }

    // 3) ZIP 归档容器（.tpk V1 / .tpkx V2 / ZIP-XYZ / ZIP 内核 .pek / .pak / .pkg / .zip）
    if (magic === 'zip') {
      return importZipOrPackage(le, file, name, formatTag || (ext === 'tpkx' ? 'tpkx' : (ext === 'tpk' ? 'tpk' : 'zip-tiles')));
    }

    // 4) PMTiles v3 单文件瓦片包
    if (magic === 'pmtiles-v3' || ext === 'pmtiles') {
      return importPmtiles(le, file, name, formatTag || 'pmtiles');
    }

    // 5) 显式 PEK 二进制金字塔包（PEK1/PEK2/PEKP）
    if (magic === 'pek-bin') {
      return importPekBinary(le, file, name);
    }

    // 6) ERDAS IMAGINE HFA（.img，魔数 EHFA_HEADER_TAG；大图自动启用零全量内存流式多级瓦片引擎）
    if (magic === 'erdas-hfa') {
      try {
        const streamedHfa = await mountStreamingErdasHfa(le, file, sc, name, formatTag || 'erdas-img');
        if (streamedHfa) return streamedHfa;
      } catch (_) { /* 流式引擎不适用时回退标准解码 */ }
      const src = await decodeErdasHfa(file, sc, opts);
      return renderRasterToLayer(le, src, { name: name, format: formatTag || 'erdas-img' });
    }

    // 7) ENVI 或 Esri BIL/BIP/BSQ/FLT（带旁挂 .hdr；超大文件自动启用按需流式多级瓦片引擎）
    if (sc.has('hdr')) {
      const hdrText = await readText(sc.get('hdr'));
      const isEnvi = /^\s*ENVI\b/i.test(hdrText || '');
      const meta = isEnvi
        ? await parseEnviMeta(file, hdrText, sc)
        : await parseEsriMeta(file, hdrText, sc);
      const isLarge = meta.width > 2048 || meta.height > 2048 || (file.size || 0) > 64 * 1024 * 1024;
      if (isLarge && meta.geo && meta.geo.mode === 'affine' && !meta.geo.invalidDegrees) {
        return mountStreamingRawRaster(le, file, meta, name, formatTag || meta.kind);
      }
      const src = isEnvi
        ? await decodeEnviRaster(file, hdrText, sc, opts)
        : await decodeEsriRawRaster(file, hdrText, sc, opts);
      return renderRasterToLayer(le, src, { name: name, format: formatTag || meta.kind });
    }

    // 8) SRTM HGT（.hgt / .hgt.gz）
    if (ext === 'hgt' || /\.hgt\.gz$/i.test(file.name)) {
      const src = await decodeHgtRaster(file, opts);
      return renderRasterToLayer(le, src, { name: name, format: 'hgt' });
    }

    // 9) Surfer Grid 多版本（.grd：DSAA / DSBB / DSRB）
    if (magic === 'surfer-ascii' || magic === 'surfer-6' || magic === 'surfer-7' || ext === 'grd') {
      const src = await decodeSurferGrid(file, sc);
      return renderRasterToLayer(le, src, { name: name, format: 'surfer-grid' });
    }

    // 10) GDAL VRT 虚拟栅格
    if (ext === 'vrt') {
      return importVrtRaster(le, file, name, sc, opts.allFiles);
    }

    // 11) JPEG2000（.jp2 / .j2k）
    if (magic === 'jp2' || ext === 'jp2' || ext === 'j2k') {
      return importJp2Raster(le, file, name, sc);
    }

    // 12) 普通地理配准图像（PNG / JPEG / WebP / BMP / GIF + World File / .aux.xml / .tab / .map）
    if (isBrowserImageMagic(magic) || ext === 'png' || ext === 'jpg' || ext === 'jpeg' || ext === 'webp' || ext === 'bmp' || ext === 'gif') {
      return mountWorldImageTiled(le, file, sc, name, formatTag || 'world-image');
    }

    // 13) 扩展名为 .pek 但未命中上述任何地理影像/瓦片容器
    if (ext === 'pek') {
      throw new Error(
        '该 .pek 文件不是受支持的地理影像或瓦片包（常见原因：视频剪辑软件生成的 Adobe 音频波形缓存 .pek 文件，或未公开的私有加密格式）。若为离线影像包请确认其为 SQLite / ZIP / GeoTIFF / PEK1 容器，或导出为 GeoTIFF / MBTiles / TPK 后导入'
      );
    }

    throw new Error('暂不支持的影像文件格式：.' + (ext || 'unknown') + '（魔数：' + magic + '）');
  }

  /** 供数据仓库（vault-raster.js）复用的探测与解码适配器。 */
  async function probeForVault(file, sidecars) {
    const head = await readHead(file, 64);
    const magic = sniffMagic(head);
    const ext = extOf(file.name);
    if (magic === 'erdas-hfa') {
      return { kind: 'erdas-img', name: file.name, size: file.size, georeferenced: true, note: 'ERDAS IMAGINE HFA 影像' };
    }
    if (magic === 'surfer-ascii' || magic === 'surfer-6' || magic === 'surfer-7') {
      return { kind: 'surfer-grid', name: file.name, size: file.size, georeferenced: true, note: 'Surfer Grid（' + magic + '）' };
    }
    if (magic === 'sqlite' || magic === 'zip' || magic === 'pmtiles-v3' || magic === 'pek-bin') {
      return { kind: 'tile-package', name: file.name, size: file.size, georeferenced: true, note: '离线瓦片包（可直接挂载图层）' };
    }
    if (isBrowserImageMagic(magic)) {
      const hasGeo = !!(sidecars && (sidecars.has('wld') || sidecars.has('aux.xml') || sidecars.has('tab') || sidecars.has('map') || sidecars.has('rpb') || sidecars.has('rpc'))) || !!boundsFromFileName(file.name);
      return { kind: 'world-image', name: file.name, size: file.size, georeferenced: hasGeo, note: hasGeo ? '地理配准图像' : '缺少 .jgw/.pgw/.wld/.tab 配准文件' };
    }
    if (sidecars && sidecars.has('hdr')) {
      return { kind: 'envi', name: file.name, size: file.size, georeferenced: true, note: 'ENVI / Esri 带 .hdr 栅格' };
    }
    if (ext === 'pek') {
      return { kind: 'pek', name: file.name, size: file.size, georeferenced: false, note: '非地理 .pek 文件或私有容器' };
    }
    return null;
  }

  async function decodeForVault(file, sidecars, opts) {
    const head = await readHead(file, 64);
    const magic = sniffMagic(head);
    if (isTiffMagic(magic)) return decodeGeoTiffToRaster(file, sidecars, opts);
    if (magic === 'erdas-hfa') return decodeErdasHfa(file, sidecars, opts);
    if (magic === 'surfer-ascii' || magic === 'surfer-6' || magic === 'surfer-7') return decodeSurferGrid(file, sidecars);
    if (extOf(file.name) === 'hgt' || /\.hgt\.gz$/i.test(file.name)) return decodeHgtRaster(file, opts);
    if (sidecars && sidecars.has('hdr')) {
      const hdrText = await readText(sidecars.get('hdr'));
      if (/^\s*ENVI\b/i.test(hdrText || '')) return decodeEnviRaster(file, hdrText, sidecars, opts);
      return decodeEsriRawRaster(file, hdrText, sidecars, opts);
    }
    if (isBrowserImageMagic(magic)) return decodeWorldImage(file, sidecars);
    return null;
  }

  window.LEImageryFormats = {
    IMAGERY_EXT,
    PACKAGE_EXT,
    WORLD_FILE_EXT,
    IMAGERY_SIDECAR_EXT,
    canonicalSidecar,
    sniffMagic,
    crsFromGeoKeys,
    buildGeoFromAffine,
    parseWorldFile,
    parseAuxXml,
    parseMapInfoTab,
    boundsFromFileName,
    canHandleExt,
    canHandleGroup,
    detectBatchDataset,
    inspectSqlite,
    addGeoTiffEnhanced,
    decodeGeoTiffToRaster,
    importGroup,
    importZipOrPackage,
    importSqliteImagery,
    extractKmlGroundOverlays,
    probeForVault,
    decodeForVault,
  };
})();
