use std::{borrow::Cow, sync::Arc, time::Duration};

use mcu_protocol::{Outcome, TraceContext};
use mcu_telemetry::{Level, SafeLabel, Telemetry};
use rmcp::{
    RoleServer, ServerHandler, ServiceExt,
    model::{
        CallToolRequestParams, CallToolResponse, CallToolResult, ContentBlock, Implementation,
        JsonObject, ListToolsResult, PaginatedRequestParams, ServerCapabilities, ServerConfig,
        Tool, ToolAnnotations,
    },
    service::RequestContext,
    transport::stdio,
};
use serde_json::{Map, Value, json};

use crate::{
    config::Config,
    error::GatewayError,
    ipc::{ensure_daemon, rpc},
    wire::Packet,
};

#[derive(Clone)]
struct GatewayProxy {
    config: Config,
    tools: Arc<Vec<Tool>>,
    catalog_names: Arc<Vec<String>>,
    telemetry: Telemetry,
}

impl ServerHandler for GatewayProxy {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build()).with_server_info(
            Implementation::new("macos-computer-use-gateway", env!("CARGO_PKG_VERSION")),
        )
    }

    async fn list_tools(
        &self,
        _request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, rmcp::ErrorData> {
        Ok(ListToolsResult::with_all_items(self.tools.as_ref().clone()))
    }

    fn get_tool(&self, name: &str) -> Option<Tool> {
        self.tools.iter().find(|tool| tool.name == name).cloned()
    }

    async fn call_tool(
        &self,
        mut request: CallToolRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, rmcp::ErrorData> {
        let name = request.name.to_string();
        // rmcp stores wire-level params._meta on RequestContext. The params fallback preserves
        // direct handler construction, but live MCP calls must read the deserialized context.
        let trace = context
            .meta
            .get(mcu_telemetry::TRACE_META_KEY)
            .or_else(|| {
                request
                    .meta
                    .as_ref()
                    .and_then(|meta| meta.get(mcu_telemetry::TRACE_META_KEY))
            })
            .and_then(mcu_telemetry::trace_from_metadata)
            .map(|trace| trace.child())
            .unwrap_or_else(|| TraceContext::root().with_benchmark_env());
        let operation = if self.tools.iter().any(|tool| tool.name == name) {
            SafeLabel::new(format!("mcp.{name}"))
                .unwrap_or_else(|| SafeLabel::from_static("mcp.unknown"))
        } else {
            SafeLabel::from_static("mcp.unknown")
        };
        let span = self.telemetry.span(operation, trace.clone());
        let result = self
            .call_tool_inner(
                &name,
                request.arguments.take().unwrap_or_default(),
                trace,
                &context,
            )
            .await;
        match result {
            Ok(result) => {
                if result.is_error == Some(true) {
                    span.finish(Outcome::Error, Some(SafeLabel::from_static("tool_error")));
                } else {
                    span.finish(Outcome::Success, None);
                }
                Ok(result.into())
            }
            Err(error) => {
                let code = SafeLabel::new(crate::daemon::classify_error(&error.to_string()));
                span.finish(
                    if matches!(error, GatewayError::Cancelled) {
                        Outcome::Cancelled
                    } else if matches!(error, GatewayError::Timeout(_)) {
                        Outcome::Timeout
                    } else {
                        Outcome::Error
                    },
                    code,
                );
                Ok(CallToolResult::error(vec![ContentBlock::text(error.to_string())]).into())
            }
        }
    }
}

impl GatewayProxy {
    async fn call_tool_inner(
        &self,
        name: &str,
        mut arguments: Map<String, Value>,
        trace: TraceContext,
        context: &RequestContext<RoleServer>,
    ) -> Result<CallToolResult, GatewayError> {
        match name {
            "session_open" => {
                let client = context.client_info().map(|info| info.name);
                let value = rpc(
                    &self.config,
                    &Packet::Open {
                        trace: trace.clone(),
                        client,
                    },
                    Duration::from_secs(40),
                    Some(context),
                )
                .await?;
                Ok(text_json(value))
            }
            "session_close" => {
                let session_id = take_session_id(&mut arguments)?;
                let value = rpc(
                    &self.config,
                    &Packet::Close {
                        trace: trace.clone(),
                        session_id,
                    },
                    Duration::from_secs(40),
                    Some(context),
                )
                .await?;
                serde_json::from_value(value).map_err(Into::into)
            }
            tool if self.catalog_names.iter().any(|name| name == tool) => {
                let session_id = take_session_id(&mut arguments)?;
                let tool_timeout = tool_timeout(tool, &arguments);
                let value = rpc(
                    &self.config,
                    &Packet::Call {
                        trace: trace.clone(),
                        session_id,
                        name: tool.to_string(),
                        args: arguments,
                        timeout_ms: tool_timeout.saturating_add(5_000),
                    },
                    Duration::from_millis(tool_timeout.saturating_add(10_000)),
                    Some(context),
                )
                .await?;
                serde_json::from_value(value).map_err(Into::into)
            }
            _ => Err(GatewayError::Daemon(
                "Unknown gateway operation/tool".to_string(),
            )),
        }
    }
}

pub async fn run(config: Config, telemetry: Telemetry) -> Result<(), GatewayError> {
    ensure_daemon(&config).await?;
    let trace = TraceContext::root().with_benchmark_env();
    let catalog = rpc(
        &config,
        &Packet::Catalog {
            trace: trace.child(),
        },
        Duration::from_secs(40),
        None,
    )
    .await?;
    let catalog = serde_json::from_value::<Vec<Tool>>(catalog)?;
    let catalog_names = catalog
        .iter()
        .map(|tool| tool.name.to_string())
        .collect::<Vec<_>>();
    let tools = gateway_tools(&catalog)?;
    telemetry
        .event(Level::Info, "gateway_proxy_ready", None)
        .count("tools", tools.len() as u64)
        .emit();
    let service = GatewayProxy {
        config,
        tools: Arc::new(tools),
        catalog_names: Arc::new(catalog_names),
        telemetry,
    }
    .serve(stdio())
    .await
    .map_err(|error| GatewayError::Daemon(error.to_string()))?;
    service
        .waiting()
        .await
        .map_err(|error| GatewayError::Daemon(error.to_string()))?;
    Ok(())
}

fn gateway_tools(catalog: &[Tool]) -> Result<Vec<Tool>, GatewayError> {
    let mut tools = vec![session_open_tool(), session_close_tool()];
    for source in catalog {
        let mut tool = source.clone();
        tool.description = Some(Cow::Owned(format!(
            "Requires session_id from session_open; reuse that ID across calls. {}",
            source.description.as_deref().unwrap_or_default()
        )));
        let mut schema = source.input_schema.as_ref().clone();
        let properties = schema
            .entry("properties".to_string())
            .or_insert_with(|| Value::Object(Map::new()))
            .as_object_mut()
            .ok_or_else(|| {
                GatewayError::Daemon("tool properties schema is not an object".into())
            })?;
        properties.insert(
            "session_id".to_string(),
            json!({
                "type": "string",
                "format": "uuid",
                "description": "Isolated session ID returned by session_open"
            }),
        );
        let required = schema
            .entry("required".to_string())
            .or_insert_with(|| Value::Array(Vec::new()))
            .as_array_mut()
            .ok_or_else(|| GatewayError::Daemon("tool required schema is not an array".into()))?;
        if !required.iter().any(|value| value == "session_id") {
            required.push(Value::String("session_id".to_string()));
        }
        tool.input_schema = Arc::new(schema);
        tools.push(tool);
    }
    Ok(tools)
}

fn session_open_tool() -> Tool {
    let mut tool = Tool::new(
        "session_open",
        "Create an isolated persistent computer-use session. Save the returned session_id and pass it to every later tool call, even across separate Executor executions. At task end call turn_ended; session_close releases it permanently. No default or globally shared session exists.",
        empty_object_schema(),
    );
    tool.annotations = Some(ToolAnnotations::new().destructive(false).open_world(false));
    tool
}

fn session_close_tool() -> Tool {
    let mut tool = Tool::new(
        "session_close",
        "Permanently close this gateway session, discarding bindings and releasing its processes/temporary tabs. Other sessions are unaffected. Unknown IDs fail; do not replay uncertain actions.",
        Arc::new(Map::from_iter([
            ("type".to_string(), Value::String("object".to_string())),
            (
                "properties".to_string(),
                json!({
                    "session_id": {
                        "type": "string",
                        "format": "uuid",
                        "description": "ID from session_open. Reuse only within this chat; never guess an ID."
                    }
                }),
            ),
            ("required".to_string(), json!(["session_id"])),
            ("additionalProperties".to_string(), Value::Bool(false)),
        ])),
    );
    tool.annotations = Some(
        ToolAnnotations::new()
            .destructive(true)
            .idempotent(true)
            .open_world(false),
    );
    tool
}

fn empty_object_schema() -> Arc<JsonObject> {
    Arc::new(Map::from_iter([
        ("type".to_string(), Value::String("object".to_string())),
        ("properties".to_string(), Value::Object(Map::new())),
        ("additionalProperties".to_string(), Value::Bool(false)),
    ]))
}

fn take_session_id(arguments: &mut Map<String, Value>) -> Result<String, GatewayError> {
    arguments
        .remove("session_id")
        .and_then(|value| value.as_str().map(ToOwned::to_owned))
        .ok_or_else(|| GatewayError::Daemon("session_id is required".to_string()))
}

fn text_json(value: Value) -> CallToolResult {
    CallToolResult::success(vec![ContentBlock::text(value.to_string())])
}

fn tool_timeout(name: &str, arguments: &Map<String, Value>) -> u64 {
    if let Ok(value) = std::env::var("MACOS_COMPUTER_USE_NATIVE_TIMEOUT_MS")
        && let Ok(value) = value.parse::<u64>()
        && value > 0
    {
        return value;
    }
    if name == "macos_batch" {
        return native_timeout(&Map::from_iter([(
            "timeoutMs".to_string(),
            Value::from(batch_budget(arguments)),
        )]));
    }
    if name == "js" || name == "mcu_rust_js" {
        let timeout = positive(arguments.get("timeout_ms")).unwrap_or(30_000);
        return if name == "mcu_rust_js" {
            timeout.min(300_000)
        } else {
            timeout
        };
    }
    native_timeout(arguments)
}

fn native_timeout(arguments: &Map<String, Value>) -> u64 {
    let duration = positive(arguments.get("durationMs")).unwrap_or(0);
    let count = positive(arguments.get("count")).unwrap_or(1).max(1);
    let timeout = positive(arguments.get("timeoutMs")).unwrap_or(0);
    let lease = if arguments.get("foreground").and_then(Value::as_str) == Some("lease") {
        positive(arguments.get("leaseTimeoutMs")).unwrap_or(15_000)
    } else {
        0
    };
    duration
        .saturating_mul(count)
        .saturating_add(timeout)
        .saturating_add(lease)
        .saturating_add(30_000)
        .max(60_000)
        .min(i32::MAX as u64)
}

fn batch_budget(arguments: &Map<String, Value>) -> u64 {
    let mut total = if arguments.get("finalCapture").and_then(Value::as_bool) == Some(true) {
        15_000_u64
    } else {
        0
    };
    let default_settle = positive(arguments.get("settleMs")).unwrap_or(1_000);
    for step in arguments
        .get("steps")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_object)
    {
        match step.get("type").and_then(Value::as_str) {
            Some("wait") => total = total.saturating_add(positive(step.get("ms")).unwrap_or(0)),
            Some("capture") => total = total.saturating_add(15_000),
            _ => {
                let duration = positive(step.get("durationMs")).unwrap_or(0);
                let count = positive(step.get("count")).unwrap_or(1);
                let expectation = step
                    .get("expect")
                    .and_then(Value::as_object)
                    .and_then(|expect| positive(expect.get("timeoutMs")))
                    .unwrap_or(0);
                let settle = positive(step.get("settleMs")).unwrap_or(default_settle);
                total = total
                    .saturating_add(duration.saturating_mul(count))
                    .saturating_add(expectation)
                    .saturating_add(settle)
                    .saturating_add(8_000);
            }
        }
    }
    total
}

fn positive(value: Option<&Value>) -> Option<u64> {
    value
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite() && *value > 0.0)
        .map(|value| value.min(i32::MAX as f64) as u64)
}
