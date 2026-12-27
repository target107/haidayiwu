/**
 * 海大易物 · 数据层
 * 只用 Node 内置模块（fs / path / crypto），不依赖任何第三方包。
 * 负责：db.json 的读写（原子写）、首次启动的种子数据初始化、
 *       商品 / 私信 / 用户 / 评论 / 举报 / 信用评价的增删改查与字段校验。
 * db.json 结构：{ items, messages, users, comments, reports, ratings, accounts }。
 * accounts 是账号表：密码只存 crypto.scryptSync 的哈希与每账号独立随机 salt，明文从不落盘。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// ---- 云开发适配层：整个数据库存成云数据库里的一条文档 ----
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const cloudDb = cloud.database();
const COLLECTION = 'kv';
// 实时推送用的独立集合：一条消息一条记录，客户端 watch 它拿增量。
// 数据库安全规则必须设成「read: auth.openid in doc.members」，
// 否则整条消息不会被推送，watch 会报权限错误（此时前端自动回退到轮询）。
const CHAT_COLLECTION = 'chatMessages';
const DOC_ID = 'db';
const PREV_DOC_ID = 'db_prev';   // 上一版快照，事故后可用于人工恢复

const SNAPSHOT_INTERVAL = 60 * 1000;   // 快照最小间隔，避免每次写都多存一份整库
let lastSnapshotAt = 0;

const DATA_DIR = path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const TMP_FILE = path.join(DATA_DIR, 'db.json.tmp');
const SEED_FILE = path.join(DATA_DIR, 'seed.json');

// ---- 与前端 views.js 中的选项常量保持一致 ----
const CATEGORIES = ['教材书籍', '自行车', '生活用品', '数码电子', '其他'];
const CONDITIONS = ['全新', '几乎全新', '轻微使用痕迹', '明显使用痕迹'];
// 小程序通过 GET /api/meta 直接取这三份选项，前端不再各自硬编码。
const CAMPUS_OPTIONS = [
  '崂山校区·南海苑',
  '崂山校区·东海苑',
  '崂山校区·北海苑',
  '鱼山校区·学生公寓',
  '浮山校区',
  '西海岸校区·听海苑',
  '西海岸校区·望海苑'
];
// 校验比选项宽一格：末尾保留已废弃的粗粒度值，只为兼容历史数据。
const CAMPUSES = CAMPUS_OPTIONS.concat(['西海岸校区']);
const ITEM_STATUS = ['on', 'off', 'sold'];
const MESSAGE_FROM = ['me', 'seller'];

// 新商品没有真实图片时轮换使用的柔和占位色（与前端一致）
const COVER_COLORS = ['#dbeafe', '#fde68a', '#c7f0d8', '#fbcfe8', '#e0e7ff', '#fed7aa',
  '#bfdbfe', '#d9f99d', '#fecaca', '#a7f3d0', '#ddd6fe', '#fef08a'];

// 字段长度 / 数值上限
const LIMITS = {
  title: 60,        // 标题最多 60 字
  desc: 500,        // 描述最多 500 字
  text: 300,        // 私信最多 300 字
  sellerName: 20,   // 卖家昵称最多 20 字
  price: 99999,     // 价格上限
  id: 64,           // 客户端自带 id 的长度上限
  image: 400,       // 云存储 fileID 长度上限
  commentText: 200, // 评论内容最多 200 字
  reportDetail: 200, // 举报补充说明最多 200 字
  ratingComment: 120 // 信用评价评语最多 120 字
};

// 演示用当前用户（与前端 store.js 的 DEFAULT_USER 对齐）
const SELF_USER = {
  id: 'u_self',
  name: '校园用户0823',
  campus: '崂山校区·南海苑',
  verified: true,
  studentId: '220100010823',
  realName: '校园用户0823'
};

// ---------- 账号种子与密码哈希 ----------
// 与 miniprogram/utils/api.js 的 DEFAULT_ACCOUNTS 对齐：学号 / 姓名 / 昵称 / 校区一字不改，
// 这样前端不再本地校验密码之后，老用户仍然用原来的学号密码登录。
// 密码 123456 只以 scrypt 哈希形式存在，明文仅出现在下面这份种子定义里，且只在建库时用一次。
const SEED_ACCOUNT_CREATED_AT = 1735660800000; // 预置账号的 createdAt 固定，便于复现和排查
const SEED_ACCOUNT_PASSWORD = '123456';
const SEED_ACCOUNTS = [
  { id: 'u_zhangsan', studentId: '220100010823', realName: '张三', nickname: '张三', campus: '崂山校区·南海苑' },
  { id: 'u_lisi', studentId: '220200020456', realName: '李四', nickname: '李四', campus: '崂山校区·东海苑' },
  { id: 'u_wangwu', studentId: '220300030789', realName: '王五', nickname: '王五', campus: '西海岸校区·听海苑' },
  { id: 'u_zhaoliu', studentId: '220400041122', realName: '赵六', nickname: '赵六', campus: '鱼山校区·学生公寓' },
  { id: 'u_sunqi', studentId: '220500052233', realName: '孙七', nickname: '孙七', campus: '浮山校区' },
  { id: 'u_zhouba', studentId: '220600063344', realName: '周八', nickname: '周八', campus: '西海岸校区·听海苑' }
];

// 学号不存在时用来做一次同代价的哈希，避免攻击者靠响应时间枚举已注册学号
const DUMMY_SALT = 'dummy-salt-for-timing-only-do-not-use';

/** 每个账号一份独立随机 salt（16 字节 hex），绝不复用。 */
function makeSalt() {
  return crypto.randomBytes(16).toString('hex');
}

/** 密码哈希：Node 内置 crypto.scryptSync(password, salt, 64) 的 hex，零第三方依赖。 */
function hashPassword(password, salt) {
  return crypto.scryptSync(String(password), String(salt), 64).toString('hex');
}

/** 定长比较，避免用 === 比哈希带来的时序差异。 */
function safeEqualHex(a, b) {
  const left = Buffer.from(String(a || ''), 'hex');
  const right = Buffer.from(String(b || ''), 'hex');
  if (left.length === 0 || left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

/** 用内置 6 个账号生成种子账号表（每次调用 salt 都是新随机值，只在建库时跑一次）。 */
function buildSeedAccounts() {
  return SEED_ACCOUNTS.map((seed) => {
    const salt = makeSalt();
    return {
      id: seed.id, // 与旧前端本地账号表的 id 保持一致，老登录态缓存不会因为换 id 而失效
      studentId: seed.studentId,
      realName: seed.realName,
      nickname: seed.nickname,
      campus: seed.campus,
      createdAt: SEED_ACCOUNT_CREATED_AT,
      status: 'normal',
      bannedUntil: 0,
      salt: salt,
      passwordHash: hashPassword(SEED_ACCOUNT_PASSWORD, salt)
    };
  });
}

let db = null; // 内存中的数据库镜像，进程内单例

// ---------- 落盘 ----------

/**
 * 云开发版：不落盘，只打「有改动」标记。
 * store.js 里几十处 writeDb() 调用因此一行都不用改，
 * 由云函数入口在返回前统一调用 flush() 写回云数据库。
 */
let dbDirty = false;
function writeDb() {
  dbDirty = true;
}

// 读到的库版本号。写回时在事务里比对，不一致就抛冲突，由入口重试。
let dbVersion = 0;

/**
 * 把内存中的 db 写回云数据库。
 *
 * 用事务做「版本校验 + 写回」：两个人同时改库时，后写的那个会发现版本号已经变了，
 * 于是抛 VERSION_CONFLICT，入口收到后重新读库、重放请求——这样就不会静默覆盖别人的写入。
 * 返回 { written, conflict }。
 */
async function flush() {
  if (!dbDirty) return { written: false };

  const snapshot = db;
  const expect = dbVersion;
  let prevValue = null;

  try {
    await cloudDb.runTransaction(async (transaction) => {
      const current = await transaction.collection(COLLECTION).doc(DOC_ID).get();
      const version = Number(current.data && current.data.version) || 0;
      if (version !== expect) {
        const err = new Error('VERSION_CONFLICT');
        err.code = 'VERSION_CONFLICT';
        throw err;
      }
      prevValue = (current.data && current.data.value) || null;
      await transaction.collection(COLLECTION).doc(DOC_ID).update({
        data: { value: snapshot, version: version + 1 }
      });
    });
  } catch (err) {
    if (err && (err.code === 'VERSION_CONFLICT' || err.message === 'VERSION_CONFLICT')) {
      return { written: false, conflict: true };
    }
    throw err;
  }

  dbVersion = expect + 1;
  dbDirty = false;

  // 主库已经落盘，这时候推送实时消息才是安全的
  await flushMirrors();

  // 写入成功后把「写入前的那一版」另存一份到 kv/db_prev，事故后可人工恢复。
  // 节流到每分钟最多一次：快照是整库副本，每次写都存会让容量翻倍、写请求翻倍，
  // 而恢复只需要"某一版能用的近邻快照"，一分钟的粒度完全够用。
  const now = Date.now();
  if (now - lastSnapshotAt >= SNAPSHOT_INTERVAL) {
    try {
      await cloudDb.collection(COLLECTION).doc(PREV_DOC_ID).set({
        data: { value: prevValue, version: expect, savedAt: now }
      });
      lastSnapshotAt = now;
    } catch (err) {
      console.warn('[api] 写入上一版快照失败（不影响本次写入）：' + ((err && err.errMsg) || (err && err.message)));
    }
  }

  return { written: true };
}

/** 从商品列表里推导出卖家信息，再补上当前演示用户。 */
function deriveUsers(items) {
  const users = {};
  for (const item of items) {
    if (!item || !item.sellerId || users[item.sellerId]) continue;
    users[item.sellerId] = {
      id: item.sellerId,
      name: item.sellerName || '校园用户',
      campus: item.campus || '',
      verified: true,
      itemsCount: 0
    };
  }
  users[SELF_USER.id] = {
    ...SELF_USER,
    itemsCount: 0
  };
  for (const item of items) {
    if (item && users[item.sellerId]) users[item.sellerId].itemsCount += 1;
  }
  return Object.keys(users).map((key) => users[key]);
}

/**
 * 从云数据库载入数据库。整库存在 kv 集合的 _id 为 db 的一条文档里。
 * 内存中缓存一份，同一次云函数调用内多次读写都走内存。
 */
/** 这个错误是否等于「文档确实不存在」——只有它才允许走初始化。 */
function isDocNotExist(err) {
  if (!err) return false;
  const code = err.errCode !== undefined ? err.errCode : err.code;
  const msg = String((err && (err.errMsg || err.message)) || '');
  return code === -1 || code === 'DATABASE_DOCUMENT_NOT_EXIST' || /not exist|does not exist/i.test(msg);
}

/**
 * 读整库文档。
 * 只有「文档不存在」返回 null；超时、网络抖动、并发限流等一律抛出。
 * 以前这里是 catch 后一律 res = null，结果一次读失败就被当成首次运行，
 * 用种子数据 set() 覆盖整库，把真实数据（商品、账号、会话）全抹掉。
 */
async function readDbDoc() {
  try {
    return await cloudDb.collection(COLLECTION).doc(DOC_ID).get();
  } catch (err) {
    if (isDocNotExist(err)) return null;
    throw new Error('读取云数据库失败：' + ((err && (err.errMsg || err.message)) || String(err)));
  }
}

/** 首次运行建库。用 add 而不是 set：并发下已有文档会因主键冲突失败，绝不会覆盖。 */
async function initSeedDoc() {
  const seedPath = path.join(__dirname, 'data', 'seed.json');
  const seed = JSON.parse(fs.readFileSync(seedPath, 'utf8'));
  const fresh = {
    items: Array.isArray(seed) ? seed : [],
    messages: [],
    users: deriveUsers(Array.isArray(seed) ? seed : []),
    comments: [],
    reports: [],
    ratings: [],
    conversations: [],
    favorites: [],
    historyEntries: [],
    adminSessions: [],
    userSessions: [],
    accounts: buildSeedAccounts()
  };
  try {
    await cloudDb.collection(COLLECTION).add({ data: { _id: DOC_ID, value: fresh, version: 1 } });
  } catch (err) {
    // 并发下别的实例刚建好，交给调用方重读
    console.warn('[api] 初始化建库时发现文档已存在，改为重读');
    return false;
  }
  db = fresh;
  dbVersion = 1;
  dbDirty = false;
  return true;
}

/**
 * 从云数据库载入整库。
 *
 * 每个请求都重新读一次，不做跨请求缓存。
 * 云函数容器是常驻的，一旦复用上一次的 db，就会出现「A 容器刚写完，
 * B 容器还拿着几分钟前的快照」——表现为刚发布的商品打开详情说"已删除"、
 * 列表里时有时无。多读一次文档的代价远小于让用户看到错乱的数据。
 */
async function loadDb() {
  dbDirty = false;
  db = null;
  // 每次读库都清空未发出的实时消息：上一次请求如果撞版本冲突被重放，
  // 那条消息其实并不存在于库里，不该再推给客户端。
  pendingMirrors = [];

  let res = await readDbDoc();

  // 首次运行：文档不存在才用 seed.json 初始化，部署后无需手工粘贴 JSON。
  if (!res || !res.data || !res.data.value) {
    const created = await initSeedDoc();
    if (created) return { initialized: true, items: db.items.length };
    res = await readDbDoc();
    if (!res || !res.data || !res.data.value) {
      throw new Error('云数据库初始化失败：建库后仍读不到文档');
    }
  }

  const parsed = res.data.value;
  dbVersion = Number(res.data && res.data.version) || 0;


  db = {
    items: Array.isArray(parsed.items) ? parsed.items : [],
    messages: Array.isArray(parsed.messages) ? parsed.messages : [],
    users: Array.isArray(parsed.users) && parsed.users.length ? parsed.users : deriveUsers(parsed.items || []),
    comments: Array.isArray(parsed.comments) ? parsed.comments : [],
    reports: Array.isArray(parsed.reports) ? parsed.reports : [],
    ratings: Array.isArray(parsed.ratings) ? parsed.ratings : [],
    conversations: Array.isArray(parsed.conversations) ? parsed.conversations : [],
    favorites: Array.isArray(parsed.favorites) ? parsed.favorites : [],
    historyEntries: Array.isArray(parsed.historyEntries) ? parsed.historyEntries : [],
    accounts: Array.isArray(parsed.accounts) && parsed.accounts.length ? parsed.accounts : buildSeedAccounts(),
    // 会话表：云函数是无状态的，token 必须持久化，否则下一次调用落到别的容器就失效
    adminSessions: Array.isArray(parsed.adminSessions) ? parsed.adminSessions : [],
    userSessions: Array.isArray(parsed.userSessions) ? parsed.userSessions : []
  };
  return { initialized: false, items: db.items.length };
}

// ---------- 工具函数 ----------

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

/** 客户端自带 id：非空字符串、不含斜杠、长度不超过 64，否则视为未提供。 */
function normalizeClientId(value) {
  if (!isNonEmptyString(value)) return null;
  const id = value.trim();
  if (id.length > LIMITS.id || id.indexOf('/') !== -1 || id.indexOf('\\') !== -1) return null;
  return id;
}

function newId(prefix) {
  return prefix + '_' + crypto.randomUUID();
}

/** 按 id 稳定地挑一个占位色，让列表看起来不单调。 */
function pickColor(seed) {
  let sum = 0;
  for (let i = 0; i < seed.length; i++) sum = (sum + seed.charCodeAt(i)) % 4096;
  return COVER_COLORS[sum % COVER_COLORS.length];
}

function isHexColor(value) {
  return typeof value === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(value.trim());
}

/** 价格：允许数字或纯数字字符串，统一转成数字。 */
function toPrice(value) {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && value.trim() !== '' && !Number.isNaN(Number(value))) return Number(value);
  return NaN;
}

// ---------- 校验 ----------

function validateTitle(value, fields) {
  if (!isNonEmptyString(value)) {
    fields.title = '标题不能为空';
    return;
  }
  if (value.trim().length > LIMITS.title) fields.title = '标题不能超过 ' + LIMITS.title + ' 字';
}

function validatePrice(value, fields) {
  const price = toPrice(value);
  if (!Number.isFinite(price)) {
    fields.price = '必须是数字';
    return;
  }
  if (price <= 0) {
    fields.price = '必须大于 0';
    return;
  }
  if (price > LIMITS.price) fields.price = '不能超过 ' + LIMITS.price;
}

function validateEnum(value, allowed, label, fields, key) {
  if (allowed.indexOf(value) === -1) fields[key] = label + '不在允许范围内';
}

function validateDesc(value, fields) {
  if (value === undefined || value === null) return;
  if (typeof value !== 'string') {
    fields.desc = '必须是字符串';
    return;
  }
  if (value.trim().length > LIMITS.desc) fields.desc = '描述不能超过 ' + LIMITS.desc + ' 字';
}

function validateStatus(value, fields) {
  if (ITEM_STATUS.indexOf(value) === -1) fields.status = '必须是 on 或 off';
}

function validateViews(value, fields) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    fields.views = '必须是不小于 0 的整数';
  }
}

/** 新建商品：title / price / category / condition / campus 为必填。 */
function validateNewItem(input) {
  const fields = {};
  validateTitle(input.title, fields);
  validatePrice(input.price, fields);
  validateEnum(input.category, CATEGORIES, '分类', fields, 'category');
  validateEnum(input.condition, CONDITIONS, '成色', fields, 'condition');
  validateEnum(input.campus, CAMPUSES, '校区', fields, 'campus');
  validateDesc(input.desc, fields);
  if (input.sellerName !== undefined && input.sellerName !== null) {
    if (!isNonEmptyString(input.sellerName)) fields.sellerName = '不能为空';
    else if (input.sellerName.trim().length > LIMITS.sellerName) {
      fields.sellerName = '不能超过 ' + LIMITS.sellerName + ' 字';
    }
  }
  if (input.sellerId !== undefined && input.sellerId !== null && !isNonEmptyString(input.sellerId)) {
    fields.sellerId = '不能为空';
  }
  if (input.coverColor !== undefined && input.coverColor !== null && !isHexColor(input.coverColor)) {
    fields.coverColor = '必须是 #rrggbb 形式的颜色';
  }
  if (input.status !== undefined && input.status !== null) validateStatus(input.status, fields);
  if (input.views !== undefined && input.views !== null) validateViews(input.views, fields);
  return fields;
}

/** 局部更新：只校验请求里真实出现、且允许被改的字段。 */
const PATCHABLE = ['title', 'desc', 'price', 'category', 'condition', 'campus',
  'status', 'views', 'coverColor', 'coverImage', 'sellerName'];

function validateItemPatch(input) {
  const fields = {};
  if ('soldTo' in input && input.soldTo !== null && input.soldTo !== '') {
    if (!isNonEmptyString(input.soldTo)) fields.soldTo = '只能是买家 id';
    else if (String(input.soldTo).length > LIMITS.id) fields.soldTo = '不能超过 ' + LIMITS.id + ' 个字符';
  }
  if ('soldToName' in input && input.soldToName !== null) {
    if (typeof input.soldToName === 'string' && input.soldToName.trim().length > LIMITS.sellerName) {
      fields.soldToName = '不能超过 ' + LIMITS.sellerName + ' 字';
    }
  }
  if ('title' in input) validateTitle(input.title, fields);
  if ('price' in input) validatePrice(input.price, fields);
  if ('category' in input) validateEnum(input.category, CATEGORIES, '分类', fields, 'category');
  if ('condition' in input) validateEnum(input.condition, CONDITIONS, '成色', fields, 'condition');
  if ('campus' in input) validateEnum(input.campus, CAMPUSES, '校区', fields, 'campus');
  if ('desc' in input) validateDesc(input.desc, fields);
  if ('status' in input) validateStatus(input.status, fields);
  if ('views' in input) validateViews(input.views, fields);
  if ('coverColor' in input && !isHexColor(input.coverColor)) fields.coverColor = '必须是 #rrggbb 形式的颜色';
  if ('coverImage' in input && input.coverImage !== null && typeof input.coverImage !== 'string') {
    fields.coverImage = '必须是字符串或 null';
  }
  if ('sellerName' in input) {
    if (!isNonEmptyString(input.sellerName)) fields.sellerName = '不能为空';
    else if (input.sellerName.trim().length > LIMITS.sellerName) {
      fields.sellerName = '不能超过 ' + LIMITS.sellerName + ' 字';
    }
  }
  return fields;
}

// ---------- 商品 ----------

function listItems() {
  return db.items;
}

function countItems() {
  return db.items.length;
}

function getItem(id) {
  const item = db.items.find((one) => one.id === id);
  return item ? { item } : { error: 'NOT_FOUND' };
}

/**
 * 新建商品。
 * 若请求体带非空 id（前端乐观写入时客户端先生成）,直接使用该 id；否则服务端生成。
 */
function createItem(input) {
  if (!isPlainObject(input)) return { error: 'VALIDATION', fields: { body: '请求体必须是 JSON 对象' } };

  const fields = validateNewItem(input);
  if (Object.keys(fields).length) return { error: 'VALIDATION', fields };

  const clientId = normalizeClientId(input.id);
  const id = clientId || newId('i');
  if (db.items.some((one) => one.id === id)) return { error: 'ID_CONFLICT' };

  const item = {
    id,
    title: input.title.trim(),
    desc: typeof input.desc === 'string' ? input.desc.trim() : '',
    price: toPrice(input.price),
    category: input.category,
    condition: input.condition,
    campus: input.campus,
    sellerName: isNonEmptyString(input.sellerName) ? input.sellerName.trim() : SELF_USER.name,
    sellerId: isNonEmptyString(input.sellerId) ? input.sellerId.trim() : SELF_USER.id,
    // 成交后由卖家在私信里标记：这件商品卖给了谁（空表示还没成交）
    soldTo: '',
    soldToName: '',
    coverColor: isHexColor(input.coverColor) ? input.coverColor.trim() : pickColor(id),
    coverImage: isNonEmptyString(input.coverImage) ? input.coverImage.trim() : null,
    createdAt: Number.isFinite(input.createdAt) ? input.createdAt : Date.now(),
    status: input.status === 'off' ? 'off' : 'on',
    views: typeof input.views === 'number' ? input.views : 0
  };

  db.items.unshift(item); // 新发布的排在最前面，与前端列表逻辑一致
  writeDb();
  return { item };
}

/** 浏览量 +1。公开接口，看商品不需要登录。 */
function bumpViews(id) {
  const target = String(id || '');
  const item = db.items.find((one) => one.id === target);
  if (!item) return { error: 'NOT_FOUND' };
  item.views = (Number(item.views) || 0) + 1;
  writeDb();
  return { item };
}

function updateItem(id, patch, options) {
  if (!isPlainObject(patch)) return { error: 'VALIDATION', fields: { body: '请求体必须是 JSON 对象' } };
  const item = db.items.find((one) => one.id === id);
  if (!item) return { error: 'NOT_FOUND' };
  const fields = validateItemPatch(patch);
  if (Object.keys(fields).length) return { error: 'VALIDATION', fields };

  // 已售出的物品不允许再改回在售/下架：一旦 status 离开 sold，下面的成交对象清理会把 soldTo 抹掉。
  // 只有管理员可以强制改状态（后台「强制下架」等场景）。
  const allowSoldTransition = !!(options && options.allowSoldTransition);
  if (!allowSoldTransition && item.status === 'sold' && 'status' in patch && patch.status !== 'sold') {
    return { error: 'VALIDATION', fields: { status: '已售出的物品不能重新上架或下架' } };
  }

  // 成交对象单独处理：
  //   · 标记售出时可以指定任意已注册用户（不再要求必须聊过天），也可以不指定（线下成交）；
  //   · 已售出后仍允许卖家更换 / 撤销买家，方便纠正指定错误；
  //   · soldToName 一律由服务端按账号或会话快照生成，不接受客户端伪造；
  //   · 旧数据里已有的 soldTo 在其它字段更新（例如改标题）时原样保留，不强制校验。
  const targetStatus = 'status' in patch ? patch.status : item.status;
  const touchesSoldTo = Object.prototype.hasOwnProperty.call(patch, 'soldTo');
  const becomingSold = targetStatus === 'sold' && item.status !== 'sold';
  let targetSoldTo = touchesSoldTo ? String(patch.soldTo || '').trim() : String(item.soldTo || '').trim();
  if (becomingSold && !touchesSoldTo) targetSoldTo = '';
  let targetSoldToName = '';
  if (targetStatus === 'sold' && targetSoldTo && (touchesSoldTo || becomingSold)) {
    if (targetSoldTo === String(item.sellerId || '')) {
      return { error: 'VALIDATION', fields: { soldTo: '不能把自己指定为买家' } };
    }
    const account = findAccountById(targetSoldTo);
    const convIndex = findConversationIndex(id, targetSoldTo);
    let buyerName = '';
    if (account) buyerName = String(account.nickname || account.realName || '');
    if (!buyerName && convIndex !== -1) {
      const conv = normalizeConversationEntry(db.conversations[convIndex]);
      buyerName = String(conv.buyerName || '');
    }
    if (!account && convIndex === -1) {
      return { error: 'VALIDATION', fields: { soldTo: '买家不存在，请重新选择' } };
    }
    targetSoldToName = buyerName || '买家';
  }

  for (const key of PATCHABLE) {
    if (!(key in patch)) continue;
    if (key === 'price') item.price = toPrice(patch.price);
    else if (key === 'views') item.views = patch.views;
    else if (key === 'coverImage') item.coverImage = isNonEmptyString(patch.coverImage) ? patch.coverImage.trim() : null;
    else if (key === 'desc') item.desc = patch.desc === null ? '' : patch.desc.trim();
    else item[key] = typeof patch[key] === 'string' ? patch[key].trim() : patch[key];
  }

  if (targetStatus !== 'sold') {
    // 商品重新上架或下架：这笔交易不再成立，清掉成交对象
    item.soldTo = '';
    item.soldToName = '';
  } else if (touchesSoldTo || becomingSold) {
    item.soldTo = targetSoldTo;
    item.soldToName = targetSoldTo ? targetSoldToName : '';
  }

  writeDb();
  return { item };
}

function deleteItem(id) {
  const index = db.items.findIndex((one) => one.id === id);
  if (index === -1) return { error: 'NOT_FOUND' };

  db.items.splice(index, 1);
  db.messages = db.messages.filter((one) => one.itemId !== id); // 连同该商品的私信一起清理
  writeDb();
  return { ok: true };
}

// ---------- 私信 ----------

function listMessages(itemId) {
  return db.messages.filter((one) => one.itemId === itemId);
}

/** 新建私信：text 必填，from 只能是 me / seller（缺省 me）；id 支持客户端指定。 */
function createMessage(itemId, input) {
  if (!isPlainObject(input)) return { error: 'VALIDATION', fields: { body: '请求体必须是 JSON 对象' } };
  if (!db.items.some((one) => one.id === itemId)) {
    return { error: 'VALIDATION', fields: { itemId: '商品不存在' } };
  }

  const fields = {};
  if (!isNonEmptyString(input.text)) fields.text = '私信内容不能为空';
  else if (input.text.trim().length > LIMITS.text) fields.text = '不能超过 ' + LIMITS.text + ' 字';
  if (input.from !== undefined && input.from !== null && MESSAGE_FROM.indexOf(input.from) === -1) {
    fields.from = '必须是 me 或 seller';
  }
  if (Object.keys(fields).length) return { error: 'VALIDATION', fields };

  const clientId = normalizeClientId(input.id);
  const id = clientId || newId('m');
  if (db.messages.some((one) => one.id === id)) return { error: 'ID_CONFLICT' };

  const message = {
    id,
    itemId,
    from: input.from === 'seller' ? 'seller' : 'me',
    text: input.text.trim(),
    createdAt: Number.isFinite(input.createdAt) ? input.createdAt : Date.now()
  };

  db.messages.push(message);
  writeDb();
  return { message };
}

// ---------- 私信会话（一件商品 × 一个买家） ----------
// 与上面旧的扁平 messages 表并存：messages 仍按 itemId 存单条私信（老接口照旧可用），
// conversations 是新表，一次私信往来 = 一条会话，带 itemTitle / buyerName / sellerName 快照和两侧已读时间。
// 会话只在第一条消息真正发出来时才创建（懒创建）：只看不聊不会留下空会话。

const HISTORY_LIMIT = 30; // 浏览记录每人最多保留的条数（与小程序端一致）

/** 会话内消息归一化：from 只认 buyer / seller，时间统一叫 createdAt。 */
function normalizeQuote(raw) {
  if (!isPlainObject(raw)) return null;
  const id = isNonEmptyString(raw.id) ? raw.id.trim().slice(0, LIMITS.id) : '';
  const type = raw.type === 'image' ? 'image' : 'text';
  // 被引用原消息撤回后，引用块不再展示原文，只保留「引用内容已撤回」标记
  const revoked = raw.revoked === true;
  const text = type === 'image' || revoked ? '' : String(raw.text === undefined || raw.text === null ? '' : raw.text).trim().slice(0, LIMITS.text);
  if (!id && !text) return null;
  return {
    id: id,
    from: raw.from === 'seller' ? 'seller' : 'buyer',
    type: type,
    text: text,
    revoked: revoked
  };
}

function normalizeStoredMessage(raw) {
  const one = isPlainObject(raw) ? raw : {};
  const type = one.type === 'image' ? 'image' : 'text';
  const recalled = one.recalled === true;
  return {
    id: String(one.id || newId('m')),
    from: one.from === 'seller' ? 'seller' : 'buyer',
    type: type,
    // 旧数据里已撤回的消息也可能残留正文，归一化时一并清空
    text: recalled ? '' : String(one.text || ''),
    // fileID 只在图片消息上有值
    image: type === 'image' && !recalled ? String(one.image || '') : '',
    createdAt: Number(one.createdAt) || Date.now(),
    // 撤回：双方都看到「已撤回」，正文与图片同时清空
    recalled: recalled,
    // 单方删除：记角色而不是 openid，一个会话只有一个买家一个卖家
    deletedFor: Array.isArray(one.deletedFor) ? one.deletedFor.filter((x) => x === 'buyer' || x === 'seller') : [],
    // 引用：发送时原消息的快照，旧消息没有这个字段时按 null 处理；已撤回消息不再保留引用
    quote: recalled ? null : normalizeQuote(one.quote)
  };
}

/** 会话归一化：缺字段补默认值，手改过 / 旧版本的 db.json 也不会让接口报错。 */
function normalizeConversationEntry(raw) {
  const conv = isPlainObject(raw) ? raw : {};
  const list = Array.isArray(conv.messages) ? conv.messages : [];
  const messages = [];
  for (let i = 0; i < list.length; i += 1) messages.push(normalizeStoredMessage(list[i]));
  // 旧数据兜底：原消息已经撤回、但回复里的引用快照还没清理时，读取出来也不展示原文
  const byId = {};
  for (let i = 0; i < messages.length; i += 1) byId[messages[i].id] = messages[i];
  for (let i = 0; i < messages.length; i += 1) {
    const quote = messages[i].quote;
    if (!quote || !quote.id) continue;
    const original = byId[quote.id];
    if (original && original.recalled) {
      messages[i].quote = {
        id: quote.id,
        from: quote.from,
        type: quote.type,
        text: '',
        revoked: true
      };
    }
  }
  return {
    itemId: String(conv.itemId || ''),
    buyerId: String(conv.buyerId || ''),
    sellerId: String(conv.sellerId || ''),
    buyerName: String(conv.buyerName || '同学'),
    sellerName: String(conv.sellerName || '卖家'),
    itemTitle: String(conv.itemTitle || '闲置物品'),
    messages: messages,
    buyerReadAt: Number(conv.buyerReadAt) || 0,
    sellerReadAt: Number(conv.sellerReadAt) || 0
  };
}

/** 定位一条会话：返回 db.conversations 里的下标，找不到返回 -1。 */
function findConversationIndex(itemId, buyerId) {
  const id = String(itemId || '');
  const buyer = String(buyerId || '');
  for (let i = 0; i < db.conversations.length; i += 1) {
    if (String(db.conversations[i].itemId || '') === id && String(db.conversations[i].buyerId || '') === buyer) {
      return i;
    }
  }
  return -1;
}

/** 按商品 id 找商品（只用于会话快照兜底，不做存在性校验）。 */
function findItemById(id) {
  for (let i = 0; i < db.items.length; i += 1) {
    if (String(db.items[i].id) === String(id)) return db.items[i];
  }
  return null;
}

/** 按账号 id 找昵称：懒创建会话时用来兜底 buyerName / sellerName。 */
function findNicknameById(id) {
  for (let i = 0; i < db.accounts.length; i += 1) {
    if (String(db.accounts[i].id) === String(id)) {
      return String(db.accounts[i].nickname || db.accounts[i].realName || '');
    }
  }
  return '';
}

/**
 * 懒创建会话时的快照字段：请求体里传了的优先（客户端从 readMe() 取），
 * 没传的从 items / accounts 表兜底——读的是服务端自己的表，不需要客户端多请求一次。
 */
function resolveConversationSnapshot(itemId, buyerId, input) {
  const item = findItemById(itemId);
  const sellerId = String(input.sellerId || '') || (item ? String(item.sellerId || '') : '');
  return {
    sellerId: sellerId,
    itemTitle: String(input.itemTitle || '') || (item ? String(item.title || '') : '') || '闲置物品',
    buyerName: String(input.buyerName || '') || findNicknameById(buyerId) || '同学',
    sellerName: String(input.sellerName || '') || (item ? String(item.sellerName || '') : '') || findNicknameById(sellerId) || '卖家'
  };
}

/** 某会话对某人的未读数：对方发的、createdAt 比「我这一侧 ReadAt」新的条数。 */
function unreadCountFor(conv, userId) {
  const me = String(userId || '');
  const isSeller = me === conv.sellerId;
  const isBuyer = me === conv.buyerId;
  if (!isSeller && !isBuyer) return 0;
  const readAt = isSeller ? conv.sellerReadAt : conv.buyerReadAt;
  const fromOther = isSeller ? 'buyer' : 'seller';
  const role = isSeller ? 'seller' : 'buyer';
  let count = 0;
  for (let i = 0; i < conv.messages.length; i += 1) {
    const one = conv.messages[i];
    // 在自己这一侧删除过的消息不再算未读
    if (Array.isArray(one.deletedFor) && one.deletedFor.indexOf(role) !== -1) continue;
    // 已撤回的消息只剩占位，不计入未读
    if (one.recalled === true) continue;
    if (one.from === fromOther && one.createdAt > readAt) count += 1;
  }
  return count;
}

/** 读一条会话：不存在返回 null（绝不自动创建）。 */
function readConversationEntry(itemId, buyerId) {
  const index = findConversationIndex(itemId, buyerId);
  return index === -1 ? null : normalizeConversationEntry(db.conversations[index]);
}

/** 我参与的会话列表：过滤掉空会话，按最后一条消息时间倒序。 */
function listConversationsByUser(userId) {
  const me = String(userId || '');
  const list = [];
  if (!me) return list;
  for (let i = 0; i < db.conversations.length; i += 1) {
    const conv = normalizeConversationEntry(db.conversations[i]);
    const isSeller = me === conv.sellerId;
    const isBuyer = me === conv.buyerId;
    if (!isSeller && !isBuyer) continue;
    const role = isSeller ? 'seller' : 'buyer';
    // 单方删除只影响自己：我删过的消息不再出现在我的消息列表里
    const visible = conv.messages.filter(function (one) {
      return !Array.isArray(one.deletedFor) || one.deletedFor.indexOf(role) === -1;
    });
    if (!visible.length) continue; // 空会话（或我这边全删光了）不进列表
    const last = visible[visible.length - 1];
    list.push({
      itemId: conv.itemId,
      buyerId: conv.buyerId,
      itemTitle: conv.itemTitle,
      counterpartName: isSeller ? conv.buyerName : conv.sellerName,
      // 我是这笔交易的哪一方：供「我买到的 / 我卖出的」分组使用
      role: isSeller ? 'seller' : 'buyer',
      sellerId: conv.sellerId,
      sellerName: conv.sellerName,
      buyerName: conv.buyerName,
      // 图片消息没有正文，撤回的消息正文已清空，都换成可读文案
      lastText: last.recalled ? '这条消息已撤回' : (last.type === 'image' ? '[图片]' : last.text),
      lastAt: last.createdAt,
      unread: unreadCountFor(conv, me)
    });
  }
  list.sort(function (a, b) { return (b.lastAt || 0) - (a.lastAt || 0); });
  return list;
}

/** tabBar 红点用「有未读的会话数」，不是未读消息条数。 */
function getUnreadTotalFor(userId) {
  const me = String(userId || '');
  let total = 0;
  if (!me) return total;
  for (let i = 0; i < db.conversations.length; i += 1) {
    const conv = normalizeConversationEntry(db.conversations[i]);
    if (me !== conv.sellerId && me !== conv.buyerId) continue;
    if (!conv.messages.length) continue;
    if (unreadCountFor(conv, me) > 0) total += 1;
  }
  return total;
}

/** 追加一条私信：会话不存在就懒创建（用请求体里的快照字段）。 */
function appendConversationMessage(itemId, buyerId, input) {
  const id = String(itemId || '');
  const buyer = String(buyerId || '');
  if (!id || !buyer) {
    return { error: 'VALIDATION', fields: { itemId: '商品 id 与买家 id 都不能为空' } };
  }
  const body = isPlainObject(input) ? input : {};
  const fields = {};
  if (body.from !== 'buyer' && body.from !== 'seller') fields.from = '必须是 buyer 或 seller';

  const type = body.type === 'image' ? 'image' : 'text';
  const text = String(body.text === undefined || body.text === null ? '' : body.text).trim();
  const image = String(body.image === undefined || body.image === null ? '' : body.image).trim();

  if (type === 'image') {
    // 图片消息：只校验图片地址，正文允许为空
    if (!image) fields.image = '图片地址不能为空';
    else if (image.length > LIMITS.image) fields.image = '图片地址过长';
  } else {
    if (!text) fields.text = '私信内容不能为空';
    else if (text.length > LIMITS.text) fields.text = '不能超过 ' + LIMITS.text + ' 字';
  }
  if (Object.keys(fields).length) return { error: 'VALIDATION', fields };

  let index = findConversationIndex(id, buyer);
  if (index === -1) {
    const snapshot = resolveConversationSnapshot(id, buyer, body);
    db.conversations.push({
      itemId: id,
      buyerId: buyer,
      sellerId: snapshot.sellerId,
      buyerName: snapshot.buyerName,
      sellerName: snapshot.sellerName,
      itemTitle: snapshot.itemTitle,
      messages: [],
      buyerReadAt: 0,
      sellerReadAt: 0
    });
    index = db.conversations.length - 1;
  } else if (!isPlainObject(db.conversations[index])) {
    db.conversations[index] = normalizeConversationEntry(db.conversations[index]);
  }

  const conv = db.conversations[index];
  if (!Array.isArray(conv.messages)) conv.messages = [];
  // 旧会话缺快照字段时补上，已有值一律不覆盖
  if (!conv.sellerId || !conv.itemTitle || !conv.buyerName || !conv.sellerName) {
    const snapshot = resolveConversationSnapshot(id, buyer, body);
    if (!conv.sellerId) conv.sellerId = snapshot.sellerId;
    if (!conv.itemTitle) conv.itemTitle = snapshot.itemTitle;
    if (!conv.buyerName) conv.buyerName = snapshot.buyerName;
    if (!conv.sellerName) conv.sellerName = snapshot.sellerName;
  }
  // 引用只认服务端会话里真实存在、未撤回且对发送方可见的原消息，
  // 不信任客户端传来的 quote 文本，避免伪造引用或绕过内容审核。
  let quote = null;
  const rawQuote = isPlainObject(body.quote) ? body.quote : null;
  if (rawQuote && isNonEmptyString(rawQuote.id)) {
    const quoteId = rawQuote.id.trim();
    const senderRole = body.from === 'seller' ? 'seller' : 'buyer';
    const rawOriginal = (conv.messages || []).filter(function (one) {
      return String((one && one.id) || '') === quoteId;
    })[0];
    const original = rawOriginal ? normalizeStoredMessage(rawOriginal) : null;
    const hiddenForSender = original && Array.isArray(original.deletedFor) &&
      original.deletedFor.indexOf(senderRole) !== -1;
    if (original && !original.recalled && !hiddenForSender) {
      quote = normalizeQuote({
        id: original.id,
        from: original.from,
        type: original.type,
        text: original.type === 'image' ? '' : original.text
      });
    }
  }
  const stored = normalizeStoredMessage({
    from: body.from,
    type: type,
    text: type === 'image' ? '' : text,
    image: type === 'image' ? image : '',
    createdAt: Date.now(),
    quote: quote
  });
  conv.messages.push(stored);
  writeDb();
  // 镜像到实时集合，供对方客户端 watch 秒收；失败只记日志，绝不影响发消息本身
  mirrorChatMessage(conv, stored);
  return { conversation: normalizeConversationEntry(conv) };
}

/**
 * 把一条消息写进实时集合 chatMessages。
 * 只写不读，读由客户端 watch 完成；这里失败不影响消息本身（已经写进 kv 了）。
 */
let pendingMirrors = [];

function mirrorChatMessage(conv, message) {
  try {
    const itemId = String(conv.itemId || '');
    const buyerId = String(conv.buyerId || '');
    if (!itemId || !buyerId || !message) return;
    const members = [];
    const sellerOpenid = openidOf(conv.sellerId);
    const buyerOpenid = openidOf(buyerId);
    if (sellerOpenid) members.push(sellerOpenid);
    if (buyerOpenid && buyerOpenid !== sellerOpenid) members.push(buyerOpenid);

    // 先入队，等主库真正写成功后再发出去：
    // 版本冲突时整个请求会重放，那时这条消息并不存在，推送出去就成了"幽灵消息"。
    pendingMirrors.push({
      op: 'add',
      data: {
        _id: String(message.id || ''),
        chatKey: itemId + '__' + buyerId,
        itemId: itemId,
        buyerId: buyerId,
        msgId: String(message.id || ''),
        from: String(message.from || ''),
        type: String(message.type || 'text'),
        text: String(message.text || ''),
        image: String(message.image || ''),
        createdAt: Number(message.createdAt) || Date.now(),
        recalled: message.recalled === true,
        quote: message.quote || null,
        members: members
      }
    });
  } catch (err) {
    console.warn('[api] 实时消息入队异常：' + (err && err.message));
  }
}

/** 队列一条 chatMessages 更新，等主库写成功后同步撤回 / 引用清理结果。 */
function queueMirrorUpdate(messageId, fields) {
  try {
    const id = String(messageId || '');
    if (!id || !isPlainObject(fields)) return;
    pendingMirrors.push({ op: 'update', id: id, data: fields });
  } catch (err) {
    console.warn('[api] 实时消息更新入队异常：' + (err && err.message));
  }
}

/** 主库写成功后把排队中的实时消息真正写进 chatMessages。失败只记日志。 */
async function flushMirrors() {
  if (!pendingMirrors.length) return;
  const batch = pendingMirrors;
  pendingMirrors = [];
  for (let i = 0; i < batch.length; i += 1) {
    const entry = batch[i] || {};
    try {
      if (entry.op === 'update') {
        await cloudDb.collection(CHAT_COLLECTION).doc(entry.id).update({ data: entry.data || {} });
      } else {
        await cloudDb.collection(CHAT_COLLECTION).add({ data: entry.data || entry });
      }
    } catch (err) {
      console.warn('[api] 实时消息写入/更新失败（不影响聊天，前端会回退轮询）：' + (err && err.message));
    }
  }
}

/**
 * 撤回消息：只有发送方本人可以撤回。
 * 按当前需求不再限制 2 分钟，历史消息和刚发出的消息都可以撤回；
 * 撤回后正文、图片和引用一起清空，双方都看到「已撤回」占位。
 */
function recallMessage(itemId, buyerId, msgId, role) {
  const index = findConversationIndex(itemId, buyerId);
  if (index === -1) return { error: 'NOT_FOUND' };
  const conv = normalizeConversationEntry(db.conversations[index]);
  const list = conv.messages || [];
  const message = list.filter((one) => one.id === msgId)[0];
  if (!message) return { error: 'NOT_FOUND' };
  if (message.from !== role) return { error: 'FORBIDDEN' };
  if (message.recalled) return { error: 'ALREADY_RECALLED' };

  message.recalled = true;
  message.text = '';
  message.image = '';
  message.quote = null;
  // 微信式联动：原消息撤回后，其他消息里引用它的快照也不能继续展示原文
  const affectedReplies = [];
  for (let i = 0; i < list.length; i += 1) {
    const one = list[i];
    if (one === message || !one.quote || String(one.quote.id || '') !== String(message.id)) continue;
    one.quote = {
      id: message.id,
      from: one.quote.from === 'seller' ? 'seller' : 'buyer',
      type: one.quote.type === 'image' ? 'image' : 'text',
      text: '',
      revoked: true
    };
    affectedReplies.push(one);
  }
  db.conversations[index] = conv;
  writeDb();
  // 实时镜像也同步清掉原文；否则成员仍能从 chatMessages 看到撤回前的内容
  queueMirrorUpdate(message.id, { recalled: true, text: '', image: '', quote: null });
  affectedReplies.forEach(function (reply) {
    queueMirrorUpdate(reply.id, { quote: reply.quote });
  });
  return { conversation: normalizeConversationEntry(conv) };
}

/** 单方删除：只把当前角色记进 deletedFor，对方那边照旧能看到。 */
function hideMessageFor(itemId, buyerId, msgId, role) {
  const index = findConversationIndex(itemId, buyerId);
  if (index === -1) return { error: 'NOT_FOUND' };
  const conv = normalizeConversationEntry(db.conversations[index]);
  const list = conv.messages || [];
  const message = list.filter((one) => one.id === msgId)[0];
  if (!message) return { error: 'NOT_FOUND' };

  if (!Array.isArray(message.deletedFor)) message.deletedFor = [];
  if (message.deletedFor.indexOf(role) === -1) message.deletedFor.push(role);
  db.conversations[index] = conv;
  writeDb();
  return { conversation: normalizeConversationEntry(conv) };
}

/** 标记已读：只更新传进来的那个用户自己那一侧的 ReadAt。 */
function markConversationReadBy(itemId, buyerId, userId) {
  const me = String(userId || '');
  if (!me) return { error: 'VALIDATION', fields: { userId: '缺少 userId' } };
  const index = findConversationIndex(itemId, buyerId);
  if (index === -1) return { error: 'NOT_FOUND' };
  if (!isPlainObject(db.conversations[index])) {
    db.conversations[index] = normalizeConversationEntry(db.conversations[index]);
  }
  const conv = db.conversations[index];
  const now = Date.now();
  // 与买家 / 卖家都对不上的人：原样返回，不改任何数据
  if (me === String(conv.sellerId || '')) conv.sellerReadAt = now;
  else if (me === String(conv.buyerId || '')) conv.buyerReadAt = now;
  else return { conversation: normalizeConversationEntry(conv) };
  writeDb();
  return { conversation: normalizeConversationEntry(conv) };
}

// ---------- 收藏（服务端 favorites 表：一条 { userId, itemId, createdAt }） ----------

/** 某人的收藏 id 列表，最近收藏的排最前面（与旧版本地 storage 的顺序一致）。 */
function listFavoriteIds(userId) {
  const me = String(userId || '');
  const ids = [];
  if (!me) return ids;
  for (let i = db.favorites.length - 1; i >= 0; i -= 1) {
    if (String(db.favorites[i].userId || '') === me) ids.push(String(db.favorites[i].itemId || ''));
  }
  return ids;
}

/** 收藏开关：已收藏则取消、未收藏则加上，返回 { favorited, itemIds }。 */
function toggleFavoriteFor(userId, itemId) {
  const me = String(userId || '');
  const id = String(itemId || '');
  const fields = {};
  if (!me) fields.userId = '缺少 userId';
  if (!id) fields.itemId = '缺少 itemId';
  if (Object.keys(fields).length) return { error: 'VALIDATION', fields };

  let index = -1;
  for (let i = 0; i < db.favorites.length; i += 1) {
    if (String(db.favorites[i].userId || '') === me && String(db.favorites[i].itemId || '') === id) {
      index = i;
      break;
    }
  }
  let favorited;
  if (index === -1) {
    db.favorites.push({ userId: me, itemId: id, createdAt: Date.now() });
    favorited = true;
  } else {
    db.favorites.splice(index, 1);
    favorited = false;
  }
  writeDb();
  return { favorited: favorited, itemIds: listFavoriteIds(me) };
}

// ---------- 浏览记录（服务端 historyEntries 表：一条 { userId, itemId, viewedAt }） ----------

/** 某人的浏览记录：按 viewedAt 倒序。 */
function listHistoryEntries(userId) {
  const me = String(userId || '');
  const list = [];
  if (!me) return list;
  for (let i = 0; i < db.historyEntries.length; i += 1) {
    const one = db.historyEntries[i];
    if (String(one.userId || '') !== me) continue;
    list.push({ itemId: String(one.itemId || ''), viewedAt: Number(one.viewedAt) || 0 });
  }
  list.sort(function (a, b) { return (b.viewedAt || 0) - (a.viewedAt || 0); });
  return list;
}

/** 记一条浏览：同一商品只留一条并更新时间，最多保留最近 30 条，返回完整列表。 */
function addHistoryFor(userId, itemId) {
  const me = String(userId || '');
  const id = String(itemId || '');
  const fields = {};
  if (!me) fields.userId = '缺少 userId';
  if (!id) fields.itemId = '缺少 itemId';
  if (Object.keys(fields).length) return { error: 'VALIDATION', fields };

  const now = Date.now();
  let index = -1;
  for (let i = 0; i < db.historyEntries.length; i += 1) {
    const one = db.historyEntries[i];
    if (String(one.userId || '') === me && String(one.itemId || '') === id) {
      index = i;
      break;
    }
  }
  if (index === -1) db.historyEntries.push({ userId: me, itemId: id, viewedAt: now });
  else db.historyEntries[index].viewedAt = now;

  // 只截断当前用户自己的记录：按时间倒序留下前 30 条，其余从表里删掉
  const mine = [];
  for (let i = 0; i < db.historyEntries.length; i += 1) {
    if (String(db.historyEntries[i].userId || '') === me) mine.push(db.historyEntries[i]);
  }
  if (mine.length > HISTORY_LIMIT) {
    mine.sort(function (a, b) { return (Number(b.viewedAt) || 0) - (Number(a.viewedAt) || 0); });
    const dropped = mine.slice(HISTORY_LIMIT);
    db.historyEntries = db.historyEntries.filter(function (one) {
      return dropped.indexOf(one) === -1;
    });
  }
  writeDb();
  return { entries: listHistoryEntries(me) };
}

/** 清空某个人的浏览记录（其它用户的记录一条都不动）。 */
function clearHistoryFor(userId) {
  const me = String(userId || '');
  if (!me) return { error: 'VALIDATION', fields: { userId: '缺少 userId' } };
  db.historyEntries = db.historyEntries.filter(function (one) {
    return String(one.userId || '') !== me;
  });
  writeDb();
  return { ok: true };
}

// ---------- 评论 ----------
// 【重要设计约束】评论不校验商品是否存在于服务端，只在写入时存一份 itemTitle 快照。
// 原因：小程序的商品数据仍然放在本机 storage（pages/publish 写的是本地列表），
// 用户新发布的商品服务端根本不知道；一旦拿 db.items 做存在性校验，
// 本机新商品的评论会被直接 400 拒掉，前端也就没法评论自己刚发的东西。

/** 某件商品的评论：只返回未软删的，按时间正序（像讨论串一样往下读）。 */
const CONTACT_PATTERN = /(1[3-9]\d{9}|[a-zA-Z]{1,2}\d{6,}|微信|vx|VX|wx号|QQ号|qq号)/;

/** 评论管理的量化标记：刷屏、引导站外联系 */
function listCommentsForAdmin() {
  const all = (db.comments || []).filter((one) => one.deleted !== true);
  return all.map((one) => {
    const windowStart = (Number(one.createdAt) || 0) - 60 * 60 * 1000;
    const sameUserBurst = all.filter((x) => x.userId === one.userId &&
      (Number(x.createdAt) || 0) >= windowStart &&
      (Number(x.createdAt) || 0) <= (Number(one.createdAt) || 0)).length;
    return Object.assign({}, one, {
      sameUserBurst: sameUserBurst,
      spamWarning: sameUserBurst >= 5,
      hasContact: CONTACT_PATTERN.test(String(one.text || ''))
    });
  }).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

function listComments(itemId) {
  const id = String(itemId || '');
  return db.comments.filter((one) => one.deleted !== true && (id === '' || one.itemId === id));
}

function createComment(input) {
  if (!isPlainObject(input)) return { error: 'VALIDATION', fields: { body: '请求体必须是 JSON 对象' } };

  const fields = {};
  const itemId = isNonEmptyString(input.itemId) ? input.itemId.trim() : '';
  const text = isNonEmptyString(input.text) ? input.text.trim() : '';
  if (!itemId) fields.itemId = '不能为空';
  else if (itemId.length > LIMITS.id) fields.itemId = '不能超过 ' + LIMITS.id + ' 个字符';
  if (!text) fields.text = '评论内容不能为空';
  else if (text.length > LIMITS.commentText) fields.text = '不能超过 ' + LIMITS.commentText + ' 字';
  if (Object.keys(fields).length) return { error: 'VALIDATION', fields };

  const clientId = normalizeClientId(input.id);
  const id = clientId || newId('c');
  if (db.comments.some((one) => one.id === id)) return { error: 'ID_CONFLICT' };

  // 回复：parentId 指向被回复的评论；只做一层，不递归成树
  const parentId = isNonEmptyString(input.parentId) ? input.parentId.trim() : '';
  if (parentId) {
    const parent = db.comments.filter((one) => one.id === parentId && one.deleted !== true)[0];
    if (!parent) fields.parentId = '被回复的评论不存在或已删除';
    else if (parent.itemId !== itemId) fields.parentId = '不能跨商品回复';
  }
  if (Object.keys(fields).length) return { error: 'VALIDATION', fields };

  const comment = {
    id,
    itemId,
    itemTitle: typeof input.itemTitle === 'string' ? input.itemTitle.trim() : '',
    userId: isNonEmptyString(input.userId) ? input.userId.trim() : SELF_USER.id,
    userName: isNonEmptyString(input.userName) ? input.userName.trim() : SELF_USER.name,
    text,
    parentId: parentId,
    replyToName: isNonEmptyString(input.replyToName) ? input.replyToName.trim() : '',
    createdAt: Number.isFinite(input.createdAt) ? input.createdAt : Date.now(),
    deleted: false
  };

  db.comments.push(comment);
  writeDb();
  return { comment };
}

/** 按 id 取未被软删的评论，用于鉴权判定。 */
function getComment(id) {
  const target = String(id || '');
  const comment = db.comments.find((one) => one.id === target && one.deleted !== true);
  return comment ? { comment } : { error: 'NOT_FOUND' };
}

/** 软删：只把 deleted 置 true，记录本身留在 db.json 里便于追溯。 */
function deleteComment(id) {
  const comment = db.comments.find((one) => one.id === id);
  if (!comment) return { error: 'NOT_FOUND' };
  comment.deleted = true;
  // 只做一层回复：删主评论时，挂在它下面的回复一起隐藏
  db.comments.forEach((one) => {
    if (one.parentId === id) one.deleted = true;
  });
  writeDb();
  return { ok: true };
}

// ---------- 举报 / 投诉 ----------
// 与评论同理：不校验商品是否存在于服务端，只存 itemTitle 快照（见上面评论区的说明）。
// status：pending 待处理 / handled 已处理。管理员 PATCH 时写入 handledAt 与 handledBy。

const REPORT_STATUS = ['pending', 'handled'];

/** 举报列表：status 为空则返回全部；后台按时间倒序看（最新的排最前）。 */
function listReports(status) {
  const want = String(status || '');
  return db.reports
    .filter((one) => want === '' || one.status === want)
    .slice()
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

/**
 * 举报的可信度指标。只做统计，不替管理员下结论：
 *   reporterStats  举报人历史（举报几次、判有效几次、有效率）
 *   targetStats    被举报卖家历史（累计被举报、判有效、是否曾被下架）
 *   sameItemCount  同一件商品有多少条举报（多人举报是强信号）
 */
function reportStatsOf(itemId, reporterId) {
  const item = String(itemId || '');
  const reporter = String(reporterId || '');

  const all = db.reports || [];
  const validOf = (list) => list.filter((one) => one.verdict === 'valid').length;

  const mine = all.filter((one) => one.reporterId === reporter);
  const sameItem = all.filter((one) => one.itemId === item && one.status !== 'dismissed');

  const target = db.items.find((one) => one.id === item);
  const sellerId = target ? String(target.sellerId || '') : '';
  const bySeller = sellerId ? all.filter((one) => one.targetUserId === sellerId) : [];

  const rate = mine.length ? Math.round(validOf(mine) / mine.length * 100) : -1;

  // 举报人画像：注册多久、有没有真实成交、当前是否被封
  const reporterAccount = db.accounts.find((one) => one.id === reporter);
  const registeredDays = reporterAccount && reporterAccount.createdAt
    ? Math.max(0, Math.floor((Date.now() - Number(reporterAccount.createdAt)) / (24 * 60 * 60 * 1000)))
    : -1;
  const dealCount = (db.items || []).filter((one) =>
    one.soldTo === reporter || (one.sellerId === reporter && one.status === 'sold')).length;
  const reporterBanned = !!(reporterAccount && Number(reporterAccount.bannedUntil) > Date.now());

  return {
    reporterStats: {
      total: mine.length,
      valid: validOf(mine),
      rate: rate,
      registeredDays: registeredDays,
      dealCount: dealCount,
      banned: reporterBanned,
      // 没有历史时不打标签，避免新用户一上来就被当成可疑
      suspicious: mine.length >= 5 && rate >= 0 && rate < 20
    },
    targetStats: {
      sellerId: sellerId,
      sellerName: target ? String(target.sellerName || '') : '',
      total: bySeller.length,
      valid: validOf(bySeller),
      takenDownBefore: !!target && target.status === 'off'
    },
    sameItemCount: sameItem.length,
    itemSnapshot: target ? {
      id: target.id,
      title: target.title,
      desc: target.desc,
      price: target.price,
      category: target.category,
      condition: target.condition,
      campus: target.campus,
      status: target.status,
      sellerId: target.sellerId,
      sellerName: target.sellerName,
      coverImage: target.coverImage || '',
      coverColor: target.coverColor || ''
    } : null
  };
}

/**
 * 连同同一商品的其他待处理举报一起处理。
 * 一个商品被 3 个人举报，结论对所有人是一样的，不该让管理员点 3 次。
 */
function handleReportBatch(id, payload, handledBy, alsoSameItem) {
  const first = handleReport(id, payload, handledBy);
  if (first.error) return first;

  const handled = [first.report];
  if (alsoSameItem) {
    const itemId = first.report.itemId;
    (db.reports || []).forEach((one) => {
      if (one.id === id || one.itemId !== itemId || one.status !== 'pending') return;
      const result = handleReport(one.id, payload, handledBy);
      if (!result.error) handled.push(result.report);
    });
  }
  return { report: first.report, handledCount: handled.length, handled: handled };
}

/** 某个用户自己提交过的举报：举报人要看处理结果 */
function listReportsByReporter(reporterId) {
  const id = String(reporterId || '');
  if (!id) return [];
  return (db.reports || [])
    .filter((one) => one.reporterId === id)
    .slice()
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

/** 分类价格中位数，用来判断「价格是否异常」 */
function priceMedianByCategory() {
  const buckets = {};
  (db.items || []).forEach((one) => {
    if (one.status !== 'on') return;
    const c = String(one.category || '');
    if (!buckets[c]) buckets[c] = [];
    buckets[c].push(Number(one.price) || 0);
  });
  const median = {};
  Object.keys(buckets).forEach((c) => {
    const list = buckets[c].slice().sort((a, b) => a - b);
    median[c] = list.length ? list[Math.floor(list.length / 2)] : 0;
  });
  return median;
}

/**
 * 商品管理用的量化标记。只给"要不要看一眼"的信号，不自动处置。
 *   reportedTimes  被举报次数
 *   sellerPriors   卖家是否因举报被下架过
 *   priceSuspicious 价格低于 1 元或高于同类中位数 3 倍
 *   descShort      描述少于 10 字
 *   listedDays     挂了几天（超过 60 天提醒刷新）
 *   viewsVsFav     浏览高但没人收藏，疑似信息有误
 */
function listItemsForAdmin() {
  const median = priceMedianByCategory();
  return (db.items || []).map((one) => {
    const reports = (db.reports || []).filter((r) => r.itemId === one.id);
    const sellerReports = (db.reports || []).filter((r) => r.targetUserId === one.sellerId && r.verdict === 'valid');
    const mid = median[one.category] || 0;
    const price = Number(one.price) || 0;
    const favCount = (db.favorites || []).filter((f) => f.itemId === one.id).length;

    return Object.assign({}, one, {
      reportedTimes: reports.length,
      sellerPriors: sellerReports.length > 0,
      priceSuspicious: price < 1 || (mid > 0 && price > mid * 3),
      descShort: String(one.desc || '').trim().length < 10,
      listedDays: Math.max(0, Math.floor((Date.now() - (Number(one.createdAt) || Date.now())) / 86400000)),
      viewsVsFav: (Number(one.views) || 0) > 100 && favCount === 0
    });
  });
}

/** 管理员举报列表：每条都带上判断所需的上下文 */
function listReportsForAdmin(status) {
  return listReports(status).map((one) => {
    const stats = reportStatsOf(one.itemId, one.reporterId);
    return Object.assign({}, one, stats);
  });
}

function createReport(input) {
  if (!isPlainObject(input)) return { error: 'VALIDATION', fields: { body: '请求体必须是 JSON 对象' } };

  const fields = {};
  const itemId = isNonEmptyString(input.itemId) ? input.itemId.trim() : '';
  const reason = isNonEmptyString(input.reason) ? input.reason.trim() : '';
  const detail = typeof input.detail === 'string' ? input.detail.trim() : '';
  if (!itemId) fields.itemId = '不能为空';
  else if (itemId.length > LIMITS.id) fields.itemId = '不能超过 ' + LIMITS.id + ' 个字符';
  if (!reason) fields.reason = '请选择举报原因';
  else if (reason.length > 40) fields.reason = '不能超过 40 字';
  if (detail.length > LIMITS.reportDetail) fields.detail = '不能超过 ' + LIMITS.reportDetail + ' 字';

  // 证据图：最多 3 张，只存云存储 fileID
  const rawImages = Array.isArray(input.images) ? input.images : [];
  const images = [];
  for (let i = 0; i < rawImages.length && images.length < 3; i += 1) {
    const one = rawImages[i];
    if (!isNonEmptyString(one)) continue;
    const url = one.trim();
    if (url.length > LIMITS.image) { fields.images = '图片地址过长'; break; }
    images.push(url);
  }
  if (Object.keys(fields).length) return { error: 'VALIDATION', fields };

  const reporterId = isNonEmptyString(input.reporterId) ? input.reporterId.trim() : SELF_USER.id;

  // 被限制举报的账号：连续被判不属实后由管理员限制，期满自动恢复
  const reporterAccount = (db.accounts || []).find((one) => one.id === reporterId);
  if (reporterAccount && Number(reporterAccount.reportBannedUntil) > Date.now()) {
    return { error: 'REPORT_RESTRICTED' };
  }

  // ② 同一个人对同一件商品 24 小时内只能举报一次，避免一个人刷出「5 人举报」
  if (itemId && reporterId) {
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    const dup = db.reports.some((one) => one.itemId === itemId && one.reporterId === reporterId && Number(one.createdAt) > cutoff);
    if (dup) return { error: 'ALREADY_REPORTED' };
  }

  const clientId = normalizeClientId(input.id);
  const id = clientId || newId('r');
  if (db.reports.some((one) => one.id === id)) return { error: 'ID_CONFLICT' };

  const report = {
    id,
    itemId,
    itemTitle: typeof input.itemTitle === 'string' ? input.itemTitle.trim() : '',
    targetUserId: isNonEmptyString(input.targetUserId) ? input.targetUserId.trim() : '',
    targetName: isNonEmptyString(input.targetName) ? input.targetName.trim() : '',
    reporterId: reporterId,
    reporterName: isNonEmptyString(input.reporterName) ? input.reporterName.trim() : SELF_USER.name,
    reason,
    detail,
    images: images,
    createdAt: Number.isFinite(input.createdAt) ? input.createdAt : Date.now(),
    status: 'pending',
    handledAt: null,
    handledBy: ''
  };

  db.reports.push(report);
  writeDb();
  return { report };
}

/** 管理员处理举报：只接受 status === 'handled'，并记下处理人与处理时间。 */
const VERDICTS = ['valid', 'invalid', 'insufficient'];

/**
 * 处理一条举报。
 * 要求：结论（valid 属实 / invalid 不属实 / insufficient 证据不足）+ 判定理由，
 * 两者都落库，形成可追溯的处理记录——事后有人问「凭什么这么判」能翻出依据。
 */
function handleReport(id, payload, handledBy) {
  const body = isPlainObject(payload) ? payload : { status: payload };
  const status = body.status || 'handled';
  if (REPORT_STATUS.indexOf(status) === -1) {
    return { error: 'VALIDATION', fields: { status: '只能是 pending 或 handled' } };
  }
  const report = db.reports.find((one) => one.id === id);
  if (!report) return { error: 'NOT_FOUND' };

  if (status === 'pending') {
    report.status = 'pending';
    report.handledAt = null;
    report.handledBy = '';
    report.verdict = '';
    report.note = '';
    writeDb();
    return { report };
  }

  const fields = {};
  const verdict = String(body.verdict || '').trim();
  const note = String(body.note || '').trim();
  if (!verdict) fields.verdict = '请选择处理结论';
  else if (VERDICTS.indexOf(verdict) === -1) fields.verdict = '结论只能是 valid / invalid / insufficient';
  if (!note) fields.note = '请填写判定理由';
  else if (note.length > LIMITS.reportDetail) fields.note = '不能超过 ' + LIMITS.reportDetail + ' 字';
  if (Object.keys(fields).length) return { error: 'VALIDATION', fields };

  report.status = 'handled';
  report.verdict = verdict;
  report.note = note;
  report.handledAt = Date.now();
  report.handledBy = String(handledBy || '');
  writeDb();
  return { report };
}

// ---------- 信用评价 ----------
// 一条评价 = 一次「某件已售出商品上，买家 ↔ 卖家」的互评；软删字段与评论一致。
// 规则：score 必须是 1-5 的整数；同一 (itemId, fromUserId) 只能评一次，重复返回 ALREADY_RATED。

function ratingSummary(list) {
  const rows = list.filter((one) => one.deleted !== true);
  if (!rows.length) return { average: 0, count: 0 };
  const sum = rows.reduce((acc, one) => acc + (Number(one.score) || 0), 0);
  return { average: Math.round((sum / rows.length) * 10) / 10, count: rows.length };
}

/** 评价管理的量化标记：互刷、刷分、差评集中 */
function listRatingsForAdmin() {
  const all = (db.ratings || []).filter((one) => one.deleted !== true);
  const day = 24 * 60 * 60 * 1000;

  return all.map((one) => {
    const at = Number(one.createdAt) || 0;
    // 同一对用户在 24 小时内互相评价 = 疑似互刷
    const mutual = all.some((x) => x !== one &&
      x.fromUserId === one.toUserId &&
      x.toUserId === one.fromUserId &&
      Math.abs((Number(x.createdAt) || 0) - at) <= day);

    // 同一卖家 24 小时内收到 ≥5 条无评语 5 星 = 疑似刷分
    const emptyFiveStar = all.filter((x) =>
      x.toUserId === one.toUserId &&
      Number(x.score) === 5 &&
      !String(x.comment || '').trim() &&
      Math.abs((Number(x.createdAt) || 0) - at) <= day).length;

    const received = all.filter((x) => x.toUserId === one.toUserId);
    const lowRatio = received.length
      ? Math.round(received.filter((x) => Number(x.score) <= 2).length / received.length * 100)
      : 0;

    return Object.assign({}, one, {
      mutualSuspect: mutual,
      emptyFiveStarBurst: emptyFiveStar >= 5,
      lowStarRatio: lowRatio
    });
  }).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

/** 某个用户收到的评价：userId 为空则返回全部；average 保留一位小数。 */
function listRatings(userId, fromUserId) {
  const id = String(userId || '');
  const from = String(fromUserId || '');
  const ratings = db.ratings.filter((one) => one.deleted !== true
    && (id === '' || one.toUserId === id)
    && (from === '' || one.fromUserId === from));
  const summary = ratingSummary(ratings);
  return { ratings, average: summary.average, count: summary.count };
}

/**
 * 判定「这两个人是不是这件商品真正的成交双方」。
 * 评价是信用资产，不能让任何聊过天的人互相刷分：
 *   · 商品必须已售出；
 *   · 必须明确记录了成交买家 soldTo，只认 (卖家, 成交买家) 这一对；
 *   · 线下成交（没有 soldTo）不开放评价，避免所有聊过天的买家都能刷分；
 *   · 老数据里没有 soldTo 的历史已售商品不再产生新的评价，已存在的评价照常展示。
 * 返回错误码，空串表示通过。
 */
function checkRatingDeal(itemId, fromUserId, toUserId) {
  const item = db.items.find((one) => one.id === itemId);
  if (!item) return 'ITEM_NOT_FOUND';
  if (item.status !== 'sold') return 'ITEM_NOT_SOLD';

  const sellerId = String(item.sellerId || '');
  const soldTo = String(item.soldTo || '');

  if (soldTo) {
    const pair = (fromUserId === sellerId && toUserId === soldTo) ||
                 (fromUserId === soldTo && toUserId === sellerId);
    return pair ? '' : 'NOT_A_DEAL';
  }
  return 'NOT_A_DEAL';
}

function createRating(input) {
  if (!isPlainObject(input)) return { error: 'VALIDATION', fields: { body: '请求体必须是 JSON 对象' } };

  const fields = {};
  const itemId = isNonEmptyString(input.itemId) ? input.itemId.trim() : '';
  const fromUserId = isNonEmptyString(input.fromUserId) ? input.fromUserId.trim() : '';
  const toUserId = isNonEmptyString(input.toUserId) ? input.toUserId.trim() : '';
  if (!itemId) fields.itemId = '不能为空';
  else if (itemId.length > LIMITS.id) fields.itemId = '不能超过 ' + LIMITS.id + ' 个字符';
  if (!fromUserId) fields.fromUserId = '不能为空';
  if (!toUserId) fields.toUserId = '不能为空';
  if (fromUserId && fromUserId === toUserId) fields.toUserId = '不能评价自己';

  const score = input.score;
  if (typeof score !== 'number' || !Number.isInteger(score) || score < 1 || score > 5) {
    fields.score = '必须是 1-5 的整数';
  }
  const comment = typeof input.comment === 'string' ? input.comment.trim() : '';
  if (comment.length > LIMITS.ratingComment) fields.comment = '不能超过 ' + LIMITS.ratingComment + ' 字';
  if (Object.keys(fields).length) return { error: 'VALIDATION', fields };

  // 同一次交易只能评一次：同一件商品 + 同一对「评价人 → 被评价人」。
  // 不能只按 (itemId, fromUserId) 去重——一件商品可能有多个买家，
  // 卖家需要给每个买家各评一次，那样会把后面的评价全挡掉。
  const dup = db.ratings.some((one) => one.deleted !== true &&
    one.itemId === itemId &&
    one.fromUserId === fromUserId &&
    one.toUserId === toUserId);
  if (dup) return { error: 'ALREADY_RATED' };

  // 只有这件商品真正的成交双方才能互评
  const dealError = checkRatingDeal(itemId, fromUserId, toUserId);
  if (dealError === 'ITEM_NOT_FOUND') return { error: 'ITEM_NOT_FOUND' };
  if (dealError === 'ITEM_NOT_SOLD') return { error: 'ITEM_NOT_SOLD' };
  if (dealError === 'NOT_A_DEAL') return { error: 'NOT_A_DEAL' };

  const clientId = normalizeClientId(input.id);
  const id = clientId || newId('t');
  if (db.ratings.some((one) => one.id === id)) return { error: 'ID_CONFLICT' };

  const rating = {
    id,
    itemId,
    itemTitle: typeof input.itemTitle === 'string' ? input.itemTitle.trim() : '',
    fromUserId,
    fromName: isNonEmptyString(input.fromName) ? input.fromName.trim() : SELF_USER.name,
    toUserId,
    toName: isNonEmptyString(input.toName) ? input.toName.trim() : '',
    score,
    comment,
    createdAt: Number.isFinite(input.createdAt) ? input.createdAt : Date.now(),
    deleted: false
  };

  db.ratings.push(rating);
  writeDb();
  return { rating };
}

/** 软删评价：管理员在后台删掉不合适的评价，average 会随之下调。 */
function deleteRating(id) {
  const rating = db.ratings.find((one) => one.id === id);
  if (!rating) return { error: 'NOT_FOUND' };
  rating.deleted = true;
  writeDb();
  return { ok: true };
}

// ---------- 后台统计 ----------

/** 数据概览：所有计数都只算「未软删」的记录，与列表接口口径一致。 */
function adminStats() {
  const comments = db.comments.filter((one) => one.deleted !== true);
  const ratings = ratingSummary(db.ratings);
  return {
    items: db.items.length,
    comments: comments.length,
    reports: db.reports.length,
    pendingReports: db.reports.filter((one) => one.status === 'pending').length,
    ratings: ratings.count,
    averageRating: ratings.average
  };
}

// ---------- 用户 / 校内身份校验 ----------

function getUser(id) {
  const user = db.users.find((one) => one.id === id);
  return user ? { user } : { error: 'NOT_FOUND' };
}

// ---------- 账号表：注册 / 登录 / 脱敏列表 ----------
// 规则与 miniprogram/utils/api.js 的本地校验逐条对齐（学号 12 位数字、姓名至少 2 个字、
// 昵称 1-12 个字、密码至少 6 位、学号不可重复），顺序也一致，前端只负责把文案弹出来。
// 对外返回一律走 sanitizeAccount：passwordHash / salt 永远不出这个文件。

/** 脱敏账号：不含 passwordHash / salt，也不含任何密码相关字段。 */
function sanitizeAccount(account) {
  return {
    id: account.id,
    studentId: account.studentId,
    realName: account.realName,
    nickname: account.nickname,
    campus: account.campus,
    createdAt: account.createdAt,
    status: account.status,
    bannedUntil: account.bannedUntil
  };
}

function findAccountByStudentId(studentId) {
  const id = String(studentId || '');
  return db.accounts.find((one) => one.studentId === id) || null;
}

/** 按 id 取脱敏账号；不存在返回 null（对外接口只暴露脱敏视图）。 */
function findAccountById(id) {
  const target = String(id || '');
  const account = db.accounts.find((one) => one.id === target);
  return account ? sanitizeAccount(account) : null;
}

/** 账号 id = u_ + 学号后 6 位；撞了就追加随机后缀，最多试 20 次（与前端旧规则一致）。 */
function makeAccountId(studentId) {
  const base = 'u_' + String(studentId || '').slice(-6);
  let candidate = base;
  let guard = 0;
  while (db.accounts.some((one) => one.id === candidate) && guard < 20) {
    candidate = base + '_' + crypto.randomBytes(2).toString('hex');
    guard += 1;
  }
  return candidate;
}

/**
 * 注册：校验顺序 学号格式 → 姓名 → 昵称 → 密码 → 学号是否重复，
 * 只为「学号重复」单独返回 STUDENT_ID_EXISTS（409），其余返回 VALIDATION + fields。
 * 校验全过才生成 salt、哈希密码并落盘，明文密码不进入任何持久化结构。
 */
function createAccount(input) {
  if (!isPlainObject(input)) return { error: 'VALIDATION', fields: { body: '请求体必须是 JSON 对象' } };

  const fields = {};
  const studentId = isNonEmptyString(input.studentId) ? input.studentId.trim() : '';
  const realName = isNonEmptyString(input.realName) ? input.realName.trim() : '';
  const nickname = isNonEmptyString(input.nickname) ? input.nickname.trim() : '';
  const campus = isNonEmptyString(input.campus) ? input.campus.trim() : '';
  const password = typeof input.password === 'string' ? input.password : '';

  // 顺序与前端 register() 完全一致：学号格式 → 是否已注册 → 姓名 → 昵称 → 密码。
  // 学号格式不过就直接返回，不再判断重复；格式正确但已注册时先给 409，不掺和其它字段错误。
  if (!/^[0-9]{12}$/.test(studentId)) {
    fields.studentId = '学号必须为 12 位数字';
    return { error: 'VALIDATION', fields };
  }
  if (findAccountByStudentId(studentId)) return { error: 'STUDENT_ID_EXISTS' };
  if (realName.length < 2) fields.realName = '请输入真实姓名';
  if (!nickname || nickname.length > 12) fields.nickname = '昵称需在 1-12 个字之间';
  if (password.length < 6) fields.password = '密码至少 6 位';
  if (Object.keys(fields).length) return { error: 'VALIDATION', fields };

  const salt = makeSalt();
  const account = {
    id: makeAccountId(studentId),
    studentId,
    realName,
    nickname,
    // 校区不在允许列表里时回落到第一个，与前端 register() 的兜底一致
    campus: CAMPUSES.indexOf(campus) === -1 ? CAMPUSES[0] : campus,
    createdAt: Date.now(),
    status: 'normal',
    bannedUntil: 0,
    salt,
    passwordHash: hashPassword(password, salt)
  };

  db.accounts.push(account);
  writeDb();
  return { account: sanitizeAccount(account) };
}

/**
 * 登录校验：学号 + 密码同时匹配才返回脱敏账号，否则一律返回 null。
 * 学号不存在时也照样算一次 scrypt，避免用响应时间判断某个学号是否已注册。
 */
function verifyAccount(studentId, password) {
  const account = findAccountByStudentId(isNonEmptyString(studentId) ? studentId.trim() : '');
  const pwd = typeof password === 'string' ? password : '';
  if (!account) {
    hashPassword(pwd, DUMMY_SALT); // 只为让耗时贴近命中分支，结果丢弃
    return null;
  }
  if (!pwd) return null;
  const hash = hashPassword(pwd, account.salt);
  if (!safeEqualHex(hash, account.passwordHash)) return null;
  return sanitizeAccount(account);
}

/** 账号表（脱敏）：给 GET /api/accounts 和调试用，绝不包含 passwordHash / salt。 */
function listAccountsPublic() {
  return db.accounts.map(sanitizeAccount);
}

/** 学号脱敏：与小程序端 format.maskStudentId 保持一致。 */
function maskStudentIdForPicker(studentId) {
  const value = String(studentId || '');
  if (value.length !== 12) return value || '';
  return value.slice(0, 4) + '****' + value.slice(-4);
}

/**
 * 卖家指定买家用的用户列表：
 *   · 只给已登录用户调用（路由里校验）；
 *   · 排除请求者自己和已被封禁的账号；
 *   · 关键词可匹配昵称 / 真实姓名 / 学号 / 校区，但返回结果里的学号一律脱敏；
 *   · 返回 id / 昵称 / 校区 / 脱敏学号，足够卖家辨认，不返回真实姓名和完整学号。
 */
function listUsersForPicker(keyword, excludeId) {
  const kw = String(keyword || '').trim().toLowerCase().slice(0, 40);
  const exclude = String(excludeId || '');
  const now = Date.now();
  const list = [];
  for (let i = 0; i < db.accounts.length; i += 1) {
    const account = db.accounts[i];
    if (!account || !account.id) continue;
    if (String(account.id) === exclude) continue;
    if (Number(account.bannedUntil) > now) continue;
    if (kw) {
      const haystack = [
        account.nickname,
        account.realName,
        account.studentId,
        account.campus
      ].join(' ').toLowerCase();
      if (haystack.indexOf(kw) === -1) continue;
    }
    list.push({
      id: String(account.id),
      nickname: String(account.nickname || account.realName || '同学'),
      campus: String(account.campus || ''),
      studentIdMasked: maskStudentIdForPicker(account.studentId)
    });
  }
  list.sort(function (a, b) {
    if (a.nickname === b.nickname) return a.id < b.id ? -1 : (a.id > b.id ? 1 : 0);
    return a.nickname < b.nickname ? -1 : 1;
  });
  return list;
}


// ---------- 会话（token）持久化 ----------
// 云函数没有跨调用的内存状态，token 必须随 db 一起落云数据库。

const SESSION_LIMIT = 200;   // 每种会话最多保留的条数，避免无限增长

function pushSession(list, record) {
  if (!Array.isArray(list)) list = [];
  list.push(record);
  return list.length > SESSION_LIMIT ? list.slice(list.length - SESSION_LIMIT) : list;
}

/** 签发管理员 token 并落库。 */
function createAdminSession(adminId, adminName) {
  const token = crypto.randomBytes(16).toString('hex');
  db.adminSessions = pushSession(db.adminSessions, { token, adminId, adminName, createdAt: Date.now() });
  writeDb();
  return token;
}

/** 按 token 查管理员会话；找不到返回 null。 */
function findAdminSession(token) {
  if (!token || !Array.isArray(db.adminSessions)) return null;
  return db.adminSessions.filter(function (one) { return one.token === token; })[0] || null;
}

/** 签发普通用户 token 并落库。 */
function createUserSession(accountId, openid) {
  const token = crypto.randomBytes(16).toString('hex');
  db.userSessions = pushSession(db.userSessions, {
    token,
    accountId,
    // 客户端 watch 云数据库时用的是 openid，这里顺手记下来，
    // 发消息时才能算出「这条消息该推给哪两个 openid」
    openid: typeof openid === 'string' ? openid : '',
    createdAt: Date.now()
  });
  writeDb();
  return token;
}

/** 某个账号最近一次登录用的 openid；没登录过返回空串。 */
function openidOf(accountId) {
  const id = String(accountId || '');
  if (!id || !Array.isArray(db.userSessions)) return '';
  let found = '';
  let latest = -1;
  for (let i = 0; i < db.userSessions.length; i += 1) {
    const one = db.userSessions[i];
    if (!one || one.accountId !== id || !one.openid) continue;
    const at = Number(one.createdAt) || 0;
    if (at >= latest) { latest = at; found = String(one.openid); }
  }
  return found;
}

/** 按 token 查用户会话；找不到返回 null。 */
function findUserSession(token) {
  if (!token || !Array.isArray(db.userSessions)) return null;
  return db.userSessions.filter(function (one) { return one.token === token; })[0] || null;
}

/**
 * 老会话补 openid：以前登录过、userSessions 里没有 openid 的记录，
 * 在下次带着这个 token 调云函数时顺手补上（请求上下文里有 wxContext.OPENID）。
 * 返回 true 表示改过，需要 flush 落库。
 */
function rememberSessionOpenid(token, openid) {
  const session = findUserSession(String(token || ''));
  const value = typeof openid === 'string' ? openid : '';
  if (!session || !value || session.openid === value) return false;
  session.openid = value;
  writeDb();
  return true;
}


// ---------- 封禁 ----------
// bannedUntil 是解封时间戳（0 表示未封禁）。status 同步成 'normal' / 'banned'，
// 仅用于后台展示，真正的判定只认 bannedUntil。

const BAN_PRESETS = [1, 7, 30, 90, 365];

/** 是否处于封禁中。 */
function isBanned(account) {
  return !!(account && Number(account.bannedUntil) > Date.now());
}

/** 后台账号列表：脱敏字段 + 派生出的封禁状态与商品数。 */
/**
 * 用户管理的量化标记。
 * 第五个指标「连续 3 次被判不属实」是治理恶意举报最直接的一条：
 * 判不属实要能倒逼举报人，而不是毫无代价。
 */
function listAccountsForAdminStats() {
  const base = listAccountsForAdmin();
  const day = 24 * 60 * 60 * 1000;
  return (base || []).map((one) => {
    const mine = (db.reports || []).filter((r) => r.reporterId === one.id);
    const valid = mine.filter((r) => r.verdict === 'valid').length;
    const decided = mine.filter((r) => r.verdict === 'valid' || r.verdict === 'invalid');
    const ordered = decided.slice().sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));
    const lastThree = ordered.slice(0, 3);
    const consecutiveInvalid = lastThree.length === 3 && lastThree.every((r) => r.verdict === 'invalid');

    const account = (db.accounts || []).find((x) => x.id === one.id);
    const registeredDays = account && account.createdAt
      ? Math.max(0, Math.floor((Date.now() - Number(account.createdAt)) / day)) : -1;
    const dealCount = (db.items || []).filter((i) =>
      i.soldTo === one.id || (i.sellerId === one.id && i.status === 'sold')).length;
    const rate = mine.length ? Math.round(valid / mine.length * 100) : -1;

    return Object.assign({}, one, {
      reportTotal: mine.length,
      reportValid: valid,
      reportRate: rate,
      lowCredibility: mine.length >= 5 && rate >= 0 && rate < 20,
      consecutiveInvalid: consecutiveInvalid,
      reportBannedUntil: Number(account && account.reportBannedUntil) || 0,
      registeredDays: registeredDays,
      dealCount: dealCount,
      newbieReporter: registeredDays >= 0 && registeredDays < 1 && mine.length > 0,
      zeroDealReporter: dealCount === 0 && mine.length >= 5
    });
  });
}

function listAccountsForAdmin() {
  const now = Date.now();
  return db.accounts.map(function (one) {
    const view = sanitizeAccount(one);
    view.banned = Number(one.bannedUntil) > now;
    view.itemCount = db.items.filter(function (item) { return item.sellerId === one.id; }).length;
    return view;
  });
}

/**
 * 封禁 / 解封。days <= 0 表示解封。
 * 封禁的同时作废该用户所有会话，避免已登录的客户端继续操作。
 */
/** 限制/解除某账号的举报权限，days=0 即解除 */
function setReportRestriction(accountId, days) {
  const target = String(accountId || '');
  const account = (db.accounts || []).find((one) => one.id === target);
  if (!account) return { error: 'NOT_FOUND' };

  const n = Math.floor(Number(days) || 0);
  if (n < 0) return { error: 'VALIDATION', fields: { days: '天数不能为负' } };
  if (n > 365) return { error: 'VALIDATION', fields: { days: '不能超过 365 天' } };

  account.reportBannedUntil = n === 0 ? 0 : Date.now() + n * 24 * 60 * 60 * 1000;
  writeDb();
  return { account: sanitizeAccount(account) };
}

function setAccountBan(accountId, days) {
  const target = String(accountId || '');
  const account = db.accounts.find(function (one) { return one.id === target; });
  if (!account) return { error: 'NOT_FOUND' };

  const n = Math.floor(Number(days) || 0);
  if (n < 0) return { error: 'VALIDATION', fields: { days: '封禁天数不能为负' } };
  if (n > 3650) return { error: 'VALIDATION', fields: { days: '封禁天数不能超过 3650 天' } };

  if (n === 0) {
    account.bannedUntil = 0;
    account.status = 'normal';
  } else {
    account.bannedUntil = Date.now() + n * 24 * 60 * 60 * 1000;
    account.status = 'banned';
  }

  // 不再删除被封账号的登录会话：
  // 删了之后 token 认不出人，请求会被当成"未登录"，反而能匿名继续浏览。
  // 保留会话 + 服务端统一 403 拦截，才能真把封禁落到实处（客户端也能收到提示）。
  writeDb();
  return { account: sanitizeAccount(account) };
}

/** 读微信 access_token 缓存（云函数无状态，必须落库）。 */
function readWxToken() {
  return db && db.wxToken ? db.wxToken : null;
}

/** 写微信 access_token 缓存。expiresAt 是毫秒时间戳。 */
function writeWxToken(value, expiresAt) {
  db.wxToken = { value: String(value || ''), expiresAt: Number(expiresAt) || 0 };
  writeDb();
}

module.exports = {
  loadDb,
  flush,
  isBanned,
  CAMPUS_OPTIONS,
  listAccountsForAdmin,
  setAccountBan,
  setReportRestriction,
  readWxToken,
  writeWxToken,
  createAdminSession,
  findAdminSession,
  createUserSession,
  openidOf,
  flushMirrors,
  recallMessage,
  hideMessageFor,
  findUserSession,
  rememberSessionOpenid,
  DB_FILE,
  SEED_FILE,
  CATEGORIES,
  CONDITIONS,
  CAMPUSES,
  ITEM_STATUS,
  MESSAGE_FROM,
  REPORT_STATUS,
  LIMITS,
  SELF_USER,
  loadDb,
  countItems,
  listItems,
  listItemsForAdmin,
  listCommentsForAdmin,
  listRatingsForAdmin,
  listAccountsForAdminStats,
  getItem,
  createItem,
  updateItem,
  bumpViews,
  deleteItem,
  listMessages,
  createMessage,
  listConversationsByUser,
  readConversationEntry,
  appendConversationMessage,
  markConversationReadBy,
  getUnreadTotalFor,
  listFavoriteIds,
  toggleFavoriteFor,
  listHistoryEntries,
  addHistoryFor,
  clearHistoryFor,
  HISTORY_LIMIT,
  getUser,
  createAccount,
  verifyAccount,
  listAccountsPublic,
  listUsersForPicker,
  findAccountById,
  listComments,
  createComment,
  getComment,
  deleteComment,
  listReports,
  listReportsForAdmin,
  handleReportBatch,
  listReportsByReporter,
  createReport,
  handleReport,
  listRatings,
  createRating,
  checkRatingDeal,
  deleteRating,
  adminStats
};
