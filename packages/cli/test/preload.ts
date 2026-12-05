// The CLI tests spawn real servers. Without this, an inherited profile or database path would point them at
// the live installation, and a server would migrate or write the live database.
delete process.env.OPENCODE_DATA_DIR
delete process.env.OPENCODE_STATE_DIR
delete process.env.OPENCODE_CACHE_DIR
process.env.OPENCODE_DB = ":memory:"
