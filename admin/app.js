/**
 * 海大易物 · 网页管理后台
 * 纯原生 JS（无框架、无构建、无 CDN）。接口全部打同源的本机 server/：
 *   POST   /api/admin/login      用 adminId + 姓名换 token（token 只存服务端内存）
 *   GET    /api/admin/stats      数据概览
 *   GET    /api/admin/items      全部商品
 *   GET    /api/admin/reports    全部举报
 *   PATCH  /api/reports/:id      标记已处理
 *   GET    /api/comments         评论列表（?itemId= 省略即全部）
 *   DELETE /api/comments/:id     软删评论
 *   GET    /api/ratings          评价列表
 *   DELETE /api/ratings/:id      软删评价
 *   PATCH  /api/items/:id        强制下架（status = 'off'）/ 恢复上架（status = 'on'）
 * 所有需要身份的接口都带 x-admin-token 请求头，遇到 401 自动回到登录页。
 */
(function () {
  'use strict';

  var TOKEN_KEY = 'haidayiwu.admin.token';
  var NAME_KEY = 'haidayiwu.admin.name';

  var TAB_LOADERS = {
    stats: loadStats,
    reports: loadReports,
    comments: loadComments,
    ratings: loadRatings,
    items: loadItems,
    users: loadUsers
  };

  var state = {
    token: readStore(TOKEN_KEY),
    adminName: readStore(NAME_KEY),
    tab: 'stats',
    // 强制下架失败时要提示「举报仍可标记处理」，用这张表把 itemId 找回来
    currentTab: 'stats'
  };

  // ---------- 小工具 ----------

  function readStore(key) {
    try {
      return window.localStorage.getItem(key) || '';
    } catch (err) {
      return '';
    }
  }

  function writeStore(key, value) {
    try {
      window.localStorage.setItem(key, value);
    } catch (err) {
      /* 隐私模式下 localStorage 可能不可用，忽略即可 */
    }
  }

  function clearStore(key) {
    try {
      window.localStorage.removeItem(key);
    } catch (err) {
      /* 同上 */
    }
  }

  function $(id) {
    return document.getElementById(id);
  }

  // 表格内容全部来自用户输入，拼 HTML 之前必须转义
  function text(value) {
    var raw = value === null || value === undefined ? '' : String(value);
    return raw.replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  function fmtTime(timestamp) {
    var time = Number(timestamp) || 0;
    if (!time) return '—';
    var date = new Date(time);
    var pad = function (value) {
      return value < 10 ? '0' + value : String(value);
    };
    return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) +
      ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes());
  }

  function stars(score) {
    var value = Math.max(0, Math.min(5, Number(score) || 0));
    var out = '';
    for (var i = 1; i <= 5; i += 1) {
      out += i <= value ? '<span>★</span>' : '<span class="off">★</span>';
    }
    return '<span class="stars">' + out + '</span>';
  }

  var toastTimer = null;

  function notify(message, kind) {
    var box = $('toast');
    box.textContent = message;
    box.className = 'toast' + (kind ? ' is-' + kind : '');
    box.hidden = false;
    if (toastTimer) window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(function () {
      box.hidden = true;
    }, kind === 'error' ? 6000 : 3200);
  }

  // ---------- 数据源配置 ----------
  //
  // 'local' → 直接打本机 Node 服务（admin 由 server.js 托管时同源，无需额外配置）
  // 'cloud' → 打微信云开发「HTTP 访问服务」暴露出来的地址，转发给云函数 api
  //
  // 切到云端前要先在云开发控制台开通 HTTP 访问服务：
  //   云开发控制台 → 设置 → HTTP 访问服务 → 添加路径 /api → 绑定云函数 api
  // 然后把拿到的完整地址填进 cloudUrl，并把 mode 改成 'cloud'。
  var API_CONFIG = {
    mode: 'local',
    cloudUrl: ''   // 例：https://xxx.service.tcloudbase.com/api
  };

  // ---------- 请求封装 ----------

  /**
   * 统一请求：自带 JSON 头 + x-admin-token；204 返回 null；
   * 401 直接退出登录回登录页；其它非 2xx 抛错，由调用方 catch 后提示。
   */
  function request(method, path, body) {
    var headers = { 'Content-Type': 'application/json' };
    if (state.token) headers['x-admin-token'] = state.token;

    if (API_CONFIG.mode === 'cloud') return cloudRequest(method, path, body, headers);

    return fetch(path, {
      method: method,
      headers: headers,
      body: body === undefined ? undefined : JSON.stringify(body)
    }).then(function (res) {
      if (res.status === 401) {
        logout('登录已失效，请重新登录');
        throw new Error('登录已失效，请重新登录');
      }
      if (res.status === 204) return null;
      return res.text().then(function (raw) {
        var data = null;
        if (raw) {
          try {
            data = JSON.parse(raw);
          } catch (err) {
            data = null;
          }
        }
        if (res.ok) return data;
        var message = (data && (data.message || data.error)) || ('请求失败 HTTP ' + res.status);
        var error = new Error(message);
        error.status = res.status;
        error.body = data;
        throw error;
      });
    });
  }

  /**
   * 云端模式：浏览器不能直接调微信云函数，所以走云开发的 HTTP 访问服务。
   * 约定：POST 到 cloudUrl，body 为 { method, path, body, headers }，
   * 云函数返回 { statusCode, body }，这里把它翻译成和本地模式一样的 resolve/reject。
   */
  function cloudRequest(method, path, body, headers) {
    if (!API_CONFIG.cloudUrl) {
      return Promise.reject(new Error('未配置云函数地址：请填写 API_CONFIG.cloudUrl'));
    }
    return fetch(API_CONFIG.cloudUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        method: method,
        path: path,
        body: body === undefined ? null : body,
        headers: headers
      })
    }).then(function (res) {
      return res.text().then(function (raw) {
        var outer = null;
        try {
          outer = JSON.parse(raw);
        } catch (err) {
          outer = null;
        }
        if (!outer || typeof outer.statusCode !== 'number') {
          throw new Error('云函数返回格式异常：' + String(raw).slice(0, 140));
        }
        var status = outer.statusCode;
        if (status === 401) {
          logout('登录已失效，请重新登录');
          throw new Error('登录已失效，请重新登录');
        }
        if (status === 204) return null;
        if (status >= 200 && status < 300) return outer.body;
        var data = outer.body || {};
        var message = data.message || data.error || ('请求失败 HTTP ' + status);
        var error = new Error(message);
        error.status = status;
        error.body = data;
        throw error;
      });
    });
  }

  // ---------- 登录 / 退出 ----------

  function showLogin(message) {
    $('app-view').hidden = true;
    $('login-view').hidden = false;
    $('login-error').textContent = message || '';
    if (message) notify(message, 'error');
  }

  function showApp() {
    $('login-view').hidden = true;
    $('app-view').hidden = false;
    $('topbar-name').textContent = state.adminName || '管理员';
    switchTab(state.tab || 'stats');
  }

  function onLogin(event) {
    event.preventDefault();
    var adminId = $('login-id').value.trim();
    var adminName = $('login-name').value.trim();
    $('login-error').textContent = '';

    if (!adminId) {
      $('login-error').textContent = '请填写管理员 ID';
      return;
    }
    if (!adminName) {
      $('login-error').textContent = '请填写管理员姓名';
      return;
    }

    request('POST', '/api/admin/login', { adminId: adminId, adminName: adminName }).then(function (data) {
      state.token = (data && data.token) || '';
      state.adminName = (data && data.adminName) || adminName;
      writeStore(TOKEN_KEY, state.token);
      writeStore(NAME_KEY, state.adminName);
      showApp();
      notify('登录成功，欢迎 ' + state.adminName, 'success');
    }).catch(function (error) {
      var body = error.body || {};
      var fieldText = body.fields ? Object.keys(body.fields).map(function (key) {
        return body.fields[key];
      }).join('；') : '';
      $('login-error').textContent = fieldText || error.message || '登录失败，请重试';
    });
  }

  function logout(message) {
    state.token = '';
    state.adminName = '';
    clearStore(TOKEN_KEY);
    clearStore(NAME_KEY);
    showLogin(message || '');
  }

  // ---------- 标签页 ----------

  function switchTab(name) {
    state.tab = name;
    state.currentTab = name;
    var tabs = document.querySelectorAll('.tab');
    for (var i = 0; i < tabs.length; i += 1) {
      tabs[i].classList.toggle('is-active', tabs[i].getAttribute('data-tab') === name);
    }
    var panels = document.querySelectorAll('.panel');
    for (var j = 0; j < panels.length; j += 1) {
      panels[j].hidden = panels[j].getAttribute('data-panel') !== name;
    }
    var loader = TAB_LOADERS[name];
    if (loader) loader();
  }

  // ---------- 各个列表 ----------

  function loadStats() {
    request('GET', '/api/admin/stats').then(function (data) {
      var stats = data || {};
      var rows = [
        { label: '商品数', value: Number(stats.items) || 0 },
        { label: '评论数', value: Number(stats.comments) || 0 },
        { label: '举报数', value: Number(stats.reports) || 0 },
        { label: '待处理举报', value: Number(stats.pendingReports) || 0 },
        { label: '评价数', value: Number(stats.ratings) || 0 },
        { label: '平均评分', value: Number(stats.averageRating) || 0 }
      ];
      $('stat-grid').innerHTML = rows.map(function (row) {
        return '<div class="stat"><span class="stat-num">' + text(row.value) +
          '</span><span class="stat-label">' + text(row.label) + '</span></div>';
      }).join('');
    }).catch(function (error) {
      notify('概览加载失败：' + error.message, 'error');
    });
  }

  var reportsCache = [];

  function loadReports() {
    request('GET', '/api/admin/reports').then(function (data) {
      var reports = (data && data.reports) || [];
      reportsCache = reports;
      var body = $('reports-body');
      if (!reports.length) {
        body.innerHTML = '<tr><td class="empty-row" colspan="8">暂无数据</td></tr>';
        return;
      }
      body.innerHTML = reports.map(function (report) {
        var handled = report.status === 'handled';
        var verdictText = '';
        if (handled) {
          var vmap = { valid: ['属实', 'tag-danger'], invalid: ['不属实', 'tag-ok'], insufficient: ['证据不足', 'tag-warn'] };
          var v = vmap[report.verdict] || ['已处理', 'tag-handled'];
          verdictText = '<span class="tag ' + v[1] + '">' + v[0] + '</span>';
        }
        var statusTag = handled
          ? '<span class="tag tag-handled">已处理</span>'
          : '<span class="tag tag-pending">待处理</span>';
        var detail = report.detail ? '<span class="cell-sub">' + text(report.detail) + '</span>' : '';
        var handler = handled && report.handledBy ? '<span class="cell-sub">处理人：' + text(report.handledBy) + '</span>' : '';
        var note = handled && report.note ? '<span class="cell-sub">理由：' + text(report.note) + '</span>' : '';

        // 举报人历史：有效率低于 20% 且累计 5 次以上，标为低可信
        var rs = report.reporterStats || { total: 0, valid: 0, rate: -1, suspicious: false };
        var reporterCell = text(report.reporterName || report.reporterId);
        if (rs.total) {
          reporterCell += '<span class="cell-sub">举报 ' + rs.total + ' 次 · 有效 ' + rs.valid + ' 次' +
            (rs.rate >= 0 ? ' · ' + rs.rate + '%' : '') + '</span>';
        }
        var profile = [];
        if (rs.registeredDays >= 0) profile.push('注册 ' + rs.registeredDays + ' 天');
        if (typeof rs.dealCount === 'number') profile.push('成交 ' + rs.dealCount + ' 笔');
        if (profile.length) reporterCell += '<span class="cell-sub">' + profile.join(' · ') + '</span>';
        if (rs.banned) reporterCell += '<span class="tag tag-danger">已封禁</span>';
        if (rs.suspicious) reporterCell += '<span class="tag tag-warn">低可信</span>';

        // 同案：同一件商品被举报几次
        var same = Number(report.sameItemCount) || 1;
        var sameCell = same > 1
          ? '<span class="tag tag-danger">' + same + ' 人举报</span>'
          : '<span class="cell-sub">1 人</span>';

        // 被举报人历史
        var ts = report.targetStats || { total: 0, valid: 0 };
        var targetCell = text(report.targetName || ts.sellerName || '—');
        if (ts.total) {
          targetCell += '<span class="cell-sub">被举报 ' + ts.total + ' 次 · 有效 ' + ts.valid + ' 次</span>';
        }
        if (ts.takenDownBefore) targetCell += '<span class="tag tag-warn">有前科</span>';

        return '<tr>' +
          '<td class="cell-title">' + text(report.itemTitle || report.itemId) + detail + '</td>' +
          '<td>' + reporterCell + '</td>' +
          '<td>' + text(report.reason) + '</td>' +
          '<td>' + sameCell + '</td>' +
          '<td>' + targetCell + '</td>' +
          '<td class="cell-time">' + text(fmtTime(report.createdAt)) + '</td>' +
          '<td>' + statusTag + verdictText + handler + note + '</td>' +
          '<td class="col-actions">' +
            '<button class="btn btn-ghost btn-sm" type="button" data-action="view-report" data-id="' + text(report.id) + '">详情</button> ' +
            '<button class="btn btn-ghost btn-sm" type="button" data-action="off-item" data-id="' + text(report.itemId) + '">强制下架</button> ' +
            (handled
              ? '<button class="btn btn-ghost btn-sm" type="button" disabled>已处理</button>'
              : '<button class="btn btn-primary btn-sm" type="button" data-action="handle-report" data-id="' + text(report.id) + '">处理</button>') +
          '</td>' +
        '</tr>';
      }).join('');
    }).catch(function (error) {
      $('reports-body').innerHTML = '<tr><td class="empty-row" colspan="8">' + text(error.message) + '</td></tr>';
      notify('举报列表加载失败：' + error.message, 'error');
    });
  }

  function findReport(id) {
    for (var i = 0; i < reportsCache.length; i += 1) {
      if (reportsCache[i].id === id) return reportsCache[i];
    }
    return null;
  }

  var STATUS_TEXT = { on: '在售', off: '已下架', sold: '已售出' };

  // ---------- B：举报详情抽屉 ----------
  function openReportDetail(reportId) {
    var r = findReport(reportId);
    if (!r) return;
    var snap = r.itemSnapshot;
    var rs = r.reporterStats || { total: 0, valid: 0, rate: -1 };
    var ts = r.targetStats || { total: 0, valid: 0 };

    var html = '';
    html += '<div class="detail-block">';
    html += '<h4 class="detail-h4">商品快照</h4>';
    if (snap) {
      html += '<div class="snap">';
      html += '<div class="snap-cover" style="background:' + text(snap.coverColor || '#f1f5f9') + '">' +
        (snap.coverImage ? '<img class="snap-img" src="' + text(snap.coverImage) + '" alt="" />' : '<span class="snap-char">' + text((snap.title || '物').slice(0, 1)) + '</span>') +
        '</div>';
      html += '<div class="snap-body">';
      html += '<div class="snap-title">' + text(snap.title) + '</div>';
      html += '<div class="snap-line">¥' + text(snap.price) + '　' + text(snap.condition || '') + '　' + text(snap.campus || '') + '</div>';
      html += '<div class="snap-line">状态：' + text(STATUS_TEXT[snap.status] || snap.status) + '</div>';
      html += '<div class="snap-desc">' + text(snap.desc || '（无描述）') + '</div>';
      html += '</div></div>';
    } else {
      html += '<p class="detail-muted">商品数据已不存在（可能已被删除）</p>';
    }
    html += '</div>';

    html += '<div class="detail-block">';
    html += '<h4 class="detail-h4">举报内容</h4>';
    html += '<div class="detail-row"><span class="detail-key">举报人</span><span>' + text(r.reporterName || r.reporterId) + '</span></div>';
    html += '<div class="detail-row"><span class="detail-key">原因</span><span>' + text(r.reason) + '</span></div>';
    html += '<div class="detail-row"><span class="detail-key">补充说明</span><span>' + text(r.detail || '（未填写）') + '</span></div>';
    var imgs = r.images || [];
    html += '<div class="detail-row"><span class="detail-key">证据图</span><span>' +
      (imgs.length ? imgs.map(function (u, i) {
        return '<img class="evidence" src="' + text(u) + '" data-evidence="' + i + '" data-src="' + text(u) + '" alt="证据' + (i + 1) + '" />';
      }).join('') : '（未上传）') + '</span></div>';
    html += '</div>';

    html += '<div class="detail-block">';
    html += '<h4 class="detail-h4">举报人历史</h4>';
    html += '<div class="detail-row"><span class="detail-key">累计举报</span><span>' + rs.total + ' 次</span></div>';
    html += '<div class="detail-row"><span class="detail-key">判定属实</span><span>' + rs.valid + ' 次</span></div>';
    html += '<div class="detail-row"><span class="detail-key">有效率</span><span>' + (rs.rate >= 0 ? rs.rate + '%' : '无历史') +
      (rs.suspicious ? ' <span class="tag tag-warn">低可信</span>' : '') + '</span></div>';
    html += '<div class="detail-row"><span class="detail-key">注册天数</span><span>' + (rs.registeredDays >= 0 ? rs.registeredDays + ' 天' : '未知') + '</span></div>';
    html += '<div class="detail-row"><span class="detail-key">成交笔数</span><span>' + (typeof rs.dealCount === 'number' ? rs.dealCount + ' 笔' : '未知') + '</span></div>';
    html += '<div class="detail-row"><span class="detail-key">当前状态</span><span>' + (rs.banned ? '<span class="tag tag-danger">已封禁</span>' : '正常') + '</span></div>';
    html += '</div>';

    html += '<div class="detail-block">';
    html += '<h4 class="detail-h4">被举报人历史</h4>';
    html += '<div class="detail-row"><span class="detail-key">卖家</span><span>' + text(ts.sellerName || r.targetName || '—') + '</span></div>';
    html += '<div class="detail-row"><span class="detail-key">累计被举报</span><span>' + ts.total + ' 次</span></div>';
    html += '<div class="detail-row"><span class="detail-key">判定属实</span><span>' + ts.valid + ' 次</span></div>';
    html += '<div class="detail-row"><span class="detail-key">是否曾被下架</span><span>' + (ts.takenDownBefore ? '是' : '否') + '</span></div>';
    html += '</div>';

    html += '<div class="detail-block">';
    html += '<h4 class="detail-h4">同案</h4>';
    html += '<p class="detail-muted">该商品共有 ' + (r.sameItemCount || 1) + ' 条举报</p>';
    html += '</div>';

    if (r.status === 'handled') {
      var vmap2 = { valid: '属实', invalid: '不属实', insufficient: '证据不足' };
      html += '<div class="detail-block">';
      html += '<h4 class="detail-h4">处理记录</h4>';
      html += '<div class="detail-row"><span class="detail-key">结论</span><span>' + text(vmap2[r.verdict] || '—') + '</span></div>';
      html += '<div class="detail-row"><span class="detail-key">理由</span><span>' + text(r.note || '—') + '</span></div>';
      html += '<div class="detail-row"><span class="detail-key">处理人</span><span>' + text(r.handledBy || '—') + '</span></div>';
      html += '<div class="detail-row"><span class="detail-key">处理时间</span><span>' + text(fmtTime(r.handledAt)) + '</span></div>';
      html += '</div>';
    }

    $('report-detail-body').innerHTML = html;
    $('report-detail').hidden = false;
    $('report-detail-mask').hidden = false;
  }

  function closeReportDetail() {
    $('report-detail').hidden = true;
    $('report-detail-mask').hidden = true;
  }

  // ---------- C：处理表单，结论与理由必填 ----------
  var handlingId = '';

  function openReportHandle(reportId) {
    var r = findReport(reportId);
    if (!r) return;
    handlingId = reportId;
    var html = '';
    html += '<p class="modal-tip">' + text(r.itemTitle || r.itemId) + ' · ' + text(r.reason) + '</p>';
    html += '<div class="verdict-list">';
    html += '<label class="verdict"><input type="radio" name="verdict" value="valid" /> <span>属实，商品需下架</span></label>';
    html += '<label class="verdict"><input type="radio" name="verdict" value="invalid" /> <span>不属实，驳回</span></label>';
    html += '<label class="verdict"><input type="radio" name="verdict" value="insufficient" /> <span>证据不足，要求补充</span></label>';
    html += '</div>';
    var sameCount = Number(r.sameItemCount) || 1;
    if (sameCount > 1) {
      html += '<label class="verdict"><input type="checkbox" id="handle-batch" checked /> <span>同时处理该商品的其他举报（共 ' + sameCount + ' 条）</span></label>';
    }
    html += '<textarea class="modal-textarea" id="handle-note" maxlength="200" placeholder="判定理由（必填，会记录在案）"></textarea>';
    $('report-handle-body').innerHTML = html;
    $('report-handle').hidden = false;
    $('report-handle-mask').hidden = false;
  }

  function closeReportHandle() {
    $('report-handle').hidden = true;
    $('report-handle-mask').hidden = true;
    handlingId = '';
  }

  function submitReportHandle() {
    if (!handlingId) return;
    var checked = document.querySelector('input[name="verdict"]:checked');
    var noteEl = $('handle-note');
    var note = noteEl ? String(noteEl.value || '').trim() : '';
    if (!checked) { notify('请先选择处理结论', 'error'); return; }
    if (!note) { notify('请填写判定理由', 'error'); return; }

    var id = handlingId;
    var batchEl = $('handle-batch');
    request('PATCH', '/api/reports/' + encodeURIComponent(id), {
      status: 'handled',
      verdict: checked.value,
      note: note,
      alsoSameItem: !!(batchEl && batchEl.checked)
    }).then(function () {
      notify('处理完成，已记录结论与理由', 'success');
      closeReportHandle();
      closeReportDetail();
      reloadCurrent();
    }).catch(function (error) {
      notify('处理失败：' + error.message, 'error');
    });
  }

  // ---------- 评论管理 ----------
  function loadComments() {
    request('GET', '/api/comments').then(function (data) {
      var list = (data && data.comments) || [];
      var body = $('comments-body');
      if (!list.length) {
        body.innerHTML = '<tr><td class="empty-row" colspan="5">暂无数据</td></tr>';
        return;
      }
      body.innerHTML = list.map(function (one) {
        return '<tr>' +
          '<td class="cell-title">' + text(one.itemTitle || one.itemId) + '</td>' +
          '<td>' + text(one.userName || one.userId) + '</td>' +
          '<td class="cell-text">' + text(one.text) +
            (one.spamWarning ? '<span class="cell-sub"><span class="tag tag-danger">疑似刷屏 ' + one.sameUserBurst + ' 条/小时</span></span>' : '') +
            (one.hasContact ? '<span class="cell-sub"><span class="tag tag-warn">含联系方式</span></span>' : '') +
          '</td>' +
          '<td class="cell-time">' + text(fmtTime(one.createdAt)) + '</td>' +
          '<td class="col-actions">' +
            '<button class="btn btn-ghost btn-sm" type="button" data-action="del-comment" data-id="' + text(one.id) + '">删除</button>' +
          '</td>' +
        '</tr>';
      }).join('');
    }).catch(function (error) {
      $('comments-body').innerHTML = '<tr><td class="empty-row" colspan="5">' + text(error.message) + '</td></tr>';
      notify('评论列表加载失败：' + error.message, 'error');
    });
  }

  // ---------- 评价管理 ----------
  function loadRatings() {
    request('GET', '/api/ratings').then(function (data) {
      var list = (data && data.ratings) || [];
      var body = $('ratings-body');
      if (!list.length) {
        body.innerHTML = '<tr><td class="empty-row" colspan="7">暂无数据</td></tr>';
        return;
      }
      body.innerHTML = list.map(function (one) {
        return '<tr>' +
          '<td class="cell-title">' + text(one.itemTitle || one.itemId) + '</td>' +
          '<td>' + text(one.fromName || one.fromUserId) + '</td>' +
          '<td>' + text(one.toName || one.toUserId) + '</td>' +
          '<td class="cell-stars">' + stars(one.score) + '</td>' +
          '<td class="cell-text">' + text(one.comment || '—') +
            (one.mutualSuspect ? '<span class="cell-sub"><span class="tag tag-danger">疑似互刷</span></span>' : '') +
            (one.emptyFiveStarBurst ? '<span class="cell-sub"><span class="tag tag-warn">24h 内集中 5 条空评语</span></span>' : '') +
            (one.lowStarRatio >= 50 ? '<span class="cell-sub"><span class="tag tag-warn">差评占比 ' + one.lowStarRatio + '%</span></span>' : '') +
          '</td>' +
          '<td class="cell-time">' + text(fmtTime(one.createdAt)) + '</td>' +
          '<td class="col-actions">' +
            '<button class="btn btn-ghost btn-sm" type="button" data-action="del-rating" data-id="' + text(one.id) + '">删除</button>' +
          '</td>' +
        '</tr>';
      }).join('');
    }).catch(function (error) {
      $('ratings-body').innerHTML = '<tr><td class="empty-row" colspan="7">' + text(error.message) + '</td></tr>';
      notify('评价列表加载失败：' + error.message, 'error');
    });
  }

  // ---------- 商品管理 ----------
  var STATUS_LABEL = { on: '在售', off: '已下架', sold: '已售出' };

  function loadItems() {
    request('GET', '/api/admin/items').then(function (data) {
      var list = (data && data.items) || [];
      var body = $('items-body');
      if (!list.length) {
        body.innerHTML = '<tr><td class="empty-row" colspan="5">暂无数据</td></tr>';
        return;
      }
      body.innerHTML = list.map(function (one) {
        var off = one.status === 'off';
        var flags = '';
        if (one.reportedTimes >= 3) flags += '<span class="tag tag-danger">被举报 ' + one.reportedTimes + ' 次</span>';
        else if (one.reportedTimes > 0) flags += '<span class="tag tag-warn">被举报 ' + one.reportedTimes + ' 次</span>';
        if (one.sellerPriors) flags += '<span class="tag tag-warn">卖家有前科</span>';
        if (one.priceSuspicious) flags += '<span class="tag tag-warn">价格可疑</span>';
        if (one.descShort) flags += '<span class="tag tag-warn">描述过短</span>';
        if (one.listedDays > 60) flags += '<span class="tag tag-warn">挂了 ' + one.listedDays + ' 天</span>';
        if (one.viewsVsFav) flags += '<span class="tag tag-warn">高浏览无收藏</span>';
        return '<tr>' +
          '<td class="cell-title">' + text(one.title) + (flags ? '<span class="cell-sub">' + flags + '</span>' : '') + '</td>' +
          '<td>' + text(one.sellerName || one.sellerId) + '</td>' +
          '<td>¥' + text(one.price) + '</td>' +
          '<td>' + text(STATUS_LABEL[one.status] || one.status) + '</td>' +
          '<td class="col-actions">' +
            (off
              ? '<button class="btn btn-ghost btn-sm" type="button" data-action="on-item" data-id="' + text(one.id) + '">恢复上架</button>'
              : '<button class="btn btn-ghost btn-sm" type="button" data-action="off-item" data-id="' + text(one.id) + '">强制下架</button>') +
          '</td>' +
        '</tr>';
      }).join('');
    }).catch(function (error) {
      $('items-body').innerHTML = '<tr><td class="empty-row" colspan="5">' + text(error.message) + '</td></tr>';
      notify('商品列表加载失败：' + error.message, 'error');
    });
  }

  function forceOff(itemId) {
    if (!itemId) return;
    if (!window.confirm('确定强制下架该商品吗？下架后首页不再显示。')) return;
    request('PATCH', '/api/items/' + encodeURIComponent(itemId), { status: 'off' }).then(function () {
      notify('商品已下架', 'success');
      reloadCurrent();
    }).catch(function (error) {
      // 商品可能只存在于小程序本地：这时提示管理员去小程序端操作，举报仍可标记处理
      notify('该商品数据不在服务端，请在小程序端下架；本条举报仍可标记为已处理。', 'error');
      void error;
    });
  }

  function forceOn(itemId) {
    if (!itemId) return;
    request('PATCH', '/api/items/' + encodeURIComponent(itemId), { status: 'on' }).then(function () {
      notify('商品已恢复上架', 'success');
      reloadCurrent();
    }).catch(function (error) {
      notify('恢复失败：' + error.message, 'error');
    });
  }

  // ---------- 用户管理 ----------
  function loadUsers() {
    request('GET', '/api/admin/users').then(function (data) {
      var list = (data && data.users) || [];
      var body = $('users-body');
      if (!list.length) {
        body.innerHTML = '<tr><td class="empty-row" colspan="6">暂无数据</td></tr>';
        return;
      }
      body.innerHTML = list.map(function (one) {
        var banned = !!one.bannedUntil && one.bannedUntil > Date.now();
        var reportBlocked = Number(one.reportBannedUntil) > Date.now();
        var status = banned
          ? '<span class="tag tag-danger">已封禁</span><span class="cell-sub">解封：' + text(fmtTime(one.bannedUntil)) + '</span>'
          : '<span class="tag tag-ok">正常</span>';
        if (reportBlocked) status += '<span class="cell-sub"><span class="tag tag-warn">举报已限制</span></span>';

        var flags = '';
        if (one.consecutiveInvalid) flags += '<span class="tag tag-danger">连续 3 次不属实</span>';
        else if (one.lowCredibility) flags += '<span class="tag tag-warn">低可信</span>';
        if (one.zeroDealReporter) flags += '<span class="tag tag-warn">零成交高频举报</span>';
        if (one.newbieReporter) flags += '<span class="tag tag-warn">新号</span>';

        var reportInfo = '举报 ' + (one.reportTotal || 0) + ' 次 · 属实 ' + (one.reportValid || 0) + ' 次' +
          (one.reportRate >= 0 ? ' · ' + one.reportRate + '%' : '');

        return '<tr>' +
          '<td class="cell-title">' + text(one.studentId || one.id) + (flags ? '<span class="cell-sub">' + flags + '</span>' : '') + '</td>' +
          '<td>' + text(one.nickname) + '<span class="cell-sub">' + reportInfo + '</span></td>' +
          '<td>' + text(one.campus || '—') + '</td>' +
          '<td>' + text(one.itemCount || 0) + '</td>' +
          '<td>' + status + '</td>' +
          '<td class="col-actions">' +
            (banned
              ? '<button class="btn btn-ghost btn-sm" type="button" data-action="unban-user" data-id="' + text(one.id) + '">解封</button>'
              : '<button class="btn btn-ghost btn-sm" type="button" data-action="ban-user" data-id="' + text(one.id) + '">封禁</button>') +
            (reportBlocked
              ? ' <button class="btn btn-ghost btn-sm" type="button" data-action="unlimit-report" data-id="' + text(one.id) + '">解除限制</button>'
              : ' <button class="btn btn-ghost btn-sm" type="button" data-action="limit-report" data-id="' + text(one.id) + '">限制举报</button>') +
          '</td>' +
        '</tr>';
      }).join('');
    }).catch(function (error) {
      $('users-body').innerHTML = '<tr><td class="empty-row" colspan="6">' + text(error.message) + '</td></tr>';
      notify('用户列表加载失败：' + error.message, 'error');
    });
  }

  function banUser(userId) {
    if (!userId) return;
    var sel = $('ban-days');
    var days = sel ? Number(sel.value) || 7 : 7;
    if (!window.confirm('确定封禁该用户 ' + days + ' 天吗？封禁后该账号无法浏览和使用小程序。')) return;
    request('POST', '/api/admin/users/' + encodeURIComponent(userId) + '/ban', { days: days }).then(function () {
      notify('已封禁 ' + days + ' 天', 'success');
      reloadCurrent();
    }).catch(function (error) {
      notify('封禁失败：' + error.message, 'error');
    });
  }

  function limitReport(userId) {
    if (!userId) return;
    if (!window.confirm('限制该用户举报 7 天？期间无法提交新举报。')) return;
    request('POST', '/api/admin/users/' + encodeURIComponent(userId) + '/report-limit', { days: 7 }).then(function () {
      notify('已限制举报 7 天', 'success');
      reloadCurrent();
    }).catch(function (error) { notify('限制失败：' + error.message, 'error'); });
  }

  function unlimitReport(userId) {
    if (!userId) return;
    request('POST', '/api/admin/users/' + encodeURIComponent(userId) + '/report-limit', { days: 0 }).then(function () {
      notify('已解除举报限制', 'success');
      reloadCurrent();
    }).catch(function (error) { notify('解除失败：' + error.message, 'error'); });
  }

  function unbanUser(userId) {
    if (!userId) return;
    request('POST', '/api/admin/users/' + encodeURIComponent(userId) + '/ban', { days: 0 }).then(function () {
      notify('已解封', 'success');
      reloadCurrent();
    }).catch(function (error) {
      notify('解封失败：' + error.message, 'error');
    });
  }

  function handleReport(reportId) {
    openReportHandle(reportId);
  }

  function deleteComment(commentId) {
    if (!commentId) return;
    if (!window.confirm('确定删除这条评论吗？删除后小程序端不再显示。')) return;
    request('DELETE', '/api/comments/' + encodeURIComponent(commentId)).then(function () {
      notify('评论已删除', 'success');
      reloadCurrent();
    }).catch(function (error) {
      notify('删除失败：' + error.message, 'error');
    });
  }

  function deleteRating(ratingId) {
    if (!ratingId) return;
    if (!window.confirm('确定删除这条评价吗？删除后该用户的平均分会重新计算。')) return;
    request('DELETE', '/api/ratings/' + encodeURIComponent(ratingId)).then(function () {
      notify('评价已删除', 'success');
      reloadCurrent();
    }).catch(function (error) {
      notify('删除失败：' + error.message, 'error');
    });
  }

  function reloadCurrent() {
    var loader = TAB_LOADERS[state.currentTab];
    if (loader) loader();
  }

  // ---------- 事件绑定 ----------

  function bindEvents() {
    $('login-form').addEventListener('submit', onLogin);
    $('logout-btn').addEventListener('click', function () {
      logout('');
      notify('已退出登录');
    });

    $('tabs').addEventListener('click', function (event) {
      var button = event.target.closest('.tab');
      if (button) switchTab(button.getAttribute('data-tab'));
    });

    // 举报详情抽屉与处理弹窗：关闭按钮与遮罩都挂在 body 上，用 document 委托
    document.addEventListener('click', function (event) {
      var evidence = event.target.closest('[data-evidence]');
      if (evidence) { window.open(evidence.getAttribute('data-src'), '_blank'); return; }
      if (event.target.closest('[data-close-detail]')) { closeReportDetail(); return; }
      if (event.target.closest('[data-close-handle]')) { closeReportHandle(); return; }
    });

    document.querySelector('.main').addEventListener('click', function (event) {
      var refresh = event.target.closest('[data-refresh]');
      if (refresh) {
        var loader = TAB_LOADERS[refresh.getAttribute('data-refresh')];
        if (loader) loader();
        return;
      }
      var action = event.target.closest('[data-action]');
      if (!action) return;
      var id = action.getAttribute('data-id');
      var name = action.getAttribute('data-action');
      if (name === 'view-report') openReportDetail(id);
      else if (name === 'off-item') forceOff(id);
      else if (name === 'on-item') forceOn(id);
      else if (name === 'ban-user') banUser(id);
      else if (name === 'limit-report') limitReport(id);
      else if (name === 'unlimit-report') unlimitReport(id);
      else if (name === 'unban-user') unbanUser(id);
      else if (name === 'handle-report') handleReport(id);
      else if (name === 'del-comment') deleteComment(id);
      else if (name === 'del-rating') deleteRating(id);
    });
  }

  document.addEventListener('DOMContentLoaded', function () {
    var submit = $('report-handle-submit');
    if (submit) submit.addEventListener('click', submitReportHandle);
  });

  // ---------- 启动 ----------

  function boot() {
    bindEvents();
    if (state.token) {
      showApp();
    } else {
      showLogin('');
    }
  }

  boot();
})();
