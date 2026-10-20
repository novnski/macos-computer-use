#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DragOptions {
    pub observation_id: String,
    pub points: Vec<PointerPoint>,
    #[serde(default)]
    pub pointer_route: PointerRouteRequest,
    #[serde(default)]
    pub delivery: KeyDelivery,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DragResult {
    pub input_points: usize,
    pub dispatched_points: usize,
    pub points_per_segment: usize,
    pub button_released: bool,
    pub route: DragDeliveryRoute,
    pub mouse_events_ignored: bool,
    pub fallback_applied: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fallback_error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub before_value: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub after_value: Option<f64>,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DragDeliveryRoute {
    MouseEvents,
    SliderValue,
}
