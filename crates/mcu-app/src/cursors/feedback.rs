use super::*;
use serde_json::json;
impl Cursors {
    pub fn snapshot(&self, _settings: &Value) -> Value {
        json!(self.panels.iter().map(|(session,c)|{
        // A new shadow counts once the window server lists it, so `directlyBelowTarget` is real.
        let visible=c.panel.isVisible()&&c.panel.alphaValue()>0.;
        let shadow=c.shadow.as_ref().map(|s|{let below=self.last_order.iter().position(|id|*id==c.window).and_then(|index|self.last_order.get(index+1)).is_some_and(|id|*id==s.windowNumber() as i64);json!({"visible":s.isVisible()&&(self.last_order.is_empty()||self.last_order.contains(&(s.windowNumber() as i64))),"windowId":s.windowNumber(),"targetWindowId":c.window,"directlyBelowTarget":below,"ignoresMouse":s.ignoresMouseEvents(),"targetBounds":c.bounds})}).unwrap_or_else(||json!({"visible":false}));
        let color=c.color.colorUsingColorSpace(&objc2_app_kit::NSColorSpace::sRGBColorSpace()).map(|rgb|format!("#{:02x}{:02x}{:02x}",(rgb.redComponent().clamp(0.,1.)*255.).round() as u8,(rgb.greenComponent().clamp(0.,1.)*255.).round() as u8,(rgb.blueComponent().clamp(0.,1.)*255.).round() as u8));
        json!({"session":session,"label":c.label,"visible":visible,"shown":visible,"alpha":c.panel.alphaValue(),"windowId":c.panel.windowNumber(),"targetWindowId":c.window,"targetPid":c.pid,"scale":c.scale,"shadow":shadow,"shadowVisible":c.shadow.as_ref().is_some_and(|s|s.isVisible()),"color":color,"colorSource":c.color_source,"covered":c.covered,"idleHidden":c.idle_hidden,"motion":if !visible{"still"}else if c.thinking{if c.reduced{"thinking_static"}else{"thinking"}}else{"acting"},"lastMove":c.last_move,"lastMovedAt":mcu_engine::activity_timestamp(c.last_move_ms),"width":c.panel.frame().size.width,"monitorRunning":!c.idle_hidden&&!c.hidden_target})
    }).collect::<Vec<_>>())
    }
}
