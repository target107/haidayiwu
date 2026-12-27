/**
 * 首页 · 商品列表 + 搜索 + 筛选（分类 / 成色 / 价格区间）
 * 筛选规则、空状态文案与 H5 版 web/js/views.js 的 renderList 保持一致。
 */
const api = require('../../utils/api.js');
const format = require('../../utils/format.js');
const badge = require('../../utils/badge.js');

const ALL = '全部';
// 分类与成色统一放在数据层，启动时由服务端下发值原地更新，页面不再各自硬编码
const CATEGORIES = api.categories;
const CONDITIONS = api.conditions;

// 价格区间用左闭右开区间，保证四档互不重叠
const PRICE_RANGES = [
  { label: '不限', match: function () { return true; } },
  { label: '50以下', match: function (price) { return price < 50; } },
  { label: '50-200', match: function (price) { return price >= 50 && price < 200; } },
  { label: '200-500', match: function (price) { return price >= 200 && price < 500; } },
  { label: '500以上', match: function (price) { return price >= 500; } }
];

/** 已选了几项条件（「全部 / 不限」不算） */
function countActive(state) {
  let n = 0;
  if (state.category !== ALL) n += 1;
  if (state.condition !== ALL) n += 1;
  if (state.price !== '不限') n += 1;
  if (state.campus !== ALL) n += 1;
  return n;
}

/** 已选条件的标签，收进抽屉后仍能在页面上看到、单独点掉 */
function buildTags(state) {
  const tags = [];
  if (state.category !== ALL) tags.push({ key: 'category', group: '分类', value: state.category });
  if (state.condition !== ALL) tags.push({ key: 'condition', group: '成色', value: state.condition });
  if (state.price !== '不限') tags.push({ key: 'price', group: '价格', value: state.price });
  if (state.campus !== ALL) tags.push({ key: 'campus', group: '校区', value: state.campus });
  return tags;
}

function pickRange(label) {
  for (let i = 0; i < PRICE_RANGES.length; i += 1) {
    if (PRICE_RANGES[i].label === label) return PRICE_RANGES[i];
  }
  return PRICE_RANGES[0];
}

Page({
  data: {
    keyword: '',
    categoryChips: [ALL].concat(CATEGORIES),
    conditionChips: [ALL].concat(CONDITIONS),
    priceChips: PRICE_RANGES.map(function (range) { return range.label; }),
    campusChips: [ALL].concat(api.campuses),
    category: ALL,
    condition: ALL,
    price: '不限',
    campus: ALL,
    items: [],
    countText: '加载中…',
    loading: true,
    loadError: false,
    // 筛选抽屉
    filterOpen: false,
    filterCount: 0,
    activeTags: [],
    draft: { category: ALL, condition: ALL, price: '不限', campus: ALL },
    draftCount: 0
  },

  // 拦截 touchmove 冒泡用：防止抽屉打开时底下商品列表跟着滚
  noop() {},

  // ---------- 筛选抽屉 ----------
  onOpenFilter() {
    const s = this.data;
    const draft = { category: s.category, condition: s.condition, price: s.price, campus: s.campus };
    this.setData({
      filterOpen: true,
      draft: draft,
      draftCount: this.filterBy(Object.assign({}, s, draft)).length
    });
  },

  onCloseFilter() {
    this.setData({ filterOpen: false });
  },

  // 抽屉里点了不立刻生效，等「确定」；先把结果数算给用户看
  onDraftTap(event) {
    const ds = event.currentTarget.dataset || {};
    const key = ds.key;
    const value = ds.value;
    if (!key) return;
    const draft = Object.assign({}, this.data.draft);
    draft[key] = value;
    this.setData({
      draft: draft,
      draftCount: this.filterBy(Object.assign({}, this.data, draft)).length
    });
  },

  onDraftReset() {
    const draft = { category: ALL, condition: ALL, price: '不限', campus: ALL };
    this.setData({
      draft: draft,
      draftCount: this.filterBy(Object.assign({}, this.data, draft)).length
    });
  },

  onApplyFilter() {
    const d = this.data.draft;
    this.setData({
      filterOpen: false,
      category: d.category,
      condition: d.condition,
      price: d.price,
      campus: d.campus
    });
    this.applyFilter();
  },

  // 点掉页面上某个已选标签
  onRemoveTag(event) {
    const key = (event.currentTarget.dataset || {}).key;
    if (!key) return;
    if (key === 'category') this.setData({ category: ALL });
    if (key === 'condition') this.setData({ condition: ALL });
    if (key === 'price') this.setData({ price: '不限' });
    if (key === 'campus') this.setData({ campus: ALL });
    this.applyFilter();
  },

  // 只挂 onShow：从详情 / 我的返回时列表要重新拉一次，下架的商品立刻消失
  onShow() {
    // 自定义 tabBar：校准「首页」选中态，顺便刷新「我的」右上角的未读角标
    badge.sync(this, badge.TAB_INDEX.list);
    this.syncChips();
    this.loadItems();
  },

  /**
   * 按数据层当前的枚举重建筛选条。
   * 不能只在 data 初始化时算一次：meta 是启动时异步下发的，
   * 而且 concat 会产生一份拷贝，之后枚举再变就传不进来了。
   */
  syncChips() {
    const patch = {};
    const campusChips = [ALL].concat(api.campuses);
    if (campusChips.join('|') !== (this.data.campusChips || []).join('|')) patch.campusChips = campusChips;
    const categoryChips = [ALL].concat(api.categories);
    if (categoryChips.join('|') !== (this.data.categoryChips || []).join('|')) patch.categoryChips = categoryChips;
    const conditionChips = [ALL].concat(api.conditions);
    if (conditionChips.join('|') !== (this.data.conditionChips || []).join('|')) patch.conditionChips = conditionChips;
    if (Object.keys(patch).length) this.setData(patch);
  },

  onPullDownRefresh() {
    this.loadItems().then(function () {
      wx.stopPullDownRefresh();
    });
  },

  loadItems() {
    return api.getItems().then((list) => {
      this.allItems = list;
      this.setData({ loadError: false });
      this.applyFilter();
    }).catch((err) => {
      console.warn('[海大易物] 商品列表加载失败', err);
      this.allItems = [];
      this.setData({ items: [], countText: '加载失败', loading: false, loadError: true });
      wx.showToast({ title: '列表加载失败，请下拉重试', icon: 'none' });
    });
  },

  onRetryLoad() {
    this.setData({ loading: true, loadError: false });
    this.loadItems();
  },

  /** 纯函数：给定条件返回筛选后的原始数组。抽屉里预演结果数时也用它。 */
  filterBy(state) {
    const keyword = String(state.keyword || '').trim().toLowerCase();
    const range = pickRange(state.price);
    const all = this.allItems || [];
    return all.filter(function (item) {
      if (item.status !== 'on') return false;
      if (state.category !== ALL && item.category !== state.category) return false;
      if (state.condition !== ALL && item.condition !== state.condition) return false;
      if (state.campus !== ALL && item.campus !== state.campus) return false;
      if (!range.match(Number(item.price) || 0)) return false;
      if (!keyword) return true;
      return (String(item.title) + ' ' + String(item.desc || '')).toLowerCase().indexOf(keyword) !== -1;
    });
  },

  // 搜索 + 四组筛选（分类 / 成色 / 价格 / 校区）都在内存里做；只显示在售（status === 'on'），下架和已售出都不显示
  applyFilter() {
    const state = this.data;
    const filtered = this.filterBy(state);
    this.setData({
      items: filtered.map(format.decorate),
      countText: filtered.length ? '共 ' + filtered.length + ' 件在售' : '暂无结果',
      loading: false,
      filterCount: countActive(state),
      activeTags: buildTags(state)
    });
  },

  onKeywordInput(event) {
    this.setData({ keyword: event.detail.value });
    this.applyFilter();
  },

  onCategoryTap(event) {
    this.setData({ category: event.currentTarget.dataset.value });
    this.applyFilter();
  },

  onConditionTap(event) {
    this.setData({ condition: event.currentTarget.dataset.value });
    this.applyFilter();
  },

  onPriceTap(event) {
    this.setData({ price: event.currentTarget.dataset.value });
    this.applyFilter();
  },

  onCampusTap(event) {
    this.setData({ campus: event.currentTarget.dataset.value });
    this.applyFilter();
  },

  onResetTap() {
    this.setData({ keyword: '', category: ALL, condition: ALL, price: '不限', campus: ALL });
    this.applyFilter();
  },

  goComments(event) {
    const ds = event.currentTarget.dataset || {};
    if (!ds.id) return;
    wx.navigateTo({ url: '/pages/comments/index?itemId=' + ds.id + '&title=' + encodeURIComponent(ds.title || '') });
  },

  goDetail(event) {
    const id = event.currentTarget.dataset.id;
    if (!id) return;
    wx.navigateTo({ url: '/pages/detail/index?id=' + id });
  }
});
