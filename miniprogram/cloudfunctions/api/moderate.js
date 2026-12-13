/**
 * 海大易物 · 内容预审（两层）
 *
 * 第一层 · 本地敏感词（L1）
 *   针对校园二手平台最常见的问题：违禁品、代写代考、刷单贷款、导流加微信。
 *   这一层不联网、必然生效，且可以随时扩表。
 *
 * 第二层 · 微信内容安全接口（L2）
 *   识别色情、违法、政治敏感等内容。注意：它主要面向违法违规内容，
 *   普通脏话/辱骂经常会被判 pass，不要指望它当脏话过滤器。
 *   优先走云调用；云调用没权限时自动退到 HTTP 接口（需要 WX_APPID / WX_APPSECRET 环境变量）。
 *
 * 设计原则：宁可事后删，不可误伤。任何一层调用异常都放行并打日志，
 * 由管理员复审兜底，绝不能让审核服务抖动导致用户发不出东西。
 */
'use strict';

const https = require('https');
const cloud = require('wx-server-sdk');
const store = require('./store');

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });

const MODERATION_ENABLED = true;
const MAX_LEN = 2500;          // msgSecCheck v2 单次上限
const SCENE_COMMENT = 2;       // 1 资料 / 2 评论 / 3 论坛 / 4 社交日志

// ---------- 第一层：本地敏感词 ----------

// 命中即拒绝。分组只是为了可读性，运行时拉平。
const LOCAL_BLOCK_WORDS = [
  // 违禁品
  '管制刀具', '仿真枪', '气枪', '弩', '弹弓枪', '麻醉枪', '窃听器', '定位器',
  '身份证', '学生证', '银行卡', '手机卡', '实名卡', '处方药', '违禁药',
  '烟草', '香烟', '白酒', '茅台', '电子烟', '宠物', '活体',
  // 代写代考 / 学术不端
  '代写', '代考', '替考', '包过', '论文代写', '枪手', '作弊器', '考试答案',
  // 诈骗 / 导流 / 金融
  '刷单', '返利', '博彩', '赌博', '彩票', '网贷', '贷款', '套现', '洗钱',
  '加微信', '加qq', '加v', '私聊v', '加微', '扫码进群', '兼职日结', '高薪兼职',
  // 涉黄涉暴（明确词）
  '约炮', '裸聊', '色情', '成人视频', '催情', '迷药'
];

function hitLocalWord(text) {
  const lower = String(text || '').toLowerCase();
  for (let i = 0; i < LOCAL_BLOCK_WORDS.length; i += 1) {
    if (lower.indexOf(LOCAL_BLOCK_WORDS[i].toLowerCase()) !== -1) return LOCAL_BLOCK_WORDS[i];
  }
  return '';
}

// ---------- 第二层：微信内容安全接口 ----------

/** 用 AppSecret 换 access_token（缓存在云数据库里，云函数无状态）。 */
function fetchAccessToken() {
  const appid = process.env.WX_APPID;
  const secret = process.env.WX_APPSECRET;
  if (!appid || !secret) return Promise.reject(new Error('未配置 WX_APPID / WX_APPSECRET 环境变量'));

  const cached = store.readWxToken();
  if (cached && cached.value && Number(cached.expiresAt) > Date.now()) {
    return Promise.resolve(cached.value);
  }

  const url = 'https://api.weixin.qq.com/cgi-bin/token?grant_type=client_credential' +
    '&appid=' + encodeURIComponent(appid) + '&secret=' + encodeURIComponent(secret);

  return httpGetJson(url).then(function (data) {
    if (!data || !data.access_token) throw new Error('获取 access_token 失败：' + JSON.stringify(data));
    const expiresAt = Date.now() + (Number(data.expires_in || 7200) - 300) * 1000;
    store.writeWxToken(data.access_token, expiresAt);
    return data.access_token;
  });
}

function httpGetJson(url) {
  return new Promise(function (resolve, reject) {
    https.get(url, function (res) {
      const chunks = [];
      res.on('data', function (c) { chunks.push(c); });
      res.on('end', function () {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch (err) { reject(new Error('返回不是 JSON')); }
      });
    }).on('error', reject);
  });
}

function httpPostJson(url, body) {
  return new Promise(function (resolve, reject) {
    const payload = Buffer.from(JSON.stringify(body));
    const req = https.request(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': payload.length }
    }, function (res) {
      const chunks = [];
      res.on('data', function (c) { chunks.push(c); });
      res.on('end', function () {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch (err) { reject(new Error('返回不是 JSON')); }
      });
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

/** HTTP 接口通道：不依赖云调用权限。 */
function viaHttpApi(text, openid, scene) {
  return fetchAccessToken().then(function (token) {
    const url = 'https://api.weixin.qq.com/wxa/msg_sec_check?access_token=' + encodeURIComponent(token);
    return httpPostJson(url, { content: text, version: 2, scene: scene || SCENE_COMMENT, openid: openid || '' });
  }).then(function (res) {
    const errcode = Number(res && res.errcode) || 0;
    if (errcode !== 0) throw new Error('msg_sec_check 返回 errcode=' + errcode + ' errmsg=' + (res && res.errmsg));
    const result = (res && res.result) || {};
    return { suggest: String(result.suggest || 'pass'), label: result.label };
  });
}

/** 云调用通道：需要在云函数里开了 security.msgSecCheck 权限。 */
function viaOpenapi(text, openid, scene) {
  return cloud.openapi.security.msgSecCheck({
    content: text,
    version: 2,
    scene: scene || SCENE_COMMENT,
    openid: openid || ''
  }).then(function (res) {
    const result = (res && res.result) || {};
    return { suggest: String(result.suggest || 'pass'), label: result.label };
  });
}

// ---------- 对外 ----------

async function checkText(content, openid, scene) {
  const text = String(content || '').trim();
  if (!text) return { pass: true };
  if (!MODERATION_ENABLED) return { pass: true, skipped: true };

  // 第一层：本地词表，命中即拒
  const hit = hitLocalWord(text);
  if (hit) {
    return { pass: false, reason: '内容包含平台禁止的信息（' + hit + '），请修改后重试', layer: 'local' };
  }

  // 第二层：微信接口，云调用 → HTTP 依次尝试
  const trimmed = text.length > MAX_LEN ? text.slice(0, MAX_LEN) : text;
  let verdict = null;

  try {
    verdict = await viaOpenapi(trimmed, openid, scene);
  } catch (err1) {
    try {
      verdict = await viaHttpApi(trimmed, openid, scene);
    } catch (err2) {
      console.warn('[内容审核] 两个通道都不可用，已放行：云调用=' + ((err1 && err1.message) || err1) +
        '；HTTP=' + ((err2 && err2.message) || err2));
      return { pass: true, degraded: true };
    }
  }

  if (verdict.suggest === 'pass') return { pass: true, layer: 'wx' };
  if (verdict.suggest === 'review') {
    return { pass: false, reason: '内容可能包含不适合发布的信息，请修改后重试', label: verdict.label, layer: 'wx' };
  }
  return { pass: false, reason: '内容包含违规信息，请修改后重试', label: verdict.label, layer: 'wx' };
}

async function checkFields(list, openid, scene) {
  for (let i = 0; i < list.length; i += 1) {
    const one = await checkText(list[i], openid, scene);
    if (!one.pass) return one;
  }
  return { pass: true };
}

module.exports = { checkText, checkFields, MODERATION_ENABLED, LOCAL_BLOCK_WORDS };
