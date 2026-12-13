-- A reset link can also disconnect the user's apps when it is redeemed: the personal MCP token,
-- connected OAuth apps and their pending authorizations. On by default, also for links made
-- before this column.
ALTER TABLE password_resets ADD COLUMN revoke_apps INTEGER NOT NULL DEFAULT 1 CHECK (revoke_apps IN (0, 1));
