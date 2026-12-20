/**
 * 海大易物 · tabBar 未读角标（自定义 tabBar 版）
 *
 * 原生 tabBar 的 wx.setTabBarBadge 只能画出红色气泡，颜色改不了；
 * 要做到「我的」右上角的绿色数字角标，角标只能由 custom-tab-bar 组件自己渲染。
 * 所以这个文件不再调任何 tabBar API，只负责把「现在在哪个 tab」「有多少条未读」
 * 送到组件实例上：
 *
 *   setSelected(page, index)  页面 onShow 时校准选中态（switchTab 后组件可能是新实例）
 *   apply(page, total)        页面已经算好条数时直接画，省掉一次请求
 *   sync(page, index)         校准选中态 + 让组件自己拉一次未读条数
 *   update()                  从任意页面刷新：沿页面栈找到最近的 tab 页再刷新它
 *
 * 非 tabBar 页面（详情 / 私信 / 消息中心 / 浏览记录）没有 getTabBar()，
 * 所以 update() 顺着 getCurrentPages() 往下找；找不到就静默返回 0，绝不抛错，
 * 这些页面回到 tab 页时 onShow 会再校准一次。
 */

const TAB_INDEX = { list: 0, publish: 1, mine: 2 };

/** 取某个页面实例上的 tabBar 组件；不是 tab 页 / 组件还没建好时返回 null。 */
function tabBarOf(page) {
  try {
    if (!page || typeof page.getTabBar !== 'function') return null;
    const tabBar = page.getTabBar();
    return tabBar && typeof tabBar.setData === 'function' ? tabBar : null;
  } catch (err) {
    return null;
  }
}

/** 当前页面栈里最近一个「带 tabBar」的页面上的组件实例。 */
function findTabBar() {
  const stack = typeof getCurrentPages === 'function' ? getCurrentPages() : [];
  for (let i = stack.length - 1; i >= 0; i -= 1) {
    const tabBar = tabBarOf(stack[i]);
    if (tabBar) return tabBar;
  }
  return null;
}

/** 只校准选中态，不请求数据。 */
function setSelected(page, index) {
  const tabBar = tabBarOf(page);
  if (!tabBar) return false;
  const selected = Number(index) || 0;
  if (tabBar.data && tabBar.data.selected === selected) return true;
  tabBar.setData({ selected: selected });
  return true;
}

/** 页面已经把条数算出来了，直接画角标（不重复请求）。 */
function apply(page, total) {
  const tabBar = tabBarOf(page);
  if (!tabBar || typeof tabBar.applyBadge !== 'function') return 0;
  return tabBar.applyBadge(total);
}

/** 让组件自己拉一次未读条数。 */
function refresh(tabBar) {
  if (!tabBar || typeof tabBar.refresh !== 'function') return Promise.resolve(0);
  return tabBar.refresh();
}

/** 校准选中态 + 刷新角标（首页 / 发布页 onShow 用这个）。 */
function sync(page, index) {
  const tabBar = tabBarOf(page);
  setSelected(page, index);
  return refresh(tabBar);
}

/** 从任意页面刷新角标（app.onShow、私信页、消息中心都会调）。 */
function update() {
  return refresh(findTabBar());
}

/** 页面已经算好未读条数时直接画到当前页面栈最近的 tabBar，不再额外请求接口。 */
function applyTotal(total) {
  const tabBar = findTabBar();
  if (!tabBar || typeof tabBar.applyBadge !== 'function') return 0;
  return tabBar.applyBadge(total);
}

module.exports = {
  TAB_INDEX,
  setSelected,
  apply,
  applyTotal,
  sync,
  update
};
