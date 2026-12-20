/**
 * 我的：当前用户卡片 + 消息中心 / 浏览记录两个入口 + 我发布的（在售 / 已下架 / 已售出）+ 我收藏的
 * 上下架是硬要求：这里把 status 改成 off 之后，首页列表（只显示 status === 'on'）立刻不再出现这条商品。
 * 已售出（status === 'sold'）的商品不允许再上架，卖出去了就该留在售出状态。
 * 「切换账号」「退出登录」两个按钮行为一致：清本地登录态 → reLaunch 回登录页。
 * Beta 新增：用户卡片显示我收到的信用评价（平均分 + 条数），数据来自服务端 /api/ratings。
 */
const api = require('../../utils/api.js');
const format = require('../../utils/format.js');
const badge = require('../../utils/badge.js');

function buildStars(score) {
  const list = [];
  for (let i = 1; i <= 5; i += 1) list.push({ score: i, on: i <= score });
  return list;
}

Page({
  data: {
    user: {
      nickname: '',
      avatarChar: '',
      loginText: '未登录',
      studentIdMasked: '',
      campus: ''
    },
    // 我收到的信用评价，例如「⭐ 4.5 · 3 条评价」，没有评价时是「暂无评价」
    ratingText: '',
    // 四组统一成 groups，每组默认只显示 3 条
    groups: [],
    expandedGroups: {},
    // 评价弹层
    rateLayer: false,
    rateScore: 0,
    starList: buildStars(0),
    rateComment: '',
    rateItemId: '',
    rateItemTitle: '',
    rateToId: '',
    rateToName: '',
    postsCount: 0,
    favoritesCount: 0,
    historyCount: 0,
    unreadTotal: 0,
    unreadText: ''
  },

  // 用 onShow：从详情页下架 / 取消收藏后返回，「我的」要立刻反映最新状态
  onShow() {
    // 自定义 tabBar：先把自己这一格的选中态校准过来，再按下面 loadAll 算出的条数画角标
    badge.setSelected(this, badge.TAB_INDEX.mine);
    this.loadAll();
  },

  loadAll() {
    const that = this;
    // 先拿当前用户，再并行拉其余数据（会话与评价都要用 me.id）
    return api.getMe().then(function (me) {
      if (!me) {
        wx.reLaunch({ url: '/pages/login/index' });
        return null;
      }
      return Promise.all([
        api.getItems(), api.getFavorites(), api.getHistory(),
        api.getConversations(me.id), api.getSentRatings(me.id), api.getUserRatings(me.id)
      ]).then(function (res) {
        const items = res[0] || [];
        const favorites = res[1] || [];
        const history = res[2] || [];
        const convs = res[3] || [];
        const sentRatings = res[4] || [];
        const receivedRatings = (res[5] && res[5].ratings) || [];

        // 每件商品下、和我聊过天的买家：点「标记售出」时用来选择成交对象
        const buyersByItem = {};
        convs.forEach(function (conv) {
          if (conv.role !== 'seller' || !conv.buyerId) return;
          if (!buyersByItem[conv.itemId]) buyersByItem[conv.itemId] = [];
          buyersByItem[conv.itemId].push({
            id: conv.buyerId,
            name: conv.counterpartName || '买家',
            lastAt: Number(conv.lastAt) || 0
          });
        });
        that.itemBuyers = buyersByItem;

        // 商品状态，按 itemId 建索引
        const statusOf = {};
        const titleOf = {};
        const sellerOf = {};
        const soldToOf = {};
        items.forEach(function (item) {
          statusOf[item.id] = item.status === 'sold' ? 'sold' : (item.status === 'off' ? 'off' : 'on');
          titleOf[item.id] = item.title || '';
          sellerOf[item.id] = item.sellerId || '';
          soldToOf[item.id] = item.soldTo || '';
        });

        const STATUS_TEXT = { on: '在售', off: '已下架', sold: '已售出', gone: '商品已删除' };

        // 一笔交易 = (商品, 对方) —— 会话、我发出的评价、我收到的评价三路合并，
        // 所以「没发过消息但评过价」和「评价之后」都不会丢记录。
        const deals = {};
        function touch(key, seed) {
          if (!deals[key]) deals[key] = seed;
          return deals[key];
        }

        convs.forEach(function (conv) {
          const otherId = conv.role === 'seller' ? conv.buyerId : conv.sellerId;
          const key = conv.itemId + '|' + otherId;
          const d = touch(key, {
            key: key, itemId: conv.itemId, otherId: otherId,
            itemTitle: conv.itemTitle || titleOf[conv.itemId] || '商品已删除',
            otherName: conv.counterpartName || '同学',
            role: conv.role, lastAt: Number(conv.lastAt) || 0
          });
          if (!d.otherName) d.otherName = conv.counterpartName || '同学';
        });

        sentRatings.forEach(function (r) {
          const key = r.itemId + '|' + (r.toUserId || '');
          const d = touch(key, {
            key: key, itemId: r.itemId, otherId: r.toUserId || '',
            itemTitle: r.itemTitle || titleOf[r.itemId] || '商品已删除',
            otherName: r.toName || '同学',
            role: sellerOf[r.itemId] === me.id ? 'seller' : 'buyer',
            lastAt: Number(r.createdAt) || 0
          });
          d.myRating = { score: Number(r.score) || 0, comment: r.comment || '', at: Number(r.createdAt) || 0 };
        });

        receivedRatings.forEach(function (r) {
          const key = r.itemId + '|' + (r.fromUserId || '');
          const d = touch(key, {
            key: key, itemId: r.itemId, otherId: r.fromUserId || '',
            itemTitle: r.itemTitle || titleOf[r.itemId] || '商品已删除',
            otherName: r.fromName || '同学',
            role: sellerOf[r.itemId] === me.id ? 'seller' : 'buyer',
            lastAt: Number(r.createdAt) || 0
          });
          d.theirRating = { score: Number(r.score) || 0, comment: r.comment || '', at: Number(r.createdAt) || 0 };
        });

        const list = Object.keys(deals).map(function (k) {
          const d = deals[k];
          const status = statusOf[d.itemId] || 'gone';
          const role = d.role || (sellerOf[d.itemId] === me.id ? 'seller' : 'buyer');
          return {
            key: d.key,
            itemId: d.itemId,
            itemTitle: d.itemTitle,
            otherName: d.otherName,
            role: role,
            statusText: STATUS_TEXT[status],
            statusSold: status === 'sold',
            myRating: d.myRating || null,
            theirRating: d.theirRating || null,
            myStars: d.myRating ? '★★★★★'.slice(0, d.myRating.score) : '',
            theirStars: d.theirRating ? '★★★★★'.slice(0, d.theirRating.score) : '',
            // 对端 id：判断「成交对象是不是这一位」时要用到
            otherId: d.otherId,
            canRate: status === 'sold' && !d.myRating && (!soldToOf[d.itemId] ||
              (role === 'seller' ? soldToOf[d.itemId] === d.otherId : soldToOf[d.itemId] === me.id)),
            rated: !!d.myRating,
            toId: d.otherId,
            toName: d.otherName,
            lastAt: d.lastAt || 0
          };
        }).sort(function (a, b) { return b.lastAt - a.lastAt; });

        // 只有真正成交的才进「我买到的 / 我卖出的」：
        //   成交 = 商品已被标记为已售出；
        //   买家侧还要求 soldTo 指向自己（老数据没有 soldTo 时退回按会话判断）；
        //   商品被删掉了，靠「有评价记录」反证这笔交易确实存在过。
        function isSettled(one) {
          const status = statusOf[one.itemId] || 'gone';
          if (status === 'sold') {
            const soldTo = soldToOf[one.itemId] || '';
            if (soldTo) {
              // 有成交对象：卖家侧对应买家 id，买家侧对应自己的 id
              if (one.role === 'seller') return one.otherId === soldTo;
              return soldTo === me.id;
            }
            // 老数据（soldTo 逻辑上线前就标了已售出）无法判断卖给了谁，
            // 只有确实留下过评价的才算成交——否则所有聊过的买家都会冒出来一行。
            return !!(one.myRating || one.theirRating);
          }
          if (status === 'gone') return !!(one.myRating || one.theirRating);
          return false; // 在售 / 已下架：还没成交，不进交易分组
        }
        const posts = items.filter(function (item) { return item.sellerId === me.id; });
        const settledList = list.filter(isSettled);
        const bought = settledList.filter(function (one) { return one.role === 'buyer'; });

        // 线下成交（没选买家）也算卖出：补一行，避免「我卖出的」里看不到
        const offlineSold = posts.filter(function (item) {
          if (item.status !== 'sold' || item.soldTo) return false;
          return !settledList.some(function (one) { return one.itemId === item.id; });
        }).map(function (item) {
          return {
            key: item.id + '|offline',
            itemId: item.id,
            itemTitle: item.title || '未命名物品',
            otherName: '未指定买家',
            role: 'seller',
            statusText: '已售出',
            statusSold: true,
            myRating: null,
            theirRating: null,
            myStars: '',
            theirStars: '',
            otherId: '',
            canRate: false,
            rated: false,
            toId: '',
            toName: '',
            lastAt: Number(item.createdAt) || 0
          };
        });
        const sold = settledList.filter(function (one) { return one.role === 'seller'; })
          .concat(offlineSold)
          .sort(function (a, b) { return (b.lastAt || 0) - (a.lastAt || 0); });

        // 四组的完整数据存在实例上，渲染时按展开状态切片
        that.fullGroups = {
          posts: posts.map(function (item) {
            const view = format.decorate(item);
            view.key = view.id;
            view.actionText = view.statusSold ? '已售出' : (view.statusOn ? '下架' : '上架');
            view.actionDisabled = view.statusSold;
            return view;
          }),
          favorites: favorites.map(function (item) {
            const view = format.decorate(item);
            view.key = view.id;
            return view;
          }),
          bought: bought,
          sold: sold
        };

        that.setData({
          user: {
            nickname: me.nickname,
            avatarChar: String(me.nickname || '我').slice(0, 1),
            loginText: '已登录',
            studentIdMasked: format.maskStudentId(me.studentId),
            campus: me.campus
          },
          postsCount: posts.length,
          favoritesCount: favorites.length,
          historyCount: history.length
        });
        that.renderGroups();

        const count = Number(res[5] && res[5].count) || 0;
        const average = Number(res[5] && res[5].average) || 0;
        that.setData({ ratingText: count ? '⭐ ' + average + ' · ' + count + ' 条评价' : '暂无评价' });

        return api.getUnreadMessageTotal(me.id).then(function (total) {
          const n = Number(total) || 0;
          that.setData({ unreadTotal: n, unreadText: n > 99 ? '99+' : String(n) });
          badge.apply(that, n);
        });
      });
    }).catch(function (err) {
      console.warn('[海大易物] 我的页面加载失败', err);
      wx.showToast({ title: '加载失败，请重试', icon: 'none' });
    });
  },


  /** 按展开状态把四组切成「前 3 条」或「全部」 */
  renderGroups() {
    const full = this.fullGroups || { posts: [], favorites: [], bought: [], sold: [] };
    const expanded = this.data.expandedGroups || {};
    const meta = [
      { key: 'posts', title: '我发布的', unit: '件', emptyIcon: '＋', emptyMain: '还没有发布过闲置', emptySub: '点底部「发布」试着发一条' },
      { key: 'favorites', title: '我收藏的', unit: '件', emptyIcon: '☆', emptyMain: '还没有收藏任何物品', emptySub: '在详情页点「收藏」就会出现在这里' },
      { key: 'bought', title: '我买到的', unit: '笔', emptyIcon: '↓', emptyMain: '还没有买过东西', emptySub: '卖家标记交易完成后，这里会出现这笔交易' },
      { key: 'sold', title: '我卖出的', unit: '笔', emptyIcon: '↑', emptyMain: '还没有卖出过东西', emptySub: '你把商品标记为已售出后，这里会出现这笔交易' }
    ];
    const groups = meta.map(function (one) {
      const list = full[one.key] || [];
      const open = expanded[one.key] === true;
      return Object.assign({}, one, {
        count: list.length,
        expanded: open,
        items: open ? list : list.slice(0, 3)
      });
    });
    this.setData({ groups: groups });
  },

  onToggleGroup(event) {
    const key = (event.currentTarget.dataset || {}).key;
    if (!key) return;
    const expanded = Object.assign({}, this.data.expandedGroups || {});
    expanded[key] = !expanded[key];
    this.setData({ expandedGroups: expanded });
    this.renderGroups();
  },

  /** 账号操作收进「设置」：用系统菜单，不再占据主界面 */
  onOpenSettings() {
    const that = this;
    wx.showActionSheet({
      itemList: ['切换账号', '退出登录'],
      success(res) {
        if (res.tapIndex === 0) that.onSwitchAccount();
        if (res.tapIndex === 1) that.onLogout();
      }
    });
  },

  // 我收到的信用评价：⭐ 4.5 · 3 条评价；一条都没有时显示「暂无评价」。
  // 后端没启动时静默忽略（不弹 toast），不影响页面上其它内容
  loadRating(userId) {
    const that = this;
    if (!userId) return Promise.resolve();
    return api.getUserRatings(userId).then(function (res) {
      const count = Number(res.count) || 0;
      const average = Number(res.average) || 0;
      that.setData({ ratingText: count ? '⭐ ' + average + ' · ' + count + ' 条评价' : '暂无评价' });
    }).catch(function (err) {
      console.warn('[海大易物] 信用评价加载失败', err);
    });
  },

  // ---------- 评价对方：从「我买到的 / 我卖出的」直接发起 ----------
  onOpenRate(event) {
    const ds = event.currentTarget.dataset || {};
    const itemId = ds.itemid || ds.itemId;
    if (!itemId) return;
    this.setData({
      rateLayer: true,
      rateScore: 0,
      starList: buildStars(0),
      rateComment: '',
      rateItemId: itemId,
      rateItemTitle: ds.title || '',
      rateToId: ds.toid || ds.toId || '',
      rateToName: ds.toname || ds.toName || '对方'
    });
  },

  onCloseRate() {
    this.setData({ rateLayer: false });
  },

  onPickStar(event) {
    const score = Number(event.currentTarget.dataset.score) || 0;
    this.setData({ rateScore: score, starList: buildStars(score) });
  },

  onRateCommentInput(event) {
    this.setData({ rateComment: event.detail.value });
  },

  onSubmitRate() {
    const me = api.getMe();
    if (!me) return;
    const score = Number(this.data.rateScore) || 0;
    if (score < 1) {
      wx.showToast({ title: '请先选择星级', icon: 'none' });
      return;
    }
    if (!this.data.rateToId) {
      wx.showToast({ title: '找不到评价对象', icon: 'none' });
      return;
    }
    api.submitRating({
      itemId: this.data.rateItemId,
      itemTitle: this.data.rateItemTitle,
      fromUserId: me.id,
      fromName: me.nickname,
      toUserId: this.data.rateToId,
      toName: this.data.rateToName,
      score: score,
      comment: String(this.data.rateComment || '').trim()
    }).then(() => {
      this.setData({ rateLayer: false });
      wx.showToast({ title: '评价已提交', icon: 'success' });
      this.loadAll();
    }).catch((err) => {
      console.warn('[海大易物] 提交评价失败', err);
      if (err && err.statusCode === 409) {
        this.setData({ rateLayer: false });
        wx.showToast({ title: '这笔交易你已经评价过了', icon: 'none' });
        this.loadAll();
        return;
      }
      wx.showToast({ title: api.errorText(err), icon: 'none' });
    });
  },

  /** 在我发布的里按 id 找商品（数据在完整分组里，不在 data.posts） */
  findPost(id) {
    const list = (this.fullGroups && this.fullGroups.posts) || [];
    return list.filter(function (item) { return item.id === id; })[0] || null;
  },

  // 上架 / 下架切换：已售出的商品不允许再上架
  onToggleStatus(event) {
    const id = event.currentTarget.dataset.id;
    const status = event.currentTarget.dataset.status;
    if (!id || (status !== 'on' && status !== 'off')) return;
    const target = this.findPost(id);
    if (target && target.statusSold) {
      wx.showToast({ title: '已售出的物品不能重新上架', icon: 'none' });
      return;
    }
    api.setItemStatus(id, status).then((updated) => {
      if (!updated) {
        wx.showToast({ title: '操作失败，请重试', icon: 'none' });
        return;
      }
      wx.showToast({ title: status === 'off' ? '已下架' : '已上架', icon: 'success' });
      this.loadAll();
    }).catch((err) => {
      console.warn('[海大易物] 上下架失败', err);
      wx.showToast({ title: '操作失败，请重试', icon: 'none' });
    });
  },

  /**
   * 标记售出：有聊过天的买家时让他选成交对象（也可以不指定，走线下交易）；
   * 没聊过天就直接确认线下成交。标记后商品从首页消失，并出现在「我卖出的」。
   */
  onMarkSold(event) {
    const id = (event.currentTarget.dataset || {}).id;
    if (!id || this.markingSold) return;
    const target = this.findPost(id);
    if (!target) return;
    if (target.statusSold) {
      wx.showToast({ title: '这件物品已经售出了', icon: 'none' });
      return;
    }

    const buyers = ((this.itemBuyers && this.itemBuyers[id]) || []).slice()
      .sort(function (a, b) { return (b.lastAt || 0) - (a.lastAt || 0); });
    if (!buyers.length) {
      this.confirmMarkSold(target, null);
      return;
    }

    const that = this;
    const choices = buyers.slice(0, 5);
    const names = choices.map(function (one) { return one.name || '买家'; });
    names.push('不指定买家（线下交易）');
    wx.showActionSheet({
      itemList: names,
      success(res) {
        const picked = choices[res.tapIndex] || null;
        that.confirmMarkSold(target, picked);
      }
    });
  },

  confirmMarkSold(target, buyer) {
    const that = this;
    const content = buyer
      ? ('确认把「' + target.title + '」标记为已售出，买家记为「' + buyer.name + '」吗？')
      : ('标记为已售出，不记录成交买家（线下交易）。确定吗？');
    wx.showModal({
      title: '标记已售出',
      content: content,
      confirmText: '确定',
      success(res) {
        if (res.confirm) that.doMarkSold(target, buyer);
      }
    });
  },

  doMarkSold(target, buyer) {
    if (this.markingSold) return;
    const that = this;
    this.markingSold = true;
    const extra = buyer ? { soldTo: buyer.id, soldToName: buyer.name } : undefined;
    api.setItemStatus(target.id, 'sold', extra).then(function (updated) {
      that.markingSold = false;
      if (!updated) {
        wx.showToast({ title: '标记失败，请重试', icon: 'none' });
        return;
      }
      wx.showToast({ title: '已标记为已售出', icon: 'success' });
      that.loadAll();
    }).catch(function (err) {
      that.markingSold = false;
      console.warn('[海大易物] 标记售出失败', err);
      wx.showToast({ title: api.errorText(err) || '标记失败，请重试', icon: 'none' });
    });
  },

  onUnfavorite(event) {
    const id = event.currentTarget.dataset.id;
    api.toggleFavorite(id).then(() => {
      this.loadAll();
    }).catch((err) => {
      console.warn('[海大易物] 取消收藏失败', err);
      wx.showToast({ title: '操作失败，请重试', icon: 'none' });
    });
  },

  goDetail(event) {
    const id = event.currentTarget.dataset.id;
    if (!id) return;
    wx.navigateTo({ url: '/pages/detail/index?id=' + id });
  },

  // 消息中心：未读会话一览
  goMessages() {
    wx.navigateTo({ url: '/pages/messages/index' });
  },

  // 我的举报：提交过的举报与处理结果
  goMyReports() {
    wx.navigateTo({ url: '/pages/my-reports/index' });
  },

  // 浏览记录：最近看过的商品
  goHistory() {
    wx.navigateTo({ url: '/pages/history/index' });
  },

  onSwitchAccount() {
    wx.showModal({
      title: '切换账号',
      content: '切换账号将退出当前登录，是否继续？',
      success: (res) => {
        if (res.confirm) this.exitToLogin();
      }
    });
  },

  onLogout() {
    wx.showModal({
      title: '退出登录',
      content: '确定要退出登录吗？',
      success: (res) => {
        if (res.confirm) this.exitToLogin();
      }
    });
  },

  // 两个按钮落地行为一致：清本地登录态 → reLaunch 回登录页
  exitToLogin() {
    api.logout();
    wx.reLaunch({ url: '/pages/login/index' });
  }
});
