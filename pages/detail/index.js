/**
 * 商品详情
 * 结构、文案、面交提示与 H5 版 renderDetail 一致：
 * 大图/色块 → 标题 → 价格+浏览 → 属性表 → 卖家卡片 → 描述 → 底部固定条（收藏 + 联系卖家 + 返回首页）。
 * 卖家是自己时（item.sellerId === 当前登录用户 id）不给「联系卖家」，也不能自己跟自己聊。
 *
 * Beta 新增三块（评论 / 举报 / 评价卖家），三者都只存在于服务端，统一走 utils/api.js 的
 * remote 方法（api.getComments / addComment / addReport / submitRating / getUserRatings）：
 *   评论     —— 商品信息下方，进入详情页加载一次；未登录时点「发表」引导去登录
 *   举报     —— 标题右侧不显眼的文字按钮，登录后且不是自己发布的才出现
 *   评价卖家 —— 仅「已售出 + 当前用户是买家 + 已登录」，提交后按钮变成「已评价」
 */
const api = require('../../utils/api.js');
const format = require('../../utils/format.js');

const SAFE_TIP = '平台不提供线上支付，建议在崂山/鱼山等校区公共区域面交';
const REPORT_REASONS = ['虚假信息', '骚扰', '违禁品', '其他'];

// 评分弹层的五颗星：score 是这颗星代表的分值，on 决定它是否点亮
// 一条评论 → 页面直接用：首字圆形头像 + 相对时间
function toCommentView(comment, myId) {
  const raw = comment || {};
  const name = String(raw.userName || '同学');
  return {
    id: String(raw.id || ''),
    userName: name,
    avatarChar: name.slice(0, 1),
    text: String(raw.text || ''),
    // 回复：只做一层，显示「回复 某某」
    parentId: String(raw.parentId || ''),
    isReply: !!raw.parentId,
    // 能不能删：只有自己发的（管理员在后台删）
    mine: !!myId && String(raw.userId || '') === String(myId),
    timeText: format.formatTime(raw.createdAt)
  };
}

Page({
  data: {
    loading: true,
    notFound: false,
    loadError: false,
    item: null,
    mine: false,
    favorite: false,
    favoriteText: '收藏',
    sellerNote: '',
    descText: '',
    safeTip: SAFE_TIP,
    statusTag: '',        // '' 在售 / '已下架' / '已售出'
    statusClass: '',
    canContact: false,    // 只有「别人的」且「在售」的才给联系卖家
    loggedIn: false,
    canReport: false,     // 登录 + 不是自己发布的物品，才显示「举报」
    comments: [],
    commentCount: 0,
    commentsError: false,
    // 正在回复某条评论：为空表示发主评论
    replyToName: '',
    // 评价卖家
    canRateSeller: false, // 已售出 + 当前用户不是卖家 + 已登录
  },

  onLoad(options) {
    this.itemId = (options && options.id) || '';
  },

  // 从私信 / 评论页返回时重新拉一次：成交状态、上下架、评论数都会变
  onShow() {
    this.loadItem();
    this.loadComments();
  },

  loadItem() {
    if (!this.itemId) {
      this.setData({ loading: false, notFound: true, loadError: false });
      return Promise.resolve();
    }
    const that = this;
    return api.getItemById(this.itemId).then(function (item) {
      // 商品不存在（下架 / 删除）时直接进 notFound，不累加浏览量
      if (!item) {
        that.setData({ loading: false, notFound: true, loadError: false, item: null });
        return null;
      }
      return Promise.all([api.getFavorites(), api.getMe()]).then(function (res) {
        const favorites = res[0] || [];
        const me = res[1];
        that.me = me;
        that.applyItem(item, favorites, me);
        // 浏览量：只有商品存在才 +1，并用手上的最新数据刷新页面
        return api.bumpViews(item.id).then(function (updated) {
          if (updated) that.applyItem(updated, favorites, me);
          // 浏览记录：未登录时数据层静默返回 false，不抛错、也不影响详情页展示
          return api.addHistory(item.id);
        }).catch(function (err) {
          // 浏览量 / 浏览记录失败不影响详情本身
          console.warn('[海大易物] 记录浏览失败', err);
        });
      });
    }).catch(function (err) {
      console.warn('[海大易物] 详情加载失败', err);
      if (err && err.statusCode === 401) {
        wx.reLaunch({ url: '/pages/login/index' });
        return;
      }
      // 已经展示过商品时保留旧内容；首次加载失败显示「加载失败」，不再误报「物品不存在」
      if (that.data.item) {
        that.setData({ loading: false });
        wx.showToast({ title: '加载失败，请返回重试', icon: 'none' });
      } else {
        that.setData({ loading: false, notFound: false, loadError: true });
      }
    });
  },

  onRetryLoad() {
    if (this.data.loadError) this.setData({ loading: true, loadError: false, notFound: false });
    this.loadItem();
    this.loadComments();
  },

  // 详情页所有展示字段都在这里算，loadItem 与 bumpViews 回来后各调一次
  applyItem(item, favorites, me) {
    const view = format.decorate(item);
    // me 为 null 表示未登录：这时的商品一律按「别人的」展示，不会误伤按钮
    const mine = !!me && item.sellerId === me.id;
    const favorite = favorites.some(function (fav) { return fav.id === item.id; });
    const onSale = view.status === 'on';
    this.setData({
      loading: false,
      notFound: false,
      loadError: false,
      item: view,
      mine: mine,
      favorite: favorite,
      favoriteText: favorite ? '已收藏' : '收藏',
      sellerNote: mine ? '这是我发布的物品' : '校内同学 · ' + view.campus,
      descText: view.desc ? view.desc : '卖家没有填写描述，可以私信问问细节。',
      statusTag: onSale ? '' : view.statusText,
      statusClass: onSale ? '' : view.status,
      canContact: !mine && onSale,
      loggedIn: !!me,
      // 举报：未登录不显示；自己发布的物品也藏起来（自己举报自己没意义）
      canReport: !!me && !mine,
      // 评价卖家：已售出 + 当前用户是买家（不是卖家）+ 已登录 + 成交对象明确是我。
      // 线下成交 / 老数据没有 soldTo 时不再显示评价入口，和云函数规则保持一致。
      canRateSeller: !!me && !mine && view.status === 'sold' && format.dealMatches(item.soldTo, me.id)
    });
    wx.setNavigationBarTitle({ title: view.title || '物品详情' });
  },

  // ---------- 评论区 ----------

  // 每次进入详情页加载一次；后端没启动时降级成空列表 + 一次性提示，不影响页面其它内容
  // 详情页只需要「共几条 + 最近两条」做摘要，完整讨论在独立页
  loadComments() {
    const that = this;
    if (!this.itemId) return Promise.resolve();
    return api.getComments(this.itemId).then(function (list) {
      const all = (list || []).map(function (one) { return toCommentView(one, that.me && that.me.id); });
      that.setData({ previewComments: all.slice(-2), commentCount: all.length, commentsError: false });
    }).catch(function (err) {
      that.setData({ previewComments: [], commentCount: 0, commentsError: true });
      console.warn('[海大易物] 评论加载失败', err);
      if (err && err.isNetworkError) {
        wx.showToast({ title: api.errorText(err), icon: 'none' });
      }
    });
  },

  onReportTap() {
    if (!this.data.canReport) return;
    this.setData({
      reportLayer: true,
      reportReasons: REPORT_REASONS,
      reportReason: '',
      reportDetail: '',
      reportImages: []
    });
  },

  onCloseReport() {
    this.setData({ reportLayer: false });
  },

  onPickReportReason(event) {
    this.setData({ reportReason: (event.currentTarget.dataset || {}).value || '' });
  },

  onReportDetailInput(event) {
    this.setData({ reportDetail: event.detail.value });
  },

  onSubmitReport() {
    const reason = this.data.reportReason;
    if (!reason) {
      wx.showToast({ title: '请先选择举报原因', icon: 'none' });
      return;
    }
    if (this.data.reportUploading) {
      wx.showToast({ title: '证据图还在上传，稍等一下', icon: 'none' });
      return;
    }
    this.setData({ reportLayer: false });
    this.submitReport(reason, this.data.reportDetail || '');
  },

  // 选择举报证据图：最多 3 张，选完立刻上传，拿到 fileID 再提交
  onPickReportImage() {
    const that = this;
    const left = 3 - (this.data.reportImages || []).length;
    if (left <= 0) {
      wx.showToast({ title: '最多 3 张证据图', icon: 'none' });
      return;
    }
    wx.chooseMedia({
      count: left,
      mediaType: ['image'],
      sizeType: ['compressed'],
      sourceType: ['album', 'camera'],
      success(res) {
        const files = (res.tempFiles || []).map(function (one) { return one.tempFilePath; }).filter(Boolean);
        if (!files.length) return;
        that.setData({ reportUploading: true });
        wx.showLoading({ title: '上传中', mask: true });
        Promise.all(files.map(function (p) { return api.uploadImage(p); })).then(function (ids) {
          wx.hideLoading();
          const okIds = ids.filter(Boolean);
          const list = (that.data.reportImages || []).concat(okIds).slice(0, 3);
          that.setData({ reportImages: list, reportUploading: false });
          if (!okIds.length) {
            wx.showToast({ title: '图片上传失败，可只提交文字', icon: 'none' });
          } else if (okIds.length < ids.length) {
            wx.showToast({ title: '有图片上传失败，已忽略', icon: 'none' });
          }
        }).catch(function (err) {
          wx.hideLoading();
          console.warn('[海大易物] 证据图上传失败', err);
          that.setData({ reportUploading: false });
          wx.showToast({ title: '图片上传失败，可只提交文字', icon: 'none' });
        });
      }
    });
  },

  onRemoveReportImage(event) {
    const index = Number((event.currentTarget.dataset || {}).index);
    const list = (this.data.reportImages || []).slice();
    if (index >= 0 && index < list.length) {
      list.splice(index, 1);
      this.setData({ reportImages: list });
    }
  },

  onPreviewReportImage(event) {
    const src = (event.currentTarget.dataset || {}).src;
    if (!src) return;
    wx.previewImage({ current: src, urls: this.data.reportImages || [src] });
  },

  submitReport(reason, detail) {
    const that = this;
    const item = this.data.item;
    const me = this.me;
    if (!item || !me) {
      wx.showToast({ title: '请先登录后再举报', icon: 'none' });
      return;
    }
    api.addReport({
      itemId: item.id,
      itemTitle: item.title,
      targetUserId: item.sellerId,
      targetName: item.sellerName,
      reporterId: me.id,
      reporterName: me.nickname,
      reason: reason,
      detail: String(detail || '').trim(),
      images: that.data.reportImages || []
    }).then(function () {
      that.setData({ reportImages: [] });
      wx.showToast({ title: '举报已提交，我们会尽快处理', icon: 'none' });
    }).catch(function (err) {
      console.warn('[海大易物] 举报提交失败', err);
      if (err && err.statusCode === 409) {
        wx.showToast({ title: '你已经举报过这件商品了', icon: 'none' });
        that.setData({ reportImages: [] });
        return;
      }
      wx.showToast({ title: api.errorText(err), icon: 'none' });
    });
  },

  // ---------- 评价卖家 ----------

  // 查一次「我是不是已经评价过这个卖家了」；未登录或不可评价时直接跳过
  onToggleFavorite() {
    if (!this.itemId || this._favoriteBusy) return;
    this._favoriteBusy = true;
    api.toggleFavorite(this.itemId).then((added) => {
      this._favoriteBusy = false;
      this.setData({ favorite: added, favoriteText: added ? '已收藏' : '收藏' });
    }).catch((err) => {
      this._favoriteBusy = false;
      console.warn('[海大易物] 收藏失败', err);
      wx.showToast({ title: '操作失败，请重试', icon: 'none' });
    });
  },

  // 进独立评论页：完整讨论、排序、回复都在那边
  goComments() {
    if (!this.itemId) return;
    const title = (this.data.item && this.data.item.title) || '';
    wx.navigateTo({
      url: '/pages/comments/index?itemId=' + this.itemId + '&title=' + encodeURIComponent(title)
    });
  },

  goChat() {
    if (!this.itemId) return;
    // 自己发布的物品不给私信（按钮已隐藏，这里再兜一层）
    if (this.data.mine) return;
    wx.navigateTo({ url: '/pages/chat/index?itemId=' + this.itemId });
  },

  // 所有详情页都有：发完东西想回主菜单，不用一路返回
  goHome() {
    wx.switchTab({ url: '/pages/list/index' });
  }
});
