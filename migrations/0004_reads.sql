-- Records that belong to another record (a title's watches, a place's visits and dishes, a
-- recipe's cooks) store it as `parent` in their JSON. Store.children() reads them through this
-- index. It is partial, so records without a parent cost nothing extra to write.
CREATE INDEX IF NOT EXISTS idx_records_parent ON records (domain, json_extract(data, '$.parent')) WHERE json_extract(data, '$.parent') IS NOT NULL;
