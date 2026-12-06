# 海大易物 · 微信小程序版

校园二手交易「海大易物」的**原生微信小程序**实现（无第三方组件库、无 npm 包、无云开发）。
业务规则、文案、配色与交互流程沿用项目早期的 H5 原型，代码全部按小程序写法重写。

- 9 个页面：登录 / 注册 / 首页列表 / 商品详情 / 发布 / 私信 / 消息中心 / 浏览记录 / 我的
- tabBar：首页 · 发布 · 我的（纯文字方案，**没有引用任何图片文件**）
- 样式全部用 `rpx`，以 750rpx 设计宽度为准
- 配色：主色 `#0f766e`、卡片白底圆角、价格 `#d9480f`

---

## 一、怎么导入微信开发者工具

1. 打开「微信开发者工具」→ 选择 **小程序** → **导入项目**。
2. 目录选择本文件夹：仓库里的 `miniprogram` 目录（注意选到 `miniprogram` 这一层，不是仓库根目录）。
3. AppID 一栏：**没有正式 AppID 就点「测试号」**（`project.config.json` 里预填的是 `touristappid`，对应开发者工具的测试号/游客模式）。
   - 想用真机预览，测试号能力有限，建议换成自己在微信公众平台注册的小程序 AppID。
4. 后端服务不用启动——默认 `mode: 'local'`，数据走 `wx.getStorageSync`，首次打开会用 `data/seed.js` 的 12 条种子商品初始化。
5. 编译后**先看到登录页**，用下面的内置账号（学号 + 密码，密码统一 `123456`）登录后才进首页列表（12 条 → 首页显示 12 件在售）；
   也可以在登录页点「注册一个账号」自己注册一个，注册成功会自动跳回登录页并预填学号。

> 目录里的 `app.json / app.js / app.wxss / project.config.json / sitemap.json` 与 `pages/` 下的九个分页目录（每页 `.js/.json/.wxml/.wxss` 四件套）就是完整的小程序工程，不需要任何构建步骤。

## 二、目录结构

```
miniprogram/
├── app.js                 启动入口（打印当前数据层模式）
├── app.json               页面注册 + tabBar + 窗口样式
├── app.wxss               全局样式（卡片 / 按钮 / 表单字段 / 封面色块 / 空状态）
├── project.config.json    开发者工具项目配置（urlCheck: false）
├── sitemap.json           索引规则
├── README.md              本文件
├── pages/
│   ├── login/             登录：学号 + 密码对上本地账号表才能进（app.json 的第一页）
│   ├── register/          注册：学号 / 姓名 / 昵称 / 校区 / 密码 / 确认密码，成功后回登录页并预填学号
│   ├── list/              首页：搜索 + 分类/成色/价格筛选 + 商品卡片 + 空状态 + 下拉刷新
│   ├── detail/            详情：大图/色块 + 属性 + 卖家卡 + 收藏 + 联系卖家 + 面交提示（浏览量每次 +1）
│   ├── publish/           发布：标题/描述/价格/分类/成色/校区/图片（压缩后存成 dataURL）
│   ├── chat/              私信：一个「买家 × 一件商品」一个会话，进入只读不写，无自动回复
│   ├── messages/          消息中心：我参与的全部会话 + 未读数 + 未读红点
│   ├── history/           浏览记录：最近看过的商品（最多 30 条，可一键清空）
│   └── mine/              我的：身份卡 + 消息中心 / 浏览记录入口 + 切换账号 / 退出登录 + 我发布的（上下架）+ 我收藏的
├── utils/
│   ├── api.js             ★ 数据层：local / http 双模式，对外是同一套 Promise 方法
│   ├── badge.js           tabBar 未读红点（非 tabBar 页面调用失败时静默忽略）
│   └── format.js          价格 / 时间格式化、空值兜底、学号脱敏、安全转义、三态 status
└── data/
    └── seed.js            12 条种子商品（6 个内置账号各 2 件）
```

## 三、数据层：local 与 http 两种模式

`utils/api.js` 顶部就是开关：

```js
const CONFIG = {
  mode: 'local',                      // 'local' | 'http'
  baseUrl: 'http://127.0.0.1:3000'    // mode 为 http 时使用
};
```

两种模式对外暴露完全相同的方法（都返回 Promise）：

| 方法 | 说明 |
|---|---|
| `getItems()` | 全部商品（含已下架，按发布时间倒序，页面自己按 status 过滤） |
| `getItemById(id)` | 单个商品，不存在返回 `null` |
| `addItem(input)` | 新建商品 |
| `setItemStatus(id, 'on' / 'off' / 'sold')` | 上下架 / 标记已售出 |
| `bumpViews(id)` | 浏览量 +1 并返回更新后的商品，找不到返回 `null` |
| `toggleFavorite(id)` | 收藏/取消收藏，返回是否已收藏 |
| `getFavorites()` | 收藏的商品列表 |
| `addHistory(itemId)` | 记一条浏览记录（同一商品只留最新一条并挪到最前，最多 30 条）；未登录静默返回 `false` |
| `getHistory()` | 浏览过的商品对象数组（按最近浏览倒序，带 `viewedAt` 字段，商品已被删除的跳过）；未登录返回 `[]` |
| `clearHistory()` | 清空当前用户的浏览记录；未登录静默返回 `false` |
| `getConversation(itemId, buyerId)` | 读一个会话，不存在返回 `null`（**不自动创建**） |
| `appendMessage(itemId, buyerId, from, text)` | 追加一条消息（from: `buyer` / `seller`）；会话不存在时**懒创建**再写入，所以发第一条消息才会产生会话记录 |
| `getConversations(userId)` | 我参与的全部会话摘要，按最后一条消息时间倒序；**空会话（0 条消息）不列出** |
| `markConversationRead(itemId, buyerId)` | 按当前登录用户身份更新 buyerReadAt / sellerReadAt |
| `getUnreadTotal(userId)` | **有未读的会话数**（不是消息条数），空会话不计，给 tabBar 红点用 |
| `login(studentId, password)` | 登录：学号 + 密码必须同时匹配本地账号表，失败 reject 并带错误文案 |
| `register(payload)` | 注册：payload = `{ studentId, realName, nickname, campus, password, confirmPassword }`，按固定顺序校验，成功 resolve 脱敏账号 |
| `getAccounts()` | 本地账号列表（脱敏，**不含 password**），返回 Promise |
| `logout()` | 退出登录：只清本地登录态，不动商品 / 收藏 / 私信 |
| `isLoggedIn()` | 是否已登录（同步返回 boolean） |
| `getMe()` | 当前登录用户；**未登录时返回 `null`** |
| `campuses` | 校区常量数组（发布页、种子数据共用这一份） |

- **local（默认）**：读写 `wx.getStorageSync` / `wx.setStorageSync`，首次自动写入种子数据、预置两条收藏、以及 storage 键
  `haidayiwu.v1.accounts` 里的 6 个内置账号。**登录态默认为空**，必须先登录或注册。
- 私信会话键：`haidayiwu.v1.chat.<itemId>.<buyerId>`，值形如
  `{ itemId, buyerId, sellerId, buyerName, sellerName, itemTitle, messages: [{ id, from: 'buyer' | 'seller', text, createdAt }], buyerReadAt, sellerReadAt }`。
  会话列表靠 `wx.getStorageInfoSync().keys` 遍历前缀生成；旧版按 `haidayiwu.v1.chat.<itemId>` 存的数组会被当成「不是会话」跳过。
  **会话只在发出第一条消息时创建**（`appendMessage` 里懒创建）：进私信页只看不发，storage 里不会有这条键，消息中心也不会多一条空记录。
- 浏览记录键：`haidayiwu.v1.history.<userId>`，值形如 `[{ itemId, viewedAt }]`（按 `viewedAt` 倒序、同一商品只留一条、最多 30 条）。
  每人一份，换账号登录看到的是各自的浏览记录。
- **http**：用 `wx.request` 打 `baseUrl` 上的 zero-dependency Node 服务（`../server`，默认端口 3000）。
  接口契约见 `../server/api.md`：
  `GET /api/items`、`GET /api/items/:id`、`POST /api/items`、`PATCH /api/items/:id`、`GET|POST /api/messages/:itemId`、`GET /api/health`。
  登录 / 注册不走后端：两种模式都只读写本地 storage 里的账号表（`haidayiwu.v1.accounts`）。
  会话 / 未读 / 浏览量在 http 模式下**没有对应后端接口**，做的是最小兼容：会话落本地 storage、`bumpViews` 只回读一次商品，保证页面不报错。

### 切到 http 模式（连本机后端）

1. 先起后端：```cd server && node server.js```（Node 直跑，无依赖；默认 http://127.0.0.1:3000，可访问 `/api/health` 确认）。
2. 把 `utils/api.js` 里的 `mode` 改成 `'http'`。
3. **在微信开发者工具里勾选**：右上角「详情」→「本地设置」→
   **不校验合法域名、web-view（业务域名）、TLS 版本以及 HTTPS 证书**。
   （`project.config.json` 里已经预置 `"urlCheck": false`，但为保险起见请在界面上再确认一次。）
4. 重新编译，列表数据就来自后端了。

### 将来接云开发

只需要在 `utils/api.js` 里再加一个 `mode: 'cloud'` 分支（用云开发的 callFunction 调同名方法），
与现有的 `localDriver` / `httpDriver` 并排写一个 `cloudDriver`，页面代码一行都不用改。

> 注意：收藏和登录态两种模式都落在本地 storage —— 后端没有收藏接口，也没有登录态。

### 内置账号（学号 + 密码必须同时匹配，密码统一 `123456`）

| 学号 | 密码 | 姓名 | 昵称 | 默认校区 | id |
|---|---|---|---|---|---|
| 220100010823 | 123456 | 张三 | 张三 | 崂山校区·南海苑 | `u_zhangsan` |
| 220200020456 | 123456 | 李四 | 李四 | 崂山校区·东海苑 | `u_lisi` |
| 220300030789 | 123456 | 王五 | 王五 | 西海岸校区·听海苑 | `u_wangwu` |
| 220400041122 | 123456 | 赵六 | 赵六 | 鱼山校区·学生公寓 | `u_zhaoliu` |
| 220500052233 | 123456 | 孙七 | 孙七 | 浮山校区 | `u_sunqi` |
| 220600063344 | 123456 | 周八 | 周八 | 西海岸校区·听海苑 | `u_zhouba` |

- 这六个账号**只在数据层（`utils/api.js` 的 `DEFAULT_ACCOUNTS`）、`data/seed.js` 的 sellerId 和本文件里出现**，
  登录 / 注册页面上不显示任何测试账号提示。
- 账号表落在 storage 键 `haidayiwu.v1.accounts`，首次启动用内置账号初始化，之后以 storage 为准（注册的账号一直追加进去）。
- 账号对象：`{ id, studentId, realName, nickname, campus, password, createdAt, status: 'normal', bannedUntil: 0 }`。
  `status` / `bannedUntil` 是给 Beta 的封禁功能预留的，本版**只存不校验**。
- 注册的账号 id 规则：`u_` + 学号后 6 位（撞了就追加随机后缀）。

种子数据 12 件商品平均分给这 6 个账号，**每人正好 2 件**，`sellerName` 与账号昵称完全一致，同一人名下尽量是大类相近的闲置：

| 账号 | 名下商品 | 大类 |
|---|---|---|
| 张三 `u_zhangsan` | `i_001` 高等数学 · `i_004` 考研英语 | 教材书籍 |
| 李四 `u_lisi` | `i_002` 山地车 · `i_010` 头盔 | 骑行代步 |
| 王五 `u_wangwu` | `i_007` 军训服 · `i_009` 电风扇 | 生活用品 |
| 赵六 `u_zhaoliu` | `i_011` 考研政治 · `i_012` 雨伞雨衣 | 鱼山校区自用 |
| 孙七 `u_sunqi` | `i_003` 小冰箱 · `i_006` 折叠桌椅 | 生活用品 |
| 周八 `u_zhouba` | `i_005` 显示器 · `i_008` 鼠标 | 数码电子 |

所以任意一个内置账号登录，「我的 → 我发布的」都能看到自己那 2 件、在详情页也看不到「联系卖家」；
想演示买家身份就用另一个账号去点「联系卖家」。种子数据里不再有 `u_1001 ~ u_1009` 这种无法登录的虚构卖家。

## 四、真机预览的注意事项（如实说明）

1. **http 明文请求在真机上大概率不通。** `http://127.0.0.1:3000` 在手机上指向手机自己，必须换成电脑的局域网 IP
   （如 `http://192.168.1.23:3000`），并且手机和电脑要在同一个 Wi-Fi。
2. **真机没有「不校验合法域名」这个开关。** 开发者工具里勾选的那个选项只对工具内有效；
   真机上请求必须是 `https` 且域名已在小程序后台「开发设置 → 服务器域名」里登记。
   所以 `mode: 'http'` 只是**开发者工具里的本地联调手段**，真机演示请用 `mode: 'local'`。
3. **测试号 / 游客模式**能力有限，真机预览建议用正式 AppID。
4. 私信是**同一台设备上的双端通信**：A 发消息 → 退出 → 用 B 的账号登录 → 「我的 → 消息中心」里能看到并回复，双方未读数各算各的。
   数据写在 storage（`haidayiwu.v1.chat.<itemId>.<buyerId>`），跨设备不通、也没有实时推送。

## 五、功能范围（Alpha 版只做这些）

- **list**：搜索（标题+描述）、分类/成色/价格三行筛选、商品卡片（封面色块、两行标题截断、价格、成色、校区、卖家、时间）、空状态、下拉刷新。
- **detail**：大图/色块、标题、价格、浏览数、成色/分类/校区/发布时间/状态、卖家卡、描述、收藏、联系卖家，底部固定提示「平台不提供线上支付，建议在崂山/鱼山等校区公共区域面交」。
- **publish**：标题 / 描述 / 价格 / 分类 / 成色 / 校区 / 图片七个字段，错误提示在字段下方，提交后跳详情。
- **chat**：按「买家 × 商品」分会话。进入只读不写（不建会话、不写欢迎语），没发过消息就显示「还没有消息，发一句话试试」，
  退出后消息中心不会多出空会话——会话记录在发出第一条消息时才创建；
  顶部安全提示条常驻、不占消息列表；卖家点开已有会话时顶部有「确认交易完成」，二次确认后把商品标成已售出并返回。
  卖家自己点开自己的商品（没有 `buyerId`）显示「这是你发布的物品」，不允许发消息。
- **messages**：消息中心，列出我参与的全部**有消息的**会话（对方昵称 / 商品标题 / 最后一条消息 / 时间 / 未读数），点进去直接聊。
  一条消息都没有的空会话不显示，也不算进未读数。
- **history**：浏览记录，按最近浏览倒序列出看过的商品（封面 / 标题 / 价格 / 校区 / 浏览时间，最多 30 条、同一商品只留最新一条），
  右上角「清空」二次确认后清空并刷新；点条目回详情页；空状态「还没有浏览过商品」；`onShow` 时刷新；未登录直接 `reLaunch` 回登录页。
- **detail**：自己发布的物品隐藏「联系卖家」/「私信」，按钮位置显示「这是你发布的物品」；`status` 为 `off` / `sold` 时
  标题旁显示「已下架」/「已售出」并隐藏联系入口；底部固定条始终有「返回首页」。
- **publish**：提交成功先 toast「发布成功」，再进详情页（详情页底部可直接「返回首页」）。
- **mine**：身份卡、消息中心入口（带未读总数）、浏览记录入口（右侧显示「N 件」）、切换账号 / 退出登录（二次确认后清登录态并 reLaunch 回登录页）、
  我发布的（三种状态 在售 / 已下架 / 已售出，上下架切换，已售出不允许再上架）、我收藏的（取消收藏）。
- **login**：学号必须是 12 位数字、密码不能为空、学号 + 密码必须同时匹配本地账号表；
  三种失败都用 `wx.showModal`（标题「登录失败」，只有一个「知道了」按钮）提示：
  「学号必须为 12 位数字」/「请输入密码」/「学号或密码不正确，请核对后重试」。
  **「学号不存在」和「密码不正确」共用同一句文案**，不泄露账号是否已注册。
  已登录时进入登录页会直接 switchTab 回首页；底部「还没有账号？注册一个账号」进注册页；
  如果 URL 带 `?studentId=`（注册成功后跳回）会预填到学号输入框。
- **register**：学号 / 姓名 / 昵称 / 校区（picker，复用 `api.campuses` 的 7 项）/ 密码 / 确认密码六个字段；
  校验顺序固定为 学号 12 位 → 学号是否已注册 → 姓名 ≥ 2 字 → 昵称 1-12 字 → 密码 ≥ 6 位 → 两次密码一致，
  失败用 `wx.showModal`（标题「注册失败」）。成功先 toast「注册成功」，600ms 后 `wx.redirectTo` 回登录页并预填学号。

**硬要求：只有 `status === 'on'` 才出现在首页。** 首页筛选第一句就是 `if (item.status !== 'on') return false;`，
所以在「我的」里点「下架」、或在私信页点「确认交易完成」之后，返回首页该商品立即消失（已售出同样不显示）。

## 六、已知限制与没验证的部分

- **无法运行微信开发者工具**，所以本工程只做过**静态检查 + 逻辑走查**（`new vm.Script()` 语法检查、JSON 解析、WXML 变量/事件/WXSS 类名交叉检查），
  加上用假 `wx`（内存 Map 模拟 storage）在 Node 里真实执行 `utils/api.js` 与 6 个页面的生命周期方法；
  **WXML 真实渲染、rpx 布局效果、真机双端时序都没有验证过**。
- `wx.request` 的 `PATCH` 方法在部分基础库/平台上支持情况不稳定。http 模式的上下架依赖 `PATCH /api/items/:id`，
  如果真机上 PATCH 报错，最省事的办法是给后端加一个 `POST /api/items/:id/status` 兜底，或在 local 模式下演示。
- tabBar 只用文字（未配置 `iconPath`）。如果想要图标，在 `app.json` 的 `tabBar.list` 里补 `iconPath / selectedIconPath`（81×81 png）即可。
- 私信不再有任何「系统提示 / 卖家欢迎语 / 900ms 自动回复」：进入会话只读不写，空会话显示空状态。
  安全提示条（平台不提供线上支付）是页面顶部常驻文案，不占消息列表。
- 浏览记录只存在本机 storage（`haidayiwu.v1.history.<userId>`），http 模式下也一样没有后端接口；
  上限 30 条、同一商品去重，商品被删除后 `getHistory()` 会跳过它（记录本身留在 storage 里直到被挤出或手动清空）。
- 会话、未读、浏览量在 http 模式下没有后端接口，只有 local 模式这一套是完整的（见上文「最小兼容」）。
  双端通信的语义是「同一台设备上切换账号就能看到对方消息」，不是真正的网络实时推送；跨设备仍然不通。
- `textarea` / `input` 是小程序原生组件。本工程没有弹层压在输入框上，所以不会出现「原生组件层级问题」；
  如果以后加自定义弹窗，记得用 `cover-view` 或改用 `showModal`。
- 图片：`wx.chooseMedia` 选图 → `wx.compressImage({ quality: 30 })` 压缩 → `readFileSync(路径, 'base64')` 读成
  `data:image/jpeg;base64,...` 存进商品。压缩或读取失败会降级成「只预览 + 默认封面色块」并 toast 提示；
  base64 超过 400KB 直接放弃这一张（toast「图片太大，请换一张」）。注意 storage 单键上限 1MB，图多的设备要留心。
- **Alpha 阶段密码为本地明文存储，仅用于演示；Beta 阶段改为服务端哈希 + HTTPS 传输。**
  也就是说：`haidayiwu.v1.accounts` 里 `password` 字段是明文，任何人拿到设备 storage 就能读出来；
  密码框用的是 `password="true"`（只遮挡显示），本地没有任何加密或哈希，不能当成真实凭据使用。
- 注册页和登录页没有做频率限制 / 验证码：本地演示无此必要，接真实认证时必须补。
