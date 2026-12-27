/**
 * 我的举报：举报人能看到自己提交过的每一条举报以及处理结果。
 * 判完之后有明确回执——这是治理恶意举报最直接的一环。
 */
const api = require('../../utils/api.js');
const format = require('../../utils/format.js');

const VERDICT_TEXT = {
  valid: '属实，已处理',
  invalid: '不属实，已驳回',
  insufficient: '证据不足'
};

function toView(one) {
  const raw = one || {};
  const handled = raw.status === 'handled';
  return {
    id: String(raw.id || ''),
    itemTitle: String(raw.itemTitle || '物品已删除'),
    reason: String(raw.reason || ''),
    detail: String(raw.detail || ''),
    images: Array.isArray(raw.images) ? raw.images : [],
    timeText: format.formatTime(raw.createdAt),
    handled: handled,
    verdictText: handled ? (VERDICT_TEXT[raw.verdict] || '已处理') : '处理中',
    verdictOk: raw.verdict === 'valid',
    verdictBad: raw.verdict === 'invalid',
    note: String(raw.note || ''),
    handledText: handled ? format.formatTime(raw.handledAt) : ''
  };
}

Page({
  data: {
    loading: true,
    loadError: false,
    list: [],
    emptyText: '还没有提交过举报'
  },

  onShow() {
    this.loadList();
  },

  loadList() {
    const that = this;
    return api.getMe().then(function (me) {
      if (!me) {
        wx.reLaunch({ url: '/pages/login/index' });
        return null;
      }
      return api.getMyReports();
    }).then(function (list) {
      if (!list) return;
      that.setData({ loading: false, loadError: false, list: (list || []).map(toView) });
    }).catch(function (err) {
      console.warn('[海大易物] 我的举报加载失败', err);
      if (err && err.statusCode === 401) {
        wx.reLaunch({ url: '/pages/login/index' });
        return;
      }
      that.setData({ loading: false, loadError: true });
      wx.showToast({ title: '加载失败，请重试', icon: 'none' });
    });
  },

  onRetryLoad() {
    this.setData({ loading: true, loadError: false });
    this.loadList();
  },

  onPreviewImage(event) {
    const ds = event.currentTarget.dataset || {};
    const src = ds.src;
    const urls = ds.id ? (this.data.list.filter(x => x.id === ds.id)[0] || {}).images : [src];
    if (!src) return;
    wx.previewImage({ current: src, urls: urls && urls.length ? urls : [src] });
  }
});
