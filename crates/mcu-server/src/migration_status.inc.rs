#[derive(Debug, Deserialize, schemars::JsonSchema)]
struct MigrationStatusParams {}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct MigrationStatus {
    runtime: &'static str,
    phase: &'static str,
    production_ready: bool,
    legacy_fallbacks: u8,
    telemetry_schema: u8,
}
