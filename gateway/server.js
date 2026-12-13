/**
 * 海大易物 · 管理后台网关
 *
 * 作用：浏览器不能直接调微信云函数，这个网关把浏览器的 HTTP 请求
 * 转成微信官方的「云开发 HTTP API」（tcb/invokecloudfunction），
 * 转发给云函数 api，于是管理后台与小程序读到的是同一份云数据库。
 *
 *  小程序 ──wx.cloud.callFunction──┐
 *                                  ├── 云函数 api ── 云数据库（唯一数据源）
 *  浏览器 ──HTTP── 本网关 ─────────┘
 *
 * 同时它顺带托管 admin/ 静态页面，所以浏览器打开 http://127.0.0.1:4000
 * 就是管理后台，且与 /api 同源，管理后台的代码一行都不用改。
 *
 * 零依赖：只用 Node 内置模块。
 *
 * 启动：node gateway/server.js
 * 配置：同目录 config.json（AppID / AppSecret / 云环境 ID），不要提交到 git。
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

const ROOT = path.resolve(__dirname, '..');
const ADMIN_DIR = path.join(ROOT, 'admin');
const CONFIG_FILE = path.join(__dirname, 'config.json');
const PORT = Number(process.env.PORT) || 4000;

let CONFIG;
try {
  CONFIG = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
} catch (err) {
  console.error('[网关] 读不到 gateway/config.json，请先复制 config.example.json 并填写 AppID / AppSecret / env。');
  process.exit(1);
}
['appid', 'secret', 'env'].forEach(function (key) {
  if (!CONFIG[key] || String(CONFIG[key]).indexOf('请填写') === 0) {
    console.error('[网关] config.json 里的 ' + key + ' 还没填。');
    process.exit(1);
  }
});

// ---------- access_token 缓存（有效期 7200 秒） ----------

let tokenCache = { value: '', expiresAt: 0 };

function fetchJson(url, options) {
  return fetch(url, options).then(function (res) {
    return res.text().then(function (raw) {
      try {
        return JSON.parse(raw);
      } catch (err) {
        throw new Error('上游返回的不是 JSON：' + String(raw).slice(0, 200));
      }
    });
  });
}

function getAccessToken() {
  const now = Date.now();
  if (tokenCache.value && now < tokenCache.expiresAt) {
    return Promise.resolve(tokenCache.value);
  }
  const url = 'https://api.weixin.qq.com/cgi-bin/token?grant_type=client_credential' +
    '&appid=' + encodeURIComponent(CONFIG.appid) +
    '&secret=' + encodeURIComponent(CONFIG.secret);
  return fetchJson(url).then(function (data) {
    if (!data || !data.access_token) {
      throw new Error('获取 access_token 失败：' + JSON.stringify(data));
    }
    // 提前 5 分钟过期，避免刚好卡在边界
    tokenCache = { value: data.access_token, expiresAt: now + (Number(data.expires_in || 7200) - 300) * 1000 };
    return tokenCache.value;
  });
}

// ---------- 转发到云函数 ----------

function invokeCloudFunction(method, pathAndQuery, body, headers) {
  return getAccessToken().then(function (token) {
    const url = 'https://api.weixin.qq.com/tcb/invokecloudfunction' +
      '?access_token=' + encodeURIComponent(token) +
      '&env=' + encodeURIComponent(CONFIG.env) +
      '&name=' + encodeURIComponent(CONFIG.functionName || 'api');

    const event = {
      method: method,
      path: pathAndQuery,
      body: body === undefined ? null : body,
      headers: headers || {}
    };

    return fetchJson(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(event)
    });
  }).then(function (resp) {
    if (resp.errcode !== 0) {
      throw new Error('调用云函数失败：errcode=' + resp.errcode + ' errmsg=' + resp.errmsg);
    }
    let result;
    try {
      result = JSON.parse(resp.resp_data);
    } catch (err) {
      throw new Error('云函数返回值无法解析：' + String(resp.resp_data).slice(0, 200));
    }
    return result;   // { statusCode, body }
  });
}

// ---------- 静态文件 ----------

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

function serveStatic(res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const target = path.resolve(ADMIN_DIR, '.' + rel);
  if (target !== ADMIN_DIR && target.indexOf(ADMIN_DIR + path.sep) !== 0) {
    res.writeHead(403); res.end('Forbidden'); return;
  }
  fs.readFile(target, function (err, data) {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found: ' + rel);
      return;
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(target).toLowerCase()] || 'application/octet-stream' });
    res.end(data);
  });
}

// ---------- 主服务 ----------

function readBody(req) {
  return new Promise(function (resolve, reject) {
    const chunks = [];
    let size = 0;
    req.on('data', function (chunk) {
      size += chunk.length;
      if (size > 2 * 1024 * 1024) { reject(new Error('请求体超过 2MB')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', function () {
      if (!chunks.length) { resolve(null); return; }
      const raw = Buffer.concat(chunks).toString('utf8');
      try { resolve(JSON.parse(raw)); } catch (err) { resolve(raw); }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(function (req, res) {
  const parsedUrl = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,PATCH,DELETE,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type,x-admin-token'
    });
    res.end();
    return;
  }

  if (parsedUrl.pathname.indexOf('/api/') === 0 || parsedUrl.pathname === '/api') {
    readBody(req).then(function (body) {
      const headers = {};
      if (req.headers['x-admin-token']) headers['x-admin-token'] = req.headers['x-admin-token'];
      return invokeCloudFunction(req.method, req.url, body, headers);
    }).then(function (result) {
      const status = Number(result.statusCode) || 500;
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Access-Control-Allow-Origin': '*'
      });
      res.end(status === 204 || !result.body ? '' : JSON.stringify(result.body));
    }).catch(function (err) {
      console.error('[网关] ' + req.method + ' ' + req.url + ' 失败：' + err.message);
      res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'GATEWAY_ERROR', message: err.message }));
    });
    return;
  }

  serveStatic(res, parsedUrl.pathname);
});

server.listen(PORT, function () {
  console.log('[网关] 管理后台已启动：http://localhost:' + PORT);
  const nets = os.networkInterfaces();
  Object.keys(nets).forEach(function (name) {
    (nets[name] || []).forEach(function (net) {
      if (net.family === 'IPv4' && !net.internal) {
        console.log('       局域网访问  http://' + net.address + ':' + PORT);
      }
    });
  });
  console.log('  云环境    ' + CONFIG.env);
  console.log('  云函数    ' + (CONFIG.functionName || 'api'));
  console.log('  数据源    微信云开发云数据库（与小程序同源）');
});

process.on('SIGINT', function () {
  console.log('\n[网关] 已停止。');
  process.exit(0);
});
