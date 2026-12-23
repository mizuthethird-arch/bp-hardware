CREATE TABLE stations (
  id CHAR(36) NOT NULL PRIMARY KEY,
  name VARCHAR(40) NOT NULL,
  kind VARCHAR(8) NOT NULL,
  UNIQUE KEY uq_stations_name (name)
);

CREATE TABLE product_stations (
  product_id CHAR(36) NOT NULL PRIMARY KEY,
  station_id CHAR(36) NOT NULL,
  CONSTRAINT fk_product_stations_station FOREIGN KEY (station_id) REFERENCES stations (id) ON DELETE CASCADE
);

CREATE TABLE kds_lines (
  ticket_id CHAR(36) NOT NULL,
  line_id VARCHAR(36) NOT NULL,
  order_id VARCHAR(36) NOT NULL,
  number VARCHAR(20) NOT NULL,
  channel VARCHAR(8) NOT NULL,
  table_label VARCHAR(100) NULL,
  position SMALLINT UNSIGNED NOT NULL,
  product_id VARCHAR(36) NULL,
  name VARCHAR(255) NOT NULL,
  qty INT UNSIGNED NOT NULL,
  note TEXT NULL,
  modifiers JSON NOT NULL,
  sent_at DATETIME(3) NOT NULL,
  ready_at DATETIME(3) NULL,
  ready_by VARCHAR(120) NULL,
  PRIMARY KEY (ticket_id, line_id),
  KEY idx_kds_lines_order (order_id),
  KEY idx_kds_lines_sent (sent_at)
);
