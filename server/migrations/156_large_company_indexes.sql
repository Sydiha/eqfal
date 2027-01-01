-- G-23: lookups that read a whole table once per record. The month close with 5,000 posted purchases in the year took 16 seconds; only the indexes and the queries change, no data.
--
-- Rollback (any time):
--   DROP INDEX obligations_company_document_idx;
--   DELETE FROM _schema_migrations WHERE filename = '156_large_company_indexes.sql';

-- The unique index on document_id is partial (source_type, corrected_on), so a question that does not repeat both conditions could not use it.
CREATE INDEX obligations_company_document_idx ON obligations (company_id, document_id) WHERE document_id IS NOT NULL;
