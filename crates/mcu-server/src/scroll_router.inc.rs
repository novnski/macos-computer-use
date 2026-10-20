#[tool_router(router = scroll_tool_router)]
impl MigrationServer {
    /// Post one observed pixel-wheel event at an element center.
    #[tool(
        name = "mcu_rust_scroll",
        description = "Scroll up/down/left/right at one revalidated observed element with 1-3000 pixel-wheel magnitude. Omit foreground for exact window-routed background input that preserves focus/cursor. foreground=lease uses a session event and restores cursor and prior app/window/Space. The result reports the calibrated sign and selected route. Diagnostic pointer_route must stay auto with foreground. Migration probe only."
    )]
    async fn rust_scroll(
        &self,
        Parameters(params): Parameters<RustScrollParams>,
        cancellation: CancellationToken,
    ) -> CallToolResult {
        self.scroll_tool(
            ScrollOptions {
                observation_id: params.observation_id,
                element_id: params.element_id,
                direction: params.direction.into(),
                amount: params.amount.unwrap_or(300),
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
