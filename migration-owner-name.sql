-- ============================================================
-- 修复「原归属」为空
-- 原因：customers.owner_name 没有被写入，释放到公海时复制过去是空值
-- 做法：补历史数据 + 加触发器，以后新增/改归属/释放都自动带姓名
-- 在 SQL Editor 整体执行一次，可重复执行
-- ============================================================

begin;

-- ① 客户表：按 owner_id 把缺失的负责人姓名补上
update public.customers c
set owner_name = p.display_name
from public.profiles p
where c.owner_id = p.id
  and (c.owner_name is null or c.owner_name = '');

-- ② 以后新增或改归属时自动填名字（批量导入也走这里）
create or replace function public.sync_customer_owner_name() returns trigger
language plpgsql
security definer
set search_path = public
as $body$
begin
  if new.owner_id is not null and (new.owner_name is null or new.owner_name = '') then
    select p.display_name into new.owner_name
    from public.profiles p
    where p.id = new.owner_id;
  end if;
  return new;
end;
$body$;

drop trigger if exists trg_sync_customer_owner_name on public.customers;
create trigger trg_sync_customer_owner_name
before insert or update on public.customers
for each row execute function public.sync_customer_owner_name();

-- ③ 公海表：回填「原归属」，并挂触发器
do $do$
declare
  col text;
begin
  foreach col in array array['last_owner_id', 'owner_id', 'prev_owner_id', 'original_owner_id'] loop

    if exists (
      select 1 from information_schema.columns
      where table_schema = 'public' and table_name = 'public_pool' and column_name = col
    ) then

      execute format($fmt$
        update public.public_pool pp
        set last_owner_name = p.display_name
        from public.profiles p
        where pp.%1$I = p.id
          and (pp.last_owner_name is null or pp.last_owner_name = '')
      $fmt$, col);

      raise notice '公海回填使用列：%', col;

      execute format($fmt$
        create or replace function public.sync_pool_owner_name() returns trigger
        language plpgsql security definer set search_path = public as $b$
        begin
          if new.%1$I is not null and (new.last_owner_name is null or new.last_owner_name = '') then
            select p.display_name into new.last_owner_name
            from public.profiles p where p.id = new.%1$I;
          end if;
          return new;
        end;
        $b$;
      $fmt$, col);

      execute 'drop trigger if exists trg_sync_pool_owner_name on public.public_pool';
      execute 'create trigger trg_sync_pool_owner_name before insert or update on public.public_pool for each row execute function public.sync_pool_owner_name()';

      exit;
    end if;
  end loop;
end
$do$;

commit;

-- ④ 核对结果
select
  (select count(*) from public.customers   where owner_name is null)      as "客户缺姓名条数",
  (select count(*) from public.public_pool where last_owner_name is null) as "公海缺原归属条数";
