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
}
