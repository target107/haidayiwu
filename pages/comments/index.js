/**
 * 评论独立页：按主评论分组展示，回复折叠在楼层里。
 * 详情页只留「评论 N 条 · 查看全部」的入口，这里承担完整阅读与回复。
 * 排序：最新 / 最早；回复折叠到 2 条，可展开。
 */
const api = require('../../utils/api.js');
const format = require('../../utils/format.js');

const COLLAPSED = 2;   // 每个楼层默认显示几条回复

function toItemView(comment, myId) {
  const raw = comment || {};
  const name = String(raw.userName || '同学');
  return {
    id: String(raw.id || ''),
    userName: name,
    avatarChar: name.slice(0, 1),
    text: String(raw.text || ''),
    parentId: String(raw.parentId || ''),
    replyToName: String(raw.replyToName || ''),
    mine: !!myId && String(raw.userId || '') === String(myId),
    createdAt: Number(raw.createdAt) || 0,
    timeText: format.formatTime(raw.createdAt)
  };
}

Page({
  data: {
    loading: true,
    loadError: false,
    itemTitle: '',
    total: 0,
    threads: [],
    sort: 'new',        // 'new' 最新在前 / 'old' 最早在前
    me: null,
    loggedIn: false,
    commentText: '',
    replyToId: '',
    replyToName: '',
    placeholder: '说点什么…'
  },

  onLoad(options) {
    const opts = options || {};
    this.itemId = opts.itemId || opts.id || '';
    const title = opts.title ? decodeURIComponent(opts.title) : '';
    this.setData({ itemTitle: title });
    this.loadAll();
  },

  onShow() {
    // 从别处回来时刷新一次，别人新发的评论能看到
    if (this.loaded) this.loadAll();
    this.loaded = true;
  },

  loadAll() {
    const that = this;
    return api.getMe().then(function (me) {
      that.me = me || null;
      return api.getComments(that.itemId);
    }).then(function (list) {
      that.rawComments = list || [];
      that.setData({ me: that.me, loggedIn: !!(that.me && that.me.id), loadError: false });
      that.rebuild();
    }).catch(function (err) {
      console.warn('[海大易物] 评论加载失败', err);
      if (err && err.statusCode === 401) {
        wx.reLaunch({ url: '/pages/login/index' });
        return;
      }
      that.setData({ loading: false, loadError: true });
      wx.showToast({ title: '评论加载失败，请重试', icon: 'none' });
    });
  },

  onRetryLoad() {
    this.setData({ loading: true, loadError: false });
    this.loadAll();
  },

  /** 把扁平评论拼成「主评论 + 回复」的楼层结构 */
  rebuild() {
    const myId = (this.me && this.me.id) || '';
    const all = (this.rawComments || []).map(function (one) { return toItemView(one, myId); });
    const roots = all.filter(function (one) { return !one.parentId; });
    const repliesOf = {};
    all.forEach(function (one) {
      if (!one.parentId) return;
      if (!repliesOf[one.parentId]) repliesOf[one.parentId] = [];
      repliesOf[one.parentId].push(one);
    });

    const sort = this.data.sort;
    roots.sort(function (a, b) { return sort === 'new' ? b.createdAt - a.createdAt : a.createdAt - b.createdAt; });

    const expanded = this.expanded || {};
    const threads = roots.map(function (root) {
      const replies = (repliesOf[root.id] || []).sort(function (a, b) { return a.createdAt - b.createdAt; });
      const open = expanded[root.id] === true;
      const shown = open ? replies : replies.slice(0, COLLAPSED);
      return Object.assign({}, root, {
        replies: shown,
        hiddenCount: replies.length - shown.length,
        hasMore: replies.length > shown.length,
        expanded: open,
        replyCount: replies.length
      });
    });

    this.setData({ threads: threads, total: all.length, loading: false });
  },

  onSortTap(event) {
    const sort = (event.currentTarget.dataset || {}).sort;
    if (!sort || sort === this.data.sort) return;
    this.setData({ sort: sort }, this.rebuild.bind(this));
  },

  onToggleReplies(event) {
    const id = (event.currentTarget.dataset || {}).id;
    if (!id) return;
    if (!this.expanded) this.expanded = {};
    this.expanded[id] = !this.expanded[id];
    this.rebuild();
  },

  onInput(event) {
    this.setData({ commentText: event.detail.value });
  },

  onReplyTap(event) {
    const ds = event.currentTarget.dataset || {};
    if (!ds.id) return;
    this.setData({ replyToId: ds.id, replyToName: ds.name || '同学', placeholder: '回复 ' + (ds.name || '同学') + '：' });
  },

  onCancelReply() {
    this.setData({ replyToId: '', replyToName: '', placeholder: '说点什么…' });
  },

  onSubmit() {
    const that = this;
    const me = this.me;
    if (!me) {
      wx.showModal({
        title: '还没有登录',
        content: '登录后才能发表评论',
        confirmText: '去登录',
        success(res) { if (res.confirm) wx.reLaunch({ url: '/pages/login/index' }); }
      });
      return;
    }
    const text = String(this.data.commentText || '').trim();
    if (!text) {
      wx.showToast({ title: '先写两句再发表', icon: 'none' });
      return;
    }
    if (this.submitting) return;
    this.submitting = true;
    api.addComment({
      itemId: this.itemId,
      itemTitle: this.data.itemTitle,
      userId: me.id,
      userName: me.nickname,
      text: text,
      parentId: this.data.replyToId || '',
      replyToName: this.data.replyToName || ''
    }).then(function () {
      that.setData({ commentText: '', replyToId: '', replyToName: '', placeholder: '说点什么…' });
      wx.showToast({ title: '已发表', icon: 'none' });
      that.loadAll();
    }).catch(function (err) {
      console.warn('[海大易物] 发表评论失败', err);
      wx.showToast({ title: api.errorText(err), icon: 'none' });
    }).then(function () {
      that.submitting = false;
    });
  },

  onDelete(event) {
    const that = this;
    const id = (event.currentTarget.dataset || {}).id;
    if (!id) return;
    wx.showModal({
      title: '删除评论',
      content: '删除后这条评论和它下面的回复都会消失，确定吗？',
      success(res) {
        if (!res.confirm) return;
        api.deleteComment(id).then(function () {
          wx.showToast({ title: '已删除', icon: 'none' });
          that.loadAll();
        }).catch(function (err) {
          console.warn('[海大易物] 删除评论失败', err);
          wx.showToast({ title: api.errorText(err), icon: 'none' });
        });
      }
    });
  }
});
