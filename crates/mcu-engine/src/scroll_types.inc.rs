#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ScrollDirection {
    Up,
    Down,
    Left,
    Right,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScrollOptions {
    pub observation_id: String,
    pub element_id: String,
    pub direction: ScrollDirection,
    pub amount: u32,
    #[serde(default)]
    pub pointer_route: PointerRouteRequest,
    #[serde(default)]
    pub delivery: KeyDelivery,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WheelInversionSource {
    Override,
    Measured,
    Preference,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WheelInversionResult {
    pub inverted: bool,
    pub source: WheelInversionSource,
    pub natural_scrolling: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScrollResult {
    pub direction: ScrollDirection,
    pub amount: u32,
    pub delta_x: i32,
    pub delta_y: i32,
    pub wheel_inversion: WheelInversionResult,
    pub route: ScrollDeliveryRoute,
    pub effect_direction: ScrollEffectDirection,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wheel: Option<ScrollFallbackReason>,
    pub fallback_applied: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fallback_error: Option<String>,
    pub axis: ScrollAxisResult,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ScrollDeliveryRoute {
    WheelEvent,
    ScrollBar,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ScrollEffectDirection {
    Requested,
    Opposite,
    None,
    Unverified,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ScrollFallbackReason {
    Ignored,
    Opposite,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScrollAxisResult {
    pub available: bool,
    pub settable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub before_value: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub after_value: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub range: Option<f64>,
}
