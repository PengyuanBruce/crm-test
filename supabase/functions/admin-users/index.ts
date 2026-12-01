// ============================================================================
//  admin-users · 管理员专用账号管理云函数
//  职责：新建 / 删除 / 重置密码 —— 这三件事必须用 service_role，
//        绝不能放在浏览器里，所以收进 Edge Function。
//  鉴权：先验证调用者 JWT，再查 profiles.role 是否 admin。
//
//  部署：Supabase Dashboard → Edge Functions → Deploy a new function
//        名称填 admin-users → 把本文件全文粘进去 → 关闭 "Verify JWT"
//        （函数内部已自行校验，关闭后 CORS 预检才不会 401）→ Deploy
//  SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY 由平台自动注入，无需手动配置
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
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const admin = createClient(url, serviceKey, { auth: { persistSession: false } });

    // ---- 1. 校验调用者 ----
    const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();
    if (!token) return json({ error: '未登录' }, 401);

    const { data: userData, error: userErr } = await admin.auth.getUser(token);
    if (userErr || !userData?.user) return json({ error: '登录状态已失效，请重新登录' }, 401);

    const caller = userData.user;
    const { data: prof } = await admin
      .from('profiles')
      .select('role, active')
      .eq('id', caller.id)
      .maybeSingle();

    if (!prof || prof.role !== 'admin' || !prof.active) {
      return json({ error: '仅管理员可执行账号管理' }, 403);
    }

    const body = await req.json().catch(() => ({} as Record<string, unknown>));
    const action = String((body as any).action || '');

    // ---- 2. 新建账号 ----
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
      if (error) return json({ error: error.message }, 400);

      // 触发器已建好档案，这里补 quota / role / 名称
      const patch: Record<string, unknown> = { quota };
      if (name) patch.display_name = name;
      if (role === 'admin') patch.role = 'admin';
      await admin.from('profiles').update(patch).eq('id', created.user!.id);

      return json({ ok: true, id: created.user!.id });
    }

    // ---- 3. 删除账号 ----
    if (action === 'delete') {
      const uid = String((body as any).user_id || '');
      if (!uid) return json({ error: '缺少 user_id' }, 400);
      if (uid === caller.id) return json({ error: '不能删除当前登录的账号' }, 400);

      const { data: target } = await admin
        .from('profiles')
        .select('role, display_name')
        .eq('id', uid)
        .maybeSingle();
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

    // ---- 4. 重置密码 ----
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
