-- SystemSetting(id="webhooks") stored its HMAC signing secret in the generic
-- smtpPassword column. Move it into the dedicated webhookSecret column so the
-- two concerns can never collide again.
UPDATE "SystemSetting"
SET "webhookSecret" = "smtpPassword",
    "smtpPassword" = NULL
WHERE "id" = 'webhooks'
  AND "webhookSecret" IS NULL
  AND "smtpPassword" IS NOT NULL;
