/* ============================================================
   唯一需要改的文件
   Supabase Dashboard → Settings → API Keys
   - Project URL      → SUPABASE_URL
   - publishable key  → SUPABASE_ANON_KEY（等同旧的 anon 公开密钥）
   ⚠️ 绝不要填 secret / service_role key，它能绕过所有权限，只能放在云函数里
   ============================================================ */

window.APP_CONFIG = {
  SUPABASE_URL: 'https://udoocaewtofzwvfanpsa.supabase.co',
  SUPABASE_ANON_KEY: 'sb_publishable_fr_Lru6JxrgxUs6hQ8BzzA_D93maR5D'
};
