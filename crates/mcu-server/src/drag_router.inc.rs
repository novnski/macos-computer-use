#[tool_router(router = drag_tool_router)]
impl MigrationServer {
    /// Drag through one observed app window without moving the hardware pointer.
    #[tool(
        name = "mcu_rust_drag",
        description = "Drag through 2-20 finite screen points contained by one revalidated observed app window. Uses 20 samples for a straight path or 10 per segment for multi-point paths, preserves user focus/cursor, and guarantees one left-button release at the last delivered point on every post-down exit. Migration probe only."
    )]
    async fn rust_drag(
        &self,
        Parameters(params): Parameters<RustDragParams>,
        cancellation: CancellationToken,
    ) -> CallToolResult {
        self.drag_tool(
            DragOptions {
                observation_id: params.observation_id,
                points: params
                    .points
                    .into_iter()
                    .map(|point| mcu_engine::PointerPoint {
                        x: point.x,
                        y: point.y,
                    })
                    .collect(),
                pointer_route: params.pointer_route.map(Into::into).unwrap_or_default(),
                delivery: match params.foreground {
                    Some(RustForegroundRoute::Lease) => KeyDelivery::ForegroundLease,
                    None => KeyDelivery::Background,
                },
            },
            cancellation,
        )
        .await
    }
}
