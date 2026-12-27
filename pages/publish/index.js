/**
 * 发布闲置
 * 七个字段：标题 / 描述 / 价格 / 分类 / 成色 / 校区 / 图片。
 * 图片先 wx.compressImage 压到 quality 30，只保留临时路径用于预览；
 * 真正上传延迟到点「发布」时（api.uploadImage）：云开发模式传到云存储拿 fileID，
 * 其它模式读成 base64。这样页面 data 里永远不会出现几百 KB 的字符串。
 * 校验规则与提示文案照搬 H5 版 validatePublish，错误提示显示在对应字段下方。
 */
const api = require('../../utils/api.js');
const badge = require('../../utils/badge.js');

// 三份选项统一放在数据层，启动时会用服务端下发的值原地更新，
// 页面不再各自硬编码，避免前后端各存一份导致漂移。
const CATEGORIES = api.categories;
const CONDITIONS = api.conditions;
const CAMPUSES = api.campuses;

// 与 H5 版完全一致的三条规则：标题必填、价格必填且为大于 0 的最多两位小数、分类必选
function validatePublish(values) {
  const errors = { title: '', price: '', category: '' };
  if (!values.title) {
    errors.title = '请填写标题';
  }
  if (!values.price) {
    errors.price = '请填写价格';
  } else if (!/^\d+(\.\d{1,2})?$/.test(values.price) || Number(values.price) <= 0) {
    errors.price = '价格必须是大于 0 的数字，最多两位小数';
  } else if (Number(values.price) > 99999) {
    errors.price = '价格请填写 99999 以内的金额';
  }
  if (!values.category) {
    errors.category = '请选择分类';
  }
  return errors;
}

Page({
  data: {
    title: '',
    desc: '',
    price: '',
    categories: CATEGORIES,
    conditions: CONDITIONS,
    campuses: CAMPUSES,
    categoryIndex: -1,
    conditionIndex: 2,
    campusIndex: 0,
    categoryText: '请选择分类',
    conditionText: CONDITIONS[2],
    campusText: CAMPUSES[0],
    imagePath: '',
    errors: { title: '', price: '', category: '' },
    formTip: '发布即表示同意：平台上只做信息与沟通，不提供线上支付。',
    submitting: false
  },

  onLoad() {
    this._unloaded = false;
    this.syncOptions();
    // 校区默认跟着当前用户所在的校区走（与 H5 版一致）
    api.getMe().then((me) => {
      // 未登录时 me 为 null：保持默认校区（第一个），不做任何臆测
      const index = me ? CAMPUSES.indexOf(me.campus) : -1;
      if (index >= 0) {
        this.setData({ campusIndex: index, campusText: CAMPUSES[index] });
      }
    }).catch(function (err) {
      console.warn('[海大易物] 读取当前用户失败', err);
    });
  },

  onShow() {
    // 自定义 tabBar：校准「发布」选中态，顺便刷新「我的」右上角的未读角标
    badge.sync(this, badge.TAB_INDEX.publish);
    this.syncOptions();
  },

  /**
   * 把 data 里的选项同步成数据层的最新值。
   * data 初始化发生在模块加载时，而 meta 是启动后异步下发的，
   * 只写死一次的话，服务端改了枚举页面也看不到。
   */
  syncOptions() {
    if (this._unloaded) return;
    const patch = {};
    if (CAMPUSES.indexOf(this.data.campusText) === -1) {
      patch.campusIndex = 0;
      patch.campusText = CAMPUSES[0];
    }
    patch.campuses = CAMPUSES;
    patch.categories = CATEGORIES;
    patch.conditions = CONDITIONS;
    this.setData(patch);
  },

  onTitleInput(event) {
    this.setData({ title: event.detail.value, 'errors.title': '' });
  },

  onDescInput(event) {
    this.setData({ desc: event.detail.value });
  },

  onPriceInput(event) {
    this.setData({ price: event.detail.value, 'errors.price': '' });
  },

  onCategoryChange(event) {
    const index = Number(event.detail.value);
    this.setData({ categoryIndex: index, categoryText: CATEGORIES[index], 'errors.category': '' });
  },

  onConditionChange(event) {
    const index = Number(event.detail.value);
    this.setData({ conditionIndex: index, conditionText: CONDITIONS[index] });
  },

  onCampusChange(event) {
    const index = Number(event.detail.value);
    this.setData({ campusIndex: index, campusText: CAMPUSES[index] });
  },

  // 选图后：先预览，再把压缩后的图读成 dataURL 存进商品（不上传服务器）
  onChooseImage() {
    const that = this;
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sourceType: ['album', 'camera'],
      success: function (res) {
        const file = res.tempFiles && res.tempFiles[0];
        if (!file) return;
        console.log('[发布] 选中图片', file.tempFilePath, file.size);
        that.prepareImage(file.tempFilePath, file.size);
      },
      fail: function (err) {
        if (err && String(err.errMsg || '').indexOf('cancel') !== -1) return;
        wx.showToast({ title: '选择图片失败，请重试', icon: 'none' });
      }
    });
  },

  /**
   * 处理选中的图片：只保留临时路径用于预览，上传留到点「发布」时做。
   *
   * 为什么不一律 compressImage：这个接口在体验版和部分安卓机上会失败甚至卡住，
   * 一卡住用户就以为"选完图回到初始界面"。所以先看文件大小，
   * 小图直接拿来用，只有确实偏大才压一次，且压缩失败也不影响流程。
   */
  prepareImage(tempPath, size) {
    const that = this;
    if (!tempPath) return;
    // 选图后先记住原图：大图压缩还没回来就点发布时，至少能按原图提交，不会丢封面
    this._pendingImagePath = tempPath;
    const token = (this._imageSeq || 0) + 1;
    this._imageSeq = token;
    // size 直接来自 chooseMedia 的 tempFiles[0].size，不用再调 statSync（部分基础库没有同步版本）
    console.log('[发布] 图片大小', size);

    // 500KB 以内直接预览，省掉压缩这一步
    const bytes = Number(size) || 0;
    if (bytes > 0 && bytes <= 500 * 1024) {
      that.setImage(tempPath, token);
      return;
    }

    wx.compressImage({
      src: tempPath,
      quality: 40,
      success: function (res) {
        console.log('[发布] 压缩成功', res && res.tempFilePath);
        that.setImage((res && res.tempFilePath) || tempPath, token);
      },
      fail: function (err) {
        console.warn('[发布] 压缩失败，直接用原图', err);
        that.setImage(tempPath, token);
      }
    });
  },

  /** 统一入口：页面已销毁时不再 setData，避免无谓报错。 */
  setImage(path, token) {
    if (this._unloaded) return;
    // 用户已经重新选图 / 移除 / 发布完成，忽略上一次压缩的迟到回调
    if (token !== undefined && token !== this._imageSeq) return;
    this.setData({ imagePath: path || '' });
  },

  onRemoveImage() {
    this._imageSeq = (this._imageSeq || 0) + 1;
    this._pendingImagePath = '';
    this.setData({ imagePath: '' });
  },

  onSubmit() {
    if (this.data.submitting) return;
    const values = {
      title: String(this.data.title || '').trim(),
      desc: String(this.data.desc || '').trim(),
      price: String(this.data.price || '').trim(),
      category: this.data.categoryIndex >= 0 ? CATEGORIES[this.data.categoryIndex] : '',
      condition: CONDITIONS[this.data.conditionIndex],
      campus: CAMPUSES[this.data.campusIndex]
    };

    const errors = validatePublish(values);
    this.setData({ errors: errors });
    if (errors.title || errors.price || errors.category) {
      wx.showToast({ title: '请检查必填项', icon: 'none' });
      return;
    }

    this.setData({ submitting: true });
    wx.showLoading({ title: '发布中…', mask: true });

    // 先传图（失败不阻塞，降级成默认封面），再提交商品
    // 大图仍在压缩中时优先用原图，不能让用户选完图马上点发布就丢掉封面
    const imagePath = this.data.imagePath || this._pendingImagePath || '';
    api.uploadImage(imagePath).then((coverImage) => {
      return api.addItem({
        title: values.title,
        desc: values.desc,
        price: Number(values.price),
        category: values.category,
        condition: values.condition,
        campus: values.campus,
        coverImage: coverImage || ''
      });
    }).then((item) => {
      wx.hideLoading();
      this.resetForm();
      wx.showToast({ title: '发布成功', icon: 'success' });
      wx.navigateTo({ url: '/pages/detail/index?id=' + item.id });
    }).catch((err) => {
      wx.hideLoading();
      console.warn('[海大易物] 发布失败', err);
      this.setData({ submitting: false });
      // 内容预审不通过时后端会带 CONTENT_REJECTED 和具体文案，直接展示给用户
      wx.showToast({ title: (err && err.message) || '发布失败，请重试', icon: 'none' });
    });
  },

  resetForm() {
    const campusIndex = this.data.campusIndex;
    this._imageSeq = (this._imageSeq || 0) + 1;
    this._pendingImagePath = '';
    this.setData({
      title: '',
      desc: '',
      price: '',
      categoryIndex: -1,
      conditionIndex: 2,
      categoryText: '请选择分类',
      conditionText: CONDITIONS[2],
      campusIndex: campusIndex,
      campusText: CAMPUSES[campusIndex],
      imagePath: '',
      errors: { title: '', price: '', category: '' },
      submitting: false
    });
  },

  onUnload() {
    this._unloaded = true;
    this._pendingImagePath = '';
    this._imageSeq = (this._imageSeq || 0) + 1;
  }
});
