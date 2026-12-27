/**
 * 指定买家
 * 入口：我的 → 我发布的 → 标记售出 / 更换买家 / 指定买家。
 * 页面列出所有注册用户（服务端返回脱敏后的候选），顶部支持关键词搜索；
 * 选中用户并确认后，把商品标记为已售出并写入 soldTo / soldToName。
 * 已售出的商品可以在本页撤销指定买家（改为线下成交）或更换买家。
 */
const api = require('../../utils/api.js');
const format = require('../../utils/format.js');

Page({
  data: {
    loading: true,
    loadError: false,
    errorText: '',
    itemId: '',
    item: null,
    currentBuyer: null,
    noBuyerText: '尚未指定买家',
    pickActionText: '指定',
    keyword: '',
    users: [],
    usersLoading: false,
    usersError: false,
    submitting: false
  },

  onLoad(options) {
    const itemId = String((options && options.itemId) || '');
    this.itemId = itemId;
    this._userSeq = 0;
    this._searchTimer = null;
    this._destroyed = false;
    this.setData({ itemId: itemId });
    if (!itemId) {
      this.setData({ loading: false, loadError: true, errorText: '缺少商品信息' });
      return;
    }
    this.loadPage();
  },

  onUnload() {
    this._destroyed = true;
    if (this._searchTimer) {
      clearTimeout(this._searchTimer);
      this._searchTimer = null;
    }
  },

  loadPage() {
    const that = this;
    this.setData({ loading: true, loadError: false, errorText: '' });
    return Promise.all([api.getItemById(this.itemId), api.getMe()]).then(function (res) {
      if (that._destroyed) return;
      const item = res[0];
      const me = res[1];
      if (!me) {
        wx.reLaunch({ url: '/pages/login/index' });
        return;
      }
      if (!item) {
        that.setData({ loading: false, loadError: true, errorText: '物品不存在或已被删除' });
        return;
      }
      if (String(item.sellerId || '') !== String(me.id || '')) {
        that.setData({ loading: false, loadError: true, errorText: '只能给自己发布的物品指定买家' });
        return;
      }
      const view = format.decorate(item);
      const soldTo = String(item.soldTo || '');
      const soldToName = String(item.soldToName || '');
      const sold = view.status === 'sold';
      that.rawItem = item;
      that.setData({
        loading: false,
        loadError: false,
        item: {
          id: view.id,
          title: view.title,
          priceText: view.priceText,
          status: view.status,
          statusText: view.statusText,
          soldTo: soldTo,
          soldToName: soldToName
        },
        currentBuyer: soldTo ? { id: soldTo, name: soldToName || '买家' } : null,
        noBuyerText: sold ? '未指定（线下成交）' : '尚未指定买家',
        pickActionText: soldTo ? '更换' : '指定'
      });
      that.loadUsers('');
    }).catch(function (err) {
      if (that._destroyed) return;
      console.warn('[海大易物] 指定买家页面加载失败', err);
      if (err && err.statusCode === 401) {
        wx.reLaunch({ url: '/pages/login/index' });
        return;
      }
      that.setData({ loading: false, loadError: true, errorText: '页面加载失败，请重试' });
    });
  },

  onRetryPage() {
    this.loadPage();
  },

  goBack() {
    wx.navigateBack({
      delta: 1,
      fail() { wx.switchTab({ url: '/pages/mine/index' }); }
    });
  },

  // ---------- 用户搜索 ----------

  onKeywordInput(event) {
    const keyword = String(event.detail.value || '');
    this.setData({ keyword: keyword });
    if (this._searchTimer) clearTimeout(this._searchTimer);
    const that = this;
    this._searchTimer = setTimeout(function () {
      that._searchTimer = null;
      that.loadUsers(that.data.keyword);
    }, 250);
  },

  onSearchConfirm() {
    if (this._searchTimer) {
      clearTimeout(this._searchTimer);
      this._searchTimer = null;
    }
    this.loadUsers(this.data.keyword);
  },

  onClearKeyword() {
    if (this._searchTimer) {
      clearTimeout(this._searchTimer);
      this._searchTimer = null;
    }
    this.setData({ keyword: '' });
    this.loadUsers('');
  },

  onRetryUsers() {
    this.loadUsers(this.data.keyword);
  },

  loadUsers(keyword) {
    const that = this;
    const seq = (this._userSeq || 0) + 1;
    this._userSeq = seq;
    this.setData({ usersLoading: true, usersError: false });
    return api.searchUsers(keyword).then(function (list) {
      if (that._destroyed || seq !== that._userSeq) return;
      that.setData({
        usersLoading: false,
        usersError: false,
        users: (list || []).map(function (one) {
          const nickname = String(one.nickname || '同学');
          return {
            id: String(one.id || ''),
            nickname: nickname,
            avatarChar: nickname.slice(0, 1),
            campus: String(one.campus || ''),
            studentIdMasked: String(one.studentIdMasked || '')
          };
        })
      });
    }).catch(function (err) {
      if (that._destroyed || seq !== that._userSeq) return;
      console.warn('[海大易物] 搜索用户失败', err);
      if (err && err.statusCode === 401) {
        wx.reLaunch({ url: '/pages/login/index' });
        return;
      }
      that.setData({ usersLoading: false, usersError: true });
    });
  },

  // ---------- 指定 / 更换 / 撤销买家 ----------

  onPickUser(event) {
    const dataset = event.currentTarget.dataset || {};
    const userId = String(dataset.id || '');
    const userName = String(dataset.name || '');
    const item = this.data.item;
    if (!item || !userId || this.data.submitting) return;
    if (this.data.currentBuyer && this.data.currentBuyer.id === userId) {
      wx.showToast({ title: '当前买家就是他', icon: 'none' });
      return;
    }
    let title = '指定买家';
    let content = '';
    if (item.status === 'sold' && item.soldTo) {
      title = '更换买家';
      content = '把「' + item.title + '」的买家从「' + (this.data.currentBuyer && this.data.currentBuyer.name || '当前买家') +
        '」改为「' + userName + '」吗？';
    } else if (item.status === 'sold') {
      content = '把「' + item.title + '」的买家指定为「' + userName + '」吗？';
    } else {
      content = '确认把「' + item.title + '」标记为已售出，买家指定为「' + userName + '」吗？';
    }
    const that = this;
    wx.showModal({
      title: title,
      content: content,
      confirmText: '确定',
      success(res) {
        if (res.confirm) that.assignBuyer({ id: userId, name: userName });
      }
    });
  },

  assignBuyer(user) {
    if (!user || !user.id || this.data.submitting) return;
    const item = this.data.item;
    if (!item) return;
    const that = this;
    this.setData({ submitting: true });
    wx.showLoading({ title: '保存中', mask: true });
    api.setItemStatus(item.id, 'sold', {
      soldTo: user.id,
      soldToName: user.name
    }).then(function (updated) {
      wx.hideLoading();
      if (that._destroyed) return;
      that.setData({ submitting: false });
      if (!updated) {
        wx.showToast({ title: '操作失败，请重试', icon: 'none' });
        return;
      }
      wx.showToast({ title: '已指定买家', icon: 'success' });
      that.goBack();
    }).catch(function (err) {
      wx.hideLoading();
      if (that._destroyed) return;
      that.setData({ submitting: false });
      console.warn('[海大易物] 指定买家失败', err);
      if (err && err.statusCode === 401) {
        wx.reLaunch({ url: '/pages/login/index' });
        return;
      }
      wx.showToast({ title: api.errorText(err) || '操作失败，请重试', icon: 'none' });
    });
  },

  onClearBuyer() {
    if (!this.data.currentBuyer || this.data.submitting) return;
    const that = this;
    wx.showModal({
      title: '撤销指定买家',
      content: '撤销后商品仍保持已售出，但改为「线下成交」，不再记录买家。确定吗？',
      confirmText: '撤销',
      success(res) {
        if (res.confirm) that.clearBuyer();
      }
    });
  },

  clearBuyer() {
    if (this.data.submitting) return;
    const item = this.data.item;
    if (!item) return;
    const that = this;
    this.setData({ submitting: true });
    wx.showLoading({ title: '保存中', mask: true });
    api.setItemStatus(item.id, 'sold', {
      soldTo: '',
      soldToName: ''
    }).then(function (updated) {
      wx.hideLoading();
      if (that._destroyed) return;
      that.setData({ submitting: false });
      if (!updated) {
        wx.showToast({ title: '操作失败，请重试', icon: 'none' });
        return;
      }
      wx.showToast({ title: '已撤销指定买家', icon: 'success' });
      that.goBack();
    }).catch(function (err) {
      wx.hideLoading();
      if (that._destroyed) return;
      that.setData({ submitting: false });
      console.warn('[海大易物] 撤销指定买家失败', err);
      if (err && err.statusCode === 401) {
        wx.reLaunch({ url: '/pages/login/index' });
        return;
      }
      wx.showToast({ title: api.errorText(err) || '操作失败，请重试', icon: 'none' });
    });
  },

  onMarkOffline() {
    const item = this.data.item;
    if (!item || item.status === 'sold' || this.data.submitting) return;
    const that = this;
    wx.showModal({
      title: '线下成交',
      content: '不指定买家，直接把「' + item.title + '」标记为已售出吗？',
      confirmText: '标记售出',
      success(res) {
        if (!res.confirm) return;
        if (that.data.submitting) return;
        that.setData({ submitting: true });
        wx.showLoading({ title: '保存中', mask: true });
        api.setItemStatus(item.id, 'sold').then(function (updated) {
          wx.hideLoading();
          if (that._destroyed) return;
          that.setData({ submitting: false });
          if (!updated) {
            wx.showToast({ title: '操作失败，请重试', icon: 'none' });
            return;
          }
          wx.showToast({ title: '已标记为已售出', icon: 'success' });
          that.goBack();
        }).catch(function (err) {
          wx.hideLoading();
          if (that._destroyed) return;
          that.setData({ submitting: false });
          console.warn('[海大易物] 线下成交失败', err);
          if (err && err.statusCode === 401) {
            wx.reLaunch({ url: '/pages/login/index' });
            return;
          }
          wx.showToast({ title: api.errorText(err) || '操作失败，请重试', icon: 'none' });
        });
      }
    });
  }
});
