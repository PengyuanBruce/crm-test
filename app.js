/* ============================================================================
   客户管理 CRM · 前端逻辑
   架构：零构建静态页 + supabase-js(CDN)
   数据：所有写操作走数据库 RPC，前端不做权限判断（只做展示层收敛）
   ========================================================================== */

(function () {
  'use strict';

  /* ---------------------------------------------------------------- 基础 */
  var $ = function (id) { return document.getElementById(id); };
  var cfg = window.APP_CONFIG || {};
  var SUPABASE_URL = String(cfg.SUPABASE_URL || '').trim();
  var SUPABASE_KEY = String(cfg.SUPABASE_ANON_KEY || '').trim();

  var boot = $('boot');
  var loginScreen = $('login-screen');
  var appScreen = $('app-screen');
  var viewEl = $('view');
  var modalRoot = $('modal-root');
  var toastRoot = $('toast-root');

  var db = null;
  var me = null;              // { id, display_name, role, quota }
  var isAdmin = false;
  var currentView = 'mine';
  var seq = 0;                // 请求序号，防串结果

  var quotaUsed = 0;
  var pendingFocus = null;

  var mineState = { page: 0, size: 20, total: 0, kw: '', field: 'all' };
  var poolState = { page: 0, size: 20, total: 0, kw: '', field: 'all' };
  var binState  = { page: 0, size: 20, total: 0, kw: '' };
  var allState  = { page: 0, size: 20, total: 0, kw: '', field: 'all' };
  var dashState = { from: isoDate(daysAgo(6)), to: isoDate(new Date()) };

  /* ---------------------------------------------------------------- 工具 */
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function pad(n) { return n < 10 ? '0' + n : '' + n; }

  function daysAgo(n) {
    var d = new Date();
    d.setDate(d.getDate() - n);
    return d;
  }

  function isoDate(d) {
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }

  function fmtDate(v) {
    if (!v) return '';
    var d = new Date(v);
    if (isNaN(d.getTime())) return '';
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }

  function fmtDT(v) {
    if (!v) return '';
    var d = new Date(v);
    if (isNaN(d.getTime())) return '';
    return fmtDate(v) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  function ago(v) {
    if (!v) return '—';
    var d = new Date(v);
    var mins = Math.floor((Date.now() - d.getTime()) / 60000);
    if (mins < 1) return '刚刚';
    if (mins < 60) return mins + ' 分钟前';
    var hrs = Math.floor(mins / 60);
    if (hrs < 24) return hrs + ' 小时前';
    var days = Math.floor(hrs / 24);
    if (days < 31) return days + ' 天前';
    return fmtDate(v);
  }

  function webHref(raw) {
    var s = String(raw || '').trim();
    if (!s) return '';
    return /^https?:\/\//i.test(s) ? s : 'https://' + s.replace(/^\/+/, '');
  }

  function toast(msg, kind) {
    var el = document.createElement('div');
    el.className = 'toast' + (kind ? ' ' + kind : '');
    el.textContent = msg;
    toastRoot.appendChild(el);
    setTimeout(function () {
      el.style.transition = 'opacity .2s';
      el.style.opacity = '0';
      setTimeout(function () { el.remove(); }, 220);
    }, 2600);
  }

  function friendly(err) {
    if (!err) return '操作失败';
    var m = String(err.message || err.error_description || err);
    if (/duplicate key|23505/i.test(m)) return '电话或邮箱与已有客户重复';
    if (/row-level security/i.test(m)) return '没有权限执行该操作';
    if (/JWT|Invalid claim|not authenticated/i.test(m)) return '登录已过期，请重新登录';
    if (/Failed to send a request|Failed to fetch|NetworkError/i.test(m)) return '网络请求失败，检查网络或 Supabase 项目状态';
    return m;
  }

  function errMsg(err) {
    if (err && err.message) return err.message;
    if (err && err.error_description) return err.error_description;
    return String(err);
  }

  /* ---------------------------------------------------------------- 弹窗 */
  // 第二个参数既支持裸回调 openModal(html, fn)，也支持 openModal(html, { onMount: fn })
  function openModal(html, opts) {
    var onMount = typeof opts === 'function' ? opts : (opts && opts.onMount);

    modalRoot.innerHTML = html;
    modalRoot.hidden = false;
    document.body.style.overflow = 'hidden';
    modalRoot.querySelectorAll('[data-close]').forEach(function (b) {
      b.addEventListener('click', closeModal);
    });
    if (onMount) onMount(modalRoot);
  }

  function closeModal() {
    modalRoot.hidden = true;
    modalRoot.innerHTML = '';
    document.body.style.overflow = '';
  }

  /* 弹窗表单统一接线：
     1) form 上写 onsubmit="return false"，从根上挡住浏览器原生提交（页面刷新）
     2) 提交按钮用 type="button"，点击与回车都走同一个 handler       */
  function wireForm(root, formId, btnId, handler) {
    var form = root.querySelector('#' + formId);
    var btn = root.querySelector('#' + btnId);
    if (form) {
      form.addEventListener('submit', function (e) {
        e.preventDefault();
        e.stopPropagation();
        handler();
      });
    }
    if (btn) {
      btn.addEventListener('click', function (e) {
        e.preventDefault();
        handler();
      });
    }
  }

  modalRoot.addEventListener('click', function (e) {
    if (e.target === modalRoot) closeModal();
  });

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && !modalRoot.hidden) closeModal();
  });

  /* ---------------------------------------------------------------- 启动 */
  var notConfigured = !SUPABASE_URL || !SUPABASE_KEY ||
    SUPABASE_URL.indexOf('YOUR-PROJECT') !== -1 || SUPABASE_KEY.indexOf('YOUR-ANON') !== -1;

  if (notConfigured) {
    boot.textContent = '还没配置 Supabase：打开 config.js 填入 Project URL 和 anon key。';
    return;
  }
  if (!window.supabase || !window.supabase.createClient) {
    boot.textContent = 'supabase-js 加载失败，检查网络或 CDN 是否被拦截。';
    return;
  }

  db = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY);

  function showLogin(msg) {
    appScreen.hidden = true;
    loginScreen.hidden = false;
    boot.hidden = true;
    me = null;
    isAdmin = false;
    setLoginMsg(msg || '');
    $('l-password').value = '';
    setTimeout(function () { $('l-password').focus(); }, 30);
  }

  function showApp() {
    boot.hidden = true;
    loginScreen.hidden = true;
    appScreen.hidden = false;
  }

  function setLoginMsg(text, kind) {
    var el = $('login-msg');
    el.textContent = text || '';
    el.className = 'msg' + (kind ? ' ' + kind : '');
  }

  async function bootSession() {
    try {
      var res = await db.auth.getSession();
      var session = res && res.data && res.data.session;
      if (!session) { showLogin(); return; }
      await enterApp(session);
    } catch (err) {
      showLogin('初始化失败：' + errMsg(err), 'err');
    }
  }

  async function enterApp(session) {
    var uid = session.user.id;
    var r = await db.from('profiles')
      .select('id,display_name,role,quota,active')
      .eq('id', uid).maybeSingle();

    if (r.error) { showLogin('读取账号资料失败：' + friendly(r.error), 'err'); return; }
    if (!r.data) {
      showLogin('账号档案不存在。请联系管理员在团队账号页重建该账号。', 'err');
      return;
    }
    if (!r.data.active) {
      await db.auth.signOut();
      showLogin('该账号已被停用，请联系管理员。', 'err');
      return;
    }

    me = r.data;
    isAdmin = me.role === 'admin';

    $('me-name').textContent = me.display_name || '未命名';
    $('me-role').textContent = (isAdmin ? '管理员' : '业务员') + ' · ' + me.quota + ' 库容';
    $('nav-mine-count').textContent = '';

    var navAdmin = document.querySelectorAll('#nav [data-view="dashboard"], #nav [data-view="all"], #nav [data-view="recycle"], #nav [data-view="team"]');
    navAdmin.forEach(function (el) { el.hidden = !isAdmin; });

    showApp();
    go(isAdmin ? 'dashboard' : 'mine');
  }

  /* ---------------------------------------------------------------- 导航 */
  var TITLES = {
    dashboard: ['数据看板', '按人按天统计新增、拜访、电话与上门'],
    mine:      ['我的私海', ''],
    pool:      ['公海', '无人跟进的客户，先捡先得'],
    all:       ['全部客户', '全团队的私海与公海客户'],
    recycle:   ['回收站', '管理员删除的客户，可恢复'],
    team:      ['团队账号', '新建账号、调整库容与权限']
  };

  function go(view) {
    currentView = view;
    document.querySelectorAll('.nav-item').forEach(function (b) {
      b.classList.toggle('active', b.dataset.view === view);
    });
    $('page-title').textContent = TITLES[view][0];
    $('page-sub').textContent = TITLES[view][1] || '';
    viewEl.innerHTML = '<div class="empty">加载中…</div>';
    renderTopbar();
    render();
  }

  document.querySelectorAll('.nav-item').forEach(function (b) {
    b.addEventListener('click', function () { go(b.dataset.view); });
  });

  function renderTopbar() {
    var box = $('topbar-actions');
    box.innerHTML = '';
    if (currentView === 'mine' || currentView === 'pool' || currentView === 'all') {
      box.innerHTML =
        '<button class="btn" id="tb-import">批量导入</button>' +
        '<button class="btn btn-primary" id="tb-add">+ 新增客户</button>';
      $('tb-import').addEventListener('click', function () { bulkImport(); });
      $('tb-add').addEventListener('click', function () { customerForm({ mode: 'create' }); });
    } else if (currentView === 'team') {
      box.innerHTML = '<button class="btn btn-primary" id="tb-newuser">+ 新建账号</button>';
      $('tb-newuser').addEventListener('click', function () { userForm(); });
    }
  }

  function render() {
    if (currentView === 'mine') return renderMine();
    if (currentView === 'pool') return renderPool();
    if (currentView === 'recycle') return renderBin();
    if (currentView === 'all') return renderAll();
    if (currentView === 'team') return renderTeam();
    if (currentView === 'dashboard') return renderDashboard();
  }

  /* ---------------------------------------------------------------- 账号 */
  // 测试账号一键填入：值从页面上读，避免在 JS 里再存一份
  var fillDemoBtn = $('btn-fill-demo');
  if (fillDemoBtn) {
    fillDemoBtn.addEventListener('click', function () {
      var e = $('demo-email');
      var p = $('demo-pwd');
      if (e) $('l-email').value = e.textContent.trim();
      if (p) $('l-password').value = p.textContent.trim();
      $('l-password').focus();
    });
  }

  $('login-form').addEventListener('submit', async function (e) {
    e.preventDefault();
    var email = String($('l-email').value || '').trim();
    var pwd = $('l-password').value || '';
    if (!email) { setLoginMsg('请输入账号', 'err'); return; }
    if (!pwd) { setLoginMsg('请输入密码', 'err'); return; }

    $('btn-login').disabled = true;
    setLoginMsg('登录中…');

    try {
      var res = await db.auth.signInWithPassword({ email: email, password: pwd });
      if (res.error) {
        var m = res.error.message || '登录失败';
        if (/invalid login credentials/i.test(m)) m = '账号或密码错误';
        else if (/email not confirmed/i.test(m)) m = '账号未确认，请在 Supabase 后台确认该用户';
        setLoginMsg(m, 'err');
        return;
      }
      setLoginMsg('');
      await enterApp(res.data.session);
    } catch (err) {
      setLoginMsg('网络错误：' + errMsg(err), 'err');
    } finally {
      $('btn-login').disabled = false;
    }
  });

  $('btn-logout').addEventListener('click', async function () {
    await db.auth.signOut();
    showLogin('已退出登录');
  });

  db.auth.onAuthStateChange(function (event, session) {
    if (event === 'SIGNED_OUT' || !session) {
      if (!appScreen.hidden) showLogin();
    }
  });

  /* ---------------------------------------------------------------- 库容 */
  async function refreshQuota() {
    if (!me) return;
    var r = await db.from('customers')
      .select('id', { count: 'exact', head: true })
      .eq('status', 'private').eq('owner_id', me.id).is('deleted_at', null);
    var used = r.count == null ? 0 : r.count;
    quotaUsed = used;
    var quota = me.quota || 100;
    var pct = Math.min(100, Math.round(used / quota * 100));

    $('quota-text').textContent = used + ' / ' + quota;
    $('nav-mine-count').textContent = used;
    var fill = $('quota-fill');
    fill.style.width = pct + '%';
    fill.parentNode.classList.toggle('full', used >= quota);
    return used;
  }

  /* ================================================================
     我的私海
     ================================================================ */
  function searchBar(state, id, fields, onchange) {
    var opts = fields.map(function (f) {
      return '<option value="' + f[0] + '"' + (state.field === f[0] ? ' selected' : '') + '>' + f[1] + '</option>';
    }).join('');
    var html =
      '<div class="searchbar">' +
        (fields.length > 1 ? '<select id="' + id + '-field">' + opts + '</select>' : '') +
        '<input id="' + id + '-kw" type="search" placeholder="搜索公司名 / 产品 / 联系人 / 电话" value="' + esc(state.kw) + '">' +
      '</div>';

    setTimeout(function () {
      var input = $(id + '-kw');
      var sel = $(id + '-field');
      var timer = null;
      input.addEventListener('input', function () {
        clearTimeout(timer);
        timer = setTimeout(function () {
          state.kw = String(input.value || '').trim();
          state.page = 0;
          pendingFocus = id + '-kw';
          onchange();
        }, 260);
      });
      if (sel) {
        sel.addEventListener('change', function () {
          state.field = sel.value;
          state.page = 0;
          onchange();
        });
      }
    }, 0);

    return html;
  }

  function restoreFocus() {
    if (!pendingFocus) return;
    var el = $(pendingFocus);
    if (el) {
      el.focus();
      try { el.setSelectionRange(el.value.length, el.value.length); } catch (e) { /* ignore */ }
    }
    pendingFocus = null;
  }

  function sanitizeKw(kw) {
    return String(kw).replace(/[,()%"\\*]/g, ' ').replace(/\s+/g, ' ').trim();
  }

  function pagerHtml(state, total, id) {
    var pages = Math.max(1, Math.ceil(total / state.size));
    return '<div class="pager">' +
      '<span>共 ' + total + ' 条 · 第 ' + (state.page + 1) + ' / ' + pages + ' 页</span>' +
      '<span class="pager-btns">' +
        '<button class="btn btn-sm" id="' + id + '-prev"' + (state.page <= 0 ? ' disabled' : '') + '>上一页</button>' +
        '<button class="btn btn-sm" id="' + id + '-next"' + (state.page >= pages - 1 ? ' disabled' : '') + '>下一页</button>' +
      '</span></div>';
  }

  function bindPager(state, id, reload) {
    var prev = $(id + '-prev');
    var next = $(id + '-next');
    if (prev) prev.addEventListener('click', function () { state.page = Math.max(0, state.page - 1); reload(); });
    if (next) next.addEventListener('click', function () { state.page += 1; reload(); });
  }

  async function renderMine() {
    var mySeq = ++seq;
    viewEl.innerHTML =
      '<div class="toolbar">' +
        searchBar(mineState, 's-mine', [['all', '全部字段'], ['company_name', '公司名'], ['product', '产品'], ['kp', '联系人'], ['phone', '电话']], renderMine) +
        '<span class="spacer"></span>' +
        '<button class="btn btn-sm" id="btn-reload-mine">刷新</button>' +
      '</div>' +
      '<div id="mine-body"><div class="empty">加载中…</div></div>';
    restoreFocus();

    setTimeout(function () {
      var b = $('btn-reload-mine');
      if (b) b.addEventListener('click', renderMine);
    }, 0);

    var body = $('mine-body');
    if (!body) return;

    try {
      var from = mineState.page * mineState.size;
      var q = db.from('customers')
        .select('id,company_name,country,product,kp,phone,email,status,private_since,last_visit_at,created_at', { count: 'exact' })
        .eq('status', 'private').eq('owner_id', me.id).is('deleted_at', null);

      var kw = sanitizeKw(mineState.kw);
      if (kw) {
        if (mineState.field === 'all') {
          var p = '%' + kw + '%';
          q = q.or(['company_name', 'product', 'kp', 'phone', 'email', 'country']
            .map(function (f) { return f + '.ilike.' + p; }).join(','));
        } else {
          q = q.ilike(mineState.field, '%' + kw + '%');
        }
      }

      var r = await q.order('created_at', { ascending: false }).range(from, from + mineState.size - 1);
      if (mySeq !== seq) return;
      if (r.error) throw r.error;

      mineState.total = r.count == null ? r.data.length : r.count;
      body.innerHTML = mineTable(r.data);
      bindMineActions();
      refreshQuota();

      if (mineState.total > mineState.size) {
        body.insertAdjacentHTML('beforeend', pagerHtml(mineState, mineState.total, 'mine'));
        bindPager(mineState, 'mine', renderMine);
      }
    } catch (err) {
      if (mySeq !== seq) return;
      body.innerHTML = '<div class="banner banner-err">加载失败：' + esc(friendly(err)) + '</div>';
    }
  }

  function mineTable(rows) {
    if (!rows.length) {
      return '<div class="empty"><b>私海里还没有客户</b>' +
        (mineState.kw ? '没有匹配「' + esc(mineState.kw) + '」的客户' : '点右上角「新增客户」开始，或去公海捡入') +
        '</div>';
    }

    var trs = rows.map(function (c) {
      var st = staleInfo(c);
      return '<tr>' +
        '<td>' +
          '<div class="name" data-detail="' + c.id + '">' + esc(c.company_name) + '</div>' +
          (c.kp ? '<div class="sub">KP：' + esc(c.kp) + '</div>' : '') +
        '</td>' +
        '<td class="hide-sm">' +
          (c.country ? esc(c.country) : '<span class="dim">—</span>') +
          '<div class="sub">' + (c.product ? esc(c.product) : '—') + '</div>' +
        '</td>' +
        '<td class="hide-sm">' +
          (c.phone ? '<div>' + esc(c.phone) + '</div>' : '') +
          (c.email ? '<div class="sub">' + esc(c.email) + '</div>' : '') +
          (!c.phone && !c.email ? '<span class="dim">—</span>' : '') +
        '</td>' +
        '<td class="nowrap">' + (c.last_visit_at ? esc(ago(c.last_visit_at)) : '<span class="dim">从未拜访</span>') + '</td>' +
        '<td class="nowrap">' + st.html + '</td>' +
        '<td class="nowrap"><div class="acts">' +
          '<button class="btn btn-xs btn-primary" data-visit="' + c.id + '">记拜访</button>' +
          '<button class="btn btn-xs" data-release="' + c.id + '">开放公海</button>' +
          '<button class="btn btn-xs btn-quiet" data-edit="' + c.id + '">编辑</button>' +
        '</div></td>' +
      '</tr>';
    }).join('');

    return '<div class="tbl-wrap"><table class="tbl"><thead><tr>' +
      '<th>客户</th><th class="hide-sm">国家 / 产品</th><th class="hide-sm">联系方式</th>' +
      '<th>最近拜访</th><th>30 天状态</th><th>操作</th>' +
      '</tr></thead><tbody>' + trs + '</tbody></table></div>';
  }

  function staleInfo(c) {
    var base = new Date(c.private_since).getTime();
    if (c.last_visit_at) base = Math.max(base, new Date(c.last_visit_at).getTime());
    var days = Math.floor((Date.now() - base) / 86400000);
    var left = 30 - days;
    if (left <= 0) return { left: 0, html: '<span class="badge badge-red">将自动掉公海</span>' };
    if (left <= 5) return { left: left, html: '<span class="badge badge-amber">剩 ' + left + ' 天</span>' };
    if (!c.last_visit_at) return { left: left, html: '<span class="badge badge-gray">入海 ' + days + ' 天</span>' };
    return { left: left, html: '<span class="badge badge-green">剩 ' + left + ' 天</span>' };
  }

  function bindMineActions() {
    viewEl.querySelectorAll('[data-detail]').forEach(function (el) {
      el.addEventListener('click', function () { openDetail(el.dataset.detail); });
    });
    viewEl.querySelectorAll('[data-visit]').forEach(function (el) {
      el.addEventListener('click', function () { visitForm(el.dataset.visit); });
    });
    viewEl.querySelectorAll('[data-release]').forEach(function (el) {
      el.addEventListener('click', function () { releaseForm(el.dataset.release); });
    });
    viewEl.querySelectorAll('[data-edit]').forEach(function (el) {
      el.addEventListener('click', function () { editCustomer(el.dataset.edit); });
    });
  }

  /* ================================================================
     公海
     ================================================================ */
  async function renderPool() {
    var mySeq = ++seq;
    await refreshQuota();
    viewEl.innerHTML =
      '<div class="toolbar">' +
        searchBar(poolState, 's-pool', [['all', '全部字段'], ['company_name', '公司名'], ['product', '产品'], ['country', '国家']], renderPool) +
        '<span class="spacer"></span>' +
        '<button class="btn btn-sm" id="btn-reload-pool">刷新</button>' +
      '</div>' +
      '<div id="pool-body"><div class="empty">加载中…</div></div>';
    restoreFocus();

    setTimeout(function () {
      var b = $('btn-reload-pool');
      if (b) b.addEventListener('click', renderPool);
    }, 0);

    var body = $('pool-body');
    if (!body) return;

    try {
      var from = poolState.page * poolState.size;
      var q = db.from('public_pool').select('*', { count: 'exact' });

      var kw = sanitizeKw(poolState.kw);
      if (kw) {
        if (poolState.field === 'all') {
          var p = '%' + kw + '%';
          q = q.or(['company_name', 'product', 'country', 'kp']
            .map(function (f) { return f + '.ilike.' + p; }).join(','));
        } else {
          q = q.ilike(poolState.field, '%' + kw + '%');
        }
      }

      var r = await q.order('released_at', { ascending: false }).range(from, from + poolState.size - 1);
      if (mySeq !== seq) return;
      if (r.error) throw r.error;

      poolState.total = r.count == null ? r.data.length : r.count;
      body.innerHTML = poolTable(r.data);
      bindPoolActions();

      if (poolState.total > poolState.size) {
        body.insertAdjacentHTML('beforeend', pagerHtml(poolState, poolState.total, 'pool'));
        bindPager(poolState, 'pool', renderPool);
      }
    } catch (err) {
      if (mySeq !== seq) return;
      body.innerHTML = '<div class="banner banner-err">加载失败：' + esc(friendly(err)) + '</div>';
    }
  }

  function poolTable(rows) {
    if (!rows.length) {
      return '<div class="empty"><b>公海是空的</b>没有客户被释放，或都已被捡走</div>';
    }
    var full = quotaUsed >= (me.quota || 100);

    var trs = rows.map(function (c) {
      return '<tr>' +
        '<td>' +
          '<div class="name" data-pool-detail="' + c.id + '">' + esc(c.company_name) + '</div>' +
          (c.kp ? '<div class="sub">KP：' + esc(c.kp) + '</div>' : '') +
        '</td>' +
        '<td class="hide-sm">' + (c.country ? esc(c.country) : '<span class="dim">—</span>') +
          '<div class="sub">' + (c.product ? esc(c.product) : '—') + '</div></td>' +
        '<td class="hide-sm nowrap">' + (c.release_reason ? esc(c.release_reason) : '<span class="dim">—</span>') + '</td>' +
        '<td class="nowrap">' + esc(ago(c.released_at)) + '</td>' +
        '<td class="nowrap"><button class="btn btn-xs btn-primary" data-claim="' + c.id + '"' +
          (full ? ' disabled title="私海已满"' : '') + '>捡入私海</button></td>' +
      '</tr>';
    }).join('');

    return '<div class="tbl-wrap"><table class="tbl"><thead><tr>' +
      '<th>客户</th><th class="hide-sm">国家 / 产品</th><th class="hide-sm">开放原因</th>' +
      '<th>释放时间</th><th>操作</th>' +
      '</tr></thead><tbody>' + trs + '</tbody></table></div>';
  }

  function bindPoolActions() {
    viewEl.querySelectorAll('[data-pool-detail]').forEach(function (el) {
      el.addEventListener('click', function () { openDetail(el.dataset.poolDetail); });
    });
    viewEl.querySelectorAll('[data-claim]').forEach(function (el) {
      el.addEventListener('click', async function () {
        el.disabled = true;
        el.textContent = '捡入中…';
        try {
          await db.rpc('claim_customer', { p_id: el.dataset.claim });
          toast('已捡入私海', 'ok');
          renderPool();
          refreshQuota();
        } catch (err) {
          toast(friendly(err), 'err');
          el.disabled = false;
          el.textContent = '捡入私海';
        }
      });
    });
  }

  /* ================================================================
     回收站（管理员）
     ================================================================ */
  async function renderBin() {
    var mySeq = ++seq;
    viewEl.innerHTML =
      '<div class="toolbar">' +
        '<div class="searchbar"><input id="s-bin-kw" type="search" placeholder="搜索公司名" value="' + esc(binState.kw) + '"></div>' +
        '<span class="spacer"></span>' +
        '<button class="btn btn-sm" id="btn-reload-bin">刷新</button>' +
      '</div>' +
      '<div id="bin-body"><div class="empty">加载中…</div></div>';
    restoreFocus();

    setTimeout(function () {
      var i = $('s-bin-kw');
      var t = null;
      i.addEventListener('input', function () {
        clearTimeout(t);
        t = setTimeout(function () {
          binState.kw = String(i.value || '').trim();
          binState.page = 0;
          pendingFocus = 's-bin-kw';
          renderBin();
        }, 260);
      });
      $('btn-reload-bin').addEventListener('click', renderBin);
    }, 0);

    var body = $('bin-body');
    if (!body) return;

    try {
      var from = binState.page * binState.size;
      var q = db.from('customers')
        .select('id,company_name,owner_name,country,product,deleted_at,created_at', { count: 'exact' })
        .not('deleted_at', 'is', null);

      var kw = sanitizeKw(binState.kw);
      if (kw) q = q.ilike('company_name', '%' + kw + '%');

      var r = await q.order('deleted_at', { ascending: false }).range(from, from + binState.size - 1);
      if (mySeq !== seq) return;
      if (r.error) throw r.error;

      binState.total = r.count == null ? r.data.length : r.count;

      if (!r.data.length) {
        body.innerHTML = '<div class="empty"><b>回收站是空的</b>被删除的客户会先进这里</div>';
        return;
      }

      body.innerHTML = '<div class="tbl-wrap"><table class="tbl"><thead><tr>' +
        '<th>客户</th><th>原负责人</th><th class="hide-sm">国家 / 产品</th><th>删除时间</th><th>操作</th>' +
        '</tr></thead><tbody>' +
        r.data.map(function (c) {
          return '<tr>' +
            '<td><div class="name" data-detail="' + c.id + '">' + esc(c.company_name) + '</div></td>' +
            '<td>' + (c.owner_name ? esc(c.owner_name) : '<span class="dim">—</span>') + '</td>' +
            '<td class="hide-sm">' + (c.country ? esc(c.country) : '—') +
              '<div class="sub">' + (c.product ? esc(c.product) : '—') + '</div></td>' +
            '<td class="nowrap">' + esc(fmtDT(c.deleted_at)) + '</td>' +
            '<td class="nowrap"><button class="btn btn-xs" data-restore="' + c.id + '">恢复</button></td>' +
          '</tr>';
        }).join('') +
        '</tbody></table></div>';

      bindMineActions();
      viewEl.querySelectorAll('[data-restore]').forEach(function (el) {
        el.addEventListener('click', async function () {
          el.disabled = true;
          try {
            await db.rpc('admin_restore_customer', { p_id: el.dataset.restore });
            toast('已恢复', 'ok');
            renderBin();
          } catch (err) {
            toast(friendly(err), 'err');
            el.disabled = false;
          }
        });
      });

      if (binState.total > binState.size) {
        body.insertAdjacentHTML('beforeend', pagerHtml(binState, binState.total, 'bin'));
        bindPager(binState, 'bin', renderBin);
      }
    } catch (err) {
      if (mySeq !== seq) return;
      body.innerHTML = '<div class="banner banner-err">加载失败：' + esc(friendly(err)) + '</div>';
    }
  }

  /* ================================================================
     全部客户（管理员）
     ================================================================ */
  async function renderAll() {
    var mySeq = ++seq;
    viewEl.innerHTML =
      '<div class="toolbar">' +
        searchBar(allState, 's-all', [['all', '全部字段'], ['company_name', '公司名'], ['product', '产品'], ['country', '国家'], ['kp', '联系人']], renderAll) +
        '<span class="spacer"></span>' +
        '<button class="btn btn-sm" id="btn-reload-all">刷新</button>' +
      '</div>' +
      '<div id="all-body"><div class="empty">加载中…</div></div>';
    restoreFocus();

    setTimeout(function () {
      var b = $('btn-reload-all');
      if (b) b.addEventListener('click', renderAll);
    }, 0);

    var body = $('all-body');
    if (!body) return;

    try {
      var from = allState.page * allState.size;
      var q = db.from('customers')
        .select('id,company_name,country,product,kp,phone,email,status,owner_id,owner_name,private_since,last_visit_at,created_at', { count: 'exact' })
        .is('deleted_at', null);

      var kw = sanitizeKw(allState.kw);
      if (kw) {
        if (allState.field === 'all') {
          var p = '%' + kw + '%';
          q = q.or(['company_name', 'product', 'kp', 'country', 'owner_name']
            .map(function (f) { return f + '.ilike.' + p; }).join(','));
        } else {
          q = q.ilike(allState.field, '%' + kw + '%');
        }
      }

      var r = await q.order('created_at', { ascending: false }).range(from, from + allState.size - 1);
      if (mySeq !== seq) return;
      if (r.error) throw r.error;

      allState.total = r.count == null ? r.data.length : r.count;

      if (!r.data.length) {
        body.innerHTML = '<div class="empty"><b>没有客户</b>' + (allState.kw ? '没有匹配「' + esc(allState.kw) + '」的客户' : '还没有人录入客户') + '</div>';
        return;
      }

      body.innerHTML = '<div class="tbl-wrap"><table class="tbl"><thead><tr>' +
        '<th>客户</th><th>负责人</th><th class="hide-sm">国家 / 产品</th>' +
        '<th class="hide-sm">联系方式</th><th>最近拜访</th><th>操作</th>' +
        '</tr></thead><tbody>' +
        r.data.map(function (c) {
          var mine = c.owner_id === me.id;
          return '<tr>' +
            '<td><div class="name" data-detail="' + c.id + '">' + esc(c.company_name) + '</div>' +
              (c.kp ? '<div class="sub">KP：' + esc(c.kp) + '</div>' : '') + '</td>' +
            '<td class="nowrap">' +
              (c.status === 'public'
                ? '<span class="badge badge-gray">公海</span>'
                : '<span class="badge badge-blue">' + esc(c.owner_name || '—') + '</span>') +
              (mine ? '<div class="sub">我</div>' : '') + '</td>' +
            '<td class="hide-sm">' + (c.country ? esc(c.country) : '—') +
              '<div class="sub">' + (c.product ? esc(c.product) : '—') + '</div></td>' +
            '<td class="hide-sm">' + (c.phone ? esc(c.phone) : '') +
              (c.email ? '<div class="sub">' + esc(c.email) + '</div>' : '') +
              (!c.phone && !c.email ? '<span class="dim">—</span>' : '') + '</td>' +
            '<td class="nowrap">' + (c.last_visit_at ? esc(ago(c.last_visit_at)) : '<span class="dim">从未</span>') + '</td>' +
            '<td class="nowrap"><div class="acts">' +
              '<button class="btn btn-xs" data-detail-btn="' + c.id + '">详情</button>' +
            '</div></td>' +
          '</tr>';
        }).join('') +
        '</tbody></table></div>';

      bindMineActions();
      viewEl.querySelectorAll('[data-detail-btn]').forEach(function (el) {
        el.addEventListener('click', function () { openDetail(el.dataset.detailBtn); });
      });

      if (allState.total > allState.size) {
        body.insertAdjacentHTML('beforeend', pagerHtml(allState, allState.total, 'all'));
        bindPager(allState, 'all', renderAll);
      }
    } catch (err) {
      if (mySeq !== seq) return;
      body.innerHTML = '<div class="banner banner-err">加载失败：' + esc(friendly(err)) + '</div>';
    }
  }

  /* ================================================================
     团队账号（管理员）
     ================================================================ */
  async function renderTeam() {
    var mySeq = ++seq;
    viewEl.innerHTML = '<div class="empty">加载中…</div>';

    try {
      var rows = await db.rpc('admin_list_members');
      if (mySeq !== seq) return;
      if (rows.error) throw rows.error;
      var list = rows.data || [];

      if (!list.length) {
        viewEl.innerHTML = '<div class="empty"><b>还没有账号</b></div>';
        return;
      }

      viewEl.innerHTML = '<div class="tbl-wrap"><table class="tbl"><thead><tr>' +
        '<th>姓名</th><th>账号</th><th>角色</th><th>库容占用</th><th class="hide-sm">近 30 天拜访</th><th>状态</th><th>操作</th>' +
        '</tr></thead><tbody>' +
        list.map(function (u) {
          var pct = Math.min(100, Math.round(u.private_count / (u.quota || 100) * 100));
          return '<tr>' +
            '<td><div class="name">' + esc(u.display_name || '未命名') + '</div></td>' +
            '<td class="hide-sm">' + esc(u.email || '—') + '</td>' +
            '<td>' + (u.role === 'admin' ? '<span class="badge badge-blue">管理员</span>' : '<span class="badge">业务员</span>') + '</td>' +
            '<td>' +
              '<div>' + u.private_count + ' / ' + u.quota + (pct >= 100 ? ' <span class="badge badge-amber">已满</span>' : '') + '</div>' +
              '<div class="quota-bar" style="margin-top:6px;background:#eef1f5"><i style="width:' + pct + '%;background:' + (pct >= 100 ? '#f04438' : '#2f6fd0') + '"></i></div>' +
            '</td>' +
            '<td class="hide-sm nowrap">' + u.visits_30d + ' 次</td>' +
            '<td>' + (u.active ? '<span class="badge badge-green">启用</span>' : '<span class="badge badge-gray">停用</span>') + '</td>' +
            '<td class="nowrap"><div class="acts">' +
              '<button class="btn btn-xs" data-u-edit="' + u.id + '">编辑</button>' +
              '<button class="btn btn-xs btn-quiet" data-u-pwd="' + u.id + '">改密码</button>' +
              '<button class="btn btn-xs btn-danger" data-u-del="' + u.id + '">删除</button>' +
            '</div></td>' +
          '</tr>';
        }).join('') +
        '</tbody></table></div>';

      var byId = {};
      list.forEach(function (u) { byId[u.id] = u; });

      viewEl.querySelectorAll('[data-u-edit]').forEach(function (el) {
        el.addEventListener('click', function () { userEditForm(byId[el.dataset.uEdit]); });
      });
      viewEl.querySelectorAll('[data-u-pwd]').forEach(function (el) {
        el.addEventListener('click', function () { resetPwdForm(byId[el.dataset.uPwd]); });
      });
      viewEl.querySelectorAll('[data-u-del]').forEach(function (el) {
        el.addEventListener('click', function () { deleteUserForm(byId[el.dataset.uDel]); });
      });
    } catch (err) {
      if (mySeq !== seq) return;
      viewEl.innerHTML = '<div class="banner banner-err">加载失败：' + esc(friendly(err)) + '</div>';
    }
  }

  /* ================================================================
     数据看板（管理员）
     ================================================================ */
  async function renderDashboard() {
    var mySeq = ++seq;

    viewEl.innerHTML =
      '<div class="datebar">' +
        '<button class="chip" data-range="0">今天</button>' +
        '<button class="chip" data-range="6">近 7 天</button>' +
        '<button class="chip" data-range="29">近 30 天</button>' +
        '<input type="date" id="d-from" value="' + dashState.from + '">' +
        '<span class="dim">至</span>' +
        '<input type="date" id="d-to" value="' + dashState.to + '">' +
        '<button class="btn btn-sm" id="d-apply">查询</button>' +
      '</div>' +
      '<div id="dash-body"><div class="empty">加载中…</div></div>';

    setTimeout(function () {
      viewEl.querySelectorAll('[data-range]').forEach(function (b) {
        b.addEventListener('click', function () {
          var n = Number(b.dataset.range);
          dashState.from = isoDate(daysAgo(n));
          dashState.to = isoDate(new Date());
          renderDashboard();
        });
      });
      $('d-apply').addEventListener('click', function () {
        var f = $('d-from').value, t = $('d-to').value;
        if (!f || !t) return;
        if (f > t) { toast('开始日期不能晚于结束日期', 'err'); return; }
        dashState.from = f;
        dashState.to = t;
        renderDashboard();
      });
    }, 0);

    var body = $('dash-body');
    if (!body) return;

    try {
      var r = await db.rpc('stats_overview', { p_from: dashState.from, p_to: dashState.to });
      if (mySeq !== seq) return;
      if (r.error) throw r.error;

      var rows = r.data || [];
      var today = isoDate(new Date());

      var sum = function (key, filter) {
        return rows.reduce(function (a, x) {
          if (filter && !filter(x)) return a;
          return a + Number(x[key] || 0);
        }, 0);
      };

      var isToday = function (x) { return x.day === today; };

      var cards =
        '<div class="stat-grid">' +
          statCard('今日新增客户', sum('new_customers', isToday), '不含公海捡入') +
          statCard('今日拜访', sum('visits', isToday), '电话 + 上门') +
          statCard('今日电话', sum('phones', isToday), '') +
          statCard('今日上门', sum('onsites', isToday), '') +
          statCard('今日捡入', sum('claims', isToday), '从公海捡入') +
        '</div>';

      if (!rows.length) {
        body.innerHTML = cards + '<div class="empty"><b>这段时间没有数据</b>换个日期范围试试</div>';
        return;
      }

      // 按人汇总
      var byUser = {};
      rows.forEach(function (x) {
        var k = x.user_id;
        if (!byUser[k]) byUser[k] = { name: x.display_name, role: x.role, n: 0, c: 0, v: 0, p: 0, o: 0 };
        byUser[k].n += Number(x.new_customers || 0);
        byUser[k].c += Number(x.claims || 0);
        byUser[k].v += Number(x.visits || 0);
        byUser[k].p += Number(x.phones || 0);
        byUser[k].o += Number(x.onsites || 0);
      });

      var userRows = Object.keys(byUser).map(function (k) { return byUser[k]; })
        .sort(function (a, b) { return b.v - a.v || b.n - a.n; });

      var userTable = '<div class="card"><div class="card-head"><h3>按人汇总（' +
        esc(dashState.from) + ' ~ ' + esc(dashState.to) + '）</h3></div>' +
        '<table class="tbl"><thead><tr>' +
        '<th>姓名</th><th class="num">新增</th><th class="num">捡入</th><th class="num">拜访</th>' +
        '<th class="num">电话</th><th class="num">上门</th></tr></thead><tbody>' +
        userRows.map(function (u) {
          return '<tr>' +
            '<td>' + esc(u.name || '未命名') +
              (u.role === 'admin' ? ' <span class="badge badge-blue">管理员</span>' : '') + '</td>' +
            '<td class="num">' + u.n + '</td>' +
            '<td class="num">' + u.c + '</td>' +
            '<td class="num"><b>' + u.v + '</b></td>' +
            '<td class="num">' + u.p + '</td>' +
            '<td class="num">' + u.o + '</td>' +
          '</tr>';
        }).join('') +
        '</tbody></table></div>';

      var detailTable = '<div class="card"><div class="card-head"><h3>按天明细</h3>' +
        '<span class="badge badge-gray">' + rows.length + ' 行</span></div>' +
        '<table class="tbl"><thead><tr>' +
        '<th>日期</th><th>姓名</th><th class="num">新增</th><th class="num">捡入</th>' +
        '<th class="num">拜访</th><th class="num">电话</th><th class="num">上门</th></tr></thead><tbody>' +
        rows.map(function (x) {
          var allZero = !Number(x.new_customers) && !Number(x.claims) && !Number(x.visits);
          return '<tr' + (allZero ? ' style="color:#a8b0bd"' : '') + '>' +
            '<td class="nowrap">' + esc(x.day) + (x.day === today ? ' <span class="badge badge-blue">今天</span>' : '') + '</td>' +
            '<td>' + esc(x.display_name || '未命名') + '</td>' +
            '<td class="num">' + Number(x.new_customers || 0) + '</td>' +
            '<td class="num">' + Number(x.claims || 0) + '</td>' +
            '<td class="num">' + Number(x.visits || 0) + '</td>' +
            '<td class="num">' + Number(x.phones || 0) + '</td>' +
            '<td class="num">' + Number(x.onsites || 0) + '</td>' +
          '</tr>';
        }).join('') +
        '</tbody></table></div>';

      body.innerHTML = cards + userTable + detailTable;
    } catch (err) {
      if (mySeq !== seq) return;
      body.innerHTML = '<div class="banner banner-err">加载失败：' + esc(friendly(err)) + '</div>';
    }
  }

  function statCard(label, value, hint) {
    return '<div class="stat">' +
      '<div class="stat-label">' + esc(label) + '</div>' +
      '<div class="stat-value">' + value + '</div>' +
      (hint ? '<div class="stat-hint">' + esc(hint) + '</div>' : '') +
      '</div>';
  }

  /* ================================================================
     客户详情
     ================================================================ */
  async function openDetail(id) {
    openModal('<div class="modal modal-wide"><div class="modal-head"><h3>客户详情</h3>' +
      '<button class="modal-close" data-close>✕</button></div>' +
      '<div class="modal-body"><div class="empty">加载中…</div></div></div>');

    try {
      var cres = await db.from('customers').select('*').eq('id', id).maybeSingle();
      if (cres.error) throw cres.error;
      if (!cres.data) throw new Error('客户不存在或无权查看');
      var c = cres.data;

      var vres = await db.from('visit_records')
        .select('id,type,content,visited_at,user_name')
        .eq('customer_id', id).order('visited_at', { ascending: false }).limit(50);

      var lres = await db.from('customer_logs')
        .select('id,action,actor_name,detail,created_at')
        .eq('customer_id', id).order('created_at', { ascending: false }).limit(30);

      var visits = vres.data || [];
      var logs = lres.data || [];

      var mode = c.status === 'private' ? '私海' : '公海';
      var ownerLine = c.status === 'private'
        ? (c.owner_id === (me && me.id) ? '我' : (c.owner_name || '—'))
        : (c.owner_name || '未归属');

      // 公海客户：联系方式与备注对非负责人隐藏，捡入后才可见
      var masked = c.status === 'public' && c.owner_id !== me.id && !isAdmin;
      var maskHint = '<span class="dim">捡入后可查看</span>';
      var phoneHtml = masked ? maskHint : (c.phone || '—');
      var emailHtml = masked ? maskHint : (c.email || '—');
      var siteHtml = masked ? maskHint : (c.website ? '<a href="' + esc(webHref(c.website)) + '" target="_blank" rel="noopener">' + esc(c.website) + '</a>' : '—');

      var html =
        '<div class="modal modal-wide"><div class="modal-head">' +
          '<h3>' + esc(c.company_name) + '</h3>' +
          '<button class="modal-close" data-close>✕</button>' +
        '</div>' +
        '<div class="modal-body">' +
          '<div class="detail-grid">' +
            detail('归属', '<span class="badge ' + (c.status === 'private' ? 'badge-blue' : 'badge-gray') + '">' + mode + '</span> ' + esc(ownerLine)) +
            detail('国家', c.country || '—') +
            detail('产品', c.product || '—') +
            detail('KP', c.kp || '—') +
            detail('电话', phoneHtml) +
            detail('邮箱', emailHtml) +
            detail('官网', siteHtml) +
            detail('地址', c.address || '—') +
            detail('入私海', c.status === 'private' ? esc(fmtDate(c.private_since)) : '—') +
            detail('最近拜访', c.last_visit_at ? esc(fmtDT(c.last_visit_at)) : '从未') +
            detail('创建', esc(fmtDT(c.created_at)) + (c.created_by_name ? ' · ' + esc(c.created_by_name) : '')) +
            detail('30 天状态', c.status === 'private' ? staleInfo(c).html : '—') +
          '</div>' +

          (!masked && c.note ? '<div class="section-title">情况备注</div><div style="white-space:pre-wrap;font-size:13.5px;color:#475467">' + esc(c.note) + '</div>' : '') +

          '<div class="section-title">拜访记录（' + visits.length + '）</div>' +
          (visits.length ? '<div class="timeline">' + visits.map(function (v) {
            return '<div class="tl-item">' +
              '<div class="tl-time">' + esc(fmtDT(v.visited_at)) + '</div>' +
              '<div class="tl-body">' +
                '<span class="badge ' + (v.type === 'phone' ? 'badge-gray' : 'badge-green') + '">' +
                  (v.type === 'phone' ? '电话' : '上门') + '</span> ' +
                '<span class="dim">' + esc(v.user_name || '') + '</span>' +
                (v.content ? '<p>' + esc(v.content) + '</p>' : '') +
              '</div></div>';
          }).join('') + '</div>' : '<div class="dim" style="font-size:13px">还没有拜访记录</div>') +

          '<div class="section-title">操作日志</div>' +
          (logs.length ? '<div class="timeline">' + logs.map(function (l) {
            return '<div class="tl-item">' +
              '<div class="tl-time">' + esc(fmtDT(l.created_at)) + '</div>' +
              '<div class="tl-body">' + esc(actionLabel(l.action)) +
                (l.actor_name ? ' <span class="dim">· ' + esc(l.actor_name) + '</span>' : '') +
                (l.detail ? '<p>' + esc(l.detail) + '</p>' : '') +
              '</div></div>';
          }).join('') + '</div>' : '<div class="dim" style="font-size:13px">暂无日志</div>') +
        '</div>' +
        '<div class="modal-foot" id="detail-foot"></div></div>';

      openModal(html, function (root) {
        var foot = root.querySelector('#detail-foot');
        var acts = [];

        if (c.deleted_at) {
          acts.push('<button class="btn" id="d-restore">从回收站恢复</button>');
        } else if (c.status === 'private' && (c.owner_id === me.id || isAdmin)) {
          acts.push('<button class="btn btn-primary" id="d-visit">记拜访</button>');
          acts.push('<button class="btn" id="d-edit">编辑</button>');
          acts.push('<button class="btn" id="d-release">开放公海</button>');
        } else if (c.status === 'public') {
          acts.push('<button class="btn btn-primary" id="d-claim">捡入私海</button>');
        }
        if (isAdmin && !c.deleted_at) {
          acts.push('<button class="btn" id="d-assign">指派</button>');
          acts.push('<button class="btn btn-danger" id="d-del">删除</button>');
        }
        acts.push('<span class="spacer"></span>');
        acts.push('<button class="btn" data-close>关闭</button>');
        foot.innerHTML = acts.join('');

        var closer = foot.querySelector('[data-close]');
        if (closer) closer.addEventListener('click', closeModal);

        var on = function (id2, fn) { var el = root.querySelector('#' + id2); if (el) el.addEventListener('click', fn); };

        on('d-visit', function () { visitForm(c.id); });
        on('d-edit', function () { editCustomer(c.id); });
        on('d-release', function () { releaseForm(c.id); });
        on('d-claim', async function () {
          try {
            await db.rpc('claim_customer', { p_id: c.id });
            toast('已捡入私海', 'ok');
            closeModal();
            render();
            refreshQuota();
          } catch (err) { toast(friendly(err), 'err'); }
        });
        on('d-del', function () { deleteCustomerForm(c); });
        on('d-assign', function () { assignForm(c); });
        on('d-restore', async function () {
          try {
            await db.rpc('admin_restore_customer', { p_id: c.id });
            toast('已恢复', 'ok');
            closeModal();
            render();
          } catch (err) { toast(friendly(err), 'err'); }
        });
      });
    } catch (err) {
      openModal('<div class="modal"><div class="modal-head"><h3>客户详情</h3>' +
        '<button class="modal-close" data-close>✕</button></div>' +
        '<div class="modal-body"><div class="banner banner-err">' + esc(friendly(err)) + '</div></div></div>');
    }
  }

  function detail(label, valueHtml) {
    return '<div class="detail-item"><dt>' + esc(label) + '</dt><dd>' + valueHtml + '</dd></div>';
  }

  function actionLabel(a) {
    var map = {
      create: '新增客户', claim: '捡入公海客户', release: '开放公海',
      assign: '管理员指派', delete: '删除客户', restore: '恢复客户',
      auto_release: '系统自动掉公海', visit: '记录拜访', update: '修改资料'
    };
    return map[a] || a;
  }

  /* ================================================================
     新增 / 编辑客户
     ================================================================ */
  async function editCustomer(id) {
    var r = await db.from('customers').select('*').eq('id', id).maybeSingle();
    if (r.error || !r.data) { toast('读取客户失败', 'err'); return; }
    customerForm({ mode: 'edit', row: r.data });
  }

  function customerForm(opts) {
    var isEdit = opts.mode === 'edit';
    var c = opts.row || {};

    var html =
      '<div class="modal modal-wide"><div class="modal-head">' +
        '<h3>' + (isEdit ? '编辑客户' : '新增客户') + '</h3>' +
        '<button class="modal-close" data-close>✕</button>' +
      '</div>' +
      '<form id="cust-form" novalidate onsubmit="return false">' +
        '<div class="modal-body">' +
          '<div class="form-grid">' +
            '<label class="field field-wide"><span>公司名 <b class="req">*</b></span>' +
              '<input id="m-company" maxlength="120" value="' + esc(c.company_name || '') + '" placeholder="客户公司全称"></label>' +
            '<label class="field"><span>国家 / 地区</span><input id="m-country" maxlength="60" value="' + esc(c.country || '') + '" placeholder="如 United States"></label>' +
            '<label class="field"><span>产品</span><input id="m-product" maxlength="200" value="' + esc(c.product || '') + '" placeholder="采购的产品"></label>' +
            '<label class="field"><span>联系人 KP</span><input id="m-kp" maxlength="80" value="' + esc(c.kp || '') + '" placeholder="姓名 / 职位"></label>' +
            '<label class="field"><span>电话</span><input id="m-phone" maxlength="40" value="' + esc(c.phone || '') + '" placeholder="含区号"></label>' +
            '<label class="field"><span>邮箱</span><input id="m-email" maxlength="120" value="' + esc(c.email || '') + '" placeholder="name@company.com"></label>' +
            '<label class="field"><span>官网</span><input id="m-website" maxlength="200" value="' + esc(c.website || '') + '" placeholder="example.com"></label>' +
            '<label class="field field-wide"><span>地址</span><input id="m-address" maxlength="300" value="' + esc(c.address || '') + '" placeholder="街道 / 城市 / 州省"></label>' +
            '<label class="field field-wide"><span>情况备注</span>' +
              '<textarea id="m-note" rows="3" maxlength="2000" placeholder="跟进情况、决策链、报价要点等">' + esc(c.note || '') + '</textarea></label>' +
          '</div>' +
          '<div id="conflict-box"></div>' +
          '<label id="force-wrap" class="field" hidden style="flex-direction:row;align-items:center;gap:7px;margin-top:10px;font-size:12.5px">' +
            '<input type="checkbox" id="m-force" style="width:auto">' +
            '<span>确认是不同客户，仍然新增</span></label>' +
        '</div>' +
        '<div class="modal-foot">' +
          '<button type="button" class="btn" id="btn-check">查冲突</button>' +
          '<span class="msg" id="cust-msg"></span>' +
          '<span class="spacer"></span>' +
          '<button type="button" class="btn" data-close>取消</button>' +
          '<button type="submit" class="btn btn-primary" id="btn-save">' + (isEdit ? '保存' : '新增') + '</button>' +
        '</div>' +
      '</form></div>';

    openModal(html, function (root) {
      var closer = root.querySelector('[data-close]');
      if (closer) closer.addEventListener('click', closeModal);

      var form = root.querySelector('#cust-form');
      var msg = root.querySelector('#cust-msg');
      var box = root.querySelector('#conflict-box');
      var saveBtn = root.querySelector('#btn-save');
      var forceWrap = root.querySelector('#force-wrap');

      root.querySelector('#m-company').focus();

      root.querySelector('#btn-check').addEventListener('click', async function () {
        box.innerHTML = '';
        msg.className = 'msg';
        msg.textContent = '检查中…';
        var vals = readForm();
        if (!vals.p_company && !vals.p_phone && !vals.p_email) {
          msg.className = 'msg err';
          msg.textContent = '至少填公司名、电话或邮箱之一';
          return;
        }
        try {
          var r = await db.rpc('check_conflict', {
            p_company: vals.p_company || null,
            p_phone: vals.p_phone || null,
            p_email: vals.p_email || null
          });
          if (r.error) throw r.error;
          msg.textContent = '';
          renderConflict(box, r.data || []);
        } catch (err) {
          msg.className = 'msg err';
          msg.textContent = '检查失败：' + friendly(err);
        }
      });

      wireForm(root, 'cust-form', 'btn-save', async function () {
        var v = readForm();
        if (!v.p_company) {
          msg.className = 'msg err';
          msg.textContent = '公司名必填';
          root.querySelector('#m-company').focus();
          return;
        }

        saveBtn.disabled = true;
        msg.className = 'msg';
        msg.textContent = '保存中…';

        try {
          if (isEdit) {
            var r1 = await db.rpc('update_customer', Object.assign({ p_id: c.id }, v));
            if (r1.error) throw r1.error;
            toast('已保存', 'ok');
          } else {
            var r2 = await db.rpc('create_customer', Object.assign({}, v, {
              p_force: !!root.querySelector('#m-force').checked
            }));
            if (r2.error) throw r2.error;
            toast('已新增到私海', 'ok');
          }
          closeModal();
          render();
          refreshQuota();
        } catch (err) {
          var m = errMsg(err);
          if (/重复|冲突/.test(m) && !isEdit) forceWrap.hidden = false;
          msg.className = 'msg err';
          msg.textContent = m;
          saveBtn.disabled = false;
        }
      });

      function readForm() {
        var g = function (id) { return String(root.querySelector('#' + id).value || '').trim(); };
        return {
          p_company: g('m-company'),
          p_country: g('m-country') || null,
          p_product: g('m-product') || null,
          p_kp: g('m-kp') || null,
          p_phone: g('m-phone') || null,
          p_email: g('m-email') || null,
          p_website: g('m-website') || null,
          p_address: g('m-address') || null,
          p_note: g('m-note') || null
        };
      }
    });
  }

  /* ---------------------------------------------------------- 批量导入 */
  var IMP_FIELDS = [
    { key: 'p_company', label: '公司名 *', words: ['公司', '客户名称', 'company', 'customer'] },
    { key: 'p_country', label: '国家 / 地区', words: ['国家', '地区', 'country', 'region'] },
    { key: 'p_product', label: '产品', words: ['产品', '采购', 'product', 'item'] },
    { key: 'p_kp',      label: '联系人 KP', words: ['联系人', 'kp', 'contact', 'attn', '姓名', 'name'] },
    { key: 'p_phone',   label: '电话', words: ['电话', '手机', 'phone', 'mobile', 'tel'] },
    { key: 'p_email',   label: '邮箱', words: ['邮箱', 'email', 'mail'] },
    { key: 'p_website', label: '官网', words: ['官网', '网站', 'website', 'url', 'site'] },
    { key: 'p_address', label: '地址', words: ['地址', '省市', 'address', 'city'] },
    { key: 'p_note',    label: '备注', words: ['备注', '说明', 'note', 'remark'] }
  ];

  function normHead(s) {
    return String(s == null ? '' : s).toLowerCase().replace(/[\s_\-:：()（）\/\\.,，、]+/g, '');
  }

  function loadXLSX() {
    if (window.XLSX) return Promise.resolve(window.XLSX);
    if (window.__xlsxLoading) return window.__xlsxLoading;
    var cdns = [
      'https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js',
      'https://unpkg.com/xlsx@0.18.5/dist/xlsx.full.min.js'
    ];
    window.__xlsxLoading = new Promise(function (resolve, reject) {
      var i = 0;
      (function next() {
        if (i >= cdns.length) {
          window.__xlsxLoading = null;
          reject(new Error('解析库加载失败，检查网络后重试'));
          return;
        }
        var s = document.createElement('script');
        s.src = cdns[i++];
        s.onload = function () { resolve(window.XLSX); };
        s.onerror = function () { s.remove(); next(); };
        document.head.appendChild(s);
      })();
    });
    return window.__xlsxLoading;
  }

  function bulkImport() {
    var html =
      '<div class="modal modal-wide"><div class="modal-head">' +
        '<h3>批量导入客户</h3>' +
        '<button class="modal-close" data-close>✕</button>' +
      '</div>' +
      '<div class="modal-body">' +
        '<label class="drop" id="imp-drop">' +
          '<input type="file" id="imp-file" accept=".xlsx,.xls,.csv" hidden>' +
          '<b id="imp-drop-title">点击选择 Excel / CSV 文件</b>' +
          '<span>支持 .xlsx / .xls / .csv，第一行须为表头；导入后进入「我的私海」</span>' +
        '</label>' +
        '<p class="imp-hint">表头可以用中文或英文，系统自动对应；对不上就手动选。公司名必填，没有公司名的行会被跳过。</p>' +
        '<div id="imp-map" class="imp-map"></div>' +
        '<div id="imp-preview"></div>' +
        '<div id="imp-bar-wrap" class="imp-bar-wrap" hidden><div class="imp-bar"><i id="imp-bar"></i></div></div>' +
      '</div>' +
      '<div class="modal-foot">' +
        '<span class="msg" id="imp-msg"></span>' +
        '<span class="spacer"></span>' +
        '<button type="button" class="btn" data-close>关闭</button>' +
        '<button type="button" class="btn btn-primary" id="imp-run" disabled>开始导入</button>' +
      '</div></div>';

    openModal(html, function (root) {
      var fileInput = root.querySelector('#imp-file');
      var drop = root.querySelector('#imp-drop');
      var mapBox = root.querySelector('#imp-map');
      var previewBox = root.querySelector('#imp-preview');
      var msg = root.querySelector('#imp-msg');
      var runBtn = root.querySelector('#imp-run');
      var barWrap = root.querySelector('#imp-bar-wrap');
      var bar = root.querySelector('#imp-bar');
      var title = root.querySelector('#imp-drop-title');

      var data = { headers: [], rows: [], map: {} };
      var busy = false;

      // 列号 0 是有效值，必须显式判断 undefined
      function hasCompany() {
        return data.map.p_company !== undefined && data.map.p_company !== '';
      }

      // label 本身会把点击转给 input，这里不再额外 click()，避免弹两次选择框
      fileInput.addEventListener('change', function () {
        var f = fileInput.files && fileInput.files[0];
        if (busy) return;
        if (f) readFile(f);
      });

      async function readFile(file) {
        msg.className = 'msg';
        msg.textContent = '解析中…';
        try {
          var XLSX = await loadXLSX();
          var buf = await file.arrayBuffer();
          var wb = XLSX.read(buf, { type: 'array' });
          var sheet = wb.Sheets[wb.SheetNames[0]];
          var aoa = XLSX.utils.sheet_to_json(sheet, { header: 1, blankrows: false, defval: '' });

          if (!aoa.length) throw new Error('这个文件是空的');

          var headers = (aoa[0] || []).map(function (h) { return String(h == null ? '' : h).trim(); });
          var rows = aoa.slice(1).filter(function (r) {
            return r.some(function (c) { return String(c == null ? '' : c).trim() !== ''; });
          });

          if (!rows.length) throw new Error('除表头外没有数据行');

          data.headers = headers;
          data.rows = rows;
          data.map = autoMap(headers);

          title.textContent = file.name + ' · ' + rows.length + ' 行';
          renderMap();
          renderPreview();
          msg.textContent = '';
          // 注意：列号 0 是合法值，不能用真值判断
          if (!hasCompany()) {
            msg.className = 'msg err';
            msg.textContent = '没识别出「公司名」列，请手动指定';
          }
          runBtn.disabled = !hasCompany();
        } catch (err) {
          msg.className = 'msg err';
          msg.textContent = '读取失败：' + errMsg(err);
        } finally {
          fileInput.value = '';   // 允许重复选择同一个文件
        }
      }

      function autoMap(headers) {
        var used = {};
        var map = {};
        var idx = headers.map(normHead);

        IMP_FIELDS.forEach(function (f) {
          for (var w = 0; w < f.words.length; w++) {
            for (var i = 0; i < idx.length; i++) {
              if (used[i] || !idx[i]) continue;
              if (idx[i].indexOf(normHead(f.words[w])) !== -1) {
                map[f.key] = i;
                used[i] = true;
                return;
              }
            }
          }
        });
        return map;
      }

      function renderMap() {
        var rows = IMP_FIELDS.map(function (f) {
          var opts = '<option value="">— 不导入 —</option>' + data.headers.map(function (h, i) {
            var label = h || ('第 ' + (i + 1) + ' 列');
            return '<option value="' + i + '"' + (data.map[f.key] === i ? ' selected' : '') + '>' + esc(label) + '</option>';
          }).join('');
          return '<label class="imp-map-item"><span>' + f.label + '</span>' +
            '<select data-key="' + f.key + '">' + opts + '</select></label>';
        }).join('');

        mapBox.innerHTML = rows;

        mapBox.querySelectorAll('select').forEach(function (sel) {
          sel.addEventListener('change', function () {
            var k = sel.dataset.key;
            var v = sel.value;
            if (v === '') delete data.map[k];
            else {
              // 同一列不能给两个字段
              Object.keys(data.map).forEach(function (other) {
                if (other !== k && data.map[other] === Number(v)) delete data.map[other];
              });
              data.map[k] = Number(v);
            }
            renderMap();
            renderPreview();
            runBtn.disabled = !hasCompany() || busy;
            msg.className = 'msg';
            msg.textContent = hasCompany() ? '' : '公司名列必须指定';
          });
        });
      }

      function renderPreview() {
        if (!data.rows.length) { previewBox.innerHTML = ''; return; }

        var cols = IMP_FIELDS.filter(function (f) { return data.map[f.key] !== undefined; });
        var head = '<tr>' + cols.map(function (f) {
          return '<th>' + esc(f.label.replace(' *', '')) + '</th>';
        }).join('') + '</tr>';

        var body = data.rows.slice(0, 4).map(function (r) {
          return '<tr>' + cols.map(function (f) {
            var v = r[data.map[f.key]];
            return '<td>' + esc(String(v == null ? '' : v).slice(0, 40)) + '</td>';
          }).join('') + '</tr>';
        }).join('');

        previewBox.innerHTML =
          '<div class="imp-preview-title">预览（前 ' + Math.min(4, data.rows.length) + ' 行 / 共 ' + data.rows.length + ' 行）</div>' +
          '<div class="imp-preview-wrap"><table class="imp-table"><thead>' + head + '</thead><tbody>' + body + '</tbody></table></div>';
      }

      runBtn.addEventListener('click', async function () {
        if (busy) return;
        var total = data.rows.length;
        if (!total) return;
        if (total > 1000 && !confirm('共 ' + total + ' 行，导入会比较久（每条约 0.3 秒）。继续？')) return;

        busy = true;
        runBtn.disabled = true;
        fileInput.disabled = true;
        barWrap.hidden = false;
        bar.style.width = '0%';
        msg.className = 'msg';

        var ok = 0, dup = 0, bad = 0, fail = 0;
        var failSamples = [];
        var stopped = '';

        for (var i = 0; i < total; i++) {
          var r = data.rows[i];
          // 参数全部带上（空值为 null），与新增客户表单保持一致，避免函数签名不匹配
          var rec = { p_force: false };
          IMP_FIELDS.forEach(function (f) { rec[f.key] = null; });
          IMP_FIELDS.forEach(function (f) {
            var ci = data.map[f.key];
            if (ci === undefined) return;

            var v = String(r[ci] == null ? '' : r[ci]);
            if (f.key === 'p_note') {
              v = v.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
            } else {
              // Excel 里地址、公司名常带换行/制表/连续空格，压成单空格
              v = v.replace(/\s+/g, ' ').trim();
            }
            if (v) rec[f.key] = v.slice(0, f.key === 'p_note' ? 2000 : 300);
          });

          if (!rec.p_company) { bad++; }
          else {
            try {
              var res = await db.rpc('create_customer', rec);
              if (res.error) {
                var m = errMsg(res.error);
                if (/重复|冲突|duplicate/i.test(m)) dup++;
                else if (/库容|上限|quota|limit/i.test(m)) { stopped = '私海库容已满，剩下的没有导入'; break; }
                else {
                  fail++;
                  if (failSamples.length < 3) failSamples.push((rec.p_company || '第' + (i + 2) + '行') + '：' + friendly(res.error));
                }
              } else ok++;
            } catch (err) {
              fail++;
              if (failSamples.length < 3) failSamples.push((rec.p_company || '第' + (i + 2) + '行') + '：' + errMsg(err));
            }
          }

          var pct = Math.round(((i + 1) / total) * 100);
          bar.style.width = pct + '%';
          msg.textContent = '导入中 ' + (i + 1) + ' / ' + total + ' · 成功 ' + ok;

          if ((i + 1) % 20 === 0) await new Promise(function (z) { setTimeout(z, 0); });
        }

        busy = false;
        fileInput.disabled = false;
        runBtn.disabled = false;

        var summary = '成功 ' + ok + ' 条';
        if (dup) summary += '，重复跳过 ' + dup + ' 条';
        if (bad) summary += '，缺公司名跳过 ' + bad + ' 条';
        if (fail) summary += '，失败 ' + fail + ' 条';

        msg.className = (fail || bad) ? 'msg err' : 'msg';
        msg.textContent = summary + (stopped ? '；' + stopped : '');

        if (failSamples.length) {
          previewBox.innerHTML = '<div class="imp-fail"><b>失败示例</b><ul>' +
            failSamples.map(function (s) { return '<li>' + esc(s) + '</li>'; }).join('') + '</ul></div>';
        }

        if (ok) {
          toast('已导入 ' + ok + ' 条到私海', 'ok');
          closeModal();
          render();
          refreshQuota();
        }
      });
    });
  }

  function renderConflict(box, list) {
    if (!list.length) {
      box.innerHTML = '<div class="conflict" style="border-color:#bfe4cf;background:#ecfdf3;color:#08603e">' +
        '<b>没有冲突</b>，可以放心新增</div>';
      return;
    }
    var hard = list.some(function (x) { return x.match_type === 'phone' || x.match_type === 'email'; });
    var typeName = { phone: '电话相同', email: '邮箱相同', company: '公司名疑似相同' };

    box.innerHTML = '<div class="conflict' + (hard ? ' conflict-hard' : '') + '">' +
      '<b>' + (hard ? '存在冲突，无法新增' : '公司名疑似重复') + '</b>' +
      '<ul>' + list.map(function (x) {
        return '<li>' + esc(typeName[x.match_type] || x.match_type) + '：' +
          '<b>' + esc(x.company_name) + '</b> · ' +
          (x.status === 'private' ? '在 ' + esc(x.owner || '他人') + ' 私海' : '公海') +
          (x.country ? ' · ' + esc(x.country) : '') + '</li>';
      }).join('') + '</ul></div>';
  }

  /* ================================================================
     记拜访
     ================================================================ */
  function localInput(d) {
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
      'T' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  function visitForm(customerId) {
    var html =
      '<div class="modal"><div class="modal-head"><h3>记录拜访</h3>' +
        '<button class="modal-close" data-close>✕</button></div>' +
      '<form id="visit-form" onsubmit="return false">' +
        '<div class="modal-body">' +
          '<div class="field"><span>拜访方式</span>' +
            '<div class="radio-row">' +
              '<label><input type="radio" name="vt" value="phone" checked> 电话拜访</label>' +
              '<label><input type="radio" name="vt" value="onsite"> 上门拜访</label>' +
            '</div></div>' +
          '<label class="field" style="margin-top:12px"><span>拜访时间</span>' +
            '<input type="datetime-local" id="v-time" value="' + localInput(new Date()) + '"></label>' +
          '<label class="field" style="margin-top:12px"><span>沟通内容</span>' +
            '<textarea id="v-content" rows="4" maxlength="2000" placeholder="客户反馈、报价进展、下一步动作"></textarea></label>' +
          '<div class="msg" id="v-msg" style="margin-top:8px"></div>' +
        '</div>' +
        '<div class="modal-foot">' +
          '<span class="spacer"></span>' +
          '<button type="button" class="btn" data-close>取消</button>' +
          '<button type="button" class="btn btn-primary" id="v-save">保存记录</button>' +
        '</div>' +
      '</form></div>';

    openModal(html, function (root) {
      root.querySelector('#v-content').focus();

      wireForm(root, 'visit-form', 'v-save', async function () {
        var type = root.querySelector('input[name="vt"]:checked').value;
        var when = root.querySelector('#v-time').value;
        var content = String(root.querySelector('#v-content').value || '').trim();
        var msg = root.querySelector('#v-msg');
        var btn = root.querySelector('#v-save');

        btn.disabled = true;
        msg.className = 'msg';
        msg.textContent = '保存中…';

        try {
          var r = await db.rpc('add_visit', {
            p_customer_id: customerId,
            p_type: type,
            p_content: content || null,
            p_visited_at: when ? new Date(when).toISOString() : null
          });
          if (r.error) throw r.error;
          toast('拜访已记录', 'ok');
          closeModal();
          render();
        } catch (err) {
          msg.className = 'msg err';
          msg.textContent = errMsg(err);
          btn.disabled = false;
        }
      });
    });
  }

  /* ================================================================
     开放公海 / 删除 / 指派
     ================================================================ */
  function releaseForm(customerId) {
    var reasons = ['长期不回复', '非目标客户', '客户已换供应商', '信息有误'];
    var html =
      '<div class="modal"><div class="modal-head"><h3>开放到公海</h3>' +
        '<button class="modal-close" data-close>✕</button></div>' +
      '<div class="modal-body">' +
        '<p class="dim" style="font-size:13px;margin-bottom:12px">开放后该客户会离开你的私海，团队里任何人都可以捡入。</p>' +
        '<div class="field"><span>原因</span>' +
          '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px">' +
            reasons.map(function (r, i) {
              return '<button class="chip" data-reason="' + esc(r) + '">' + esc(r) + '</button>';
            }).join('') +
          '</div>' +
          '<input id="rel-reason" maxlength="200" placeholder="也可以自己写一句">' +
        '</div>' +
      '</div>' +
      '<div class="modal-foot"><span class="spacer"></span>' +
        '<button class="btn" data-close>取消</button>' +
        '<button class="btn btn-primary" id="rel-ok">确认开放</button></div></div>';

    openModal(html, function (root) {
      var closer = root.querySelector('[data-close]');
      if (closer) closer.addEventListener('click', closeModal);
      root.querySelectorAll('[data-reason]').forEach(function (b) {
        b.addEventListener('click', function () {
          root.querySelector('#rel-reason').value = b.dataset.reason;
        });
      });
      root.querySelector('#rel-ok').addEventListener('click', async function () {
        var btn = root.querySelector('#rel-ok');
        btn.disabled = true;
        try {
          await db.rpc('release_customer', {
            p_id: customerId,
            p_reason: String(root.querySelector('#rel-reason').value || '').trim() || null
          });
          toast('已开放到公海', 'ok');
          closeModal();
          render();
          refreshQuota();
        } catch (err) {
          toast(friendly(err), 'err');
          btn.disabled = false;
        }
      });
    });
  }

  function deleteCustomerForm(c) {
    var html =
      '<div class="modal"><div class="modal-head"><h3>删除客户</h3>' +
        '<button class="modal-close" data-close>✕</button></div>' +
      '<div class="modal-body">' +
        '<div class="banner banner-warn">将删除「' + esc(c.company_name) + '」。客户会进回收站，可随时恢复。</div>' +
        '<label class="field"><span>删除原因</span>' +
          '<input id="del-reason" maxlength="200" placeholder="如：重复录入 / 客户要求删除"></label>' +
      '</div>' +
      '<div class="modal-foot"><span class="spacer"></span>' +
        '<button class="btn" data-close>取消</button>' +
        '<button class="btn btn-danger" id="del-ok">确认删除</button></div></div>';

    openModal(html, function (root) {
      var closer = root.querySelector('[data-close]');
      if (closer) closer.addEventListener('click', closeModal);
      root.querySelector('#del-ok').addEventListener('click', async function () {
        var btn = root.querySelector('#del-ok');
        btn.disabled = true;
        try {
          await db.rpc('admin_delete_customer', {
            p_id: c.id,
            p_reason: String(root.querySelector('#del-reason').value || '').trim() || null
          });
          toast('已删除，可在回收站恢复', 'ok');
          closeModal();
          render();
          refreshQuota();
        } catch (err) {
          toast(friendly(err), 'err');
          btn.disabled = false;
        }
      });
    });
  }

  async function assignForm(c) {
    var r = await db.rpc('admin_list_members');
    if (r.error) { toast('读取账号失败', 'err'); return; }
    var list = (r.data || []).filter(function (u) { return u.active; });

    var html =
      '<div class="modal"><div class="modal-head"><h3>指派客户</h3>' +
        '<button class="modal-close" data-close>✕</button></div>' +
      '<div class="modal-body">' +
        '<p class="dim" style="font-size:13px;margin-bottom:12px">' + esc(c.company_name) + '</p>' +
        '<label class="field"><span>交给谁</span><select id="as-owner">' +
          '<option value="">— 收回公海 —</option>' +
          list.map(function (u) {
            return '<option value="' + u.id + '"' + (u.id === c.owner_id ? ' selected' : '') + '>' +
              esc(u.display_name) + '（' + u.private_count + '/' + u.quota + '）</option>';
          }).join('') +
        '</select></label>' +
      '</div>' +
      '<div class="modal-foot"><span class="spacer"></span>' +
        '<button class="btn" data-close>取消</button>' +
        '<button class="btn btn-primary" id="as-ok">确认</button></div></div>';

    openModal(html, function (root) {
      var closer = root.querySelector('[data-close]');
      if (closer) closer.addEventListener('click', closeModal);
      root.querySelector('#as-ok').addEventListener('click', async function () {
        var btn = root.querySelector('#as-ok');
        btn.disabled = true;
        var v = root.querySelector('#as-owner').value;
        try {
          await db.rpc('admin_assign_customer', { p_id: c.id, p_owner: v || null });
          toast('已指派', 'ok');
          closeModal();
          render();
          refreshQuota();
        } catch (err) {
          toast(friendly(err), 'err');
          btn.disabled = false;
        }
      });
    });
  }

  /* ================================================================
     账号管理（调 Edge Function）
     ================================================================ */
  async function callAdminUsers(body) {
    var res = await db.functions.invoke('admin-users', { body: body });
    if (res.error) {
      var msg = res.error.message || '调用失败';
      try {
        var j = await res.error.context.json();
        if (j && j.error) msg = j.error;
      } catch (e) { /* ignore */ }
      if (/Failed to send a request|404|not found|non-2xx/i.test(msg)) {
        msg = '云函数 admin-users 还没部署，按 README 第 5 步部署后再试';
      }
      throw new Error(msg);
    }
    if (res.data && res.data.error) throw new Error(res.data.error);
    return res.data;
  }

  function userForm() {
    var html =
      '<div class="modal"><div class="modal-head"><h3>新建账号</h3>' +
        '<button class="modal-close" data-close>✕</button></div>' +
      '<form id="user-form" onsubmit="return false">' +
        '<div class="modal-body"><div class="form-grid">' +
          '<label class="field field-wide"><span>登录邮箱 <b class="req">*</b></span>' +
            '<input id="u-email" type="email" placeholder="sales01@company.com"></label>' +
          '<label class="field"><span>姓名</span><input id="u-name" maxlength="40" placeholder="张三"></label>' +
          '<label class="field"><span>角色</span><select id="u-role">' +
            '<option value="sales">业务员</option><option value="admin">管理员</option></select></label>' +
          '<label class="field"><span>初始密码 <b class="req">*</b></span>' +
            '<input id="u-pwd" type="text" placeholder="至少 6 位"></label>' +
          '<label class="field"><span>私海库容</span><input id="u-quota" type="number" min="1" max="5000" value="100"></label>' +
        '</div>' +
        '<div class="msg" id="u-msg" style="margin-top:10px"></div></div>' +
        '<div class="modal-foot"><span class="spacer"></span>' +
          '<button type="button" class="btn" data-close>取消</button>' +
          '<button type="button" class="btn btn-primary" id="u-ok">创建</button></div>' +
      '</form></div>';

    openModal(html, function (root) {
      root.querySelector('#u-email').focus();

      wireForm(root, 'user-form', 'u-ok', async function () {
        var msg = root.querySelector('#u-msg');
        var btn = root.querySelector('#u-ok');
        var email = String(root.querySelector('#u-email').value || '').trim();
        var pwd = String(root.querySelector('#u-pwd').value || '');
        if (!email) { msg.className = 'msg err'; msg.textContent = '填邮箱'; return; }
        if (pwd.length < 6) { msg.className = 'msg err'; msg.textContent = '密码至少 6 位'; return; }

        btn.disabled = true;
        msg.className = 'msg';
        msg.textContent = '创建中…';

        try {
          await callAdminUsers({
            action: 'create',
            email: email,
            password: pwd,
            display_name: String(root.querySelector('#u-name').value || '').trim(),
            role: root.querySelector('#u-role').value,
            quota: Number(root.querySelector('#u-quota').value) || 100
          });
          toast('账号已创建', 'ok');
          closeModal();
          renderTeam();
        } catch (err) {
          msg.className = 'msg err';
          msg.textContent = errMsg(err);
          btn.disabled = false;
        }
      });
    });
  }

  function userEditForm(u) {
    var html =
      '<div class="modal"><div class="modal-head"><h3>编辑账号</h3>' +
        '<button class="modal-close" data-close>✕</button></div>' +
      '<form id="ue-form" onsubmit="return false">' +
        '<div class="modal-body"><div class="form-grid">' +
          '<label class="field field-wide"><span>姓名</span><input id="ue-name" maxlength="40" value="' + esc(u.display_name || '') + '"></label>' +
          '<label class="field"><span>角色</span><select id="ue-role">' +
            '<option value="sales"' + (u.role === 'sales' ? ' selected' : '') + '>业务员</option>' +
            '<option value="admin"' + (u.role === 'admin' ? ' selected' : '') + '>管理员</option></select></label>' +
          '<label class="field"><span>私海库容</span><input id="ue-quota" type="number" min="1" max="5000" value="' + u.quota + '"></label>' +
          '<label class="field field-wide" style="flex-direction:row;align-items:center;gap:7px">' +
            '<input type="checkbox" id="ue-active" style="width:auto"' + (u.active ? ' checked' : '') + '>' +
            '<span>账号启用（取消勾选则无法登录）</span></label>' +
        '</div>' +
        '<div class="msg" id="ue-msg" style="margin-top:10px"></div></div>' +
        '<div class="modal-foot"><span class="spacer"></span>' +
          '<button type="button" class="btn" data-close>取消</button>' +
          '<button type="button" class="btn btn-primary" id="ue-ok">保存</button></div>' +
      '</form></div>';

    openModal(html, function (root) {
      wireForm(root, 'ue-form', 'ue-ok', async function () {
        var msg = root.querySelector('#ue-msg');
        var btn = root.querySelector('#ue-ok');
        btn.disabled = true;
        msg.className = 'msg';
        msg.textContent = '保存中…';

        try {
          var r = await db.rpc('admin_update_profile', {
            p_id: u.id,
            p_role: root.querySelector('#ue-role').value,
            p_quota: Number(root.querySelector('#ue-quota').value) || 100,
            p_active: root.querySelector('#ue-active').checked,
            p_name: String(root.querySelector('#ue-name').value || '').trim() || null
          });
          if (r.error) throw r.error;
          toast('已保存', 'ok');
          closeModal();
          renderTeam();
        } catch (err) {
          msg.className = 'msg err';
          msg.textContent = errMsg(err);
          btn.disabled = false;
        }
      });
    });
  }

  function resetPwdForm(u) {
    var html =
      '<div class="modal"><div class="modal-head"><h3>重置密码</h3>' +
        '<button class="modal-close" data-close>✕</button></div>' +
      '<div class="modal-body">' +
        '<p class="dim" style="font-size:13px;margin-bottom:12px">' + esc(u.display_name) + ' · ' + esc(u.email || '') + '</p>' +
        '<label class="field"><span>新密码</span><input id="rp-pwd" type="text" placeholder="至少 6 位"></label>' +
        '<div class="msg" id="rp-msg" style="margin-top:10px"></div>' +
      '</div>' +
      '<div class="modal-foot"><span class="spacer"></span>' +
        '<button class="btn" data-close>取消</button>' +
        '<button class="btn btn-primary" id="rp-ok">重置</button></div></div>';

    openModal(html, function (root) {
      var closer = root.querySelector('[data-close]');
      if (closer) closer.addEventListener('click', closeModal);

      root.querySelector('#rp-ok').addEventListener('click', async function () {
        var msg = root.querySelector('#rp-msg');
        var btn = root.querySelector('#rp-ok');
        var pwd = String(root.querySelector('#rp-pwd').value || '');
        if (pwd.length < 6) { msg.className = 'msg err'; msg.textContent = '密码至少 6 位'; return; }

        btn.disabled = true;
        msg.className = 'msg';
        msg.textContent = '处理中…';
        try {
          await callAdminUsers({ action: 'reset', user_id: u.id, password: pwd });
          toast('密码已重置', 'ok');
          closeModal();
        } catch (err) {
          msg.className = 'msg err';
          msg.textContent = errMsg(err);
          btn.disabled = false;
        }
      });
    });
  }

  function deleteUserForm(u) {
    var html =
      '<div class="modal"><div class="modal-head"><h3>删除账号</h3>' +
        '<button class="modal-close" data-close>✕</button></div>' +
      '<div class="modal-body">' +
        '<div class="banner banner-err">将删除账号「' + esc(u.display_name) + '」（' + esc(u.email || '') + '）。' +
        'TA 私海里的 ' + u.private_count + ' 个客户会先被释放到公海，不会被一起删掉。</div>' +
        '<div class="msg" id="du-msg"></div>' +
      '</div>' +
      '<div class="modal-foot"><span class="spacer"></span>' +
        '<button class="btn" data-close>取消</button>' +
        '<button class="btn btn-danger" id="du-ok">确认删除账号</button></div></div>';

    openModal(html, function (root) {
      var closer = root.querySelector('[data-close]');
      if (closer) closer.addEventListener('click', closeModal);

      root.querySelector('#du-ok').addEventListener('click', async function () {
        var msg = root.querySelector('#du-msg');
        var btn = root.querySelector('#du-ok');
        btn.disabled = true;
        msg.className = 'msg';
        msg.textContent = '处理中…';
        try {
          await callAdminUsers({ action: 'delete', user_id: u.id });
          toast('账号已删除', 'ok');
          closeModal();
          renderTeam();
        } catch (err) {
          msg.className = 'msg err';
          msg.textContent = errMsg(err);
          btn.disabled = false;
        }
      });
    });
  }

  /* ---------------------------------------------------------------- 启动 */
  bootSession();
})();
