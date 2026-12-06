ALTER TABLE "app"."auctions" ADD COLUMN "subjects" text[] DEFAULT '{}'::text[] NOT NULL;
--> statement-breakpoint
-- Populate previously imported official sessions. Unknown sessions retain the empty default.
UPDATE app.auctions AS a SET subjects = tags.subjects
FROM (VALUES
  ('gd-2026-cn006-008-001', ARRAY['金石', '文房']),
  ('gd-2026-cn006-008-002', ARRAY['文房']),
  ('gd-2026-cn006-008-003', ARRAY['家具']),
  ('gd-2026-cn006-008-004', ARRAY['漆器', '赏石', '沉香']),
  ('gd-2026-cn006-008-005', ARRAY['金石', '篆刻']),
  ('gd-2026-cn006-008-006', ARRAY['当代艺术']),
  ('gd-2026-cn006-008-007', ARRAY['二十世纪艺术', '当代艺术']),
  ('gd-2026-cn006-008-008', ARRAY['二十世纪艺术']),
  ('gd-2026-cn006-008-009', ARRAY['当代艺术']),
  ('gd-2026-cn006-008-010', ARRAY['瓷器']),
  ('gd-2026-cn006-008-011', ARRAY['紫砂']),
  ('gd-2026-cn006-008-012', ARRAY['鼻烟壶', '玉器', '工艺品', '织绣', '西洋古董']),
  ('gd-2026-cn006-008-013', ARRAY['茶具', '铜器', '文房']),
  ('gd-2026-cn006-008-014', ARRAY['茶具', '铜器', '文房']),
  ('gd-2026-cn006-008-018', ARRAY['瓷器', '御瓷']),
  ('gd-2026-cn006-008-019', ARRAY['佛教艺术']),
  ('gd-2026-cn006-008-020', ARRAY['珠宝', '翡翠']),
  ('gd-2026-cn006-008-021', ARRAY['翡翠', '黄金饰品']),
  ('gd-2026-cn006-008-022', ARRAY['钟表', '银器']),
  ('gd-2026-cn006-008-024', ARRAY['近现代书画']),
  ('gd-2026-cn006-008-026', ARRAY['古代书画']),
  ('gd-2026-cn006-008-028', ARRAY['孙中山专题']),
  ('gd-2026-cn006-008-029', ARRAY['近现代书画']),
  ('gd-2026-cn006-008-030', ARRAY['古代书画']),
  ('gd-2026-cn006-008-031', ARRAY['当代书画']),
  ('gd-2026-cn006-008-032', ARRAY['酒', '白酒', '茅台酒']),
  ('gd-2026-cn006-008-033', ARRAY['酒', '白酒', '五粮液']),
  ('gd-2026-cn006-008-034', ARRAY['茶', '普洱茶']),
  ('gd-2026-cn006-008-035', ARRAY['酒', '葡萄酒']),
  ('gd-2026-cn006-008-036', ARRAY['酒', '威士忌']),
  ('gd-2026-cn006-008-037', ARRAY['信札', '写本']),
  ('gd-2026-cn006-008-039', ARRAY['古籍', '金石', '碑帖', '信札', '写本']),
  ('gd-2026-cn006-008-040', ARRAY['邮品', '钱币']),
  ('gd-2026-cn006-008-041', ARRAY['签名收藏']),
  ('gd-2026-cn006-008-042', ARRAY['邮品']),
  ('gd-2026-cn006-008-043', ARRAY['钱币']),
  ('gd-2026-cn006-008-044', ARRAY['卡牌'])
) AS tags(id, subjects)
WHERE a.id = tags.id AND NOT a.is_demo AND a.event_id='gd-2026-cn006' AND a.source_url='https://www.cguardian.com/auctions/auction-result';
--> statement-breakpoint
-- Populate previously imported demo sessions. Unknown sessions retain the empty default.
UPDATE app.auctions AS a SET subjects = tags.subjects
FROM (VALUES
  ('demo-session-autumn-jade', ARRAY['珠宝', '翡翠']),
  ('demo-session-autumn-porcelain', ARRAY['瓷器', '工艺品']),
  ('demo-session-autumn-wine', ARRAY['酒', '茶']),
  ('demo-session-autumn-books', ARRAY['古籍']),
  ('demo-session-autumn-contemporary', ARRAY['当代艺术']),
  ('demo-session-winter-art', ARRAY['当代艺术']),
  ('demo-session-winter-books', ARRAY['古籍']),
  ('demo-session-winter-jewel', ARRAY['珠宝']),
  ('demo-session-winter-ceramics', ARRAY['瓷器']),
  ('demo-session-summer-tea', ARRAY['茶'])
) AS tags(id, subjects)
WHERE a.id = tags.id AND a.is_demo AND a.source_url='https://www.cguardian.com/auctions/auction-preview';
