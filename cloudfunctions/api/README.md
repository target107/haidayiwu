# 云函数 api —— 部署说明

## 一、前置条件

- 小程序已有正式 AppID，且基本信息（名称、头像、简介、服务类目）已填完
- 开发者工具已开通云开发并创建环境

## 二、建集合与初始数据

1. 云开发控制台 → 数据库 → 添加集合，集合名填 **kv**，权限选「仅创建者可读写」
2. 打开 kv 集合 → 添加记录，_id 必须填 **db**，内容如下：

```json
{
  "_id": "db",
  "value": {
    "items": [],
    "messages": [],
    "users": [],
    "comments": [],
    "reports": [],
    "ratings": [],
    "conversations": [],
    "favorites": [],
    "historyEntries": [],
    "accounts": []
  }
}
```

3. 把 `data/seed.json` 里的 12 条商品粘进 value.items
4. accounts 留空，首次调用时 store.js 会自动生成 6 个内置账号（密码哈希后写入）

## 三、部署

1. 开发者工具左侧目录树里找到 `cloudfunctions/api`
2. 右键 → **上传并部署：云端安装依赖**
3. 等待 1~2 分钟

## 四、验证

云开发控制台 → 云函数 → api → **云端测试**，传入：

```json
{ "method": "GET", "path": "/api/health" }
```

应返回：

```json
{ "statusCode": 200, "body": { "ok": true, "version": "v0.9.2", "items": 12 } }
```

再测一条写操作：

```json
{ "method": "POST", "path": "/api/accounts/login",
  "body": { "studentId": "220100010823", "password": "123456" } }
```

返回 200 且有 token，说明云数据库读写链路通了。

## 五、注意事项

- 云函数代码目录**只读**，所有数据都走云数据库，不落本地文件
- 整个数据库存成一条文档，**单条记录约 1MB 上限**；图片 base64 会很快撑满，商品图片应改存云存储
- 并发写会互相覆盖（整库读写），Beta 阶段应拆成按集合存储
- 静态托管（管理后台 admin/）在云函数里不可用，需另用云开发静态托管
