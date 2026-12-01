-- Store the nonce directly under its primary key instead of maintaining a second copy of that key.
CREATE TABLE salesforce_self_oauth_internal_nonce_rebuild (
  nonce_hash TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
) WITHOUT ROWID;

INSERT INTO salesforce_self_oauth_internal_nonce_rebuild (nonce_hash, expires_at)
SELECT nonce_hash, expires_at FROM salesforce_self_oauth_internal_nonce;

DROP TABLE salesforce_self_oauth_internal_nonce;
ALTER TABLE salesforce_self_oauth_internal_nonce_rebuild RENAME TO salesforce_self_oauth_internal_nonce;
CREATE INDEX salesforce_self_oauth_internal_nonce_expiry_idx ON salesforce_self_oauth_internal_nonce(expires_at);
