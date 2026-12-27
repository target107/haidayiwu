/**
 * 海大易物 · 小程序入口
 * 启动时做三件事：打印数据层模式（方便演示时确认连着哪份数据）、
 * 首次启动初始化本地账号表、如果本机已经有登录态就直接进首页列表，不让人再看一遍登录页。
 * 数据层的全部读写都在 utils/api.js 里，页面不直接碰 wx.getStorageSync。
 */
const api = require('./utils/api.js');
const badge = require('./utils/badge.js');

App({
  globalData: {
    appName: '海大易物',
    version: 'v1.0.0-alpha'
  },

  onLaunch() {
    // 云开发模式：必须先初始化，否则 wx.cloud.callFunction 不可用。
    // 环境 ID 在「云开发控制台 → 设置 → 环境 ID」里复制，替换下面的占位串。
    if (api.config.mode === 'cloud') {
      if (!wx.cloud) {
        console.error('[海大易物] 当前基础库不支持云开发，请升级到 2.2.3 以上');
      } else {
        wx.cloud.init({ env: 'zuoye-d4gzs4tam89486a70', traceUser: true });
      }
    }

    // 演示时打开调试器就能看到当前是 local（本地 storage）/ http（自建服务）/ cloud（云开发）
    console.log('[海大易物] 启动，数据层模式：' + api.config.mode + '，baseUrl：' + api.config.baseUrl);

    // 初始化本地账号缓存：没有后端时（local 模式）首次启动靠它写种子数据。
    // 不再向服务端索取全量账号列表——那等于把所有人的学号和真名发到每个用户手机上。
    api.initLocalAccounts();

    // 拉取服务端的分类 / 成色 / 校区选项，与本地默认值保持同步
    api.loadMeta();

    // 已登录：跳过登录页直接进首页（登录态只认 utils/api.js 里的本地账号表）
    // 注意：这里必须用 reLaunch 而不是 switchTab。switchTab 在 onLaunch 阶段页面栈还没建好，
    // 调用经常被静默丢弃，表现就是"明明登录过，每次打开还要重新登录"。
    goHomeIfLoggedIn();
  },

  // 从后台切回前台时再兜一次：避免某些机型上 onLaunch 的跳转被丢弃
  onShow() {
    // 每次回到前台都静默校验一次登录态：token 失效会自动清掉本地登录态，
    // 免得用户看到"已登录"却在发布、评论时被要求重新登录。
    if (api.config.mode === 'cloud' && api.isLoggedIn()) {
      api.validateSession();
    }
    goHomeIfLoggedIn();
    // 未读私信红点：切回前台时重新拉一次（非 tabBar 场景内部已静默失败）
    badge.update();
  }
});

/**
 * 已登录时跳过登录页直达首页。
 *
 * 只在「当前停在登录页」时才跳——这是唯一需要拦截的场景。
 * 以前写的是"不在首页就跳"，结果 App.onShow 一被触发就会把用户从任何页面踢回首页：
 * wx.chooseMedia 打开相册会让小程序 onHide，选完图回到前台触发 onShow，
 * 用户正在填的发布表单当场被 reLaunch 掉，表现就是"选完图片回到初始界面"。
 */
function goHomeIfLoggedIn() {
  if (!api.isLoggedIn()) return;
  const stack = typeof getCurrentPages === 'function' ? getCurrentPages() : [];
  const current = stack.length ? stack[stack.length - 1].route : '';
  // 页面栈为空（冷启动阶段）或已经不在登录页，都不动
  if (current !== 'pages/login/index') return;
  wx.reLaunch({ url: '/pages/list/index' });
}
