/**
 * 云函数 api —— 海大易物后端入口
 *
 * 客户端通过 wx.cloud.callFunction({ name:'api', data:{ method, path, body } }) 调用，
 * 这里把请求转交给 server.js 的 invoke()，复用与本地服务完全相同的路由与业务逻辑。
 *
 * 一次调用的流程：
 *   loadDb()  从云数据库读出整个 db 到内存
 *   invoke()  执行一次 API 请求
 *   flush()   有改动时把内存里的 db 写回云数据库
 */
'use strict';

const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });

const store = require('./store.js');
const app = require('./server.js');

/**
 * 实例内互斥：store.js 的 db 是模块级变量，同一个容器里两个请求同时跑会互相污染
 * （各自 loadDb 后拿到同一个对象，改动叠加，导致重复写入）。
 * 这里让同一容器内的请求排队执行；跨容器的并发由 store.flush() 的版本校验兜住。
 */
let instanceQueue = Promise.resolve();
function withInstanceLock(fn) {
  const run = instanceQueue.then(fn, fn);
  instanceQueue = run.then(() => {}, () => {});
  return run;
}

exports.main = function (event) {
  return withInstanceLock(() => handleOnce(event));
};

async function handleOnce(event) {
  const method = String((event && event.method) || '').toUpperCase();
  const reqPath = String((event && event.path) || '');
  const body = event && event.body !== undefined ? event.body : null;
  const headers = (event && event.headers) || null;

  if (!method || !reqPath) {
    return { statusCode: 400, body: { error: 'BAD_REQUEST', message: '缺少 method 或 path' } };
  }

  // 并发写入时可能撞上版本冲突：整个请求重放一次（重新读库后重新执行）。
  // invoke 只改内存，没有外部副作用，所以重放是安全的。
  const MAX_ATTEMPTS = 3;
  let lastError = null;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      await store.loadDb();   // 每个请求都重新读库，重试时自然也拿到最新数据

      // 身份解析：token → 会话 → 账号。这是服务端唯一可信的身份来源，
      // 请求体里的 userId / sellerId / fromUserId 一律不再作为身份依据。
      let authUser = null;
      const userToken = headers && headers['x-user-token'];
      const wxContext = cloud.getWXContext();
      if (userToken) {
        const session = store.findUserSession(String(userToken));
        if (session) {
          // 之前版本登录的会话可能没记 openid，这里顺手补上（否则 realtime 的 members 永远是空）
          store.rememberSessionOpenid(String(userToken), wxContext.OPENID);
          const account = store.findAccountById(session.accountId);
          if (account) authUser = account;
        }
      }

      const result = await app.invoke(method, reqPath, body, headers, authUser, wxContext.OPENID);

      const write = await store.flush();
      if (write && write.conflict) {
        if (attempt < MAX_ATTEMPTS) {
          console.warn('[api] 写入冲突，第 ' + attempt + ' 次重试：' + method + ' ' + reqPath);
          continue;
        }
        return {
          statusCode: 409,
          body: { error: 'WRITE_CONFLICT', message: '操作太频繁，请重试' }
        };
      }
      if (write && write.written) {
        console.log('[api] 已写回云数据库 ' + method + ' ' + reqPath + (attempt > 1 ? '（第 ' + attempt + ' 次成功）' : ''));
      }
      return result;
    } catch (err) {
      lastError = err;
      console.error('[api] 处理失败 ' + method + ' ' + reqPath, err);
      break;
    }
  }

  return {
    statusCode: 500,
    body: { error: 'SERVER_ERROR', message: (lastError && lastError.message) || String(lastError) }
  };
};
