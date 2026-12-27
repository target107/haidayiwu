/**
 * 私信（真实双端会话）
 * 一个「买家 × 一件商品」= 一个会话，数据层键 haidayiwu.v1.chat.<itemId>.<buyerId>。
 * 进入只读不写：不建会话、不插平台提示、不写欢迎语，一条消息都没发过就只显示空状态；
 * 会话记录由 appendMessage 在发出第一条消息时懒创建，所以「只看不聊」不会在消息中心留下任何记录。
 * 发送身份由「当前登录用户是不是卖家」决定（buyer / seller），没有任何自动回复。
 *
 * 交易完成与评价统一收口到「我的」：
 *   · 卖家在「我发布的」中指定买家并标记售出，才算交易完成；
 *   · 评价在「我买到的 / 我卖出的」里进行，聊天页只展示交易状态并收发消息。
 */
const api = require('../../utils/api.js');
const format = require('../../utils/format.js');
const badge = require('../../utils/badge.js');

const SAFE_TIP = '平台不提供线上支付，建议在校区公共区域面交，贵重物品请当面验货。';

const POLL_INTERVAL = 1000;        // 会话轮询间隔：1 秒
const ITEM_POLL_INTERVAL = 5000;   // 商品状态不用每秒查，5 秒一次就够

/** 比较两版引用快照是否等价（兼容旧镜像里没有 revoked 字段的情况）。 */
function quoteKey(raw) {
  if (!raw || typeof raw !== 'object') return '';
  return [
    String(raw.id || ''),
    String(raw.from || ''),
    raw.type === 'image' ? 'image' : 'text',
    String(raw.text || ''),
    raw.revoked === true ? '1' : '0'
  ].join('|');
}

Page({
  data: {
    loading: true,
    notFound: false,
    selfItem: false,        // 卖家点开了自己没有 buyerId 的会话
    loadError: false,       // 网络 / 云服务失败：与「还没有会话」区分开
    isSeller: false,
    sellerName: '',
    buyerName: '',
    itemTitle: '',
    safeTip: SAFE_TIP,      // 常驻安全提示条，不占消息列表
    messages: [],
    inputValue: '',
    sending: false,   // 发送中：按钮置灰，连点无效
    quoteTarget: null, // 正在引用的原消息
    scrollTarget: '',
    // 成交状态条：已售出/已下架时给买卖双方一句话说明，避免"东西没了却不知道"
    dealBarText: '',
    dealBarTone: '',
    // 长按消息弹出的操作菜单
    menuVisible: false,
    menuTop: 0,
    menuLeft: 0,
    menuId: '',
    menuCanRecall: false,
    menuCanQuote: false
  },

  onLoad(options) {
    const opts = options || {};
    this.itemId = opts.itemId || opts.id || '';
    this.buyerIdParam = opts.buyerId || '';
    this._visible = false;
    this._destroyed = false;
    this.loadThread();
  },

  onShow() {
    this._visible = true;
    // 当前会话刚读过，红点里不该再算它，切回页面时同步一次
    badge.update();
    // 实时订阅 + 轮询兜底：可见时都开，离开时都停
    this.startRealtime();
    this.startPolling();
    this.itemCheckedAt = 0;   // 回到页面时强制刷新一次商品状态
    this.pollThread();   // 回到页面立刻补一次
  },

  onHide() {
    this._visible = false;
    if (this.data.menuVisible) this.setData({ menuVisible: false });
    this.stopRealtime();
    this.stopPolling();
  },

  onUnload() {
    this._visible = false;
    this._destroyed = true;
    this.stopRealtime();
    this.stopPolling();
  },

  // ---------- 轮询：让「停在页面上」也能收到消息 ----------

  /** 订阅实时消息；订阅不上就靠轮询兜底，两条路互不影响。 */
  startRealtime() {
    this.stopRealtime();
    if (this._destroyed || !this._visible) return null;
    const that = this;
    const watcher = api.watchChatMessages(this.itemId, this.buyerId, {
      onMessage(doc) { that.onRealtimeMessage(doc); },
      onError() {
        // 实时断了不影响：轮询固定 1 秒一次，本来就在跑
        that.realtimeOk = false;
        if (that._visible && !that._destroyed) that.startPolling();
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

  /** 收到实时文档：新消息按原逻辑追加；已有消息被撤回/引用清理时触发一次完整刷新 */
  onRealtimeMessage(doc) {
    if (this._destroyed || !this._visible) return;
    const data = doc || {};
    const msgId = String(data.msgId || '');
    if (!msgId) return;
    // 已经在自己这边删除过的消息，不因为实时推送重新出现
    if (this.hiddenIds && this.hiddenIds[msgId]) return;
    const existing = this._messageMap && this._messageMap[msgId];
    if (existing) {
      const changed = (existing.recalled === true) !== (data.recalled === true) ||
        String(existing.text || '') !== String(data.text || '') ||
        String(existing.image || '') !== String(data.image || '') ||
        quoteKey(existing.quote) !== quoteKey(data.quote);
      if (changed) {
        // 撤回、引用变“已撤回”等更新：不直接改单条视图，拉完整会话统一重算
        this.pollThread();
      }
      return;
    }
    if (!this.seenMsgIds) this.seenMsgIds = {};
    if (this.seenMsgIds[msgId]) return;   // 已经处理过的消息，跳过
    this.seenMsgIds[msgId] = true;

    const message = {
      id: msgId,
      from: String(data.from || ''),
      type: data.type === 'image' ? 'image' : 'text',
      text: String(data.text || ''),
      image: String(data.image || ''),
      createdAt: Number(data.createdAt) || Date.now(),
      recalled: data.recalled === true,
      quote: data.quote || null
    };
    if (!this._messageMap) this._messageMap = {};
    this._messageMap[msgId] = message;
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
      that._readPending = false;
      badge.update();
    }).catch(function (err) {
      // 已读上报失败：留个标记，轮询时继续重试，别让未读数一直挂着
      that._readPending = true;
      console.warn('[海大易物] 标记已读失败', err && err.message);
      badge.update();
    });
  },

  startPolling() {
    this.stopPolling();
    if (!this.itemId || this._destroyed || !this._visible) return;
    const that = this;
    // 固定 1 秒轮询：实时订阅只当加速通道，断了也最多延迟 1 秒
    this.pollTimer = setInterval(function () {
      // 页面还没加载完时不打扰
      if (that.data.loading || that.data.notFound) return;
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
   *   · 商品状态 / 成交对象变了 → 刷新成交状态条
   *   · 消息条数变了 → 刷新消息列表并滚到底
   * 条数没变就什么都不做，避免打断输入和阅读位置。
   */
  pollThread() {
    const that = this;
    if (!this.itemId || !this.buyerId || this.polling || !this._visible || this._destroyed) return Promise.resolve();
    this.polling = true;
    const now = Date.now();
    const needItem = !this.item || !this.itemCheckedAt ||
      (now - this.itemCheckedAt >= ITEM_POLL_INTERVAL);
    const tasks = [api.getConversation(this.itemId, this.buyerId)];
    if (needItem) tasks.push(api.getItemById(this.itemId));
    return Promise.all(tasks).then(function (res) {
      if (!that._visible || that._destroyed) return;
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
          if (sigChanged || that._readPending) that.markRead();   // 收到新消息或上次已读失败时同步标已读
          return;
        }
      }
      // 消息和商品状态都没变，但上次已读上报失败时，每秒轮询顺便重试一次
      if (that._readPending) that.markRead();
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
          if (!read) that._readPending = true;
          return read || conv;
        });
      });
    }).then(function (conv) {
      if (!conv) return;
      that.renderConversation(conv);
    }).then(function () {
      // 即使还没有会话（renderEmpty），也要等 buyerId 就绪后再订阅；空会话发第一条消息后实时通道已经准备好了
      that.startRealtime();
    }).catch(function (err) {
      console.warn('[海大易物] 私信加载失败', err);
      if (err && err.statusCode === 401) {
        wx.reLaunch({ url: '/pages/login/index' });
        return;
      }
      that.setData({ loading: false, notFound: false, selfItem: false, loadError: true });
    });
  },

  onRetryLoad() {
    if (this.data.loadError) this.setData({ loading: true, loadError: false });
    this.loadThread();
  },

  // 还没有任何会话（一句话都没发过）：渲染空壳 + 「还没有消息，发一句话试试」，不写 storage
  /** 成交状态条文案，三处渲染共用，避免判定逻辑写散。 */
  dealFlagsOf(view) {
    return {
      dealBarText: this.dealBarOf(view).text,
      dealBarTone: this.dealBarOf(view).tone
    };
  },

  renderEmpty(item, me) {
    const view = format.decorate(item);
    const otherName = this.isSeller ? '买家' : (view.sellerName || '卖家');
    this.otherChar = String(otherName || '同').slice(0, 1);
    this.currentSellerName = view.sellerName || '卖家';
    this.currentBuyerName = (me && me.nickname) || '同学';
    this.convSig = '';
    this.hiddenIds = {};
    this.setData(Object.assign({
      loading: false,
      notFound: false,
      selfItem: false,
      loadError: false,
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
    this.currentSellerName = conv.sellerName || '卖家';
    this.currentBuyerName = conv.buyerName || '同学';
    this.convSig = this.conversationSignature(conv);
    this.updateHiddenIds(conv);
    const list = this.toViewList(conv);
    const last = list.length ? list[list.length - 1] : null;
    // 只有出现了新的消息才滚到底；撤回 / 删除一条旧消息时保持用户当前的阅读位置
    const oldIds = {};
    (this.data.messages || []).forEach(function (one) { oldIds[one.id] = true; });
    const hasNewMessage = list.some(function (one) { return !oldIds[one.id]; });
    const patch = {
      loading: false,
      notFound: false,
      selfItem: false,
      loadError: false,
      isSeller: this.isSeller,
      sellerName: conv.sellerName,
      sellerId: conv.sellerId || '',
      buyerName: conv.buyerName,
      itemTitle: conv.itemTitle,
      messages: list
    };
    if (hasNewMessage) patch.scrollTarget = last ? last.anchor : '';
    this.setData(Object.assign(patch, this.dealFlagsOf(format.decorate(this.item || {}))));
    badge.update();
  },

  toViewList(conv) {
    const that = this;
    const otherName = this.role === 'seller' ? conv.buyerName : conv.sellerName;
    this.otherChar = String(otherName || '同').slice(0, 1);
    // 给 toView 查「被引用原消息是否已撤回」用，旧数据里引用快照没清理时也能正确显示
    const messageMap = {};
    ((conv && conv.messages) || []).forEach(function (one) {
      messageMap[String(one.id || '')] = one;
    });
    this._messageMap = messageMap;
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
        Number(one.createdAt) || 0,
        one.quote ? [one.quote.id, one.quote.from, one.quote.type, one.quote.text, one.quote.revoked === true] : null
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
    if (!this._messageMap) this._messageMap = {};
    this._messageMap[String(message.id)] = message;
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
    let quote = null;
    if (!recalled && message.quote && typeof message.quote === 'object') {
      const quoteFromMe = message.quote.from === this.role;
      const original = message.quote.id && this._messageMap
        ? this._messageMap[String(message.quote.id)]
        : null;
      const quoteRevoked = message.quote.revoked === true || !!(original && original.recalled === true);
      quote = {
        id: String(message.quote.id || ''),
        name: quoteRevoked ? '' : (quoteFromMe ? '我' : this.counterpartNameOf()),
        type: message.quote.type === 'image' ? 'image' : 'text',
        text: quoteRevoked ? '引用内容已撤回' : (message.quote.type === 'image' ? '[图片]' : String(message.quote.text || '')),
        revoked: quoteRevoked
      };
    }
    return {
      id: message.id,
      anchor: 'msg-' + message.id,
      isMe: isMe,
      avatar: isMe ? '我' : (this.otherChar || '同'),
      type: recalled ? 'text' : type,
      text: recalled ? (isMe ? '你撤回了一条消息' : '对方撤回了一条消息') : message.text,
      image: recalled ? '' : (message.image || ''),
      recalled: recalled,
      quote: quote,
      // 撤回只对发送方开放（按产品要求，历史消息也可以撤回）
      canRecall: isMe && !recalled,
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
          return api.appendMessage(that.itemId, that.buyerId, from, '', {
            type: 'image',
            image: fileID,
            quote: that.quotePayload()
          });
        }).then(function (message) {
          wx.hideLoading();
          if (!message) {
            wx.showToast({ title: '发送失败，请重试', icon: 'none' });
            return;
          }
          that.appendSentMessage(message);
          if (that.data.quoteTarget) that.setData({ quoteTarget: null });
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
    // 刚长按弹出菜单后抬手仍可能触发 tap，这里忽略一下，避免菜单和预览同时出现
    if (Date.now() - (this._longPressAt || 0) < 600) return;
    const src = event.currentTarget.dataset.src;
    if (!src) return;
    wx.previewImage({ current: src, urls: [src] });
  },

  // 长按消息：微信式浮层菜单，只提供撤回 / 引用 / 删除
  onMessageLongPress(event) {
    const ds = event.currentTarget.dataset || {};
    const id = String(ds.id || '');
    if (!id) return;
    this._longPressAt = Date.now();
    const msg = (this.data.messages || []).filter(function (one) {
      return one.id === id;
    })[0];
    if (!msg) return;

    const canRecall = !!msg.isMe && !msg.recalled;
    const canQuote = !msg.recalled;
    const itemCount = (canRecall ? 1 : 0) + (canQuote ? 1 : 0) + 1;

    let sys = { windowWidth: 375, windowHeight: 667 };
    try {
      if (wx.getWindowInfo) sys = wx.getWindowInfo() || sys;
      else if (wx.getSystemInfoSync) sys = wx.getSystemInfoSync() || sys;
    } catch (err) { /* 拿不到窗口信息时用默认尺寸兜底 */ }
    const winW = Number(sys.windowWidth) || 375;
    const winH = Number(sys.windowHeight) || 667;
    const unit = winW / 750;
    const menuW = 240 * unit;
    const menuH = (itemCount * 92 + 24) * unit;

    const touch = (event.touches && event.touches[0]) ||
      (event.changedTouches && event.changedTouches[0]) || {};
    let x = Number(touch.clientX || touch.x || 0);
    let y = Number(touch.clientY || touch.y || 0);
    if (!x && !y) {
      x = winW / 2;
      y = winH / 2;
    }

    let left = x - menuW / 2;
    if (left < 12) left = 12;
    if (left + menuW > winW - 12) left = winW - menuW - 12;

    let top = y - menuH - 14;
    if (top < 84) top = y + 22;
    if (top + menuH > winH - 24) top = winH - menuH - 24;
    if (top < 84) top = 84;

    this.setData({
      menuVisible: true,
      menuId: id,
      menuCanRecall: canRecall,
      menuCanQuote: canQuote,
      menuLeft: Math.round(left),
      menuTop: Math.round(top)
    });
  },

  noop() {},

  onCloseMenu() {
    if (this.data.menuVisible) this.setData({ menuVisible: false });
  },

  onMenuRecall() {
    const id = this.data.menuId;
    this.onCloseMenu();
    if (id) this.doRecall(id);
  },

  onMenuQuote() {
    const id = this.data.menuId;
    this.onCloseMenu();
    if (id) this.doQuote(id);
  },

  onMenuDelete() {
    const id = this.data.menuId;
    this.onCloseMenu();
    if (id) this.doHide(id);
  },

  /** 长按「引用」：记下原消息快照，输入框上方出现引用条 */
  doQuote(msgId) {
    const msg = (this.data.messages || []).filter(function (one) {
      return one.id === msgId;
    })[0];
    if (!msg || msg.recalled) return;
    const originalFrom = msg.isMe
      ? (this.role === 'seller' ? 'seller' : 'buyer')
      : (this.role === 'seller' ? 'buyer' : 'seller');
    this.setData({
      quoteTarget: {
        id: msg.id,
        from: originalFrom,
        type: msg.type === 'image' ? 'image' : 'text',
        text: msg.type === 'image' ? '[图片]' : String(msg.text || ''),
        name: msg.isMe ? '我' : this.counterpartNameOf()
      }
    });
  },

  onCancelQuote() {
    this.setData({ quoteTarget: null });
  },

  /** 发送消息时带给服务端的引用快照（只带原消息 id / 发送方 / 类型 / 文本） */
  quotePayload() {
    const qt = this.data.quoteTarget;
    if (!qt || !qt.id) return null;
    return {
      id: qt.id,
      from: qt.from === 'seller' ? 'seller' : 'buyer',
      type: qt.type === 'image' ? 'image' : 'text',
      text: qt.type === 'image' ? '' : String(qt.text || '')
    };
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
    const quote = this.quotePayload();
    this.sending = true;
    // 先把输入框清掉（乐观清空），否则请求飞行途中内容还在，连点会重复发同一段
    this.setData({ inputValue: '', sending: true });

    api.appendMessage(this.itemId, this.buyerId, from, text, { quote: quote }).then(function (message) {
      if (!message) {
        that.setData({ inputValue: text });   // 失败回填，别让用户白打字
        wx.showToast({ title: '发送失败，请重试', icon: 'none' });
        return;
      }
      that.appendSentMessage(message);
      if (quote) that.setData({ quoteTarget: null });
    }).catch(function (err) {
      console.warn('[海大易物] 发送失败', err);
      that.setData({ inputValue: text });
      wx.showToast({ title: api.errorText(err), icon: 'none' });
    }).then(function () {
      that.sending = false;
      that.setData({ sending: false });
    });
  },

  /**
   * 成交状态条：
   *   · 只有「卖家已指定买家 + 已标记售出」才算交易完成；
   *   · 线下成交（没有 soldTo）只是已售出，不算交易完成，也不能评价；
   *   · 完成后的评价统一去「我买到的 / 我卖出的」操作，这里只做提示。
   */
  dealBarOf(view) {
    const status = view.status;
    if (status === 'off') return { text: '这件物品已被卖家下架，暂时无法交易', tone: 'muted' };
    if (status !== 'sold') return { text: '', tone: '' };

    const soldTo = String(this.item && this.item.soldTo || '');
    const soldToName = String(this.item && this.item.soldToName || '');
    if (this.isSeller) {
      if (!soldTo) return { text: '已售出（线下成交，未指定买家）', tone: 'done' };
      if (this.buyerId && soldTo === String(this.buyerId)) {
        return { text: '交易已完成，评价请到「我卖出的」', tone: 'done' };
      }
      return { text: '已售出' + (soldToName ? '给 ' + soldToName : ''), tone: 'done' };
    }
    if (!soldTo) return { text: '这件物品已售出（线下成交）', tone: 'muted' };
    if (soldTo && soldTo !== (this.me && this.me.id)) {
      return { text: '这件物品已售出给其他同学', tone: 'muted' };
    }
    return { text: '交易已完成，评价请到「我买到的」', tone: 'done' };
  },

  counterpartNameOf() {
    if (this.isSeller) return this.currentBuyerName || this.data.buyerName || '买家';
    return this.currentSellerName || this.data.sellerName || '卖家';
  }
});
