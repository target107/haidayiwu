/**
 * 私信（真实双端会话）
 * 一个「买家 × 一件商品」= 一个会话，数据层键 haidayiwu.v1.chat.<itemId>.<buyerId>。
 * 进入只读不写：不建会话、不插平台提示、不写欢迎语，一条消息都没发过就只显示空状态；
 * 会话记录由 appendMessage 在发出第一条消息时懒创建，所以「只看不聊」不会在消息中心留下任何记录。
 * 发送身份由「当前登录用户是不是卖家」决定（buyer / seller），没有任何自动回复。
 *
 * Beta 新增：卖家评价买家。条件 = 当前用户是卖家 + 商品已售出 + 有 buyerId，
 * 评价写在服务端（api.submitRating），同一件商品只能评一次，重复提交后端回 409。
 */
const api = require('../../utils/api.js');
const format = require('../../utils/format.js');
const badge = require('../../utils/badge.js');

const SAFE_TIP = '平台不提供线上支付，建议在校区公共区域面交，贵重物品请当面验货。';

const POLL_INTERVAL = 1000;        // 会话轮询间隔：1 秒
const ITEM_POLL_INTERVAL = 5000;   // 商品状态不用每秒查，5 秒一次就够

// 评分弹层的五颗星：score 是这颗星代表的分值，on 决定它是否点亮
function buildStars(score) {
  const list = [];
  for (let i = 1; i <= 5; i += 1) {
    list.push({ score: i, on: i <= score });
  }
  return list;
}

Page({
  data: {
    loading: true,
    notFound: false,
    selfItem: false,        // 卖家点开了自己没有 buyerId 的会话
    isSeller: false,
    canMarkSold: false,     // 卖家 + 商品在售 → 顶部显示「确认交易完成」
    sellerName: '',
    buyerName: '',
    itemTitle: '',
    safeTip: SAFE_TIP,      // 常驻安全提示条，不占消息列表
    messages: [],
    inputValue: '',
    sending: false,   // 发送中：按钮置灰，连点无效
    scrollTarget: '',
    // 双方互评：商品已售出 + 这条会话存在 + 我没评过 → 出现；文案按角色区分
    canRateOther: false,
    ratedOther: false,
    rateTargetName: '',
    // 成交状态条：已售出/已下架时给买卖双方一句话说明，避免"东西没了却不知道"
    dealBarText: '',
    dealBarTone: '',
    rateLayer: false,
    rateScore: 0,
    starList: buildStars(0),
    rateComment: ''
  },

  onLoad(options) {
    const opts = options || {};
    this.itemId = opts.itemId || opts.id || '';
    this.buyerIdParam = opts.buyerId || '';
    this.loadThread();
  },

  onShow() {
    // 当前会话刚读过，红点里不该再算它，切回页面时同步一次
    badge.update();
    // 实时订阅 + 轮询兜底：可见时都开，离开时都停
    this.startRealtime();
    this.startPolling();
    this.itemCheckedAt = 0;   // 回到页面时强制刷新一次商品状态
    this.pollThread();   // 回到页面立刻补一次
  },

  onHide() {
    this.stopRealtime();
    this.stopPolling();
  },

  onUnload() {
    this.stopRealtime();
    this.stopPolling();
  },

  // ---------- 轮询：让「停在页面上」也能收到消息 ----------

  /** 订阅实时消息；订阅不上就靠轮询兜底，两条路互不影响。 */
  startRealtime() {
    this.stopRealtime();
    const that = this;
    const watcher = api.watchChatMessages(this.itemId, this.buyerId, {
      onMessage(doc) { that.onRealtimeMessage(doc); },
      onError() {
        // 实时断了不影响：轮询固定 1 秒一次，本来就在跑
        that.realtimeOk = false;
        that.startPolling();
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
    if (this.watcher && typeof this.watcher.close === 'function') {
      try { this.watcher.close(); } catch (err) { /* 已经关掉就忽略 */ }
    }
    this.watcher = null;
    this.realtimeOk = false;
  },

  /** 收到一条实时消息：去重后追加，并滚到最新 */
  onRealtimeMessage(doc) {
    const data = doc || {};
    const msgId = String(data.msgId || '');
    if (!msgId) return;
    // 已经在自己这边删除过的消息，不因为实时推送重新出现
    if (this.hiddenIds && this.hiddenIds[msgId]) return;
    if (!this.seenMsgIds) this.seenMsgIds = {};
    if (this.seenMsgIds[msgId]) return;   // 自己刚发的、或历史消息，跳过
    this.seenMsgIds[msgId] = true;

    const message = {
      id: msgId,
      from: String(data.from || ''),
      type: data.type === 'image' ? 'image' : 'text',
      text: String(data.text || ''),
      image: String(data.image || ''),
      createdAt: Number(data.createdAt) || Date.now()
    };
    this.setData({
      messages: (this.data.messages || []).concat([this.toView(message)]),
      scrollTarget: 'msg-' + msgId
    });
    // 人就在私信页里，新消息到了就标已读，避免退出后消息中心和红点还显示未读
    this.markRead();
  },

  /** 把当前会话标记为已读并刷新 tabBar 红点；失败只记日志，不打扰聊天 */
  markRead() {
    const that = this;
    if (!this.itemId || !this.buyerId) return Promise.resolve();
    return api.markConversationRead(this.itemId, this.buyerId).then(function () {
      badge.update();
    }).catch(function (err) {
      console.warn('[海大易物] 标记已读失败', err && err.message);
      badge.update();
    });
  },

  startPolling() {
    this.stopPolling();
    if (!this.itemId) return;
    const that = this;
    // 固定 1 秒轮询：实时订阅只当加速通道，断了也最多延迟 1 秒
    this.pollTimer = setInterval(function () {
      // 评价弹层开着、或页面还没加载完时不打扰
      if (that.data.rateLayer || that.data.loading || that.data.notFound) return;
      that.pollThread();
    }, POLL_INTERVAL);
  },

  stopPolling() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  },

  /**
   * 拉一次最新数据：
   *   · 商品状态 / 成交对象变了 → 刷新「确认交易完成」「评价」「成交状态条」
   *   · 消息条数变了 → 刷新消息列表并滚到底
   * 条数没变就什么都不做，避免打断输入和阅读位置。
   */
  pollThread() {
    const that = this;
    if (!this.itemId || this.polling) return Promise.resolve();
    this.polling = true;
    const now = Date.now();
    const needItem = !this.item || !this.itemCheckedAt ||
      (now - this.itemCheckedAt >= ITEM_POLL_INTERVAL);
    const tasks = [api.getConversation(this.itemId, this.buyerId)];
    if (needItem) tasks.push(api.getItemById(this.itemId));
    return Promise.all(tasks).then(function (res) {
      const conv = res[0];
      const item = needItem ? res[1] : that.item;
      if (needItem) that.itemCheckedAt = Date.now();
      if (!item) return;

      const prev = that.item || {};
      const changed = prev.status !== item.status ||
        String(prev.soldTo || '') !== String(item.soldTo || '') ||
        String(prev.soldToName || '') !== String(item.soldToName || '');
      that.item = item;

      if (conv) {
        // 用「可见消息指纹」判断有没有变化：新增、撤回、单方删除都会改变指纹，
        // 不会再出现撤回后不刷新，或自己删了一条后每次轮询都重渲染的问题。
        const sig = that.conversationSignature(conv);
        const sigChanged = sig !== (that.convSig || '');
        if (sigChanged || changed) {
          that.renderConversation(conv);
          if (sigChanged) that.markRead();   // 收到新消息时同步标已读
          return;
        }
      }
      if (changed) {
        // 消息没变但商品状态变了：只刷新状态相关的几处
        that.setData(that.dealFlagsOf(format.decorate(item)));
        badge.update();
      }
    }).catch(function (err) {
      // 轮询失败静默处理，不弹 toast 打扰聊天
      console.warn('[海大易物] 轮询失败', err && err.message);
    }).then(function () {
      that.polling = false;
    });
  },

  loadThread() {
    const that = this;
    if (!this.itemId) {
      this.setData({ loading: false, notFound: true });
      return Promise.resolve();
    }
    return Promise.all([api.getItemById(this.itemId), api.getMe()]).then(function (res) {
      const item = res[0];
      const me = res[1];
      if (!item) {
        that.setData({ loading: false, notFound: true });
        return null;
      }
      if (!me) {
        // 登录态失效：回登录页，不留任何幽灵会话
        wx.reLaunch({ url: '/pages/login/index' });
        return null;
      }
      const view = format.decorate(item);
      const isSeller = item.sellerId === me.id;
      that.item = item;
      that.me = me;
      that.isSeller = isSeller;
      that.role = isSeller ? 'seller' : 'buyer';

      // 卖家必须有 buyerId 参数，否则就是自己点开了自己的商品
      if (isSeller && !that.buyerIdParam) {
        that.setData({
          loading: false,
          notFound: false,
          selfItem: true,
          isSeller: true,
          itemTitle: view.title,
          sellerName: view.sellerName,
          buyerName: me.nickname
        });
        return null;
      }

      that.buyerId = isSeller ? that.buyerIdParam : me.id;

      // 只读不写：不管买家还是卖家都只 getConversation，读不到就渲染空状态。
      // 这里绝不建会话，否则「进了页面但一句话没发」也会在消息中心多一条空记录。
      return api.getConversation(that.itemId, that.buyerId).then(function (conv) {
        if (!conv) {
          that.renderEmpty(item, me);
          return null;
        }
        // 进来只读不写：标记已读，然后按会话内容渲染
        return api.markConversationRead(that.itemId, that.buyerId).then(function (read) {
          return read || conv;
        });
      });
    }).then(function (conv) {
      if (!conv) return;
      that.renderConversation(conv);
      that.startRealtime();   // 会话就绪后才订阅，避免 chatKey 不全
    }).then(function () {
      // 商品已售出时查一次「这笔交易我评过没有」，失败静默忽略
      that.checkMyRating();
    }).catch(function (err) {
      console.warn('[海大易物] 私信加载失败', err);
      that.setData({ loading: false });
      wx.showToast({ title: '私信加载失败，请重试', icon: 'none' });
    });
  },

  // 还没有任何会话（一句话都没发过）：渲染空壳 + 「还没有消息，发一句话试试」，不写 storage
  /** 成交相关的四处 UI 状态，三处渲染共用，避免判定逻辑写散。 */
  dealFlagsOf(view) {
    return {
      canMarkSold: !!this.isSeller && view.status === 'on',
      canRateOther: view.status === 'sold' &&
        !!(this.buyerId || this.buyerIdParam) &&
        this.dealMatchesMe(this.item && this.item.soldTo),
      rateTargetName: this.rateTargetNameOf(),
      dealBarText: this.dealBarOf(view).text,
      dealBarTone: this.dealBarOf(view).tone
    };
  },

  renderEmpty(item, me) {
    const view = format.decorate(item);
    const otherName = this.isSeller ? '买家' : (view.sellerName || '卖家');
    this.otherChar = String(otherName || '同').slice(0, 1);
    this.convSig = '';
    this.hiddenIds = {};
    this.setData(Object.assign({
      loading: false,
      notFound: false,
      selfItem: false,
      isSeller: this.isSeller,
      sellerName: view.sellerName || '卖家',
      sellerId: view.sellerId || '',
      buyerName: (me && me.nickname) || '同学',
      itemTitle: view.title,
      messages: [],
      scrollTarget: ''
    }, this.dealFlagsOf(view)));
    badge.update();
  },

  renderConversation(conv) {
    this.convSig = this.conversationSignature(conv);
    this.updateHiddenIds(conv);
    const list = this.toViewList(conv);
    const last = list.length ? list[list.length - 1] : null;
    this.setData(Object.assign({
      loading: false,
      notFound: false,
      selfItem: false,
      isSeller: this.isSeller,
      sellerName: conv.sellerName,
      sellerId: conv.sellerId || '',
      buyerName: conv.buyerName,
      itemTitle: conv.itemTitle,
      messages: list,
      scrollTarget: last ? last.anchor : ''
    }, this.dealFlagsOf(format.decorate(this.item || {}))));
    badge.update();
  },

  toViewList(conv) {
    const that = this;
    const otherName = this.role === 'seller' ? conv.buyerName : conv.sellerName;
    this.otherChar = String(otherName || '同').slice(0, 1);
    return this.visibleMessages(conv).map(function (message) {
      return that.toView(message);
    });
  },

  /**
   * 当前用户能看到的会话指纹（只用可见消息）。
   * 新增消息、撤回（recalled 变化）、自己单方删除（消息从可见列表消失）都会让指纹变化；
   * 只是别人单方删除（对我不可见）不会变化，避免无意义的重渲染。
   */
  conversationSignature(conv) {
    const role = this.role === 'seller' ? 'seller' : 'buyer';
    const rows = ((conv && conv.messages) || []).filter(function (one) {
      return !Array.isArray(one.deletedFor) || one.deletedFor.indexOf(role) === -1;
    }).map(function (one) {
      return [
        String(one.id || ''),
        String(one.from || ''),
        one.type === 'image' ? 'image' : 'text',
        one.recalled === true,
        String(one.text || ''),
        String(one.image || ''),
        Number(one.createdAt) || 0
      ];
    });
    return JSON.stringify(rows);
  },

  /** 记录我在自己这一侧删除过的消息 id，防止实时推送把已删除的消息重新插回来 */
  updateHiddenIds(conv) {
    const role = this.role === 'seller' ? 'seller' : 'buyer';
    const hidden = {};
    ((conv && conv.messages) || []).forEach(function (one) {
      if (Array.isArray(one.deletedFor) && one.deletedFor.indexOf(role) !== -1) {
        hidden[String(one.id || '')] = true;
      }
    });
    this.hiddenIds = hidden;
  },

  /** 自己发出的消息：如果轮询/实时已经先把它渲染出来了，就不再重复追加气泡 */
  appendSentMessage(message) {
    if (!message || !message.id) return;
    const list = this.data.messages || [];
    const exists = list.some(function (one) { return one.id === message.id; });
    if (exists) return;
    this.setData({
      messages: list.concat([this.toView(message)]),
      scrollTarget: 'msg-' + message.id
    });
  },

  // 只给 WXML 用的视图字段，原始消息结构保持 { id, from, text, createdAt }
  // 已渲染过的消息 id：实时推送会把整个结果集重发一遍，靠它去重
  markSeen(message) {
    if (!this.seenMsgIds) this.seenMsgIds = {};
    const id = String((message && message.id) || '');
    if (id) this.seenMsgIds[id] = true;
    return id;
  },

  toView(message) {
    this.markSeen(message);
    const isMe = message.from === this.role;
    const recalled = message.recalled === true;
    const type = message.type === 'image' ? 'image' : 'text';
    return {
      id: message.id,
      anchor: 'msg-' + message.id,
      isMe: isMe,
      avatar: isMe ? '我' : (this.otherChar || '同'),
      type: recalled ? 'text' : type,
      text: recalled ? (isMe ? '你撤回了一条消息' : '对方撤回了一条消息') : message.text,
      image: recalled ? '' : (message.image || ''),
      recalled: recalled,
      // 撤回只对发送方、2 分钟内可用
      canRecall: isMe && !recalled && (Date.now() - Number(message.createdAt || 0) < 2 * 60 * 1000),
      timeText: format.formatClock(message.createdAt)
    };
  },

  /** 只显示不属于我这一侧删除的消息 */
  visibleMessages(conv) {
    const role = this.role === 'seller' ? 'seller' : 'buyer';
    return (conv.messages || []).filter(function (one) {
      return !Array.isArray(one.deletedFor) || one.deletedFor.indexOf(role) === -1;
    });
  },

  onInput(event) {
    this.setData({ inputValue: event.detail.value });
  },

  // 发送图片：选一张 → 上传云存储 → 发一条 image 消息
  onSendImage() {
    const that = this;
    if (this.data.selfItem) {
      wx.showToast({ title: '这是你发布的物品，不能发消息', icon: 'none' });
      return;
    }
    if (this.sending) return;
    if (!this.itemId || !this.buyerId) return;

    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sizeType: ['compressed'],
      sourceType: ['album', 'camera'],
      success(res) {
        const file = (res.tempFiles || [])[0];
        if (!file || !file.tempFilePath) return;
        that.sending = true;
        that.setData({ sending: true });
        wx.showLoading({ title: '发送中', mask: true });

        api.uploadImage(file.tempFilePath).then(function (fileID) {
          if (!fileID) throw new Error('图片上传失败');
          const from = that.role === 'seller' ? 'seller' : 'buyer';
          return api.appendMessage(that.itemId, that.buyerId, from, '', { type: 'image', image: fileID });
        }).then(function (message) {
          wx.hideLoading();
          if (!message) {
            wx.showToast({ title: '发送失败，请重试', icon: 'none' });
            return;
          }
          that.appendSentMessage(message);
        }).catch(function (err) {
          wx.hideLoading();
          console.warn('[海大易物] 发送图片失败', err);
          wx.showToast({ title: api.errorText(err), icon: 'none' });
        }).then(function () {
          that.sending = false;
          that.setData({ sending: false });
        });
      }
    });
  },

  // 预览图片
  onPreviewImage(event) {
    const src = event.currentTarget.dataset.src;
    if (!src) return;
    wx.previewImage({ current: src, urls: [src] });
  },

  // 长按消息：撤回 / 删除
  onMessageLongPress(event) {
    const that = this;
    const ds = event.currentTarget.dataset || {};
    const id = ds.id;
    const mine = ds.mine === true || ds.mine === 'true';
    const canRecall = ds.canrecall === true || ds.canrecall === 'true';
    if (!id) return;

    const items = [];
    if (mine && canRecall) items.push('撤回');
    items.push(mine ? '删除' : '删除（只在我的设备上移除）');

    wx.showActionSheet({
      itemList: items,
      success(res) {
        const picked = items[res.tapIndex];
        if (picked === '撤回') that.doRecall(id);
        else that.doHide(id);
      }
    });
  },

  doRecall(msgId) {
    const that = this;
    api.recallMessage(this.itemId, this.buyerId, msgId).then(function (body) {
      const conv = body && body.conversation;
      if (conv) that.renderConversation(conv);
      wx.showToast({ title: '已撤回', icon: 'none' });
    }).catch(function (err) {
      console.warn('[海大易物] 撤回失败', err);
      wx.showToast({ title: api.errorText(err), icon: 'none' });
    });
  },

  doHide(msgId) {
    const that = this;
    api.hideMessage(this.itemId, this.buyerId, msgId).then(function (body) {
      const conv = body && body.conversation;
      if (conv) that.renderConversation(conv);
    }).catch(function (err) {
      console.warn('[海大易物] 删除消息失败', err);
      wx.showToast({ title: api.errorText(err), icon: 'none' });
    });
  },

  onSend() {
    const that = this;
    if (this.data.selfItem) {
      wx.showToast({ title: '这是你发布的物品，不能发消息', icon: 'none' });
      return;
    }
    // 发送锁：请求没回来之前，连点多少次都只发一条
    if (this.sending) return;

    const text = String(this.data.inputValue || '').trim();
    if (!text) {
      wx.showToast({ title: '先输入内容再发送', icon: 'none' });
      return;
    }
    if (!this.itemId || !this.buyerId) return;

    const from = this.role === 'seller' ? 'seller' : 'buyer';
    this.sending = true;
    // 先把输入框清掉（乐观清空），否则请求飞行途中内容还在，连点会重复发同一段
    this.setData({ inputValue: '', sending: true });

    api.appendMessage(this.itemId, this.buyerId, from, text).then(function (message) {
      if (!message) {
        that.setData({ inputValue: text });   // 失败回填，别让用户白打字
        wx.showToast({ title: '发送失败，请重试', icon: 'none' });
        return;
      }
      that.appendSentMessage(message);
    }).catch(function (err) {
      console.warn('[海大易物] 发送失败', err);
      that.setData({ inputValue: text });
      wx.showToast({ title: api.errorText(err), icon: 'none' });
    }).then(function () {
      that.sending = false;
      that.setData({ sending: false });
    });
  },

  // 卖家确认交易完成 → 商品标记为已售出，列表里不再出现
  onMarkSold() {
    const that = this;
    if (!this.data.canMarkSold) return;
    wx.showModal({
      title: '确认交易完成',
      content: '标记后这件物品会显示「已售出」，并从首页列表移除。这笔交易会出现在你和买家的「我卖出的 / 我买到的」里，确定吗？',
      success: function (res) {
        if (!res.confirm) return;
        // 把「这件商品卖给了谁」一起写进商品，供「我买到的 / 我卖出的」精确判断
        api.setItemStatus(that.itemId, 'sold', {
          soldTo: that.buyerId,
          soldToName: that.data.buyerName
        }).then(function (updated) {
          if (!updated) {
            wx.showToast({ title: '标记失败，请重试', icon: 'none' });
            return;
          }
          wx.showToast({ title: '已标记为售出', icon: 'success' });
          wx.navigateBack();
        }).catch(function (err) {
          console.warn('[海大易物] 标记售出失败', err);
          wx.showToast({ title: '标记失败，请重试', icon: 'none' });
        });
      }
    });
  },

  // ---------- 卖家评价买家（商品已售出后可用） ----------

  /**
   * 我是不是这笔交易的成交方。
   *   · 商品没有 soldTo（老数据）→ 返回 true，维持原行为，不做限制
   *   · 我 是卖家 → 成交对象必须就是这条会话的买家
   *   · 我 是买家 → 成交对象必须是我自己
   */
  dealMatchesMe(soldTo) {
    const target = String(soldTo || '');
    if (!target) return true;
    if (this.isSeller) return !!this.buyerId && target === String(this.buyerId);
    return target === String((this.me && this.me.id) || '');
  },

  // 评价对象：我是卖家就评买家，我是买家就评卖家
  rateTargetOf() {
    if (this.isSeller) return { id: this.buyerId, name: this.data.buyerName || '买家' };
    return { id: (this.item && this.item.sellerId) || this.sellerId || '', name: this.data.sellerName || '卖家' };
  },

  /** 成交状态条：已售出时区分「卖给我 / 卖给别人」，已下架时说明下架。 */
  dealBarOf(view) {
    const status = view.status;
    if (status === 'off') return { text: '这件物品已被卖家下架，暂时无法交易', tone: 'muted' };
    if (status !== 'sold') return { text: '', tone: '' };

    const soldTo = String(this.item && this.item.soldTo || '');
    const soldToName = String(this.item && this.item.soldToName || '');
    if (this.isSeller) {
      return { text: '已售出' + (soldToName ? '给 ' + soldToName : ''), tone: 'done' };
    }
    if (soldTo && soldTo !== (this.me && this.me.id)) {
      return { text: '这件物品已售出给其他同学', tone: 'muted' };
    }
    return { text: '交易已完成，可以评价卖家', tone: 'done' };
  },

  rateTargetNameOf() {
    if (this.isSeller) return this.data.buyerName || '买家';
    return this.data.sellerName || '卖家';
  },

  /** 查一次「这笔交易我评过没有」。服务端规则：同一 (itemId, fromUserId) 只能评一次。 */
  checkMyRating() {
    const that = this;
    const me = this.me;
    if (!me || !this.itemId) return Promise.resolve();
    const target = this.rateTargetOf();
    return api.getSentRatings(me.id).then(function (list) {
      // 同一件商品可能有多笔交易，必须连同「被评价的人」一起判断
      const rated = (list || []).some(function (one) {
        return one.itemId === that.itemId && String(one.toUserId || '') === String(target.id || '');
      });
      that.setData({ ratedOther: rated });
    }).catch(function (err) {
      console.warn('[海大易物] 评价状态查询失败', err);
    });
  },

  onOpenRateOther() {
    if (this.data.ratedOther) {
      wx.showToast({ title: '你已经评价过了', icon: 'none' });
      return;
    }
    this.setData({ rateLayer: true, rateScore: 0, starList: buildStars(0), rateComment: '' });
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

  onSubmitRatingOther() {
    const that = this;
    const me = this.me;
    const target = this.rateTargetOf();
    if (!me || !target.id) return;
    const score = Number(this.data.rateScore) || 0;
    if (score < 1) {
      wx.showToast({ title: '请先选择星级', icon: 'none' });
      return;
    }
    api.submitRating({
      itemId: this.itemId,
      itemTitle: this.data.itemTitle,
      fromUserId: me.id,
      fromName: me.nickname,
      toUserId: target.id,
      toName: target.name,
      score: score,
      comment: String(this.data.rateComment || '').trim()
    }).then(function () {
      that.setData({ rateLayer: false, ratedOther: true });
      wx.showToast({ title: '评价已提交', icon: 'success' });
      that.checkMyRating();
    }).catch(function (err) {
      console.warn('[海大易物] 评价失败', err);
      // 409 ALREADY_RATED：后端说这条已经评过了，按钮同步成「已评价」
      if (err && err.statusCode === 409) {
        that.setData({ rateLayer: false, ratedOther: true });
        wx.showToast({ title: '你已经评价过了', icon: 'none' });
        return;
      }
      wx.showToast({ title: api.errorText(err), icon: 'none' });
    });
  }
});
