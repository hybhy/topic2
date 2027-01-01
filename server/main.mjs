#!/usr/bin/env node
// P6 网页的开发服务器：零依赖，只用 Node 标准库。
//   - 静态文件（网页本身、样例底图、data/local 下的本地测试素材）
//   - /p5/ 前缀转给真实的 P5 服务，或者交给内置的 P5 模拟接口
//   - /config.json 告诉网页当前该用哪种方式
//
// 用法：
//   node server/main.mjs --mock                           内置 P5 模拟接口，合成底图 + 合成画面
//   node server/main.mjs --mock --real                    内置 P5 模拟接口，但底图和视频用 data/local 下的真实文件
//   node server/main.mjs --api http://10.64.1.200:8080    转发给真实的 P5 服务
// 可选：--port 5173  --host 0.0.0.0  --fault version|corners|nocorners（仅 mock：模拟底图版本错误 / 错误四角 / 定位无效）
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { sendFile } from './static.mjs';
import { MockP5 } from './mock_p5.mjs';
import { generateSampleMap } from './sample_map.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const API_PREFIX = '/p5';
const FAULTS = ['none', 'version', 'corners', 'nocorners'];

function parseArgs(argv) {
  const opts = { port: 5173, host: '0.0.0.0', mock: false, real: false, api: '', fault: 'none' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--mock') opts.mock = true;
    else if (a === '--real') opts.real = true;
    else if (a === '--api') opts.api = argv[++i];
    else if (a === '--port') opts.port = Number(argv[++i]);
    else if (a === '--host') opts.host = argv[++i];
    else if (a === '--fault') opts.fault = argv[++i];
    else if (a === '-h' || a === '--help') {
      console.log('用法: node server/main.mjs (--mock | --api <P5 地址>) [--port 端口] [--host 地址] [--fault version|corners|nocorners]');
      process.exit(0);
    } else {
      console.error(`不认识的参数：${a}`);
      process.exit(2);
    }
  }
  if (!opts.mock && !opts.api) {
    console.error('要么 --mock，要么 --api <P5 地址>，二选一。');
    process.exit(2);
  }
  if (!FAULTS.includes(opts.fault)) {
    console.error(`--fault 只能是 ${FAULTS.join(' / ')}`);
    process.exit(2);
  }
  if (opts.api) opts.api = opts.api.replace(/\/+$/, '');
  return opts;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/** 把请求原样转给 P5 服务，响应流式转回。 */
async function proxy(req, res, target) {
  try {
    const headers = { ...req.headers };
    delete headers.host;
    delete headers.connection;
    delete headers['accept-encoding'];
    const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await readBody(req);
    const upstream = await fetch(target, { method: req.method, headers, body, redirect: 'manual' });
    const out = {
      'Content-Type': upstream.headers.get('content-type') || 'application/json',
      'Cache-Control': 'no-store',
    };
    const len = upstream.headers.get('content-length');
    if (len) out['Content-Length'] = len;
    res.writeHead(upstream.status, out);
    if (req.method === 'HEAD' || !upstream.body) {
      res.end();
      return upstream.status;
    }
    await pipeline(Readable.fromWeb(upstream.body), res);
    return upstream.status;
  } catch (e) {
    if (res.headersSent) {
      res.destroy();
      return 500;
    }
    const data = JSON.stringify({ error: 'p5_unreachable', message: `连不上 P5 服务（${target}）：${e.message}` });
    res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(data);
    return 502;
  }
}

function sendJson(res, body, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
  return status;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const localDir = path.join(ROOT, 'data', 'local');
  const dataDir = opts.real ? localDir : path.join(ROOT, 'data', 'samples');
  let mock = null;

  if (opts.mock) {
    if (opts.real) {
      if (!fs.existsSync(path.join(dataDir, 'map.json'))) {
        console.warn(`提示：data/local/map.json 还不存在，网页没有底图。真实素材应放在 data/local/（见 README）`);
      }
    } else {
      const sample = path.join(dataDir, 'plaza_sample_v1.png');
      if (!fs.existsSync(sample)) {
        process.stdout.write('正在生成样例底图（10000×8000）… ');
        const t = Date.now();
        const overlay = JSON.parse(fs.readFileSync(path.join(dataDir, 'overlays', '001.json'), 'utf8'));
        const r = await generateSampleMap(sample, overlay.corners_px);
        console.log(`完成，${r.bytes / 1e6} MB，用时 ${((Date.now() - t) / 1000).toFixed(1)} 秒`);
      }
    }
    mock = new MockP5(dataDir, API_PREFIX);
    mock.fault = opts.fault;
  }

  const server = http.createServer(async (req, res) => {
    const started = Date.now();
    const url = new URL(req.url, 'http://x');
    let status = 500;
    try {
      if (url.pathname === '/config.json') {
        status = sendJson(res, {
          mode: opts.mock ? (opts.real ? 'mock-real' : 'mock') : 'proxy',
          apiBase: API_PREFIX,
          p5Origin: opts.api || null,
          fault: opts.mock ? mock.fault : null,
          faultOptions: opts.mock ? FAULTS : [],
          clipId: '001',
          // --real：默认用本地视频文件代替 P5 的流（文件由 overlays/*.json 的 video 字段指定）
          defaultSource: opts.real ? 'file' : null,
        });
      } else if (url.pathname === API_PREFIX || url.pathname.startsWith(`${API_PREFIX}/`)) {
        const rest = url.pathname.slice(API_PREFIX.length) || '/';
        if (mock) {
          status = await mock.handle(req, res, rest);
        } else {
          status = await proxy(req, res, opts.api + rest + url.search);
        }
      } else if (req.method !== 'GET' && req.method !== 'HEAD') {
        status = sendJson(res, { error: 'method_not_allowed', message: '静态文件只支持 GET' }, 405);
      } else {
        let rel;
        try {
          rel = decodeURIComponent(url.pathname);
        } catch {
          rel = '/';
        }
        const file = path.resolve(ROOT, '.' + (rel === '/' ? '/index.html' : rel));
        const hidden = rel.split('/').some((s) => s.startsWith('.'));
        if (hidden || !file.startsWith(ROOT + path.sep)) {
          status = sendJson(res, { error: 'not_found', message: '没有这个文件' }, 404);
        } else if (!(await sendFile(req, res, file))) {
          status = sendJson(res, { error: 'not_found', message: '没有这个文件' }, 404);
        }
      }
    } catch (e) {
      console.error('处理请求出错：', e);
      if (!res.headersSent) status = sendJson(res, { error: 'internal', message: String(e.message || e) }, 500);
      else res.destroy();
    }
    if (!url.pathname.startsWith(`${API_PREFIX}/api/overlay/`) || req.method === 'POST') {
      console.log(`${new Date(started).toLocaleTimeString('zh-CN', { hour12: false })} ${req.method} ${url.pathname} -> ${res.statusCode}`);
    }
  });

  server.on('error', (e) => {
    console.error(`启动失败：${e.message}（端口被占用？换一个 --port）`);
    process.exit(1);
  });
  server.listen(opts.port, opts.host, () => {
    const hosts = Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address);
    const mode = opts.mock ? (opts.real ? 'P5 模拟接口 + data/local 的真实素材' : 'P5 模拟接口 + 合成素材') : `转发到 P5 ${opts.api}`;
    console.log(`P6 网页开发服务器已启动（${mode}${opts.mock && opts.fault !== 'none' ? `，模拟异常 ${opts.fault}` : ''}）`);
    console.log(`  本机打开：http://localhost:${opts.port}/`);
    for (const h of hosts) console.log(`  局域网打开：http://${h}:${opts.port}/`);
    console.log('  Ctrl+C 停止');
  });
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
