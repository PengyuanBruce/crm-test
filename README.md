# 客户管理 CRM（私海 / 公海 / 拜访 / 看板）

小满式的轻量 B2B 客户管理：一个管理员带若干业务员，客户分**私海**和**公海**，
每人 100 个库容，30 天没拜访自动掉公海，管理员有按人按天的数据看板。

纯静态页面 + Supabase，**不需要构建工具、不需要 npm、不需要服务器**。

**线上地址**：https://pengyuanbruce.github.io/crm-test/
（GitHub Pages，推送 `main` 后约 1 分钟自动重新部署）

---

## 一、功能清单

| 模块 | 说明 |
|---|---|
| 登录 | Supabase Auth 邮箱密码；停用的账号无法登录 |
| 我的私海 | 只看自己的客户；搜索、记拜访、开放公海、编辑 |
| 公海 | 所有业务员可见；显示原归属和释放原因；一键捡入 |
| 查冲突 | 新增/编辑时按电话、邮箱、公司名查重，命中直接拦下 |
| 拜访记录 | 电话拜访 / 上门拜访，可补录时间，带沟通内容 |
| 数据看板 | 管理员按人按天看新增、捡入、拜访、电话、上门 |
| 团队账号 | 管理员新建账号、改角色、改库容、停用、重置密码、删除 |
| 回收站 | 管理员删除的客户进这里，可恢复 |

**权限口径（已确认）**

1. 只有管理员能删除客户；业务员没有删除入口，接口层也不给权限。
2. 业务员看不到别人的私海；管理员看全部。
3. 30 天无拜访的计时，从**进入私海**那一刻起算（捡入、指派都会重置）。

---

## 二、文件说明

| 文件 | 作用 |
|---|---|
| `index.html` | 页面结构（登录 + 侧栏 + 各视图容器） |
| `style.css` | 全部样式 |
| `app.js` | 全部前端逻辑 |
| `config.js` | **Supabase 地址和 publishable key（唯一要改的文件）** |
| `schema.sql` | **全量重建脚本**：建表 + 权限 + RPC + 定时任务 |
| `supabase/functions/admin-users/index.ts` | 账号管理云函数（新建/删除/重置密码） |

> `migration-login.sql`、`migration-sales-note.sql` 是旧版本遗留，**已废弃，不要再执行**。

---

## 三、部署（约 15 分钟）

### 1. 建 Supabase 项目
[supabase.com](https://supabase.com) → New project → 区域选 **Singapore** 或 **Tokyo** → 记下数据库密码。

### 2. 执行重建脚本
左侧 **SQL Editor** → New query → 把 `schema.sql` **全文**粘进去 → Run。

> ⚠️ 脚本开头会 `drop` 掉旧的 `customers` 表，**历史数据不保留**（本次是清空重建）。
> 看到 `Success. No rows returned` 就对了。如果最后有 `pg_cron 未启用` 的 notice，
> 去 Database → Extensions 手动开启 `pg_cron` 再重跑脚本末尾那段。

### 3. 填配置
Settings → API Keys，把 Project URL 和 publishable key 填进 `config.js`。

### 4. 建第一个管理员
Authentication → Users → **Add user**：
- Email / Password 自己定
- **勾上 Auto Confirm User**（否则要收邮件点确认）

创建后触发器会自动建档，并且**系统里第一个账号自动成为管理员**。
在 Table Editor 打开 `profiles` 确认这一行的 `role` 是 `admin`。

> **旧项目已有 Auth 用户的情况**：`profiles` 是新表，老用户没有档案，登录会提示
> 「账号档案不存在」。先补一次档，再把你要用的那个账号设成管理员：
>
> ```sql
> insert into public.profiles (id, email, display_name)
> select u.id, u.email, split_part(coalesce(u.email,'user'), '@', 1)
>   from auth.users u
>  where not exists (select 1 from public.profiles p where p.id = u.id);
>
> update public.profiles set role = 'admin' where email = '你的登录邮箱';
> ```
>
> 补完之后，其余老账号都是 `sales`，可以在团队账号页调整。

之后所有业务员都由管理员在页面上的「团队账号 → 新建账号」里创建，不用再进后台。

### 5. 部署账号管理云函数
建号/删号/重置密码必须用 `service_role`，所以放在 Edge Function 里：

Edge Functions → **Deploy a new function** → 名称填 `admin-users`
→ 把 `supabase/functions/admin-users/index.ts` 全文粘进去
→ **关闭 "Verify JWT"**（函数内部自己验，关掉后浏览器预检才不会 401）
→ Deploy。

`SUPABASE_URL` 和 `SUPABASE_SERVICE_ROLE_KEY` 平台自动注入，不用配。

> 不部署也能用，只是「团队账号」页会提示云函数未部署，业务员账号得去 Supabase 后台手动建。

### 6. 发布
```powershell
git add -A
git commit -m "重做界面与业务逻辑：私海/公海/拜访/看板"
git push
```

本地调试用 `python -m http.server 5173`，访问 http://localhost:5173
（不要直接双击 `index.html`，`file://` 会触发跨域报错）。

---

## 四、业务规则是怎么落地的

### 私海 / 公海
一张 `customers` 表，靠 `status`（`private` / `public`）+ `owner_id` 区分。
读取权限写在 RLS 里：

```sql
is_admin() or (deleted_at is null and (owner_id = auth.uid() or status = 'public'))
```

### 100 库容
`enforce_quota` 触发器：当一行变成「私海 + 有负责人」时，数一下该负责人当前私海数量，
≥ `profiles.quota` 就抛 `私海已满`。捡入前还会 `pg_advisory_xact_lock` 按人加锁，
避免同时点两次捡入把库容撑爆。

### 30 天自动掉公海
基准时间 = `greatest(private_since, last_visit_at)`：

- `private_since` 在捡入、指派时重置为 `now()`
- `last_visit_at` 由拜访触发器回写

pg_cron 每天 18:00 UTC（北京时间 02:00）跑一次 `auto_release_stale()`，
把超过 30 天的行改回公海并写日志。想手动跑：

```sql
select public.auto_release_stale();
```

### 查冲突
三个归一化列（生成列，前端不可写）：

| 列 | 归一化方式 |
|---|---|
| `phone_norm` | 只留数字 |
| `email_norm` | 去空格 + 小写 |
| `company_norm` | 去标点、去 `有限公司 / co ltd / inc / llc` 等后缀 |

电话、邮箱建了**部分唯一索引**（软删除的行不参与），公司名不建唯一索引——
同名公司在不同国家很常见，所以公司名只做「疑似重复」提示，确认后可以强制新增。

### 删除
软删除：写 `deleted_at`，进回收站，可恢复。
表上没有 DELETE 权限、没有 DELETE 策略，`deleted_at` 也不在可更新列里，
所以只能走 `admin_delete_customer`。

### 看板口径
| 指标 | 口径 |
|---|---|
| 新增客户 | `customers.created_by = 该人` 且当天创建 |
| 捡入 | `customer_logs.action='claim'` 当天条数 |
| 拜访 / 电话 / 上门 | `visit_records` 按 `user_id` + 当天，按 `type` 拆分 |

公海捡入**不算**新增客户，单独一列。
日期按 `Asia/Shanghai` 切天，不受服务器时区影响。

---

## 五、怎么改

### 加一个客户字段
1. `alter table public.customers add column fax text;`
2. `create_customer` / `update_customer` 加参数并写进 insert/update
3. `app.js` 的表单里加输入框，`readForm()` 里带上

### 改库容 / 改 30 天
- 库容：团队账号页直接改某人的 `quota`，或 `update public.profiles set quota=150 where id='...'`
- 30 天：`schema.sql` 里 `auto_release_stale()` 的 `interval '30 days'`，
  改完重跑这个函数；cron 表达式 `0 18 * * *` 是 UTC

### 加一个页面
`index.html` 的 `#nav` 里加 `button.nav-item[data-view=xxx]`，
`app.js` 的 `TITLES` 加标题、`render()` 里加分支。

---

## 六、常见报错

| 报错 | 原因 | 处理 |
|---|---|---|
| `relation "public.customers" does not exist` | 没跑 schema.sql | 跑一遍 `schema.sql` |
| `new row violates row-level security policy` | 直接调表写数据了 | 写操作必须走 RPC |
| `permission denied for table customers` | 同上，或列级授权没生效 | 重跑 schema.sql 的授权段 |
| `私海已满（上限 100 个）` | 库容满了 | 先开放几个客户到公海，或让管理员调库容 |
| `该客户的电话或邮箱已存在` | 撞了唯一索引 | 用「查冲突」看归谁 |
| 登录后提示「账号档案不存在」 | 用户在触发器建好之前就存在 | 管理员在团队账号页重建，或手动 insert profiles |
| `云函数 admin-users 还没部署` | 第 5 步没做 | 部署云函数，或去后台手动建账号 |
| `Invalid login credentials` | 密码错 / 用户不存在 | 后台 Users 里核对 |
| 搜索中文搜不到 | 关键词含 `,` `(` `)` 被过滤 | 换掉这些字符 |
| 看板没数据 | 当天确实没动作 | 换日期范围；跨天要等 cron 跑过 |

---

## 七、安全边界（务必知道）

- 前端 `publishable key` 是公开的，**安全性 100% 靠数据库的 RLS 和列级授权**，不靠藏 key。
- 表级只给了 `SELECT`，写操作全部走 `SECURITY DEFINER` 的 RPC，RPC 内部自己校验身份。
- **一个已知边界**：公海客户的电话/邮箱在列表和详情页都做了遮蔽，
  但底层的 `customers` 表对登录用户开放了 `SELECT`，
  懂技术的人直接调 REST API 仍能读到公海客户的完整联系方式。
  小团队内部工具可以接受；要彻底封死，得把联系方式拆到独立的从表并按负责人做 RLS。
- 不建议存身份证号、合同原件、付款信息这类高敏数据。
- 忘记密码：管理员在「团队账号 → 改密码」里重置，不依赖邮件服务。

## 八、仓库为什么是 Public

GitHub Pages 免费版只支持公开仓库。页面源码（含 publishable key）谁都能看，
但 key 本来就是设计成公开的，权限在数据库里。
要私有仓库 + 在线访问，需要 GitHub Pro，或改用 Cloudflare Pages 连私有仓库
（国内访问 Vercel 不稳定，Cloudflare 相对好些）。

## 九、还没做（v1 明确不做）

Excel 批量导入、邮件/WhatsApp 集成、自动外呼、营销自动化、AI 背调、
订单/报价/合同、多租户 SaaS、原生 App。
