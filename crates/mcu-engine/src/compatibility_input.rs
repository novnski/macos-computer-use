use crate::{
    KeyDelivery, PointerButton, PointerRouteRequest, ScrollDirection, TextRoute, TypeTextMode,
};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum InputTarget {
    Element {
        element_id: String,
    },
    Focused,
    Point {
        x: f64,
        y: f64,
        #[serde(default)]
        window_id: Option<u32>,
    },
    CapturePoint {
        x: f64,
        y: f64,
    },
    Visual {
        visual_id: String,
    },
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum CompatibilityOperation {
    Click {
        button: PointerButton,
        count: u8,
        duration_ms: u64,
        #[serde(default)]
        delivery: KeyDelivery,
        #[serde(default)]
        pointer_route: PointerRouteRequest,
        #[serde(default)]
        key: Option<String>,
        #[serde(default)]
        background_modifier: BackgroundModifier,
    },
    Hover {
        duration_ms: u64,
        #[serde(default)]
        delivery: KeyDelivery,
        #[serde(default)]
        pointer_route: PointerRouteRequest,
    },
    Scroll {
        direction: ScrollDirection,
        amount: u32,
        #[serde(default)]
        delivery: KeyDelivery,
        #[serde(default)]
        pointer_route: PointerRouteRequest,
    },
    Drag {
        points: Vec<crate::PointerPoint>,
        #[serde(default)]
        delivery: KeyDelivery,
        #[serde(default)]
        pointer_route: PointerRouteRequest,
        #[serde(default)]
        background_modifier: BackgroundModifier,
    },
    ContextMenu {
        #[serde(default)]
        path: Option<Vec<String>>,
        #[serde(default)]
        menu_method: crate::ContextMenuMethod,
        #[serde(default)]
        delivery: KeyDelivery,
    },
    Key {
        key: String,
        duration_ms: u64,
        #[serde(default)]
        delivery: KeyDelivery,
    },
    TypeText {
        text: String,
        #[serde(default)]
        mode: TypeTextMode,
        #[serde(default)]
        overwrite: bool,
        #[serde(default)]
        text_route: TextRoute,
        #[serde(default)]
        disable_substitutions: bool,
        #[serde(default)]
        delivery: KeyDelivery,
    },
    Paste {
        text: String,
        #[serde(default)]
        format: PasteFormat,
        #[serde(default)]
        delivery: KeyDelivery,
    },
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PasteFormat {
    #[default]
    Text,
    Html,
    Md,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CompatibilityActionOptions {
    pub observation_id: String,
    pub target: InputTarget,
    pub operation: CompatibilityOperation,
}

#[derive(Clone)]
pub(crate) struct CoordinateAuthority {
    pub point: [f64; 2],
    pub window: crate::ObservedWindow,
    pub point_is_ax: bool,
    pub require_visible: bool,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum BackgroundModifier {
    #[default]
    Auto,
    Command,
    None,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PasteResult {
    pub format: PasteFormat,
    pub verified: bool,
    pub clipboard_restoration: String,
    /// Pasteboard types (UTIs) the temporary clipboard offered, never their contents.
    #[serde(default)]
    pub provided_types: Vec<String>,
}

impl std::fmt::Debug for CompatibilityOperation {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Click { .. } => "Click",
            Self::Hover { .. } => "Hover",
            Self::Scroll { .. } => "Scroll",
            Self::Drag { .. } => "Drag",
            Self::ContextMenu { .. } => "ContextMenu",
            Self::Key { .. } => "Key",
            Self::TypeText { .. } => "TypeText([REDACTED])",
            Self::Paste { .. } => "Paste([REDACTED])",
        })
    }
}

impl CompatibilityOperation {
    pub fn activity_label(&self) -> &'static str {
        match self {
            Self::Click { .. } => "click",
            Self::Hover { .. } => "hover",
            Self::Scroll { .. } => "scroll",
            Self::Drag { .. } => "drag",
            Self::ContextMenu { .. } => "context_menu",
            Self::Key { .. } => "press_key",
            Self::TypeText { .. } => "type_text",
            Self::Paste { .. } => "paste",
        }
    }
}
