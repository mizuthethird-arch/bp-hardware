CREATE TABLE printers (
  id CHAR(36) NOT NULL PRIMARY KEY,
  name VARCHAR(40) NOT NULL,
  station VARCHAR(20) NOT NULL,
  token_hash CHAR(64) NOT NULL,
  last_seen_at DATETIME(3) NULL,
  revoked_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL,
  active_station VARCHAR(20) GENERATED ALWAYS AS (IF(revoked_at IS NULL, station, NULL)) STORED,
  UNIQUE KEY uq_printers_token (token_hash),
  UNIQUE KEY uq_printers_active_station (active_station)
);

CREATE TABLE print_jobs (
  id CHAR(36) NOT NULL PRIMARY KEY,
  order_id VARCHAR(36) NOT NULL,
  station VARCHAR(20) NOT NULL,
  ticket JSON NOT NULL,
  status ENUM('pending', 'printed') NOT NULL DEFAULT 'pending',
  attempts INT UNSIGNED NOT NULL DEFAULT 0,
  available_at DATETIME(3) NOT NULL,
  error VARCHAR(20) NULL,
  warned_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL,
  printed_at DATETIME(3) NULL,
  KEY idx_print_jobs_waiting (station, status, created_at),
  KEY idx_print_jobs_created (created_at)
);
