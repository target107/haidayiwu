/**
 * 海大易物 · 数据层（小程序版）
 *
 * 一套 Promise 接口，两种实现，页面代码完全不用改：
 *
 *   mode: 'local' —— 默认。数据放在 wx.getStorageSync / wx.setStorageSync 里，
 *                    第一次读的时候用 data/seed.js 初始化 12 条商品。
 *                    不启后端也能在微信开发者工具里跑完整流程（登录 / 发布 / 上下架 / 收藏 / 私信）。
 *
 *   mode: 'http'  —— 用 wx.request 打 server/（零依赖 Node REST 服务，默认 http://127.0.0.1:3000）。
 *                    接口契约见 server/api.md：
 *                      GET    /api/items          全部商品
 *                      GET    /api/items/:id      单个商品
 *                      POST   /api/items          新建商品
 *                      PATCH  /api/items/:id      局部更新（上下架）
 *                      GET    /api/messages/:itemId
 *                      POST   /api/messages/:itemId
 *                      GET    /api/health         健康检查
 *                    切过去之后必须在微信开发者工具里勾选
 *                    「详情 → 本地设置 → 不校验合法域名、web-view（业务域名）、TLS 版本以及 HTTPS 证书」，
 *                    否则 127.0.0.1:3000 会被域名校验直接拦掉。
 *
 * 将来接云开发：只要再加一个 mode: 'cloud' 分支（云函数里调同样的方法名），
 * 把下面的 localDriver / httpDriver 并列着再写一个 driver 就够了，pages/ 里的页面一行都不用动。
 *
 * 收藏 / 私信会话 / 浏览记录现在也在后端（favorites / conversations / historyEntries 三张表）：
 *   GET/POST /api/favorites、GET/POST /api/conversations（+ /messages、/read）、GET/POST/DELETE /api/history。
 * 读接口（收藏 / 会话 / 浏览记录）失败时不再伪装成空数据：异常交给页面显示加载失败和重试，
 * 写操作 reject 交给页面 toast；页面都会 catch，不会抛出未捕获异常。
 *
 * 账号体系已迁到后端（见 server/store.js 的 accounts 表）：
 *   登录 POST /api/accounts/login、注册 POST /api/accounts/register、列表 GET /api/accounts，
 *   密码只在服务端以 scrypt + 每账号独立 salt 哈希保存，前端不再持有任何密码。
 *
 * 但「是否已登录」仍然是本地缓存：登录成功后把 user 写进 haidayiwu.v1.user，
 * readMe() / isLoggedIn() / getMe() 读的还是这个键，所以 pages/ 里的页面一行都没改。
 * 本地账号表（haidayiwu.v1.accounts）降级为登录态缓存——readMe() 只认「能按 id 在本地账号表里
 * 查到」的用户，所以登录 / 注册成功后要把服务端账号同步进去，但它的密码字段不再参与任何校验。
 */

const SEED_ITEMS = require('../data/seed.js');

const CONFIG = {
  // 'local' 本地存储 | 'http' 自建 Node 服务 | 'cloud' 微信云开发
  // 切到云开发时改成 'cloud'，并在 app.js 里调 wx.cloud.init 填环境 ID
  mode: 'cloud',
  // ↓ 换网络（换热点）时只改这一行：取 server 启动日志里「手机访问」那行地址
  //   mode 为 'cloud' 时这一行不再使用
  baseUrl: 'http://192.168.181.67:3000',
  cloudFunction: 'api'                     // mode 为 cloud 时调用的云函数名；这是本机 Wi-Fi 的局域网地址，真机与开发者工具都连它
};

const KEY = {
  items: 'haidayiwu.v1.items',
  favorites: 'haidayiwu.v1.favorites',
  user: 'haidayiwu.v1.user',          // 登录态缓存：readMe() 只读这一项
  token: 'haidayiwu.v1.token',        // 登录成功后服务端下发的普通用户 token（本版只保存，未用于鉴权）
  openid: 'haidayiwu.v1.openid',      // 登录时服务端带回来的微信 openid：订阅「我参与的所有会话」要用它过滤
  accounts: 'haidayiwu.v1.accounts',
  chatPrefix: 'haidayiwu.v1.chat.',
  historyPrefix: 'haidayiwu.v1.history.'
};

// 校区列表：发布页选择器、种子数据、页面展示都用这一份，不在各处再抄一遍
// 分类与成色：默认值与服务端一致，启动时由 loadMeta() 用服务端下发的值原地覆盖。
// 「原地」是关键——页面在模块加载时捕获了数组引用，替换成新数组页面就看不到了。
const CATEGORIES = ['教材书籍', '自行车', '生活用品', '数码电子', '其他'];
const CONDITIONS = ['全新', '几乎全新', '轻微使用痕迹', '明显使用痕迹'];

const CAMPUSES = [
  '崂山校区·南海苑',
  '崂山校区·东海苑',
  '崂山校区·北海苑',
  '鱼山校区·学生公寓',
  '浮山校区',
  '西海岸校区·听海苑',
  '西海岸校区·望海苑'
];

// 内置账号表：现在已经不在前端做任何登录校验，只作为两处参照保留——
//   1. server/store.js 的 SEED_ACCOUNTS 与这里逐条对齐（学号 / 姓名 / 昵称 / 校区完全一致），
//      这样密码改到服务端哈希之后，老用户仍然用原来的学号密码登录；
//   2. 本地账号表（haidayiwu.v1.accounts）被清空时用它兜底初始化，readMe() 才不会把已登录用户判成未登录。
// 这里的 password 字段前端不再读取，服务端的密码只有 scrypt 哈希。
const SEED_ACCOUNT_CREATED_AT = 1735660800000;   // 预置账号的 createdAt 固定，便于复现和排查
// 这六个账号的密码在服务端（server/store.js 的 SEED_ACCOUNT_PASSWORD，仍是 123456，只以 scrypt 哈希形式落盘），
// 本文件不再保存任何明文密码：password 字段固定为空字符串，前端也不再用它做任何比对。
const DEFAULT_ACCOUNTS = [
  { id: 'u_zhangsan', studentId: '220100010823', realName: '张三', nickname: '张三', campus: '崂山校区·南海苑', password: '', createdAt: SEED_ACCOUNT_CREATED_AT, status: 'normal', bannedUntil: 0 },
  { id: 'u_lisi', studentId: '220200020456', realName: '李四', nickname: '李四', campus: '崂山校区·东海苑', password: '', createdAt: SEED_ACCOUNT_CREATED_AT, status: 'normal', bannedUntil: 0 },
  { id: 'u_wangwu', studentId: '220300030789', realName: '王五', nickname: '王五', campus: '西海岸校区·听海苑', password: '', createdAt: SEED_ACCOUNT_CREATED_AT, status: 'normal', bannedUntil: 0 },
  { id: 'u_zhaoliu', studentId: '220400041122', realName: '赵六', nickname: '赵六', campus: '鱼山校区·学生公寓', password: '', createdAt: SEED_ACCOUNT_CREATED_AT, status: 'normal', bannedUntil: 0 },
  { id: 'u_sunqi', studentId: '220500052233', realName: '孙七', nickname: '孙七', campus: '浮山校区', password: '', createdAt: SEED_ACCOUNT_CREATED_AT, status: 'normal', bannedUntil: 0 },
  { id: 'u_zhouba', studentId: '220600063344', realName: '周八', nickname: '周八', campus: '西海岸校区·听海苑', password: '', createdAt: SEED_ACCOUNT_CREATED_AT, status: 'normal', bannedUntil: 0 }
];

// 收藏不预置任何商品：新用户第一次进来是空的，收藏全由用户自己点出来
const DEFAULT_FAVORITES = [];

// 新发布商品没有真实图片时轮换使用的柔和占位色（与 H5 版同一套色板）
const COVER_COLORS = ['#dbeafe', '#fde68a', '#c7f0d8', '#fbcfe8', '#e0e7ff', '#fed7aa', '#bfdbfe', '#d9f99d', '#fecaca', '#a7f3d0', '#ddd6fe', '#fef08a'];

// ---------- 本地存储小工具 ----------

function readJSON(key, fallback) {
  try {
    const raw = wx.getStorageSync(key);
    if (raw === '' || raw === null || raw === undefined) return fallback;
    if (typeof raw === 'object') return raw;
    return JSON.parse(raw);
  } catch (err) {
    console.warn('[海大易物] 读取本地存储失败：' + key);
    return fallback;
  }
}

function writeJSON(key, value) {
  try {
    wx.setStorageSync(key, JSON.stringify(value));
  } catch (err) {
    console.warn('[海大易物] 写入本地存储失败：' + key);
  }
}

function makeId(prefix) {
  return prefix + '_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

// ---------- 数据结构归一化 ----------

// 后端返回的 item 可能缺 coverImage / views 之类的字段，统一补齐，页面就不用到处写默认值
function normalizeItem(raw) {
  const item = raw || {};
  return {
    id: String(item.id || ''),
    title: String(item.title || ''),
    desc: String(item.desc || ''),
    price: Number(item.price) || 0,
    category: String(item.category || ''),
    condition: String(item.condition || ''),
    campus: String(item.campus || ''),
    sellerName: String(item.sellerName || ''),
    sellerId: String(item.sellerId || ''),
    coverColor: String(item.coverColor || '#e5e7eb'),
    coverImage: String(item.coverImage || ''),
    createdAt: Number(item.createdAt) || Date.now(),
    // 'on' 在售 / 'off' 已下架 / 'sold' 已售出，其它值一律按在售处理
    status: item.status === 'off' ? 'off' : (item.status === 'sold' ? 'sold' : 'on'),
    // 成交对象：这件商品卖给了谁（空表示还没成交）
    soldTo: String(item.soldTo || ''),
    soldToName: String(item.soldToName || ''),
    views: Number(item.views) || 0
  };
}

// ---------- 私信会话 ----------
// 一个「买家 × 一件商品」= 一个会话，storage 键 haidayiwu.v1.chat.<itemId>.<buyerId>。
// 会话里带 itemTitle / buyerName / sellerName 快照，商品或账号后续改名也不影响历史会话。

function chatKey(itemId, buyerId) {
  return KEY.chatPrefix + itemId + '.' + buyerId;
}

// 消息只有两种来源：buyer（买家）/ seller（卖家）；时间统一叫 createdAt
function normalizeQuote(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const type = raw.type === 'image' ? 'image' : 'text';
  const revoked = raw.revoked === true;
  const text = type === 'image' || revoked ? '' : String(raw.text || '');
  const id = String(raw.id || '');
  if (!id && !text) return null;
  return {
    id: id,
    from: raw.from === 'seller' ? 'seller' : 'buyer',
    type: type,
    text: text,
    revoked: revoked
  };
}

function normalizeMessage(raw) {
  const message = raw || {};
  const type = message.type === 'image' ? 'image' : 'text';
  return {
    id: String(message.id || makeId('m')),
    from: message.from === 'seller' ? 'seller' : 'buyer',
    type: type,
    text: String(message.text || ''),
    image: type === 'image' ? String(message.image || '') : '',
    createdAt: Number(message.createdAt || message.at) || Date.now(),
    recalled: message.recalled === true,
    deletedFor: Array.isArray(message.deletedFor) ? message.deletedFor : [],
    quote: normalizeQuote(message.quote)
  };
}

function normalizeConversation(raw, itemId, buyerId) {
  const conv = raw || {};
  const messages = Array.isArray(conv.messages) ? conv.messages.map(normalizeMessage) : [];
  return {
    itemId: String(conv.itemId || itemId || ''),
    buyerId: String(conv.buyerId || buyerId || ''),
    sellerId: String(conv.sellerId || ''),
    buyerName: String(conv.buyerName || '同学'),
    sellerName: String(conv.sellerName || '卖家'),
    itemTitle: String(conv.itemTitle || '闲置物品'),
    messages: messages,
    buyerReadAt: Number(conv.buyerReadAt) || 0,
    sellerReadAt: Number(conv.sellerReadAt) || 0
  };
}

// 读会话：不存在就返回 null，绝不自动创建
function readConversation(itemId, buyerId) {
  if (!itemId || !buyerId) return null;
  const raw = readJSON(chatKey(itemId, buyerId), null);
  // 旧版按 itemId 存的是消息数组而不是会话对象，一律当成不存在
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return normalizeConversation(raw, itemId, buyerId);
}

function writeConversation(conv) {
  writeJSON(chatKey(conv.itemId, conv.buyerId), conv);
}

function findNickname(userId) {
  const accounts = readAccounts();
  const index = indexById(accounts, String(userId || ''));
  return index === -1 ? '' : accounts[index].nickname;
}

function findLocalItem(itemId) {
  const found = readLocalItems().filter(function (item) {
    return item.id === itemId;
  })[0];
  return found ? normalizeItem(found) : null;
}

function createConversation(item, buyerId) {
  const conv = normalizeConversation({
    itemId: item.id,
    buyerId: buyerId,
    sellerId: item.sellerId,
    buyerName: findNickname(buyerId) || '同学',
    sellerName: item.sellerName || findNickname(item.sellerId) || '卖家',
    itemTitle: item.title,
    messages: [],
    buyerReadAt: 0,
    sellerReadAt: 0
  });
  writeConversation(conv);
  return conv;
}

// 遍历 storage 生成会话列表，只能靠 getStorageInfoSync 拿键名
function listConversationKeys() {
  let keys = [];
  try {
    const info = wx.getStorageInfoSync();
    keys = (info && info.keys) || [];
  } catch (err) {
    console.warn('[海大易物] 读取本地存储索引失败');
    return [];
  }
  return keys.filter(function (key) {
    return String(key).indexOf(KEY.chatPrefix) === 0;
  });
}

// 我这一侧的未读消息数：对面发来的、比本侧 ReadAt 新的条数
function unreadCount(conv, userId) {
  const isSeller = userId === conv.sellerId;
  const isBuyer = userId === conv.buyerId;
  if (!isSeller && !isBuyer) return 0;
  const readAt = isSeller ? conv.sellerReadAt : conv.buyerReadAt;
  const fromOther = isSeller ? 'buyer' : 'seller';
  return conv.messages.filter(function (message) {
    return message.from === fromOther && message.createdAt > readAt;
  }).length;
}

// 发布时间倒序：新发布的排最前面
function sortByCreatedDesc(items) {
  return items.slice().sort(function (a, b) {
    return (b.createdAt || 0) - (a.createdAt || 0);
  });
}

// ---------- 账号表（两种模式都落本地 storage，键 haidayiwu.v1.accounts） ----------

// 账号对象固定这九个字段，缺一个就补默认值，页面不用到处写兜底
function normalizeAccount(raw) {
  const account = raw || {};
  return {
    id: String(account.id || ''),
    studentId: String(account.studentId || ''),
    realName: String(account.realName || ''),
    nickname: String(account.nickname || ''),
    campus: String(account.campus || ''),
    password: String(account.password || ''),
    createdAt: Number(account.createdAt) || 0,
    status: account.status === 'banned' ? 'banned' : 'normal',
    bannedUntil: Number(account.bannedUntil) || 0
  };
}

// 首次启动（或 storage 被清空）用内置账号初始化，之后一律以 storage 为准。
// 这张表现在只是登录态缓存（readMe() 靠它确认「这个 id 还在」），不再参与密码校验；
// 读到旧版本遗留的明文密码时顺手抹掉并回写一次，升级后的设备不会继续留着明文。
function readAccounts() {
  const stored = readJSON(KEY.accounts, null);
  const seeded = !(Array.isArray(stored) && stored.length);
  const list = seeded ? DEFAULT_ACCOUNTS.map(normalizeAccount) : stored.map(normalizeAccount);
  let dirty = seeded;
  list.forEach(function (account) {
    if (account.password) {
      account.password = '';
      dirty = true;
    }
  });
  if (dirty) writeAccounts(list);
  return list;
}

function writeAccounts(accounts) {
  writeJSON(KEY.accounts, accounts);
}

// 说明：脱敏规则（哪些字段能出服务端）和账号 id 生成规则现在都在服务端
// （server/store.js 的 sanitizeAccount / makeAccountId），前端只保留登录态缓存需要的工具。

function indexById(accounts, id) {
  for (let i = 0; i < accounts.length; i += 1) {
    if (accounts[i].id === id) return i;
  }
  return -1;
}

function indexByStudentId(accounts, studentId) {
  for (let i = 0; i < accounts.length; i += 1) {
    if (accounts[i].studentId === studentId) return i;
  }
  return -1;
}

// 服务端返回的账号固定这九个字段（不含任何密码字段），本地缓存与对外返回值都用它兜底
function toPublicAccount(raw) {
  var account = raw || {};
  return {
    id: String(account.id || ''),
    studentId: String(account.studentId || ''),
    realName: String(account.realName || ''),
    nickname: String(account.nickname || ''),
    campus: String(account.campus || ''),
    createdAt: Number(account.createdAt) || 0,
    status: account.status === 'banned' ? 'banned' : 'normal',
    bannedUntil: Number(account.bannedUntil) || 0
  };
}

// 把服务端账号同步进本地账号表缓存：readMe() 只认「能按 id 在 haidayiwu.v1.accounts 里查到」的用户，
// 不写这条缓存的话，服务端新建的学号登录成功之后会被 readMe() 判成未登录。
// 缓存里的密码字段一律留空，本地不再保存、也不再校验任何密码。
function cacheAccount(account) {
  if (!account || !account.id) return;
  var list = readAccounts();
  var record = normalizeAccount(account);
  record.password = '';
  var index = indexById(list, account.id);
  if (index === -1) list.push(record);
  else list[index] = record;
  writeAccounts(list);
}

// 400 响应的 fields 是 { 字段名: 中文文案 }，取第一条当弹窗文案
function firstFieldMessage(body) {
  var fields = body && body.fields;
  if (!fields || typeof fields !== 'object') return '';
  var keys = Object.keys(fields);
  return keys.length ? String(fields[keys[0]] || '') : '';
}

// 本地账号表只在没有后端时用得到：首次启动负责写入种子数据并清掉旧版明文密码。
// 全量账号列表不再从服务端拉取——那等同于把全校花名册分发到每个人手机上。
function initLocalAccounts() {
  readAccounts();
}
function makeAuthError(code, message) {
  var err = new Error(message);
  err.code = code;
  return err;
}

// ---------- 当前用户（两种模式都落本地） ----------

// 已登录用户只从 storage 读：读不到就是未登录，返回 null，页面自己兜底。
// 只认账号表里的 id——旧的演示用户（u_self）即使还留在 storage 里也算未登录。
function readMe() {
  const stored = readJSON(KEY.user, null);
  if (!stored || typeof stored !== 'object') return null;
  const accounts = readAccounts();
  const index = indexById(accounts, String(stored.id || ''));
  if (index === -1) return null;
  const account = accounts[index];
  return {
    id: account.id,
    nickname: String(stored.nickname || account.nickname),
    campus: String(stored.campus || account.campus),
    studentId: String(stored.studentId || account.studentId),
    realName: String(stored.realName || account.realName)
  };
}

// 登录：本地只做和改动前完全一致的格式校验（12 位数字 / 密码非空），凭据交给服务端核对，
// 前端不再持有、也不再比对任何密码。「学号不存在」和「密码不正确」由服务端返回同一句文案。
function login(studentId, password) {
  var id = String(studentId || '').trim();
  var pwd = String(password || '');
  if (!/^\d{12}$/.test(id)) return Promise.reject(makeAuthError('LOGIN_FAILED', '学号必须为 12 位数字'));
  if (!pwd) return Promise.reject(makeAuthError('LOGIN_FAILED', '请输入密码'));

  return request('POST', '/api/accounts/login', { studentId: id, password: pwd }).then(function (body) {
    var account = toPublicAccount(body && body.user);
    var user = {
      id: account.id,
      nickname: account.nickname,
      campus: account.campus,
      studentId: account.studentId,
      realName: account.realName
    };
    // 登录态仍然落本地：readMe() / isLoggedIn() / getMe() 读的就是这两个键
    writeJSON(KEY.user, user);
    writeJSON(KEY.token, String((body && body.token) || ''));
    if (body && body.openid) writeJSON(KEY.openid, String(body.openid));
    cacheAccount(account);
    return user;
  }).catch(function (err) {
    // request() 给 4xx / 5xx 的错误带了 statusCode；没有 statusCode 说明根本没连上后端
    if (!err || !err.statusCode) {
      return Promise.reject(makeAuthError(
        'LOGIN_FAILED',
        CONFIG.mode === 'cloud' ? '云服务暂时不可用，请稍后重试' : '服务未启动，请先运行 node server.js'
      ));
    }
    // 403 BANNED：账号被管理员封禁，把解封时间带出去，登录页会直接把 message 弹出来
    if (err.statusCode === 403 && err.body && err.body.error === 'BANNED') {
      var until = Number(err.body.until) || 0;
      var when = '';
      if (until) {
        var d = new Date(until);
        var pad = function (n) { return n < 10 ? '0' + n : String(n); };
        when = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
          ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
      }
      return Promise.reject(makeAuthError(
        'BANNED',
        when ? ('该账号已被封禁，解封时间：' + when) : '该账号已被封禁'
      ));
    }
    if (err.statusCode === 401) {
      return Promise.reject(makeAuthError('LOGIN_FAILED', '学号或密码不正确，请核对后重试'));
    }
    var text = (err.body && err.body.message) || firstFieldMessage(err.body) || '学号或密码不正确，请核对后重试';
    return Promise.reject(makeAuthError('LOGIN_FAILED', text));
  });
}

// 注册：本地六项校验的顺序与文案一个字都没改（学号格式 → 是否已注册 → 姓名 → 昵称 → 密码 → 两次一致），
// 只返回第一条未通过的文案；校验通过后交给后端落库（后端用同样的规则再校验一遍）。
// 服务端只存 scrypt 哈希，密码明文既不上本地 storage，也不出现在任何返回值里。
function register(payload) {
  const values = payload || {};
  const studentId = String(values.studentId || '').trim();
  const realName = String(values.realName || '').trim();
  const nickname = String(values.nickname || '').trim();
  const campus = String(values.campus || '');
  const password = String(values.password || '');
  const confirmPassword = String(values.confirmPassword || '');

  if (!/^\d{12}$/.test(studentId)) return Promise.reject(makeAuthError('REGISTER_FAILED', '学号必须为 12 位数字'));

  // 「学号是否已注册」的权威判断在服务端：本地账号表只是登录态缓存，不再充当账号库
  if (indexByStudentId(readAccounts(), studentId) !== -1) {
    return Promise.reject(makeAuthError('REGISTER_FAILED', '该学号已注册，请直接登录'));
  }
  if (realName.length < 2) return Promise.reject(makeAuthError('REGISTER_FAILED', '请输入真实姓名'));
  if (!nickname || nickname.length > 12) return Promise.reject(makeAuthError('REGISTER_FAILED', '昵称需在 1-12 个字之间'));
  if (password.length < 6) return Promise.reject(makeAuthError('REGISTER_FAILED', '密码至少 6 位'));
  if (password !== confirmPassword) return Promise.reject(makeAuthError('REGISTER_FAILED', '两次输入的密码不一致'));

  var payloadOut = {
    studentId: studentId,
    realName: realName,
    nickname: nickname,
    campus: CAMPUSES.indexOf(campus) === -1 ? CAMPUSES[0] : campus,
    password: password
  };

  return request('POST', '/api/accounts/register', payloadOut).then(function (body) {
    var account = toPublicAccount(body && body.user);
    cacheAccount(account);   // 同步进本地登录态缓存，readMe() 才能认出这个新学号
    return account;
  }).catch(function (err) {
    if (!err || !err.statusCode) {
      return Promise.reject(makeAuthError(
        'REGISTER_FAILED',
        CONFIG.mode === 'cloud' ? '云服务暂时不可用，请稍后重试' : '服务未启动，请先运行 node server.js'
      ));
    }
    if (err.statusCode === 409) {
      return Promise.reject(makeAuthError('REGISTER_FAILED', '该学号已注册，请直接登录'));
    }
    var text = firstFieldMessage(err.body) || (err.body && err.body.message) || '注册失败，请核对信息后重试';
    return Promise.reject(makeAuthError('REGISTER_FAILED', text));
  });
}

// 退出登录：清本地登录态（user + token），商品 / 收藏 / 私信都不动。
// token 没有交给服务端作废：userTokens 只在内存里，进程重启即全部失效，本版不做主动注销接口。
function logout() {
  try {
    wx.removeStorageSync(KEY.user);
  } catch (err) {
    console.warn('[海大易物] 清除登录态失败：' + KEY.user);
  }
  try {
    wx.removeStorageSync(KEY.token);
  } catch (err) {
    console.warn('[海大易物] 清除登录凭证失败：' + KEY.token);
  }
  try {
    wx.removeStorageSync(KEY.openid);
  } catch (err) {
    /* openid 清不掉不影响使用 */
  }
}

function isLoggedIn() {
  if (!readMe()) return false;
  // 云模式：本地有 user 但没 token，等于没有可用凭证（服务端会一律 401）。
  // 这里直接判为未登录，免得界面显示已登录、一操作就提示「请先登录」。
  if (CONFIG.mode === 'cloud' && !readToken()) return false;
  return true;
}

// 两种模式读同一份本地登录态；未登录返回 null
function getMe() {
  return Promise.resolve(readMe());
}

// ---------- 收藏（local 模式落本地 storage；http 模式走服务端 favorites 表，见 httpDriver） ----------

function readFavoriteIds() {
  const ids = readJSON(KEY.favorites, null);
  if (Array.isArray(ids)) return ids;
  writeJSON(KEY.favorites, DEFAULT_FAVORITES);
  return DEFAULT_FAVORITES.slice();
}

function readLocalItems() {
  const items = readJSON(KEY.items, null);
  if (Array.isArray(items) && items.length) return items;
  const seed = (SEED_ITEMS || []).map(normalizeItem);
  writeJSON(KEY.items, seed);
  return seed;
}

function writeLocalItems(items) {
  writeJSON(KEY.items, items);
}

// ---------- 浏览记录（local 模式落本地 storage，键 haidayiwu.v1.history.<userId>；http 模式走服务端） ----------
// 值形如 [ { itemId, viewedAt } ]：按 viewedAt 倒序，同一商品只留最新一条，最多 30 条。
// 未登录时三个方法都静默返回空值 / false，既不抛错也不写任何数据。

const HISTORY_LIMIT = 30;

function historyKey(userId) {
  return KEY.historyPrefix + String(userId || '');
}

// 读出来的记录一律重新排序 + 去重 + 截断，storage 里的脏数据也不会变成重复条目
function readHistoryEntries(userId) {
  const raw = readJSON(historyKey(userId), null);
  if (!Array.isArray(raw)) return [];
  const sorted = raw.filter(function (entry) {
    return !!entry && typeof entry === 'object' && !!String(entry.itemId || '');
  }).map(function (entry) {
    return { itemId: String(entry.itemId), viewedAt: Number(entry.viewedAt) || 0 };
  }).sort(function (a, b) {
    return (b.viewedAt || 0) - (a.viewedAt || 0);
  });
  const seen = {};
  const list = [];
  sorted.forEach(function (entry) {
    if (seen[entry.itemId]) return;
    seen[entry.itemId] = true;
    list.push(entry);
  });
  return list.slice(0, HISTORY_LIMIT);
}

function writeHistoryEntries(userId, entries) {
  writeJSON(historyKey(userId), entries);
}

// 记一条浏览：已经看过同一件商品就更新时间并挪到最前面
function addHistory(itemId) {
  const me = readMe();
  const id = String(itemId || '');
  if (!me || !id) return Promise.resolve(false);
  const entries = readHistoryEntries(me.id).filter(function (entry) {
    return entry.itemId !== id;
  });
  entries.unshift({ itemId: id, viewedAt: Date.now() });
  writeHistoryEntries(me.id, entries.slice(0, HISTORY_LIMIT));
  return Promise.resolve(true);
}

// 浏览过的商品（按最近浏览倒序），商品已被删除的直接跳过；返回的商品上带 viewedAt
function getHistory() {
  const me = readMe();
  if (!me) return Promise.resolve([]);
  const byId = {};
  readLocalItems().forEach(function (raw) {
    const item = normalizeItem(raw);
    byId[item.id] = item;
  });
  const list = [];
  readHistoryEntries(me.id).forEach(function (entry) {
    const item = byId[entry.itemId];
    if (!item) return;
    const view = normalizeItem(item);
    view.viewedAt = entry.viewedAt;
    list.push(view);
  });
  return Promise.resolve(list);
}

// 只清当前用户自己的浏览记录，商品 / 收藏 / 私信都不动
function clearHistory() {
  const me = readMe();
  if (!me) return Promise.resolve(false);
  try {
    wx.removeStorageSync(historyKey(me.id));
  } catch (err) {
    console.warn('[海大易物] 清除浏览记录失败：' + historyKey(me.id));
  }
  return Promise.resolve(true);
}

// ---------- http 请求封装：统一成 Promise，页面里没有任何回调 ----------

function baseUrl() {
  return String(CONFIG.baseUrl || '').replace(/\/+$/, '');
}

/**
 * 统一请求入口，按 CONFIG.mode 分派：
 *   'http'  → wx.request 打自建 Node 服务
 *   'cloud' → wx.cloud.callFunction 调云函数 api
 * 返回值与错误结构与两种模式完全一致，上层页面无感知。
 */
function request(method, path, data) {
  if (CONFIG.mode === 'cloud') return cloudRequest(method, path, data);
  return new Promise(function (resolve, reject) {
    wx.request({
      url: baseUrl() + path,
      method: method,
      data: data,
      header: { 'content-type': 'application/json' },
      success: function (res) {
        const code = Number(res.statusCode) || 0;
        if (code >= 200 && code < 300) {
          resolve(res.data);
          return;
        }
        const body = res.data || {};
        const err = new Error(body.message || body.error || ('请求失败 HTTP ' + code));
        err.statusCode = code;
        err.body = body;
        if (code === 401) clearLoginState();
        if (code === 403 && body.error === 'BANNED') {
          clearLoginState();
          // 登录接口自己会把 BANNED 交给登录页处理解封时间，避免全局弹窗和页面弹窗重复
          if (path !== '/api/accounts/login') notifyBanned(body.message || '账号已被封禁');
        }
        reject(err);
      },
      fail: function (err) {
        reject(new Error('网络请求失败：' + ((err && err.errMsg) || '未知错误')));
      }
    });
  });
}


// ---------- 图片上传 ----------

// 非云模式下把图片读成 dataURL（本地/自建服务没有对象存储，只能内联）
function readImageAsDataUrl(filePath) {
  let base64 = '';
  try {
    base64 = wx.getFileSystemManager().readFileSync(filePath, 'base64');
  } catch (err) {
    console.warn('[海大易物] 读取图片失败', err);
    return null;
  }
  if (!base64) return null;
  return 'data:image/jpeg;base64,' + base64;
}

/**
 * 上传商品图片，返回可用于 <image src> 的字符串。
 *   cloud 模式 → 传云存储，返回 fileID（cloud://...），商品只存这个短字符串；
 *   其它模式   → 读成 base64 dataURL。
 * 失败一律 resolve(null)，由调用方降级成默认封面，绝不 reject 阻塞发布。
 */
function uploadImage(filePath) {
  if (!filePath) return Promise.resolve(null);

  if (CONFIG.mode === 'cloud') {
    return new Promise(function (resolve) {
      if (!wx.cloud || !wx.cloud.uploadFile) {
        resolve(null);
        return;
      }
      const match = String(filePath).match(/\.(\w+)$/);
      const ext = (match && match[1]) || 'jpg';
      const name = 'items/' + Date.now() + '_' + Math.random().toString(36).slice(2, 8) + '.' + ext;
      wx.cloud.uploadFile({
        cloudPath: name,
        filePath: filePath,
        success: function (res) {
          resolve((res && res.fileID) || null);
        },
        fail: function (err) {
          console.warn('[海大易物] 图片上传失败', err);
          resolve(null);
        }
      });
    });
  }

  return Promise.resolve(readImageAsDataUrl(filePath));
}

// ---------- 云开发请求封装：走 wx.cloud.callFunction ----------

/** 把一个数组的内容原地替换成另一份（不换引用，页面持有的旧引用也能看到新值）。 */
function syncInPlace(target, source) {
  if (!Array.isArray(target) || !Array.isArray(source) || !source.length) return false;
  const same = target.length === source.length && target.every(function (one, i) { return one === source[i]; });
  if (same) return false;
  target.length = 0;
  source.forEach(function (one) { target.push(one); });
  return true;
}

/**
 * 拉取服务端的分类 / 成色 / 校区选项并同步到本地数组。
 * 之前这三份列表前后端各存一处，改了一边忘了另一边就会出现
 * 「前端选得出、服务端判非法」——校区那次就是这么丢的。
 */
function loadMeta() {
  if (CONFIG.mode === 'local') return Promise.resolve(false);
  return request('GET', '/api/meta').then(function (body) {
    if (!body) return false;
    const changed =
      syncInPlace(CATEGORIES, body.categories) |
      syncInPlace(CONDITIONS, body.conditions) |
      syncInPlace(CAMPUSES, body.campuses);
    return !!changed;
  }).catch(function (err) {
    console.warn('[海大易物] 读取选项失败，继续用本地默认值：' + ((err && err.message) || '未知错误'));
    return false;
  });
}

/** 当前登录 token；未登录返回空串。 */
/** 当前登录用户的微信 openid；没登录或旧版登录过则返回空串 */
function getOpenid() {
  try {
    const raw = wx.getStorageSync(KEY.openid);
    if (!raw) return '';
    if (typeof raw === 'string' && raw.charAt(0) === '"') {
      try { return String(JSON.parse(raw)); } catch (e) { /* 按原样用 */ }
    }
    return String(raw);
  } catch (err) {
    return '';
  }
}

function readToken() {
  try {
    const raw = wx.getStorageSync(KEY.token);
    if (raw === '' || raw === null || raw === undefined) return '';
    if (typeof raw !== 'string') return String(raw);

    // 新格式：writeJSON 写入，形如 "abc123"（带引号）
    if (raw.charAt(0) === '"') {
      try {
        return String(JSON.parse(raw));
      } catch (err) {
        /* 解析失败就按旧格式处理 */
      }
    }
    // 旧格式：老版本直接 setStorageSync 存的裸字符串，兼容它，否则老设备会一直是空 token
    return raw;
  } catch (err) {
    return '';
  }
}


/**
 * 启动时静默校验登录态。
 * 本地有 user + token 不代表 token 还有效（换设备、会话被清理、旧版本遗留都会失效）。
 * 这里故意打一个「必须登录」的只读接口，靠 cloudRequest 的 401 分支自动清理登录态，
 * 这样用户一进小程序就是真实的登录状态，不会在操作到一半才被拦。
 * 返回 Promise<boolean>，页面不需要等待。
 */
function validateSession() {
  if (CONFIG.mode === 'local') {
    return Promise.resolve(!!readToken() || isLoggedIn());
  }
  if (!readToken()) {
    clearLoginState();
    return Promise.resolve(false);
  }
  return httpDriver.getFavorites().then(function () {
    return isLoggedIn();
  }).catch(function () {
    return isLoggedIn();
  });
}

/** token 被服务端拒绝时调用：只清登录态，不动其它本地缓存。 */
function clearLoginState() {
  try {
    wx.removeStorageSync(KEY.user);
    wx.removeStorageSync(KEY.token);
  } catch (err) {
    console.warn('[海大易物] 清理失效登录态失败', err);
  }
}

// 云函数返回的是 { statusCode, body }，这里归一成与 http 模式一样的 resolve/reject。
function cloudRequest(method, path, data) {
  return new Promise(function (resolve, reject) {
    if (!wx.cloud || !wx.cloud.callFunction) {
      const err = new Error('当前基础库不支持云开发，请升级微信版本');
      err.isNetworkError = true;
      reject(err);
      return;
    }
    wx.cloud.callFunction({
      name: CONFIG.cloudFunction || 'api',
      data: {
        method: method,
        path: path,
        body: data === undefined ? null : data,
        // 身份凭证：云函数据此认定"你是谁"，请求体里的 userId 一律不作为身份来源
        headers: { 'x-user-token': readToken() }
      },
      success: function (res) {
        const r = (res && res.result) || {};
        const code = Number(r.statusCode) || 0;
        if (code >= 200 && code < 300) {
          resolve(r.body);
          return;
        }
        const body = r.body || {};
        const err = new Error(body.message || body.error || ('请求失败 HTTP ' + code));
        err.statusCode = code;
        err.body = body;

        // 服务端说没登录，说明本地存的 token 已经失效（换过设备、会话被清、旧版本遗留）。
        // 直接清掉本地登录态，让 isLoggedIn() 立刻返回 false，用户去登录页重新登录，
        // 而不是留在页面里反复看到"请先登录"却不知道该做什么。
        if (code === 401) clearLoginState();

        // 被封禁：清本地登录态并统一提示一次，避免每个页面各弹一遍
        if (code === 403 && body.error === 'BANNED') {
          clearLoginState();
          if (path !== '/api/accounts/login') notifyBanned(body.message || '账号已被封禁');
        }

        reject(err);
      },
      fail: function (e) {
        const err = new Error('云函数调用失败：' + ((e && e.errMsg) || '未知错误'));
        err.isNetworkError = true;
        reject(err);
      }
    });
  });
}

// =====================================================================
// local 驱动：全部数据来自 wx.getStorageSync
// =====================================================================

const localDriver = {
  getItems() {
    return Promise.resolve(sortByCreatedDesc(readLocalItems().map(normalizeItem)));
  },

  getItemById(id) {
    const found = readLocalItems().filter(function (item) {
      return item.id === id;
    })[0];
    return Promise.resolve(found ? normalizeItem(found) : null);
  },

  addItem(input) {
    const items = readLocalItems();
    const me = readMe() || {};
    const values = input || {};
    const item = normalizeItem({
      id: makeId('i'),
      title: String(values.title || '').trim(),
      desc: String(values.desc || '').trim(),
      price: Math.round(Number(values.price) * 100) / 100,
      category: values.category,
      condition: values.condition,
      campus: values.campus,
      sellerName: me.nickname || '未登录用户',
      sellerId: me.id || '',
      coverColor: COVER_COLORS[items.length % COVER_COLORS.length],
      coverImage: String(values.coverImage || ''),
      createdAt: Date.now(),
      status: 'on',
      views: 1
    });
    items.unshift(item);
    writeLocalItems(items);
    return Promise.resolve(item);
  },

  setItemStatus(id, status) {
    if (status !== 'on' && status !== 'off' && status !== 'sold') return Promise.resolve(null);
    const items = readLocalItems();
    for (let i = 0; i < items.length; i += 1) {
      if (items[i].id === id) {
        items[i].status = status;
        writeLocalItems(items);
        return Promise.resolve(normalizeItem(items[i]));
      }
    }
    return Promise.resolve(null);
  },

  toggleFavorite(id) {
    const ids = readFavoriteIds();
    const index = ids.indexOf(id);
    if (index === -1) ids.unshift(id);
    else ids.splice(index, 1);
    writeJSON(KEY.favorites, ids);
    return Promise.resolve(index === -1);
  },

  getFavorites() {
    const items = readLocalItems().map(normalizeItem);
    const favorites = readFavoriteIds().map(function (id) {
      return items.filter(function (item) { return item.id === id; })[0];
    }).filter(function (item) { return !!item; });
    return Promise.resolve(favorites);
  },

  getConversation(itemId, buyerId) {
    return Promise.resolve(readConversation(String(itemId || ''), String(buyerId || '')));
  },

  // 会话只在这里懒创建：第一条消息真正发出来时才写 storage，只看不聊不会留任何记录
  appendMessage(itemId, buyerId, from, text, extra) {
    const id = String(itemId || '');
    const buyer = String(buyerId || '');
    if (!id || !buyer) return Promise.resolve(null);
    const opt = extra || {};
    const isImage = opt.type === 'image';
    let conv = readConversation(id, buyer);
    if (!conv) {
      const item = findLocalItem(id);
      if (!item) return Promise.resolve(null);
      conv = createConversation(item, buyer);
    }
    const message = normalizeMessage({
      id: makeId('m'),
      from: from === 'seller' ? 'seller' : 'buyer',
      type: isImage ? 'image' : 'text',
      text: isImage ? '' : String(text || ''),
      image: isImage ? String(opt.image || '') : '',
      createdAt: Date.now(),
      quote: normalizeQuote(opt.quote)
    });
    conv.messages.push(message);
    writeConversation(conv);
    return Promise.resolve(message);
  },

  getConversations(userId) {
    const me = String(userId || '');
    if (!me) return Promise.resolve([]);
    const list = [];
    listConversationKeys().forEach(function (key) {
      const raw = readJSON(key, null);
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
      const conv = normalizeConversation(raw, '', '');
      if (me !== conv.sellerId && me !== conv.buyerId) return;
      // 空会话（一条消息都没有）不进列表：会话记录只在 appendMessage 时才产生
      if (!conv.messages.length) return;
      const isSeller = me === conv.sellerId;
      const last = conv.messages.length ? conv.messages[conv.messages.length - 1] : null;
      list.push({
        key: key,
        itemId: conv.itemId,
        buyerId: conv.buyerId,
        itemTitle: conv.itemTitle,
        counterpartName: isSeller ? conv.buyerName : conv.sellerName,
        lastText: last ? last.text : '',
        lastAt: last ? last.createdAt : 0,
        unread: unreadCount(conv, me)
      });
    });
    list.sort(function (a, b) {
      return (b.lastAt || 0) - (a.lastAt || 0);
    });
    return Promise.resolve(list);
  },

  // 按当前登录用户身份，只更新自己那一侧的 ReadAt
  markConversationRead(itemId, buyerId) {
    const conv = readConversation(String(itemId || ''), String(buyerId || ''));
    const me = readMe();
    if (!conv || !me) return Promise.resolve(null);
    const now = Date.now();
    if (me.id === conv.sellerId) conv.sellerReadAt = now;
    else if (me.id === conv.buyerId) conv.buyerReadAt = now;
    else return Promise.resolve(conv);
    writeConversation(conv);
    return Promise.resolve(conv);
  },

  // tabBar 红点用「有未读的会话数」，不是消息条数
  getUnreadTotal(userId) {
    const me = String(userId || '');
    if (!me) return Promise.resolve(0);
    let total = 0;
    listConversationKeys().forEach(function (key) {
      const raw = readJSON(key, null);
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
      const conv = normalizeConversation(raw, '', '');
      if (me !== conv.sellerId && me !== conv.buyerId) return;
      if (!conv.messages.length) return;
      if (unreadCount(conv, me) > 0) total += 1;
    });
    return Promise.resolve(total);
  },

  // 详情页进来一次 +1；找不到商品返回 null，不凭空造数据
  bumpViews(id) {
    const items = readLocalItems();
    for (let i = 0; i < items.length; i += 1) {
      if (items[i].id === id) {
        items[i].views = (Number(items[i].views) || 0) + 1;
        writeLocalItems(items);
        return Promise.resolve(normalizeItem(items[i]));
      }
    }
    return Promise.resolve(null);
  }
};

// =====================================================================
// http 驱动：wx.request 打本机 Node 后端（契约见 server/api.md）
// =====================================================================

// 本次启动已上报过浏览量的商品，避免同一个会话反复计数
const bumpedViews = {};

const httpDriver = {
  getItems() {
    return request('GET', '/api/items').then(function (body) {
      const list = (body && body.items) || [];
      return sortByCreatedDesc(list.map(normalizeItem));
    });
  },

  getItemById(id) {
    return request('GET', '/api/items/' + encodeURIComponent(id)).then(function (body) {
      return body && body.item ? normalizeItem(body.item) : null;
    }).catch(function (err) {
      if (err.statusCode === 404) return null;   // 下架 / 删除后按「不存在」处理
      throw err;
    });
  },

  addItem(input) {
    const me = readMe() || {};
    const values = input || {};
    const payload = {
      id: makeId('i'),
      title: String(values.title || '').trim(),
      desc: String(values.desc || '').trim(),
      price: Math.round(Number(values.price) * 100) / 100,
      category: values.category,
      condition: values.condition,
      campus: values.campus,
      sellerName: me.nickname || '未登录用户',
      sellerId: me.id || '',
      coverImage: String(values.coverImage || ''),
      status: 'on',
      createdAt: Date.now()
    };
    return request('POST', '/api/items', payload).then(function (body) {
      return normalizeItem(body && body.item);
    });
  },

  setItemStatus(id, status, extra) {
    if (status !== 'on' && status !== 'off' && status !== 'sold') return Promise.resolve(null);
    // 标记为已售出时把「卖给谁」一起写进商品，供「我买到的 / 我卖出的」精确判断
    var payload = { status: status };
    if (extra && status === 'sold') {
      // 用 hasOwnProperty 判断，soldTo 为空字符串时也要能发给服务端（撤销指定买家）
      if (Object.prototype.hasOwnProperty.call(extra, 'soldTo')) payload.soldTo = String(extra.soldTo || '');
      if (Object.prototype.hasOwnProperty.call(extra, 'soldToName')) payload.soldToName = String(extra.soldToName || '');
    }
    return request('PATCH', '/api/items/' + encodeURIComponent(id), payload)
      .then(function (body) {
        return body && body.item ? normalizeItem(body.item) : null;
      });
  },

  // ---------- 收藏（服务端 favorites 表） ----------
  // 返回值保持旧语义：resolve 的是「这次操作之后是否已收藏」的 boolean，页面用它切按钮文案
  toggleFavorite(id) {
    var me = readMe();
    var itemId = String(id || '');
    if (!me) return Promise.reject(makeAuthError('FAVORITE_FAILED', '请先登录'));
    if (!itemId) return Promise.resolve(false);
    return request('POST', '/api/favorites', { userId: me.id, itemId: itemId }).then(function (body) {
      return !!(body && body.favorited);
    });
  },

  // 服务端只给 id 列表，商品对象还是要按 /api/items 解析：与旧实现拼装顺序一致（收藏在前）
  getFavorites() {
    var me = readMe();
    if (!me) return Promise.resolve([]);
    return request('GET', '/api/favorites?userId=' + encodeURIComponent(me.id)).then(function (body) {
      var ids = (body && body.itemIds) || [];
      return httpDriver.getItems().then(function (items) {
        return ids.map(function (id) {
          return items.filter(function (item) { return item.id === id; })[0];
        }).filter(function (item) { return !!item; });
      });
    });
  },

  // ---------- 私信会话（服务端 conversations 表，一件商品 × 一个买家一条） ----------
  // 读不到就是 null：会话只在第一条消息发出来时才由服务端创建，这里绝不建空会话
  getConversation(itemId, buyerId) {
    var id = String(itemId || '');
    var buyer = String(buyerId || '');
    if (!id || !buyer) return Promise.resolve(null);
    var url = '/api/conversations/' + encodeURIComponent(id) + '/' + encodeURIComponent(buyer);
    return request('GET', url).then(function (body) {
      return body && body.conversation ? normalizeConversation(body.conversation, id, buyer) : null;
    }).catch(function (err) {
      // 只有 404 才代表「真的还没有会话」；网络/云服务异常交给页面显示错误态
      if (err && err.statusCode === 404) return null;
      throw err;
    });
  },

  // 发一条私信：resolve 的是刚落库的那条消息（页面 appendMessage 的用法没变）
  // 会话快照字段：readMe() 能给的（我自己这一侧的昵称）先带上，商品标题 / 卖家 id
  // 服务端会根据 itemId 从自己的 items / accounts 表补齐，客户端不必为此多请求一次。
  appendMessage(itemId, buyerId, from, text, extra) {
    var id = String(itemId || '');
    var buyer = String(buyerId || '');
    if (!id || !buyer) return Promise.resolve(null);
    var me = readMe() || {};
    var isSeller = !!me.id && me.id !== buyer;
    var opt = extra || {};
    var isImage = opt.type === 'image';
    var payload = {
      from: from === 'seller' ? 'seller' : 'buyer',
      type: isImage ? 'image' : 'text',
      image: isImage ? String(opt.image || '') : '',
      text: isImage ? '' : String(text || '').trim(),
      itemTitle: '',
      sellerId: isSeller ? String(me.id) : '',
      buyerName: isSeller ? '' : String(me.nickname || ''),
      sellerName: isSeller ? String(me.nickname || '') : '',
      quote: normalizeQuote(opt.quote)
    };
    var url = '/api/conversations/' + encodeURIComponent(id) + '/' + encodeURIComponent(buyer) + '/messages';
    return request('POST', url, payload).then(function (body) {
      var conv = normalizeConversation(body && body.conversation, id, buyer);
      // 页面只需要「刚发出去的那条」，取会话里最后一条返回
      return conv.messages.length ? conv.messages[conv.messages.length - 1] : null;
    });
  },

  // 撤回消息（发送方本人；时间限制在服务端按产品规则决定）
  recallMessage(itemId, buyerId, msgId) {
    var url = '/api/conversations/' + encodeURIComponent(String(itemId || '')) +
      '/' + encodeURIComponent(String(buyerId || '')) +
      '/messages/' + encodeURIComponent(String(msgId || ''));
    return request('DELETE', url, null);
  },

  // 只在我这一侧删除这条消息
  hideMessage(itemId, buyerId, msgId) {
    var url = '/api/conversations/' + encodeURIComponent(String(itemId || '')) +
      '/' + encodeURIComponent(String(buyerId || '')) +
      '/messages/' + encodeURIComponent(String(msgId || ''));
    return request('PATCH', url, { hide: true });
  },

  getConversations(userId) {
    var me = String(userId || '');
    if (!me) return Promise.resolve([]);
    return request('GET', '/api/conversations?userId=' + encodeURIComponent(me)).then(function (body) {
      var list = (body && body.conversations) || [];
      return list.map(function (row) {
        var itemId = String(row.itemId || '');
        var buyerId = String(row.buyerId || '');
        return {
          // messages 页的 wx:key 用的是 key，本地实现里是 storage 键名，这里按同样规则拼
          key: chatKey(itemId, buyerId),
          itemId: itemId,
          buyerId: buyerId,
          itemTitle: String(row.itemTitle || ''),
          counterpartName: String(row.counterpartName || ''),
          lastText: String(row.lastText || ''),
          lastAt: Number(row.lastAt) || 0,
          unread: Number(row.unread) || 0,
          // 我是这笔交易的哪一方 + 对方 id：仅供「我买到的 / 我卖出的」和评价使用
          role: row.role === 'seller' ? 'seller' : 'buyer',
          sellerId: String(row.sellerId || ''),
          sellerName: String(row.sellerName || ''),
          buyerName: String(row.buyerName || ''),
          otherId: row.role === 'seller' ? String(row.buyerId || '') : String(row.sellerId || '')
        };
      });
    });
  },

  // 已读：只更新自己那一侧的 ReadAt，服务端按 userId 判断是哪一侧
  markConversationRead(itemId, buyerId) {
    var id = String(itemId || '');
    var buyer = String(buyerId || '');
    var me = readMe();
    if (!id || !buyer || !me) return Promise.resolve(null);
    var url = '/api/conversations/' + encodeURIComponent(id) + '/' + encodeURIComponent(buyer) + '/read';
    return request('PATCH', url, { userId: me.id }).then(function (body) {
      return body && body.conversation ? normalizeConversation(body.conversation, id, buyer) : null;
    }).catch(function (err) {
      console.warn('[海大易物] 标记已读失败：' + ((err && err.message) || '未知错误'));
      return null;
    });
  },

  // tabBar 红点：仍是「有未读的会话数」，直接用会话列表里每条的 unread 数出来
  getUnreadTotal(userId) {
    return httpDriver.getConversations(userId).then(function (list) {
      var total = 0;
      (list || []).forEach(function (row) {
        if (Number(row.unread) > 0) total += 1;
      });
      return total;
    }).catch(function () {
      return 0;
    });
  },

  // ---------- 浏览记录（服务端 historyEntries 表） ----------
  // 与旧的本地实现保持同一套返回值：resolve true / false，失败时 reject（详情页已有 catch）
  addHistory(itemId) {
    var me = readMe();
    var id = String(itemId || '');
    if (!me || !id) return Promise.resolve(false);
    return request('POST', '/api/history', { userId: me.id, itemId: id }).then(function () {
      return true;
    });
  },

  // 服务端只回 { itemId, viewedAt }，商品对象按 /api/items 拼，顺序就是服务端给的最近浏览倒序
  getHistory() {
    var me = readMe();
    if (!me) return Promise.resolve([]);
    return request('GET', '/api/history?userId=' + encodeURIComponent(me.id)).then(function (body) {
      var entries = (body && body.entries) || [];
      return httpDriver.getItems().then(function (items) {
        var byId = {};
        items.forEach(function (item) { byId[item.id] = item; });
        var list = [];
        entries.forEach(function (entry) {
          var item = byId[String(entry.itemId || '')];
          if (!item) return;   // 商品已被删除的直接跳过，与旧实现一致
          var view = normalizeItem(item);
          view.viewedAt = Number(entry.viewedAt) || 0;
          list.push(view);
        });
        list.sort(function (a, b) { return (b.viewedAt || 0) - (a.viewedAt || 0); });
        return list;
      });
    });
  },

  clearHistory() {
    var me = readMe();
    if (!me) return Promise.resolve(false);
    return request('DELETE', '/api/history?userId=' + encodeURIComponent(me.id)).then(function () {
      return true;
    });
  },

  // 浏览量由服务端自增。同一次启动里同一件商品只上报一次：
  // 每次浏览都要整库读+写一遍，在"整库一条文档"的模型下是最贵的操作，
  // 而且用户来回翻同一件商品会把计数刷得很难看。
  bumpViews(id) {
    const key = String(id || '');
    if (!key) return Promise.resolve(null);
    if (bumpedViews[key]) return Promise.resolve(null);
    bumpedViews[key] = true;
    return request('POST', '/api/items/' + encodeURIComponent(key) + '/views')
      .then(function (body) { return body && body.item ? normalizeItem(body.item) : null; })
      .catch(function () {
        delete bumpedViews[key];   // 上报失败就允许下次重试
        return null;
      });
  }
};

// =====================================================================
// 远程接口（评论 / 举报 / 信用评价）
// 这一组方法不走 driver：local 与 http 两种模式下都直接打 CONFIG.baseUrl，
// 因为评论、举报、评价只存在于服务端（server/store.js 的 comments / reports / ratings），
// 小程序本机 storage 里没有对应的表，也没有办法离线补一份。
// 后端没启动时（wx.request 的 fail 分支）统一包成带 isNetworkError 的错误对象，
// 页面层据此提示「服务未启动，请先运行 node server.js」，不会白屏也不会崩。
// =====================================================================

let bannedNotified = false;

/** 被封禁时只提示一次，并把人送回登录页 */
function notifyBanned(message) {
  if (bannedNotified) return;
  bannedNotified = true;
  try {
    if (typeof wx !== 'undefined' && wx.showModal) {
      wx.showModal({
        title: '账号不可用',
        content: message || '账号已被封禁',
        showCancel: false,
        confirmText: '知道了',
        complete: function () {
          bannedNotified = false;
          if (wx.reLaunch) wx.reLaunch({ url: '/pages/login/index' });
        }
      });
    }
  } catch (err) {
    bannedNotified = false;
  }
}

function remoteRequest(method, path, data) {
  return request(method, path, data).catch(function (err) {
    // request() 给 HTTP 4xx / 5xx 的错误带了 statusCode；没有 statusCode 说明根本没连上后端
    if (!err || !err.statusCode) {
      const netErr = new Error('服务未启动，请先运行 node server.js');
      netErr.isNetworkError = true;
      netErr.raw = err;
      throw netErr;
    }
    throw err;
  });
}

/** 页面统一的错误文案：网络错误说清原因，其余用后端给的 message。 */
function remoteErrorText(err) {
  if (err && err.isNetworkError) {
    return CONFIG.mode === 'cloud' ? '云服务暂时不可用，请稍后重试' : '服务未启动，请先运行 node server.js';
  }
  if (err && err.statusCode === 409) return (err.body && err.body.message) || err.message || '操作冲突，请稍后重试';
  if (err && err.statusCode === 403 && err.body && err.body.error === 'NOT_A_DEAL') {
    return err.body.message || '只有成交的买卖双方可以互相评价';
  }
  // 服务端字段校验失败时，具体原因在 body.fields 里，逐条挑出第一条给用户看，
  // 否则页面只会弹出 "VALIDATION" 这种看不懂的英文。
  if (err && err.body && err.body.fields) {
    const first = firstFieldMessage(err.body);
    if (first) return first;
  }
  return (err && err.message) || '操作失败，请重试';
}

// 某件商品的评论（服务端只返回未软删的），按时间正序
function getComments(itemId) {
  return remoteRequest('GET', '/api/comments?itemId=' + encodeURIComponent(String(itemId || '')))
    .then(function (body) {
      return (body && body.comments) || [];
    });
}

// 发表评论：成功后返回服务端落库的那条记录
function deleteComment(id) {
  return remoteRequest('DELETE', '/api/comments/' + encodeURIComponent(String(id || '')), null);
}

function addComment(payload) {
  return remoteRequest('POST', '/api/comments', payload || {}).then(function (body) {
    return body && body.comment;
  });
}

// 提交举报（投诉）：服务端只存 itemTitle 快照，不校验商品是否存在
function addReport(payload) {
  return remoteRequest('POST', '/api/reports', payload || {}).then(function (body) {
    return body && body.report;
  });
}

/** 我提交过的举报及处理结果 */
function getMyReports() {
  return remoteRequest('GET', '/api/reports/mine').then(function (body) {
    return (body && body.reports) || [];
  });
}

/** 卖家指定买家：按关键词搜索全部注册用户（服务端返回脱敏后的候选列表）。 */
function searchUsers(keyword) {
  return remoteRequest('GET', '/api/users?keyword=' + encodeURIComponent(String(keyword || '').trim()))
    .then(function (body) {
      return (body && body.users) || [];
    });
}

// 信用评价：同一件商品同一个人只能评一次，重复时后端回 409 ALREADY_RATED
function submitRating(payload) {
  return remoteRequest('POST', '/api/ratings', payload || {}).then(function (body) {
    return body && body.rating;
  });
}

// 某个用户收到的评价：{ ratings, average（保留一位小数）, count }，无评价时 0 / 0
function getUserRatings(userId) {
  return remoteRequest('GET', '/api/ratings?userId=' + encodeURIComponent(String(userId || '')))
    .then(function (body) {
      return {
        ratings: (body && body.ratings) || [],
        average: Number(body && body.average) || 0,
        count: Number(body && body.count) || 0
      };
    });
}

/**
 * 订阅「我参与的所有会话」。
 * chatMessages 每条文档里都有 members: [卖家 openid, 买家 openid]，
 * 用等值查询匹配数组（MongoDB 语义：数组包含该值即命中）。
 * 只做「有变化」的通知，列表内容仍由页面调 getConversations 拿，
 * 避免在客户端重算未读数、最后一条消息这些由服务端算好的字段。
 */
function watchMessageList(openid, handlers) {
  const opts = handlers || {};
  if (CONFIG.mode !== 'cloud') return null;
  if (!openid) return null;
  if (typeof wx === 'undefined' || !wx.cloud || !wx.cloud.database) return null;
  try {
    let first = true;
    return wx.cloud.database()
      .collection('chatMessages')
      .where({ members: String(openid) })
      .watch({
        onChange(snapshot) {
          // 首次推送是初始快照，页面自己会拉一次，不必重复刷新
          if (first) { first = false; return; }
          if (opts.onChange) opts.onChange(snapshot);
        },
        onError(err) {
          console.warn('[海大易物] 会话列表订阅中断：' + ((err && err.message) || err));
          if (opts.onError) opts.onError(err);
        }
      });
  } catch (err) {
    console.warn('[海大易物] 会话列表订阅失败：' + ((err && err.message) || err));
    if (opts.onError) opts.onError(err);
    return null;
  }
}

/**
 * 订阅一条私信的实时消息（云数据库 watch）。
 * 返回 { close() } 句柄；不是 cloud 模式、或基础库不支持时返回 null，调用方退回轮询。
 * 服务端每发一条消息就往 chatMessages 集合镜像一条，安全规则限制只有会话双方能读。
 */
function watchChatMessages(itemId, buyerId, handlers) {
  const opts = handlers || {};
  if (CONFIG.mode !== 'cloud') return null;
  if (typeof wx === 'undefined' || !wx.cloud || !wx.cloud.database) return null;
  const item = String(itemId || '');
  const buyer = String(buyerId || '');
  if (!item || !buyer) return null;
  // 数据库安全规则是 auth.openid in doc.members，watch 的查询条件里也必须带上 members，
  // 否则即使 members 已经填了 openid，查询也会被权限规则拒绝（initWatchFail）。
  const openid = getOpenid();
  if (!openid) return null;

  try {
    return wx.cloud.database()
      .collection('chatMessages')
      .where({ chatKey: item + '__' + buyer, members: openid })
      .watch({
        onChange(snapshot) {
          const docs = (snapshot && snapshot.docs) || [];
          for (let i = 0; i < docs.length; i += 1) {
            if (opts.onMessage) opts.onMessage(docs[i]);
          }
        },
        onError(err) {
          console.warn('[海大易物] 实时订阅中断：' + ((err && err.message) || err));
          if (opts.onError) opts.onError(err);
        }
      });
  } catch (err) {
    console.warn('[海大易物] 实时订阅失败：' + ((err && err.message) || err));
    if (opts.onError) opts.onError(err);
    return null;
  }
}

/**
 * 我发出的评价（按 fromUserId 过滤）。
 * 用来判断「这笔交易我评过没有」——服务端规则是同一 (itemId, fromUserId) 只能评一次。
 */
function getSentRatings(userId) {
  return remoteRequest('GET', '/api/ratings?fromUserId=' + encodeURIComponent(String(userId || '')))
    .then(function (body) { return (body && body.ratings) || []; })
    .catch(function (err) {
      console.warn('[海大易物] 读取已发出的评价失败：' + ((err && err.message) || '未知错误'));
      return [];
    });
}

// 只有 'local' 才用本地驱动；'http' 与 'cloud' 都走 request() 分发
// （request() 内部再按 mode 选 wx.request 或 wx.cloud.callFunction）。
// 以前写的是 mode === 'http' ? httpDriver : localDriver，切到 cloud 后会错选本地驱动，
// 表现为商品列表和发布全都在读写手机本地 storage，云端一条数据都没有。
const driver = CONFIG.mode === 'local' ? localDriver : httpDriver;

/**
 * 未读消息总条数：所有会话里「对方发来、我还没读」的消息条数之和。
 *
 * tabBar 的绿色角标用这个数——用户看到的是「收到几条消息」，
 * 用 getUnreadTotal 的「有未读的会话数」会和实际条数对不上（一个会话可能压了 5 条）。
 * 两种模式都基于 driver.getConversations：它本来就带每条会话的 unread，不用再多打一次接口。
 */
function getUnreadMessageTotal(userId) {
  const me = String(userId || '');
  if (!me) return Promise.resolve(0);
  return driver.getConversations(me).then(function (list) {
    let total = 0;
    (list || []).forEach(function (row) {
      total += Number(row.unread) || 0;
    });
    return total;
  }).catch(function (err) {
    console.warn('[海大易物] 读取未读消息条数失败：' + ((err && err.message) || '未知错误'));
    return 0;
  });
}

module.exports = {
  config: CONFIG,
  campuses: CAMPUSES,
  categories: CATEGORIES,
  conditions: CONDITIONS,
  loadMeta: loadMeta,
  getItems: driver.getItems,
  getItemById: driver.getItemById,
  addItem: driver.addItem,
  uploadImage: uploadImage,
  setItemStatus: driver.setItemStatus,
  toggleFavorite: driver.toggleFavorite,
  bumpViews: driver.bumpViews,
  getFavorites: driver.getFavorites,
  // 浏览记录两种模式各有一套：local 是模块级函数（读 haidayiwu.v1.history.<userId>），
  // http 走服务端 historyEntries 表，按 mode 二选一，页面调用方式完全一样。
  // 判据必须是 'local'：http 与 cloud 都走服务端的 historyEntries 表
  addHistory: CONFIG.mode === 'local' ? addHistory : httpDriver.addHistory,
  getHistory: CONFIG.mode === 'local' ? getHistory : httpDriver.getHistory,
  clearHistory: CONFIG.mode === 'local' ? clearHistory : httpDriver.clearHistory,
  getConversation: driver.getConversation,
  appendMessage: driver.appendMessage,
  recallMessage: httpDriver.recallMessage,
  hideMessage: httpDriver.hideMessage,
  getConversations: driver.getConversations,
  markConversationRead: driver.markConversationRead,
  getUnreadTotal: driver.getUnreadTotal,
  // 未读消息条数：tabBar 绿色角标和「我的 → 消息中心」右侧的数字都用它
  getUnreadMessageTotal: getUnreadMessageTotal,
  login: login,
  register: register,
  initLocalAccounts: initLocalAccounts,
  logout: logout,
  isLoggedIn: isLoggedIn,
  validateSession: validateSession,
  getMe: getMe,
  getComments: getComments,
  addComment: addComment,
  deleteComment: deleteComment,
  addReport: addReport,
  getMyReports: getMyReports,
  searchUsers: searchUsers,
  submitRating: submitRating,
  getUserRatings: getUserRatings,
  getSentRatings: getSentRatings,
  watchChatMessages: watchChatMessages,
  watchMessageList: watchMessageList,
  getOpenid: getOpenid,
  errorText: remoteErrorText
};
