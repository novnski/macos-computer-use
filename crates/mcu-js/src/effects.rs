use std::sync::Mutex;

use crate::JsError;

#[derive(Clone, Debug)]
pub struct JsEffect {
    pub operation: &'static str,
    pub delivery: &'static str,
}

#[derive(Default)]
pub(crate) struct CellEffects(Mutex<Vec<JsEffect>>);

impl CellEffects {
    pub fn begin(&self, operation: &'static str) -> Result<usize, JsError> {
        let mut effects = self.0.lock().expect("cell effects");
        if effects.len() >= 64 {
            return Err(JsError::new(
                "effect_limit",
                "cell already attempted 64 native actions; no further input dispatched",
            ));
        }
        let index = effects.len();
        effects.push(JsEffect {
            operation,
            delivery: "unknown",
        });
        Ok(index)
    }

    pub fn finish(&self, index: usize, delivery: &'static str) {
        if let Some(effect) = self.0.lock().expect("cell effects").get_mut(index) {
            effect.delivery = delivery;
        }
    }

    pub fn snapshot(&self) -> Vec<JsEffect> {
        self.0.lock().expect("cell effects").clone()
    }
}
