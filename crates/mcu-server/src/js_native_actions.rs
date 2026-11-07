use std::time::Duration;

use mcu_engine::{
    AxActionOptions, ClickOptions, DragOptions, EngineRequest, EngineResponse, InsertTextOptions,
    KeyDelivery, MovePointerOptions, ObservedAction, PointerButton, PointerPoint,
    PointerRouteRequest, PressKeyOptions, PressOptions, ScrollDirection, ScrollOptions,
    SelectTextOptions, SetValueOptions, TextRoute, TextSelection, TypeTextMode, TypeTextOptions,
};
use mcu_js::{JsCallContext, JsError};
use serde::Deserialize;
use serde_json::Value;

use super::js_native::NativeJsBridge;

include!("set_value_contract.inc.rs");

#[derive(Deserialize)]
#[serde(
    tag = "operation",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum NativeAction {
    Drag {
        observation_id: String,
        points: Vec<PointerPoint>,
        #[serde(default)]
        delivery: KeyDelivery,
    },
    Hover {
        observation_id: String,
        element_id: String,
        #[serde(default)]
        duration_ms: u64,
        #[serde(default)]
        delivery: KeyDelivery,
    },
    Scroll {
        observation_id: String,
        element_id: String,
        direction: ScrollDirection,
        amount: u32,
        #[serde(default)]
        delivery: KeyDelivery,
    },
    Press {
        observation_id: String,
        element_id: String,
    },
    Click {
        observation_id: String,
        element_id: String,
        #[serde(default = "left")]
        button: PointerButton,
        #[serde(default = "one")]
        count: u8,
        #[serde(default)]
        duration_ms: u64,
        #[serde(default)]
        delivery: KeyDelivery,
    },
    SetValue(NativeSetValueOptions),
    SelectText {
        observation_id: String,
        element_id: String,
        text: String,
        prefix: Option<String>,
        suffix: Option<String>,
        #[serde(default = "text_selection")]
        selection: TextSelection,
    },
    InsertText {
        observation_id: String,
        element_id: String,
        text: String,
    },
    AxAction {
        observation_id: String,
        element_id: String,
        action: ObservedAction,
    },
    PressKey {
        observation_id: String,
        key: String,
        #[serde(default)]
        duration_ms: u64,
        #[serde(default)]
        delivery: KeyDelivery,
    },
    TypeText {
        observation_id: String,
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
        expected_element_id: Option<String>,
    },
}

fn left() -> PointerButton {
    PointerButton::Left
}
fn one() -> u8 {
    1
}
fn text_selection() -> TextSelection {
    TextSelection::Text
}

impl NativeAction {
    fn observation_id(&self) -> &str {
        match self {
            Self::Drag { observation_id, .. }
            | Self::Hover { observation_id, .. }
            | Self::Scroll { observation_id, .. } => observation_id,
            Self::Press { observation_id, .. }
            | Self::Click { observation_id, .. }
            | Self::SelectText { observation_id, .. }
            | Self::InsertText { observation_id, .. }
            | Self::AxAction { observation_id, .. }
            | Self::PressKey { observation_id, .. }
            | Self::TypeText { observation_id, .. } => observation_id,
            Self::SetValue(options) => &options.observation_id,
        }
    }

    fn request(self) -> (EngineRequest, &'static str) {
        match self {
            Self::Drag {
                observation_id,
                points,
                delivery,
            } => (
                EngineRequest::Drag(DragOptions {
                    observation_id,
                    points,
                    delivery,
                    pointer_route: PointerRouteRequest::Auto,
                }),
                "drag",
            ),
            Self::Hover {
                observation_id,
                element_id,
                duration_ms,
                delivery,
            } => (
                EngineRequest::MovePointer(MovePointerOptions {
                    observation_id,
                    element_id,
                    duration_ms,
                    delivery,
                    pointer_route: PointerRouteRequest::Auto,
                }),
                "hover",
            ),
            Self::Scroll {
                observation_id,
                element_id,
                direction,
                amount,
                delivery,
            } => (
                EngineRequest::Scroll(ScrollOptions {
                    observation_id,
                    element_id,
                    direction,
                    amount,
                    delivery,
                    pointer_route: PointerRouteRequest::Auto,
                }),
                "scroll",
            ),
            Self::Press {
                observation_id,
                element_id,
            } => (
                EngineRequest::Press(PressOptions {
                    observation_id,
                    element_id,
                }),
                "press",
            ),
            Self::Click {
                observation_id,
                element_id,
                button,
                count,
                duration_ms,
                delivery,
            } => (
                EngineRequest::Click(ClickOptions {
                    observation_id,
                    element_id,
                    button,
                    count,
                    duration_ms,
                    pointer_route: PointerRouteRequest::Auto,
                    delivery,
                }),
                "click",
            ),
            Self::SetValue(options) => (EngineRequest::SetValue(options.into()), "set_value"),
            Self::SelectText {
                observation_id,
                element_id,
                text,
                prefix,
                suffix,
                selection,
            } => (
                EngineRequest::SelectText(SelectTextOptions {
                    observation_id,
                    element_id,
                    text,
                    prefix,
                    suffix,
                    selection,
                }),
                "select_text",
            ),
            Self::InsertText {
                observation_id,
                element_id,
                text,
            } => (
                EngineRequest::InsertText(InsertTextOptions {
                    observation_id,
                    element_id,
                    text,
                }),
                "insert_text",
            ),
            Self::AxAction {
                observation_id,
                element_id,
                action,
            } => (
                EngineRequest::AxAction(AxActionOptions {
                    observation_id,
                    element_id,
                    action,
                }),
                "ax_action",
            ),
            Self::PressKey {
                observation_id,
                key,
                duration_ms,
                delivery,
            } => (
                EngineRequest::PressKey(PressKeyOptions {
                    observation_id: Some(observation_id),
                    target: None,
                    key,
                    duration_ms,
                    delivery,
                }),
                "press_key",
            ),
            Self::TypeText {
                observation_id,
                text,
                mode,
                overwrite,
                text_route,
                disable_substitutions,
                delivery,
                expected_element_id,
            } => (
                EngineRequest::TypeText(TypeTextOptions {
                    observation_id,
                    text,
                    mode,
                    overwrite,
                    text_route,
                    disable_substitutions,
                    delivery,
                    expected_element_id,
                }),
                "type_text",
            ),
        }
    }
}

impl NativeJsBridge {
    pub(super) fn action(&self, args: Value, control: &JsCallContext) -> Result<Value, JsError> {
        let Value::Object(mut args) = args else {
            return Err(JsError::new(
                "invalid_input",
                "native.action expects an object",
            ));
        };
        let mut shared = serde_json::json!({});
        for key in [
            "expect",
            "settleMs",
            "effect",
            "includeScreenshot",
            "leaseIdleMs",
            "leaseTimeoutMs",
            "summary",
            "foregroundAuto",
        ] {
            if let Some(value) = args.remove(key) {
                shared[key] = value;
            }
        }
        let wait = args.remove("waitForInputMs").map_or(Ok(0), |value| {
            value.as_u64().filter(|wait| *wait <= 5_000).ok_or_else(|| {
                JsError::new(
                    "invalid_input",
                    "waitForInputMs must be an integer from 0 through 5000",
                )
            })
        })?;
        // The engine takes an action contract's wait from its options, not from the control.
        if wait > 0 {
            shared["waitForInputMs"] = serde_json::json!(wait);
        }
        let action: NativeAction = serde_json::from_value(Value::Object(args)).map_err(|_| {
            JsError::new(
                "invalid_input",
                "invalid or unsupported native action fields",
            )
        })?;
        self.take_observation(action.observation_id(), control)?;
        let (request, operation) = action.request();
        let request: EngineRequest = if operation == "set_value" {
            serde_json::from_value(shared).map(|options| {
                EngineRequest::ActionContract(mcu_engine::ActionContractOptions {
                    request: Box::new(request),
                    options,
                })
            })
        } else {
            serde_json::from_value(
                serde_json::json!({"method":"action_contract","request":request,"options":shared}),
            )
        }
        .map_err(|error| {
            JsError::new("invalid_input", format!("invalid action contract: {error}"))
        })?;
        let response = self.request_controlled(
            request,
            control,
            Duration::from_millis(wait),
            Some(operation),
        )?;
        let result = match response {
            EngineResponse::ActionContract(result) => {
                return self.prepare_result_images(result, control, true);
            }
            EngineResponse::Drag(result)
            | EngineResponse::Press(result)
            | EngineResponse::MovePointer(result)
            | EngineResponse::Scroll(result)
            | EngineResponse::Click(result)
            | EngineResponse::SetValue(result)
            | EngineResponse::SelectText(result)
            | EngineResponse::InsertText(result)
            | EngineResponse::AxAction(result)
            | EngineResponse::PressKey(result)
            | EngineResponse::TypeText(result) => result,
            _ => {
                return Err(JsError::new(
                    "runtime_failure",
                    "mismatched native action reply; observe before continuing and never replay",
                ));
            }
        };
        if !result.requires_observation
            && let Some(id) = &result.observation_id
        {
            self.remember_observation(id, control);
        }
        serde_json::to_value(result).map_err(|_| {
            JsError::new(
                "runtime_failure",
                "cannot encode action result; do not replay",
            )
        })
    }
}
