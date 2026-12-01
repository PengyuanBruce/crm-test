// ============================================================================
//  admin-users · 管理员专用账号管理云函数
//  职责：新建 / 删除 / 重置密码 —— 这三件事必须用 service_role，
//        绝不能放在浏览器里，所以收进 Edge Function。
//
//  鉴权：先验证调用者 JWT，再确认 profiles.role = 'admin'。
//        判定方式与应用内 RLS 保持一致（用调用者身份读 profiles），
//        失败时同时尝试 service_role 兜底，并把失败原因放进 detail 便于排查。
//
//  部署：Supabase Dashboard → Edge Functions → Deploy a new function
//        名称填 admin-users → 粘贴本文件 → Deploy
//        Settings 里把 "Verify JWT with legacy secret" 关掉（函数内部自己校验）
// ============================================================================

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.45.4';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json' },
  });
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: CORS });
  }

  try {
    const url = Deno.env.get('SUPABASE_URL')!;
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
    const anonKey = Deno.env.get('SUPABASE_ANON_KEY') ?? '';

    if (!serviceKey) {
      return json({ error: '云函数缺少 SUPABASE_SERVICE_ROLE_KEY，无法创建账号' }, 500);
    }

    const admin = createClient(url, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    // ---- 1. 校验调用者 ----
    const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();
    if (!token) return json({ error: '未登录' }, 401);

    const { data: userData, error: userErr } = await admin.auth.getUser(token);
    if (userErr || !userData?.user) {
      return json({ error: '登录状态已失效，请重新登录' }, 401);
    }
    const caller = userData.user;

    // ---- 2. 判定管理员：先用调用者身份读（与应用内 is_admin 同口径），再用 service_role 兜底 ----
    const notes: string[] = [];
    let isAdmin = false;

    if (anonKey) {
      const asUser = createClient(url, anonKey, {
        auth: { persistSession: false, autoRefreshToken: false },
        global: { headers: { Authorization: `Bearer ${token}` } },
      });
      const r = await asUser
        .from('profiles')
        .select('role, active')
        .eq('id', caller.id)
        .maybeSingle();

      if (r.error) notes.push('user-read: ' + r.error.message);
      else if (!r.data) notes.push('user-read: 查不到档案');
      else {
        notes.push(`user-read: role=${r.data.role}, active=${r.data.active}`);
        isAdmin = r.data.role === 'admin' && r.data.active === true;
      }
    } else {
      notes.push('缺少 SUPABASE_ANON_KEY');
    }

    if (!isAdmin) {
      const r2 = await admin
        .from('profiles')
        .select('role, active')
        .eq('id', caller.id)
        .maybeSingle();

      if (r2.error) notes.push('svc-read: ' + r2.error.message);
      else if (!r2.data) notes.push('svc-read: 查不到档案');
      else {
        notes.push(`svc-read: role=${r2.data.role}, active=${r2.data.active}`);
        isAdmin = r2.data.role === 'admin' && r2.data.active === true;
      }
    }

    if (!isAdmin) {
      return json({ error: '当前账号没有管理员权限', detail: notes.join(' | '), uid: caller.id }, 403);
    }

    const body = await req.json().catch(() => ({} as Record<string, unknown>));
    const action = String((body as any).action || '');

    // ---- 3. 新建账号 ----
    if (action === 'create') {
      const email = String((body as any).email || '').trim().toLowerCase();
      const password = String((body as any).password || '');
      const name = String((body as any).display_name || '').trim();
      const role = (body as any).role === 'admin' ? 'admin' : 'sales';
      const quota = Math.max(1, Math.min(5000, Number((body as any).quota) || 100));

      if (!email || !password) return json({ error: '邮箱和密码必填' }, 400);
      if (password.length < 6) return json({ error: '密码至少 6 位' }, 400);

      const { data: created, error } = await admin.auth.admin.createUser({
        email,
        password,
        email_confirm: true,
        user_metadata: { display_name: name, role },
      });
      if (error) {
        let msg = error.message || '创建失败';
        if (/already been registered|already registered|duplicate/i.test(msg)) {
          msg = '这个邮箱已经注册过了，换一个邮箱或直接在列表里编辑已有账号';
        }
        return json({ error: msg }, 400);
      }

      // 触发器已建好档案，这里补 quota / role / 名称
      const patch: Record<string, unknown> = { quota };
      if (name) patch.display_name = name;
      if (role === 'admin') patch.role = 'admin';
      const { error: patchErr } = await admin.from('profiles').update(patch).eq('id', created.user!.id);

      return json({ ok: true, id: created.user!.id, warn: patchErr ? patchErr.message : null });
    }

    // ---- 4. 删除账号 ----
    if (action === 'delete') {
      const uid = String((body as any).user_id || '');
      if (!uid) return json({ error: '缺少 user_id' }, 400);
      if (uid === caller.id) return json({ error: '不能删除当前登录的账号' }, 400);

      const { data: target, error: targetErr } = await admin
        .from('profiles')
        .select('role, display_name')
        .eq('id', uid)
        .maybeSingle();

      // 不要把「读不到」一律当成「不存在」：权限问题要如实暴露出来
      if (targetErr) {
        return json({
          error: '读取账号档案失败：' + targetErr.message,
          hint: '通常是 service_role 缺少 public.profiles 的表级授权，执行 schema.sql 末尾的授权段',
        }, 500);
      }
      if (!target) return json({ error: '账号不存在' }, 404);

      if (target.role === 'admin') {
        const { count } = await admin
          .from('profiles')
          .select('id', { count: 'exact', head: true })
          .eq('role', 'admin')
          .eq('active', true);
        if ((count || 0) <= 1) {
          return json({ error: '至少要保留一个启用状态的管理员' }, 400);
        }
      }

      // 先把私海客户释放到公海，绝不连带删客户
      const { data: released } = await admin
        .from('customers')
        .update({
          status: 'public',
          owner_id: null,
          owner_name: null,
          released_at: new Date().toISOString(),
          release_reason: '原负责人账号被删除，自动释放公海',
        })
        .eq('owner_id', uid)
        .eq('status', 'private')
        .is('deleted_at', null)
        .select('id, company_name');

      if (released && released.length) {
        await admin.from('customer_logs').insert(
          released.map((r: any) => ({
            customer_id: r.id,
            customer_name: r.company_name,
            action: 'release',
            actor_id: caller.id,
            actor_name: '系统',
            detail: `原负责人（${target.display_name || uid}）账号被删除，自动释放公海`,
          })),
        );
      }

      const { error } = await admin.auth.admin.deleteUser(uid);
      if (error) return json({ error: error.message }, 400);

      return json({ ok: true, released: released?.length || 0 });
    }

    // ---- 5. 重置密码 ----
    if (action === 'reset') {
      const uid = String((body as any).user_id || '');
      const password = String((body as any).password || '');
      if (!uid) return json({ error: '缺少 user_id' }, 400);
      if (password.length < 6) return json({ error: '密码至少 6 位' }, 400);

      const { error } = await admin.auth.admin.updateUserById(uid, { password });
      if (error) return json({ error: error.message }, 400);

      return json({ ok: true });
    }

    return json({ error: '未知操作：' + action }, 400);
  } catch (e) {
    return json({ error: String((e as Error)?.message || e) }, 500);
  }
});
