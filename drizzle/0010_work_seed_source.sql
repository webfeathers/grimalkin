-- Intentionally does nothing. This slot once renamed a seed source left over
-- from a pre-release deployment; no database created from this repository ever
-- held that name. It stays in the journal so the numbering of later migrations,
-- and every database that has already recorded it, is unchanged.
SELECT 1;
