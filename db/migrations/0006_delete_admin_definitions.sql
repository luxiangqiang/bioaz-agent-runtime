-- 配置删除只移除可管理入口，保留不可变版本及历史会话的外键和审计链。
ALTER TABLE agent_definitions ADD COLUMN deleted_at timestamptz;
ALTER TABLE skill_definitions ADD COLUMN deleted_at timestamptz;
ALTER TABLE agent_definitions ADD CONSTRAINT agent_deleted_disabled CHECK (deleted_at IS NULL OR NOT enabled);
ALTER TABLE skill_definitions ADD CONSTRAINT skill_deleted_disabled CHECK (deleted_at IS NULL OR NOT enabled);
