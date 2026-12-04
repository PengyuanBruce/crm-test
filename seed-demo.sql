-- ============================================================
-- 演示数据：每个销售 / 账号 10 条客户
-- 全部为虚构数据，仅用于展示，不要当真实客户用
-- 在 Supabase SQL Editor 整体执行一次
-- ============================================================

begin;

-- ① 先改这里：一行一个名字，几个人就几行（每人自动分到 10 条）
--    第 4 个人开始会重复使用前面的公司名，但「跟进销售」不同
with sales(name, ord) as (
  values
    ('张伟', 1)
    -- ,('李娜', 2)
    -- ,('王强', 3)
),

-- ② 30 个模拟客户，供最多 3 个人各取 10 条互不重复
tpl(idx, company_name, product, kp, website, address, note) as (
  values
    ( 1, 'Nordic Home AB',        '户外家具',   'Lars Berg',      'nordichome.se',        '斯德哥尔摩 · 瑞典',   '已寄 2 款样品，等测试反馈'),
    ( 2, 'Bergmann Technik GmbH', '工业连接器', 'Klaus Berger',   'bergmann-technik.de',  '慕尼黑 · 德国',       '报价已发，等确认年采购量'),
    ( 3, 'Pacific Trade LLC',     '蓝牙耳机',   'Mike Chen',      'pacifictrade.com',     '洛杉矶 · 美国',       '展会认识，Q2 有采购计划'),
    ( 4, 'Al Noor Trading FZE',   'LED 显示屏', 'Ahmed Ali',      'alnoortrading.ae',     '迪拜 · 阿联酋',       '要认证资料，已发 CE 报告'),
    ( 5, 'Verde Importadora',     '磁吸无线充', 'Carla Souza',    'verdeimport.com.br',   '圣保罗 · 巴西',       '价格敏感，正在比价'),
    ( 6, 'Osaka Denki Co., Ltd.', '电源适配器', 'Hiroshi Tanaka', 'osakadenki.co.jp',     '大阪 · 日本',         '小批量试单已成交'),
    ( 7, 'Sydney Outdoor Pty',    '烧烤炉',     'James Wilson',   'sydneyoutdoor.com.au', '悉尼 · 澳大利亚',     '等样品清关'),
    ( 8, 'Maison Lumiere SARL',   '装饰灯串',   'Claire Dubois',  'maisonlumiere.fr',     '里昂 · 法国',         '设计款在打样'),
    ( 9, 'Nordic Play AB',        '儿童玩具',   'Erik Nilsson',   'nordicplay.se',        '哥德堡 · 瑞典',       '需要 EN71 检测报告'),
    (10, 'Redwood Supply Inc.',   '工具套装',   'David Miller',   'redwoodsupply.com',    '休斯顿 · 美国',       '首单 500 套，等 PI 确认'),

    (11, 'Galaxy Mobile FZE',     '手机配件',   'Omar Farooq',    'galaxymobile.ae',      '沙迦 · 阿联酋',       '老客户，季度返单'),
    (12, 'Torino Meccanica Srl',  '五金件',     'Marco Rossi',    'torinomec.it',         '都灵 · 意大利',       '图纸已确认，等模具报价'),
    (13, 'Andes Retail SAC',      '家用小电器', 'Luis Vargas',    'andesretail.pe',       '利马 · 秘鲁',         '目标价偏低，需方案 B'),
    (14, 'Baltic Marine OU',      '船用配件',   'Andres Kask',    'balticmarine.ee',      '塔林 · 爱沙尼亚',     '询盘中，尚未报价'),
    (15, 'Cape Textiles Pty',     '家纺',       'Sarah Botha',    'capetextiles.co.za',   '开普敦 · 南非',       '等面料确认'),
    (16, 'Rhein Mobel GmbH',      '办公家具',   'Anna Weber',     'rheinmoebel.de',       '科隆 · 德国',         '已验厂，等合同'),
    (17, 'Maple Grove Ltd.',      '包装机械',   'Tom Reid',       'maplegrove.ca',        '多伦多 · 加拿大',     '技术对接中'),
    (18, 'Delta Power Solutions', '储能电源',   'Youssef Haddad', 'deltapower.eg',        '开罗 · 埃及',         '需要 MSDS 文件'),
    (19, 'Kiwi Garden Ltd.',      '园艺工具',   'Emma Clarke',    'kiwigarden.co.nz',     '奥克兰 · 新西兰',     '样品已签收'),
    (20, 'Helios Lighting SA',    '商业照明',   'Nikos Papas',    'helioslighting.gr',    '雅典 · 希腊',         '项目制，等招标结果'),

    (21, 'Baltic Timber AS',      '木制品',     'Jan Novak',      'baltic-timber.cz',     '布拉格 · 捷克',       '询价 3 次未回复，待跟进'),
    (22, 'Sunbelt Industrial',    '劳保用品',   'Robert King',    'sunbeltindustrial.com','凤凰城 · 美国',       '已下单，等尾款'),
    (23, 'Nordic Audio AB',       '音箱',       'Sofia Lind',     'nordicaudio.se',       '马尔默 · 瑞典',       '音质样机在测'),
    (24, 'Manila Home Depot',     '家居收纳',   'Jomar Reyes',    'manilahomedepot.ph',   '马尼拉 · 菲律宾',     '小额试单'),
    (25, 'Zurich Precision AG',   '精密零件',   'Peter Meier',    'zurichprecision.ch',   '苏黎世 · 瑞士',       '要求高，需 SGS 报告'),
    (26, 'Istanbul Textile AS',   '服装辅料',   'Mehmet Yilmaz',  'istanbultextile.tr',   '伊斯坦布尔 · 土耳其', '价格谈判中'),
    (27, 'Lagos Hardware Ltd.',   '建筑五金',   'Chinedu Okafor', 'lagoshardware.ng',     '拉各斯 · 尼日利亚',   '付款方式待定'),
    (28, 'Seoul Living Co.',      '厨房用品',   'Ji-woo Park',    'seoulliving.kr',       '首尔 · 韩国',         '已寄样，反馈良好'),
    (29, 'Viking Offshore AS',    '船用照明',   'Ole Hansen',     'vikingoffshore.no',    '卑尔根 · 挪威',       '等防爆认证'),
    (30, 'Meridian Trading DMCC', '综合品类',   'Ravi Kumar',     'meridiantrading.ae',   '迪拜 · 阿联酋',       '长期合作，月结')
),

base as (
  select name as sales_owner, ((ord - 1) * 10) % 30 as lo
  from sales
),

picked as (
  select b.sales_owner, t.*
  from base b
  join tpl t on t.idx > b.lo and t.idx <= b.lo + 10
)

insert into public.customers
  (company_name, product, kp, website, address, sales_owner, note, created_at)
select
  company_name,
  product,
  kp,
  website,
  address,
  sales_owner,
  note,
  now() - (random() * interval '55 days')
from picked;

commit;

-- 检查：应该每人 10 条
-- select sales_owner, count(*) from public.customers group by 1 order by 1;

-- 清空全部演示数据（确认没有真实数据再执行）
-- truncate table public.customers;
