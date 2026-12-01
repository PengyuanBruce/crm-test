-- ============================================================================
--  客户管理 CRM · 全量重建脚本
--  用法：Supabase → SQL Editor → 新建查询 → 全文粘贴 → Run
--  注意：本脚本会 DROP 掉旧表并重建，历史数据不保留（已确认清空重建）
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 0. 清理旧结构
-- ---------------------------------------------------------------------------
drop view  if exists public.public_pool cascade;
drop table if exists public.customer_logs  cascade;
drop table if exists public.visit_records  cascade;
drop table if exists public.customers      cascade;
drop table if exists public.profiles       cascade;
drop type  if exists public.visit_type;
drop type  if exists public.user_role;
drop trigger if exists on_auth_user_created on auth.users;

-- ---------------------------------------------------------------------------
-- 1. 枚举类型
-- ---------------------------------------------------------------------------
create type public.user_role  as enum ('admin', 'sales');
create type public.visit_type as enum ('phone', 'onsite');   -- 电话拜访 / 上门拜访

-- ---------------------------------------------------------------------------
-- 2. 账号档案
--    与 auth.users 一对一；role 决定权限，quota 决定私海库容
-- ---------------------------------------------------------------------------
create table public.profiles (
  id           uuid primary key references auth.users(id) on delete cascade,
  email        text,
  display_name text        not null default '',
  role         public.user_role not null default 'sales',
  quota        int         not null default 100 check (quota between 1 and 5000),
  active       boolean     not null default true,
  created_at   timestamptz not null default now()
);

comment on table  public.profiles       is '账号档案：角色、库容、启停';
comment on column public.profiles.quota is '私海库容上限，默认 100';

-- ---------------------------------------------------------------------------
-- 3. 归一化函数（用于查冲突；必须是 immutable 才能做生成列）
-- ---------------------------------------------------------------------------
create or replace function public.norm_phone(txt text)
returns text language sql immutable parallel safe as $$
  select nullif(regexp_replace(coalesce(txt, ''), '[^0-9]', '', 'g'), '')
$$;

create or replace function public.norm_email(txt text)
returns text language sql immutable parallel safe as $$
  select nullif(lower(btrim(coalesce(txt, ''))), '')
$$;

-- 去空格、标点，去常见公司后缀，用于「疑似同名」判断
create or replace function public.norm_company(txt text)
returns text language sql immutable parallel safe as $$
  select nullif(
    regexp_replace(
      regexp_replace(
        lower(coalesce(txt, '')),
        '(有限责任公司|股份有限公司|有限公司|company limited|co\.?[ ]?ltd\.?|limited|ltd\.?|inc\.?|llc|corp\.?|corporation|gmbh|sarl|pte\.?[ ]?ltd\.?)',
        '', 'g'
      ),
      '[\s()\[\]【】（）.,;:!?&/\\_\-]+', '', 'g'
    ),
    ''
  )
$$;

-- ---------------------------------------------------------------------------
-- 4. 客户主表
-- ---------------------------------------------------------------------------
create table public.customers (
  id            uuid primary key default gen_random_uuid(),

  -- 客户资料
  company_name  text not null check (char_length(company_name) between 1 and 120),
  country       text check (char_length(country)  <= 60),
  product       text check (char_length(product)  <= 200),
  kp            text check (char_length(kp)       <= 80),
  phone         text check (char_length(phone)    <= 40),
  email         text check (char_length(email)    <= 120),
  website       text check (char_length(website)  <= 200),
  address       text check (char_length(address)  <= 300),
  note          text check (char_length(note)     <= 2000),

  -- 归属
  status        text not null default 'private' check (status in ('private', 'public')),
  owner_id      uuid references public.profiles(id) on delete set null,
  owner_name    text,
  private_since timestamptz not null default now(),   -- 本次进入私海的时间（30 天基准）
  last_visit_at timestamptz,                          -- 最近一次拜访时间

  -- 释放 / 删除
  released_at   timestamptz,
  release_reason text,
  deleted_at    timestamptz,
  deleted_by    uuid references public.profiles(id) on delete set null,

  -- 创建
  created_by    uuid references public.profiles(id) on delete set null,
  created_by_name text,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),

  -- 冲突检测用的归一化列（自动计算，前端不可写）
  phone_norm    text generated always as (public.norm_phone(phone))     stored,
  email_norm    text generated always as (public.norm_email(email))     stored,
  company_norm  text generated always as (public.norm_company(company_name)) stored
);

comment on table  public.customers               is '客户主表：私海/公海共用一张表，靠 status + owner_id 区分';
comment on column public.customers.private_since is '本次入私海时间；30 天无拜访基准 = greatest(private_since, last_visit_at)';
comment on column public.customers.deleted_at    is '软删除时间，非空即为回收站内';

-- 普通索引
create index customers_status_idx        on public.customers (status) where deleted_at is null;
create index customers_owner_idx         on public.customers (owner_id) where deleted_at is null;
create index customers_deleted_idx       on public.customers (deleted_at) where deleted_at is not null;
create index customers_created_by_idx    on public.customers (created_by, created_at desc);
create index customers_company_norm_idx  on public.customers (company_norm);

-- 电话 / 邮箱全局唯一（软删除的行不参与）
create unique index customers_phone_uk on public.customers (phone_norm)
  where deleted_at is null and phone_norm is not null;
create unique index customers_email_uk on public.customers (email_norm)
  where deleted_at is null and email_norm is not null;

-- ---------------------------------------------------------------------------
-- 5. 拜访记录
-- ---------------------------------------------------------------------------
create table public.visit_records (
  id          uuid primary key default gen_random_uuid(),
  customer_id uuid not null references public.customers(id) on delete cascade,
  user_id     uuid not null references public.profiles(id) on delete cascade,
  user_name   text,
  type        public.visit_type not null,
  content     text check (char_length(content) <= 2000),
  visited_at  timestamptz not null default now(),
  created_at  timestamptz not null default now()
);

create index visit_customer_idx on public.visit_records (customer_id, visited_at desc);
create index visit_user_idx     on public.visit_records (user_id, visited_at desc);

-- ---------------------------------------------------------------------------
-- 6. 操作日志（只追加，不修改）
-- ---------------------------------------------------------------------------
create table public.customer_logs (
  id            bigserial primary key,
  customer_id   uuid,
  customer_name text,
  action        text not null,   -- create / claim / release / assign / delete / restore / auto_release / visit / update
  actor_id      uuid,
  actor_name    text,
  detail        text,
  created_at    timestamptz not null default now()
);

create index customer_logs_customer_idx on public.customer_logs (customer_id, created_at desc);
create index customer_logs_actor_idx    on public.customer_logs (actor_id, created_at desc);

-- ---------------------------------------------------------------------------
-- 7. 新账号自动建档：第一个注册的账号自动成为管理员
-- ---------------------------------------------------------------------------
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_role public.user_role;
  v_name text;
  v_meta_role text;
begin
  v_name := nullif(btrim(coalesce(new.raw_user_meta_data->>'display_name', '')), '');
  if v_name is null then
    v_name := split_part(coalesce(new.email, 'user'), '@', 1);
  end if;

  -- 系统里还没有管理员 → 首个账号直接给管理员
  if not exists (select 1 from public.profiles where role = 'admin') then
    v_role := 'admin';
  else
    v_meta_role := lower(btrim(coalesce(new.raw_user_meta_data->>'role', '')));
    if v_meta_role = 'admin' then
      v_role := 'admin';
    else
      v_role := 'sales';
    end if;
  end if;

  insert into public.profiles (id, email, display_name, role)
  values (new.id, new.email, v_name, v_role)
  on conflict (id) do update
    set email = excluded.email;

  return new;
end;
$$;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- ---------------------------------------------------------------------------
-- 8. 库容触发器：变更为「私海 + 有归属」时校验上限
-- ---------------------------------------------------------------------------
create or replace function public.enforce_quota()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_quota int;
  v_used  int;
  v_check boolean := false;
begin
  if new.status = 'private' and new.owner_id is not null then
    if tg_op = 'INSERT' then
      v_check := true;
    elsif old.status <> 'private' then
      v_check := true;
    elsif old.owner_id is distinct from new.owner_id then
      v_check := true;
    end if;
  end if;

  if v_check then
    select quota into v_quota from public.profiles where id = new.owner_id;
    v_quota := coalesce(v_quota, 100);

    select count(*) into v_used
      from public.customers
     where owner_id = new.owner_id
       and status = 'private'
       and deleted_at is null
       and id is distinct from new.id;

    if v_used >= v_quota then
      raise exception '私海已满（上限 % 个），请先把部分客户开放到公海', v_quota
        using errcode = 'P0001';
    end if;
  end if;
  return new;
end;
$$;

create trigger customers_quota_check
  before insert or update on public.customers
  for each row execute function public.enforce_quota();

-- ---------------------------------------------------------------------------
-- 9. 拜访触发器：回写 customers.last_visit_at
-- ---------------------------------------------------------------------------
create or replace function public.touch_last_visit()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.customers
     set last_visit_at = greatest(coalesce(last_visit_at, new.visited_at), new.visited_at),
         updated_at    = now()
   where id = new.customer_id;
  return new;
end;
$$;

create trigger visit_records_touch
  after insert on public.visit_records
  for each row execute function public.touch_last_visit();

-- ---------------------------------------------------------------------------
-- 9.1 账号被删除时，先把其私海客户释放回公海（兜底，防止出现无主的私海客户）
--     不管是页面删号还是直接在后台删用户，都会走到这里
-- ---------------------------------------------------------------------------
create or replace function public.release_on_profile_delete()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.customers
     set status = 'public',
         owner_id = null,
         owner_name = null,
         released_at = now(),
         release_reason = '原负责人账号被删除，自动释放公海',
         updated_at = now()
   where owner_id = old.id
     and status = 'private'
     and deleted_at is null;
  return old;
end;
$$;

drop trigger if exists profiles_release_before_delete on public.profiles;
create trigger profiles_release_before_delete
  before delete on public.profiles
  for each row execute function public.release_on_profile_delete();

-- ============================================================================
--  权限模型
--  原则：表级只给 SELECT；所有写操作只能走 SECURITY DEFINER 的 RPC
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 10. 身份判断函数
-- ---------------------------------------------------------------------------
create or replace function public.is_admin()
returns boolean
language sql stable security definer
set search_path = public
as $$
  select exists (
    select 1 from public.profiles
     where id = auth.uid() and role = 'admin' and active
  );
$$;

create or replace function public.my_name()
returns text
language sql stable security definer
set search_path = public
as $$
  select coalesce(
    (select nullif(display_name, '') from public.profiles where id = auth.uid()),
    '未知'
  );
$$;

-- ---------------------------------------------------------------------------
-- 11. 公海视图：给前端列表用，不暴露电话/邮箱/备注
--     security_invoker 保证底层 RLS 仍然生效
-- ---------------------------------------------------------------------------
create or replace view public.public_pool
with (security_invoker = true) as
select id, company_name, country, product, kp, website, address,
       owner_name as last_owner_name,
       released_at, release_reason,
       private_since, last_visit_at, created_at
  from public.customers
 where status = 'public' and deleted_at is null;

-- ---------------------------------------------------------------------------
-- 12. 开启 RLS
-- ---------------------------------------------------------------------------
alter table public.profiles       enable row level security;
alter table public.customers      enable row level security;
alter table public.visit_records  enable row level security;
alter table public.customer_logs  enable row level security;

-- profiles：所有人可读安全字段（列级授权在下面限制范围）
drop policy if exists profiles_read on public.profiles;
create policy profiles_read on public.profiles
  for select to authenticated using (true);

-- customers：管理员看全部；业务员看自己的私海 + 全部公海（不含已删）
drop policy if exists customers_read on public.customers;
create policy customers_read on public.customers
  for select to authenticated
  using (
    public.is_admin()
    or (deleted_at is null and (owner_id = auth.uid() or status = 'public'))
  );

-- visit_records：管理员看全部；业务员看自己的记录和自己客户的记录
drop policy if exists visits_read on public.visit_records;
create policy visits_read on public.visit_records
  for select to authenticated
  using (
    public.is_admin()
    or user_id = auth.uid()
    or exists (
      select 1 from public.customers c
       where c.id = visit_records.customer_id
         and c.deleted_at is null
         and c.owner_id = auth.uid()
    )
  );

-- visit_records：允许业务员给自己私海里的客户写拜访记录
drop policy if exists visits_insert on public.visit_records;
create policy visits_insert on public.visit_records
  for insert to authenticated
  with check (
    user_id = auth.uid()
    and exists (
      select 1 from public.customers c
       where c.id = visit_records.customer_id
         and c.deleted_at is null
         and (c.owner_id = auth.uid() or public.is_admin())
    )
  );

-- customer_logs：管理员看全部；业务员看自己的动作 + 自己客户的日志
drop policy if exists logs_read on public.customer_logs;
create policy logs_read on public.customer_logs
  for select to authenticated
  using (
    public.is_admin()
    or actor_id = auth.uid()
    or exists (
      select 1 from public.customers c
       where c.id = customer_logs.customer_id
         and c.deleted_at is null
         and c.owner_id = auth.uid()
    )
  );

-- ---------------------------------------------------------------------------
-- 13. 表 / 列级授权（关键：不授 INSERT/UPDATE/DELETE，写只能过 RPC）
-- ---------------------------------------------------------------------------
revoke all on public.profiles      from anon, authenticated;
revoke all on public.customers     from anon, authenticated;
revoke all on public.visit_records from anon, authenticated;
revoke all on public.customer_logs from anon, authenticated;
revoke all on public.public_pool   from anon, authenticated;

-- profiles 只放出非敏感列（email 仅管理员通过 RPC 取）
grant select (id, display_name, role, quota, active) on public.profiles to authenticated;

grant select on public.customers      to authenticated;
grant select on public.visit_records  to authenticated;
grant insert on public.visit_records  to authenticated;   -- 受上面 visits_insert 策略约束
grant select on public.customer_logs  to authenticated;
grant select on public.public_pool    to authenticated;

grant usage, select on sequence public.customer_logs_id_seq to authenticated;

-- service_role 是 Edge Function 用的角色：它不走 RLS，但仍需要表级授权，
-- 而且 profiles 上只有 authenticated 的读策略，需要单独补一条
grant usage on schema public to service_role;
grant all on all tables in schema public to service_role;
grant all on all sequences in schema public to service_role;
alter default privileges in schema public grant all on tables to service_role;
alter default privileges in schema public grant all on sequences to service_role;

drop policy if exists profiles_service on public.profiles;
create policy profiles_service on public.profiles
  for all to service_role using (true) with check (true);

-- ============================================================================
--  业务 RPC：所有写操作只走这里
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 14. 内部小工具：写一条日志
-- ---------------------------------------------------------------------------
create or replace function public.log_action(
  p_customer_id uuid, p_customer_name text, p_action text, p_detail text
) returns void
language sql security definer
set search_path = public
as $$
  insert into public.customer_logs (customer_id, customer_name, action, actor_id, actor_name, detail)
  values (p_customer_id, p_customer_name, p_action, auth.uid(), public.my_name(), p_detail);
$$;

-- ---------------------------------------------------------------------------
-- 15. 查冲突
--     返回与入参在「电话 / 邮箱 / 公司名」上命中的已有客户
-- ---------------------------------------------------------------------------
create or replace function public.check_conflict(
  p_company text default null,
  p_phone   text default null,
  p_email   text default null
)
returns table (
  match_type    text,
  customer_id   uuid,
  company_name  text,
  country       text,
  status        text,
  owner         text,
  created_at    timestamptz
)
language sql stable security definer
set search_path = public
as $$
  select distinct on (x.customer_id)
         x.match_type, x.customer_id, x.company_name, x.country, x.status, x.owner, x.created_at
    from (
      select c.id as customer_id,
             c.company_name, c.country, c.status::text as status,
             c.owner_name as owner, c.created_at,
             case
               when public.norm_phone(p_phone) is not null and c.phone_norm = public.norm_phone(p_phone) then 1
               when public.norm_email(p_email) is not null and c.email_norm = public.norm_email(p_email) then 2
               else 3
             end as prio,
             case
               when public.norm_phone(p_phone) is not null and c.phone_norm = public.norm_phone(p_phone) then 'phone'
               when public.norm_email(p_email) is not null and c.email_norm = public.norm_email(p_email) then 'email'
               else 'company'
             end as match_type
        from public.customers c
       where c.deleted_at is null
         and (
           (public.norm_phone(p_phone) is not null and c.phone_norm = public.norm_phone(p_phone))
           or (public.norm_email(p_email) is not null and c.email_norm = public.norm_email(p_email))
           or (public.norm_company(p_company) is not null and c.company_norm = public.norm_company(p_company))
         )
    ) x
   order by x.customer_id, x.prio
   limit 20;
$$;

-- ---------------------------------------------------------------------------
-- 16. 新增客户（进自己的私海）
-- ---------------------------------------------------------------------------
create or replace function public.create_customer(
  p_company text,
  p_country text default null,
  p_product text default null,
  p_kp      text default null,
  p_phone   text default null,
  p_email   text default null,
  p_website text default null,
  p_address text default null,
  p_note    text default null,
  p_force   boolean default false
)
returns public.customers
language plpgsql security definer
set search_path = public
as $$
declare
  v_uid  uuid := auth.uid();
  v_prof public.profiles;
  v_row  public.customers;
  v_name text;
begin
  if v_uid is null then raise exception '未登录'; end if;

  select * into v_prof from public.profiles where id = v_uid;
  if v_prof.id is null or not v_prof.active then
    raise exception '账号不可用，请联系管理员';
  end if;

  if nullif(btrim(coalesce(p_company, '')), '') is null then
    raise exception '公司名必填';
  end if;

  -- 电话 / 邮箱：硬冲突，直接拒绝
  if exists (
    select 1 from public.customers
     where deleted_at is null
       and ((public.norm_phone(p_phone) is not null and phone_norm = public.norm_phone(p_phone))
         or (public.norm_email(p_email) is not null and email_norm = public.norm_email(p_email)))
  ) then
    raise exception '该客户的电话或邮箱已存在，不能重复录入（先点「查冲突」看归属）'
      using errcode = 'P0001';
  end if;

  -- 公司名：软冲突，确认后可强制新增
  if not p_force
     and public.norm_company(p_company) is not null
     and exists (
       select 1 from public.customers
        where deleted_at is null and company_norm = public.norm_company(p_company)
     ) then
    raise exception '公司名与已有客户重复，确认是不同客户请勾选「仍然新增」'
      using errcode = 'P0001';
  end if;

  v_name := coalesce(nullif(v_prof.display_name, ''), v_prof.email, '业务员');

  insert into public.customers (
    company_name, country, product, kp, phone, email, website, address, note,
    status, owner_id, owner_name, private_since,
    created_by, created_by_name
  ) values (
    btrim(p_company), nullif(btrim(coalesce(p_country, '')), ''), nullif(btrim(coalesce(p_product, '')), ''),
    nullif(btrim(coalesce(p_kp, '')), ''), nullif(btrim(coalesce(p_phone, '')), ''),
    nullif(btrim(coalesce(p_email, '')), ''), nullif(btrim(coalesce(p_website, '')), ''),
    nullif(btrim(coalesce(p_address, '')), ''), nullif(btrim(coalesce(p_note, '')), ''),
    'private', v_uid, v_name, now(),
    v_uid, v_name
  )
  returning * into v_row;

  perform public.log_action(v_row.id, v_row.company_name, 'create', '新增客户，进入私海');
  return v_row;
end;
$$;

-- ---------------------------------------------------------------------------
-- 17. 修改客户资料（负责人或管理员）
-- ---------------------------------------------------------------------------
create or replace function public.update_customer(
  p_id      uuid,
  p_company text,
  p_country text default null,
  p_product text default null,
  p_kp      text default null,
  p_phone   text default null,
  p_email   text default null,
  p_website text default null,
  p_address text default null,
  p_note    text default null
)
returns public.customers
language plpgsql security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_old public.customers;
  v_row public.customers;
begin
  select * into v_old from public.customers where id = p_id and deleted_at is null;
  if v_old.id is null then raise exception '客户不存在或已删除'; end if;
  if not (v_old.owner_id = v_uid or public.is_admin()) then
    raise exception '无权修改该客户';
  end if;

  if nullif(btrim(coalesce(p_company, '')), '') is null then
    raise exception '公司名必填';
  end if;

  if exists (
    select 1 from public.customers
     where deleted_at is null and id <> p_id
       and ((public.norm_phone(p_phone) is not null and phone_norm = public.norm_phone(p_phone))
         or (public.norm_email(p_email) is not null and email_norm = public.norm_email(p_email))
         or (public.norm_company(p_company) is not null and company_norm = public.norm_company(p_company)))
  ) then
    raise exception '修改后的信息与已有客户冲突，请先查冲突';
  end if;

  update public.customers
     set company_name = btrim(p_company),
         country  = nullif(btrim(coalesce(p_country, '')), ''),
         product  = nullif(btrim(coalesce(p_product, '')), ''),
         kp       = nullif(btrim(coalesce(p_kp, '')), ''),
         phone    = nullif(btrim(coalesce(p_phone, '')), ''),
         email    = nullif(btrim(coalesce(p_email, '')), ''),
         website  = nullif(btrim(coalesce(p_website, '')), ''),
         address  = nullif(btrim(coalesce(p_address, '')), ''),
         note     = nullif(btrim(coalesce(p_note, '')), ''),
         updated_at = now()
   where id = p_id
  returning * into v_row;

  perform public.log_action(p_id, v_row.company_name, 'update', '修改客户资料');
  return v_row;
end;
$$;

-- ---------------------------------------------------------------------------
-- 18. 公海捡入
-- ---------------------------------------------------------------------------
create or replace function public.claim_customer(p_id uuid)
returns public.customers
language plpgsql security definer
set search_path = public
as $$
declare
  v_uid  uuid := auth.uid();
  v_prof public.profiles;
  v_row  public.customers;
  v_name text;
begin
  if v_uid is null then raise exception '未登录'; end if;

  select * into v_prof from public.profiles where id = v_uid;
  if v_prof.id is null or not v_prof.active then raise exception '账号不可用'; end if;
  v_name := coalesce(nullif(v_prof.display_name, ''), v_prof.email, '业务员');

  -- 同一业务员的并发操作串行化，避免同时超库容
  perform pg_advisory_xact_lock(hashtext(v_uid::text)::bigint);

  update public.customers
     set status = 'private',
         owner_id = v_uid,
         owner_name = v_name,
         private_since = now(),
         released_at = null,
         release_reason = null,
         updated_at = now()
   where id = p_id
     and status = 'public'
     and deleted_at is null
  returning * into v_row;

  if v_row.id is null then
    raise exception '该客户已被其他人捡入或已不在公海';
  end if;

  perform public.log_action(v_row.id, v_row.company_name, 'claim', '从公海捡入');
  return v_row;
end;
$$;

-- ---------------------------------------------------------------------------
-- 19. 开放到公海（负责人或管理员）
-- ---------------------------------------------------------------------------
create or replace function public.release_customer(p_id uuid, p_reason text default null)
returns public.customers
language plpgsql security definer
set search_path = public
as $$
declare
  v_uid  uuid := auth.uid();
  v_old  public.customers;
  v_row  public.customers;
  v_why  text;
begin
  select * into v_old from public.customers where id = p_id and deleted_at is null;
  if v_old.id is null then raise exception '客户不存在或已删除'; end if;
  if not (v_old.owner_id = v_uid or public.is_admin()) then
    raise exception '只能开放自己私海里的客户';
  end if;
  if v_old.status <> 'private' then raise exception '该客户已经在公海'; end if;

  v_why := coalesce(nullif(btrim(coalesce(p_reason, '')), ''), '手动开放公海');

  update public.customers
     set status = 'public',
         owner_id = null,
         owner_name = null,
         released_at = now(),
         release_reason = v_why,
         updated_at = now()
   where id = p_id
  returning * into v_row;

  perform public.log_action(p_id, v_row.company_name, 'release', '开放公海：' || v_why);
  return v_row;
end;
$$;

-- ---------------------------------------------------------------------------
-- 20. 记拜访（电话 / 上门）
-- ---------------------------------------------------------------------------
create or replace function public.add_visit(
  p_customer_id uuid,
  p_type        public.visit_type,
  p_content     text default null,
  p_visited_at  timestamptz default null
)
returns public.visit_records
language plpgsql security definer
set search_path = public
as $$
declare
  v_uid  uuid := auth.uid();
  v_c    public.customers;
  v_row  public.visit_records;
  v_name text;
begin
  if v_uid is null then raise exception '未登录'; end if;

  select * into v_c from public.customers where id = p_customer_id and deleted_at is null;
  if v_c.id is null then raise exception '客户不存在或已删除'; end if;
  if not (v_c.owner_id = v_uid or public.is_admin()) then
    raise exception '只能给自己私海里的客户记拜访';
  end if;

  v_name := public.my_name();

  insert into public.visit_records (customer_id, user_id, user_name, type, content, visited_at)
  values (p_customer_id, v_uid, v_name, p_type,
          nullif(btrim(coalesce(p_content, '')), ''),
          coalesce(p_visited_at, now()))
  returning * into v_row;

  perform public.log_action(p_customer_id, v_c.company_name, 'visit',
    case when p_type = 'phone' then '电话拜访' else '上门拜访' end);

  return v_row;
end;
$$;

-- ---------------------------------------------------------------------------
-- 21. 管理员：删除客户（软删除，进回收站）
-- ---------------------------------------------------------------------------
create or replace function public.admin_delete_customer(p_id uuid, p_reason text default null)
returns void
language plpgsql security definer
set search_path = public
as $$
declare
  v_row public.customers;
begin
  if not public.is_admin() then raise exception '仅管理员可删除客户'; end if;

  select * into v_row from public.customers where id = p_id and deleted_at is null;
  if v_row.id is null then raise exception '客户不存在或已删除'; end if;

  -- 软删除：保留归属信息，恢复时能回到原来的私海
  update public.customers
     set deleted_at = now(), deleted_by = auth.uid(), updated_at = now()
   where id = p_id;

  perform public.log_action(p_id, v_row.company_name, 'delete',
    '删除客户：' || coalesce(nullif(btrim(coalesce(p_reason, '')), ''), '未填原因'));
end;
$$;

-- ---------------------------------------------------------------------------
-- 22. 管理员：从回收站恢复
-- ---------------------------------------------------------------------------
create or replace function public.admin_restore_customer(p_id uuid)
returns void
language plpgsql security definer
set search_path = public
as $$
declare
  v_row public.customers;
begin
  if not public.is_admin() then raise exception '仅管理员可恢复客户'; end if;

  select * into v_row from public.customers where id = p_id and deleted_at is not null;
  if v_row.id is null then raise exception '回收站里没有这条记录'; end if;

  -- 恢复回私海前，确认原负责人还有空位
  if v_row.status = 'private' and v_row.owner_id is not null then
    if (select count(*) from public.customers
         where owner_id = v_row.owner_id and status = 'private' and deleted_at is null)
       >= (select quota from public.profiles where id = v_row.owner_id) then
      raise exception '原负责人私海已满，无法恢复到其私海；请先调整库容或指派他人';
    end if;
  end if;

  update public.customers
     set deleted_at = null, deleted_by = null, updated_at = now()
   where id = p_id;

  perform public.log_action(p_id, v_row.company_name, 'restore', '从回收站恢复');
end;
$$;

-- ---------------------------------------------------------------------------
-- 23. 管理员：把客户指派给某个业务员（或收回公海）
-- ---------------------------------------------------------------------------
create or replace function public.admin_assign_customer(p_id uuid, p_owner uuid)
returns void
language plpgsql security definer
set search_path = public
as $$
declare
  v_row public.customers;
  v_name text;
begin
  if not public.is_admin() then raise exception '仅管理员可指派客户'; end if;

  select * into v_row from public.customers where id = p_id and deleted_at is null;
  if v_row.id is null then raise exception '客户不存在或已删除'; end if;

  if p_owner is null then
    update public.customers
       set status = 'public', owner_id = null, owner_name = null,
           released_at = now(), release_reason = '管理员收回公海', updated_at = now()
     where id = p_id;
    perform public.log_action(p_id, v_row.company_name, 'assign', '管理员收回公海');
    return;
  end if;

  select coalesce(nullif(display_name, ''), email, '业务员') into v_name
    from public.profiles where id = p_owner and active;
  if v_name is null then raise exception '目标账号不存在或已停用'; end if;

  update public.customers
     set status = 'private', owner_id = p_owner, owner_name = v_name,
         private_since = now(), released_at = null, release_reason = null,
         updated_at = now()
   where id = p_id;

  perform public.log_action(p_id, v_row.company_name, 'assign', '管理员指派给 ' || v_name);
end;
$$;

-- ---------------------------------------------------------------------------
-- 24. 管理员：改角色 / 库容 / 启停
-- ---------------------------------------------------------------------------
create or replace function public.admin_update_profile(
  p_id     uuid,
  p_role   public.user_role default null,
  p_quota  int default null,
  p_active boolean default null,
  p_name   text default null
)
returns void
language plpgsql security definer
set search_path = public
as $$
declare
  v_old public.profiles;
begin
  if not public.is_admin() then raise exception '仅管理员可修改账号'; end if;

  select * into v_old from public.profiles where id = p_id;
  if v_old.id is null then raise exception '账号不存在'; end if;

  -- 不能把最后一个管理员降级或停用
  if (p_role is not null and p_role <> 'admin') or p_active = false then
    if v_old.role = 'admin'
       and (select count(*) from public.profiles where role = 'admin' and active) <= 1 then
      raise exception '至少要保留一个启用状态的管理员';
    end if;
  end if;

  -- 降低库容不能低于当前已占用
  if p_quota is not null then
    if (select count(*) from public.customers
         where owner_id = p_id and status = 'private' and deleted_at is null) > p_quota then
      raise exception '该账号私海已占用超过目标库容，无法下调';
    end if;
  end if;

  update public.profiles
     set role  = coalesce(p_role, role),
         quota = coalesce(p_quota, quota),
         active = coalesce(p_active, active),
         display_name = coalesce(nullif(btrim(coalesce(p_name, '')), ''), display_name)
   where id = p_id;

  -- 名字变了，把客户上的冗余名字同步
  if p_name is not null and nullif(btrim(p_name), '') is not null then
    update public.customers set owner_name = btrim(p_name), updated_at = now()
     where owner_id = p_id and deleted_at is null;
  end if;
end;
$$;

-- ---------------------------------------------------------------------------
-- 25. 管理员：账号列表（含邮箱与占用情况）
-- ---------------------------------------------------------------------------
create or replace function public.admin_list_members()
returns table (
  id uuid, email text, display_name text, role public.user_role,
  quota int, active boolean, private_count bigint, visits_30d bigint, created_at timestamptz
)
language plpgsql stable security definer
set search_path = public
as $$
begin
  if not public.is_admin() then raise exception '仅管理员可查看账号列表'; end if;

  return query
  select p.id, p.email, p.display_name, p.role, p.quota, p.active,
         (select count(*) from public.customers c
           where c.owner_id = p.id and c.status = 'private' and c.deleted_at is null),
         (select count(*) from public.visit_records v
           where v.user_id = p.id and v.visited_at > now() - interval '30 days'),
         p.created_at
    from public.profiles p
   order by (p.role = 'admin') desc, p.created_at;
end;
$$;

-- ---------------------------------------------------------------------------
-- 26. 看板数据：按人按天汇总
--     管理员看到所有人；业务员只看到自己
-- ---------------------------------------------------------------------------
create or replace function public.stats_overview(p_from date, p_to date)
returns table (
  day date, user_id uuid, display_name text, role public.user_role,
  new_customers bigint, claims bigint, visits bigint, phones bigint, onsites bigint
)
language plpgsql stable security definer
set search_path = public
as $$
declare
  v_admin boolean := public.is_admin();
  v_uid   uuid := auth.uid();
begin
  return query
  select d.d::date, p.id, p.display_name, p.role,
         (select count(*) from public.customers c
           where c.created_by = p.id and c.deleted_at is null
             and (c.created_at at time zone 'Asia/Shanghai')::date = d.d),
         (select count(*) from public.customer_logs l
           where l.actor_id = p.id and l.action = 'claim'
             and (l.created_at at time zone 'Asia/Shanghai')::date = d.d),
         (select count(*) from public.visit_records v
           where v.user_id = p.id
             and (v.visited_at at time zone 'Asia/Shanghai')::date = d.d),
         (select count(*) from public.visit_records v
           where v.user_id = p.id and v.type = 'phone'
             and (v.visited_at at time zone 'Asia/Shanghai')::date = d.d),
         (select count(*) from public.visit_records v
           where v.user_id = p.id and v.type = 'onsite'
             and (v.visited_at at time zone 'Asia/Shanghai')::date = d.d)
    from public.profiles p
    cross join (select generate_series(p_from, p_to, interval '1 day')::date as d) d
   where p.active
     and (v_admin or p.id = v_uid)
   order by d.d desc, p.display_name;
end;
$$;

-- ---------------------------------------------------------------------------
-- 27. 30 天无拜访 → 自动开放公海
-- ---------------------------------------------------------------------------
create or replace function public.auto_release_stale()
returns int
language plpgsql security definer
set search_path = public
as $$
declare
  v_ids uuid[];
  v_n   int;
begin
  select array_agg(id) into v_ids
    from public.customers
   where status = 'private'
     and deleted_at is null
     and greatest(private_since, coalesce(last_visit_at, private_since))
         < now() - interval '30 days';

  if v_ids is null then return 0; end if;
  v_n := array_length(v_ids, 1);

  insert into public.customer_logs (customer_id, customer_name, action, actor_id, actor_name, detail)
  select id, company_name, 'auto_release', null, '系统',
         '超过 30 天无拜访记录，自动开放公海'
    from public.customers where id = any(v_ids);

  update public.customers
     set status = 'public',
         owner_id = null,
         owner_name = null,
         released_at = now(),
         release_reason = '超过 30 天无拜访记录，自动开放公海',
         updated_at = now()
   where id = any(v_ids);

  return v_n;
end;
$$;

-- ---------------------------------------------------------------------------
-- 28. 定时任务：每天 18:00 UTC（北京时间 02:00）跑一次自动掉公海
-- ---------------------------------------------------------------------------
do $$
begin
  begin
    create extension if not exists pg_cron;
  exception when others then null;
  end;

  begin
    perform cron.unschedule('auto-release-stale-customers');
  exception when others then null;
  end;

  begin
    perform cron.schedule(
      'auto-release-stale-customers',
      '0 18 * * *',
      'select public.auto_release_stale();'
    );
  exception when others then
    raise notice 'pg_cron 未启用，自动掉公海需手动执行 select public.auto_release_stale();';
  end;
end $$;

-- ---------------------------------------------------------------------------
-- 29. 函数执行权限：只给登录用户，匿名一律不给
-- ---------------------------------------------------------------------------
do $$
declare
  fn text;
begin
  foreach fn in array array[
    'public.norm_phone(text)', 'public.norm_email(text)', 'public.norm_company(text)',
    'public.is_admin()', 'public.my_name()', 'public.log_action(uuid,text,text,text)',
    'public.check_conflict(text,text,text)',
    'public.create_customer(text,text,text,text,text,text,text,text,text,boolean)',
    'public.update_customer(uuid,text,text,text,text,text,text,text,text,text)',
    'public.claim_customer(uuid)', 'public.release_customer(uuid,text)',
    'public.add_visit(uuid,public.visit_type,text,timestamptz)',
    'public.admin_delete_customer(uuid,text)', 'public.admin_restore_customer(uuid)',
    'public.admin_assign_customer(uuid,uuid)',
    'public.admin_update_profile(uuid,public.user_role,int,boolean,text)',
    'public.admin_list_members()', 'public.stats_overview(date,date)',
    'public.auto_release_stale()'
  ]
  loop
    begin
      execute format('revoke all on function %s from public, anon', fn);
      execute format('grant execute on function %s to authenticated', fn);
    exception when others then
      raise notice '跳过 %：%', fn, sqlerrm;
    end;
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- 30. 自检
-- ---------------------------------------------------------------------------
-- select * from public.profiles;
-- select count(*) from public.customers;
-- select public.auto_release_stale();
-- select cron.job where jobname = 'auto-release-stale-customers';
