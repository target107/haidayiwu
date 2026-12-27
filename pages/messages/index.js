/**
 * 消息中心：当前用户参与的全部私信会话
 * 数据来自 api.getConversations（按最后一条消息时间倒序），未读数来自 api.getUnreadTotal。
 * 点某条会话进 pages/chat/index?itemId=xxx&buyerId=yyy，chat 页按当前登录用户判断自己是买家还是卖家。
 */
const api = require('../../utils/api.js');
const format = require('../../utils/format.js');
const badge = require('../../utils/badge.js');

const POLL_INTERVAL = 1000;   // 会话列表轮询间隔：1 秒

Page({
  data: {
    loading: true,
    loadError: false,
    conversations: [],
    unreadTotal: 0,
    emptyText: '还没有任何会话'
  },

  // 用 onShow：从私信页回来时未读数会变，列表要重新拉
  onShow() {
    this.loadList();
    // 实时订阅 + 轮询兜底：可见时都开，离开时都停
    this.startRealtime();
    this.startPolling();
  },

  onHide() {
    this.stopRealtime();
    this.stopPolling();
  },

  onUnload() {
    this.stopRealtime();
    this.stopPolling();
  },

  // ---------- 实时：订阅「我参与的所有会话」 ----------

  startRealtime() {
    this.stopRealtime();
    const that = this;
    const openid = api.getOpenid();
    if (!openid) {
      // 没有 openid（老版本登录过没存）：退回轮询，不影响使用
      this.realtimeOk = false;
      return null;
    }
    const watcher = api.watchMessageList(openid, {
      onChange() { that.scheduleReload(); },
      onError() {
        that.realtimeOk = false;
        that.startPolling();   // 订阅断了不影响：轮询固定 1 秒一次
      }
    });
    if (watcher) {
      this.watcher = watcher;
      this.realtimeOk = true;
    } else {
      this.realtimeOk = false;
    }
    return watcher;
  },

  stopRealtime() {
    if (this.reloadTimer) {
      clearTimeout(this.reloadTimer);
      this.reloadTimer = null;
    }
    if (this.watcher && typeof this.watcher.close === 'function') {
      try { this.watcher.close(); } catch (err) { /* 已经关掉就忽略 */ }
    }
    this.watcher = null;
    this.realtimeOk = false;
  },

  /** 一条新消息可能引出一串推送，合并成一次刷新 */
  scheduleReload() {
    const that = this;
    if (this.reloadTimer) clearTimeout(this.reloadTimer);
    this.reloadTimer = setTimeout(function () {
      that.reloadTimer = null;
      that.loadList();
    }, 300);
  },

  startPolling() {
    this.stopPolling();
    const that = this;
    // 固定 1 秒轮询：实时订阅只是加速通道
    this.pollTimer = setInterval(function () {
      if (that.data.loading) return;
      that.loadList();
    }, POLL_INTERVAL);
  },

  stopPolling() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  },

  loadList() {
    const that = this;
    if (this.loadingList) return Promise.resolve();
    this.loadingList = true;
    return api.getMe().then(function (me) {
      if (!me) {
        wx.reLaunch({ url: '/pages/login/index' });
        return null;
      }
      that.me = me;
      return api.getConversations(me.id);
    }).then(function (list) {
      if (list === null) return;
      const rows = list || [];
      let unreadConversations = 0;
      let unreadMessages = 0;
      rows.forEach(function (row) {
        const n = Number(row.unread) || 0;
        if (n > 0) unreadConversations += 1;
        unreadMessages += n;
      });
      that.loadFailedNotified = false;
      that.setData({
        loading: false,
        loadError: false,
        unreadTotal: unreadConversations,
        conversations: rows.map(function (conv) { return that.toView(conv); })
      });
      // 列表页只刷新红点，不代替用户把会话标记已读（点进会话才标已读）
      // 未读条数已经从列表里算出来了，不再额外请求一次接口
      badge.applyTotal(unreadMessages);
    }).catch(function (err) {
      console.warn('[海大易物] 消息列表加载失败', err);
      if (err && err.statusCode === 401) {
        wx.reLaunch({ url: '/pages/login/index' });
        return;
      }
      that.setData({ loading: false, loadError: true });
      // 1 秒轮询期间失败会反复触发，提示只弹一次
      if (!that.loadFailedNotified) {
        that.loadFailedNotified = true;
        wx.showToast({ title: '消息加载失败，请重试', icon: 'none' });
      }
    }).then(function () {
      that.loadingList = false;
    });
  },

  onRetryLoad() {
    this.setData({ loading: true, loadError: false });
    this.loadList();
  },

  toView(conv) {
    const unread = Number(conv.unread) || 0;
    return {
      key: conv.key,
      itemId: conv.itemId,
      buyerId: conv.buyerId,
      counterpartName: conv.counterpartName,
      avatarChar: String(conv.counterpartName || '同').slice(0, 1),
      itemTitle: conv.itemTitle,
      lastText: conv.lastText || '（还没有消息）',
      lastAtText: format.formatTime(conv.lastAt),
      unread: unread,
      unreadText: unread > 9 ? '9+' : String(unread)
    };
  },

  goChat(event) {
    const dataset = event.currentTarget.dataset;
    if (!dataset.itemId || !dataset.buyerId) return;
    wx.navigateTo({
      url: '/pages/chat/index?itemId=' + dataset.itemId + '&buyerId=' + dataset.buyerId
    });
  }
});
