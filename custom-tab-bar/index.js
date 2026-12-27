/**
 * 海大易物 · 自定义 tabBar（app.json 里 tabBar.custom = true 时生效）
 *
 * 为什么要自己画：原生 tabBar 的角标只能通过 wx.setTabBarBadge 设置，
 * 而且颜色固定是红色气泡，没法改成主色绿。要做到「我的」右上角的绿色数字角标，
 * 只能换成自定义 tabBar，由组件自己渲染标签和角标。
 *
 * 三件事：
 *   1. 点标签 → wx.switchTab 切页，并立刻把选中态落到自己身上；
 *   2. 页面 onShow 调 utils/badge.js 的 setSelected / sync，把「当前在哪个 tab」校准过来
 *      （switchTab 之后页面栈重建，组件不一定还是原来那个实例，不能只靠点击时的 setData）；
 *   3. 角标数字来自 api.getUnreadMessageTotal（未读消息条数，不是会话数），
 *      0 条时整个角标不渲染。
 */
const api = require('../utils/api.js');

// 顺序必须与 app.json 的 tabBar.list 一致；图标是 assets/icons 下自己画的一套线性图标
const TABS = [
  { pagePath: 'pages/list/index', text: '首页', showBadge: false, icon: '/assets/icons/tab-home.png', iconActive: '/assets/icons/tab-home-active.png' },
  { pagePath: 'pages/publish/index', text: '发布', showBadge: false, icon: '/assets/icons/tab-publish-white.png', iconActive: '/assets/icons/tab-publish-white.png' },
  { pagePath: 'pages/mine/index', text: '我的', showBadge: true, icon: '/assets/icons/tab-mine.png', iconActive: '/assets/icons/tab-mine-active.png' }
];

const BADGE_CAP = 99;   // 超过 99 条显示 99+，跟消息列表的口径一致

Component({
  data: {
    tabs: TABS,
    selected: 0,
    unread: 0,
    unreadText: ''
  },

  methods: {
    onTabTap(event) {
      const index = Number(event.currentTarget.dataset.index);
      const tab = TABS[index];
      if (!tab) return;
      // 先切选中态，switchTab 期间界面不会出现「点了没反应」
      if (this.data.selected !== index) this.setData({ selected: index });
      wx.switchTab({
        url: '/' + tab.pagePath,
        fail() {
          // 切页失败（极少见）不弹窗，下次页面 onShow 会重新校准
        }
      });
    },

    /** 把未读条数画成角标；0 条时清空，角标整个不显示。 */
    applyBadge(total) {
      const count = Number(total) || 0;
      if (count === this.data.unread) return count;
      this.setData({
        unread: count,
        unreadText: count > BADGE_CAP ? BADGE_CAP + '+' : (count > 0 ? String(count) : '')
      });
      return count;
    },

    /** 重新拉一次未读条数（未登录 / 失败一律按 0 条显示，绝不弹错）。 */
    refresh() {
      const that = this;
      return api.getMe().then(function (me) {
        if (!me) return that.applyBadge(0);
        return api.getUnreadMessageTotal(me.id).then(function (total) {
          return that.applyBadge(total);
        });
      }).catch(function (err) {
        console.warn('[海大易物] tabBar 角标刷新失败', err);
        return 0;
      });
    }
  }
});
