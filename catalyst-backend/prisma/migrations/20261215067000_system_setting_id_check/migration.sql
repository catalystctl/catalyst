-- SystemSetting rows are keyed by a fixed set of concern ids. Reject new
-- arbitrary ids while leaving any legacy row untouched (NOT VALID).
ALTER TABLE "SystemSetting" ADD CONSTRAINT "SystemSetting_id_check" CHECK ("id" IN ('smtp','security','mod_manager','localization','mcp','auto_update','backup_secondary','webhooks','setup')) NOT VALID;
