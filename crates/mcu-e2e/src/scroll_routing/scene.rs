//! The wheel scenarios, each checked against the engine's report and the fixture's own record.
use super::{
    eventually,
    fixture::{BUNDLE, Fixture, count, events},
    host::Host,
};
use crate::{
    ax_fixture::{front, id, observation, refusal, row, success, verify_focus},
    mcp::Mcp,
    operator_host::tool,
};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{thread, time::Duration};

/// Outside the client's sequential request IDs. A cancelled ID stays retired for the session.
const CANCELLED_ID: u64 = 1_000_000;

/// Wheel events as the fixture's window received them, before any view handled them.
pub(super) fn wheels(state: &Value) -> Vec<&Value> {
    events(state)
        .filter(|e| e["kind"] == "window_event" && e["type"] == "scroll")
        .collect()
}

/// Two screen points no more than one point apart. A missing point is never near anything.
fn near(left: &Value, right: &Value) -> bool {
    let point = |v: &Value| Some((v["x"].as_f64()?, v["y"].as_f64()?));
    matches!((point(left), point(right)), (Some(a), Some(b)) if (a.0 - b.0).hypot(a.1 - b.1) <= 1.0)
}

/// The top-left document point the fixture's scroll view shows.
fn visible(state: &Value) -> Result<(f64, f64)> {
    Ok((
        state["scrollX"]
            .as_f64()
            .context("fixture reported no scrollX")?,
        state["scrollY"]
            .as_f64()
            .context("fixture reported no scrollY")?,
    ))
}

/// The visible point is `from` moved by `(dx, dy)`, within one point on each axis.
fn moved_by(from: (f64, f64), to: (f64, f64), dx: f64, dy: f64) -> bool {
    (to.0 - from.0 - dx).abs() <= 1.0 && (to.1 - from.1 - dy).abs() <= 1.0
}

fn clear(fixture: &Fixture) -> Result<Value> {
    let generation = fixture.read()?["clearGeneration"]
        .as_i64()
        .context("fixture reported no clear generation")?;
    fixture.command("clear\n")?;
    fixture.wait("clear scroll events", |s| {
        s["clearGeneration"]
            .as_i64()
            .is_some_and(|g| g > generation)
            && s["events"].as_array().is_some_and(Vec::is_empty)
    })
}

fn set_mode(fixture: &Fixture, mode: &str) -> Result<Value> {
    fixture.command(&format!("mode {mode}\n"))?;
    fixture.wait(&format!("fixture mode {mode}"), |s| s["mode"] == mode)
}

/// A fresh observation's reference to the scroll target.
fn target(peer: &mut Mcp) -> Result<Value> {
    let observed = observation(&tool(
        peer,
        "mcu_rust_observe",
        json!({"app":BUNDLE,"limit":80,"max_depth":10}),
    )?)?;
    let element = row(&observed, "rust.scroll.target")?;
    ensure!(element["frame"].is_object(), "scroll target has no bounds");
    Ok(json!({"observation_id":id(&observed, "observationId")?,"element_id":id(element, "id")?}))
}

fn arguments(target: &Value, direction: &str, amount: u32, foreground: bool) -> Value {
    let mut arguments = target.clone();
    arguments["direction"] = json!(direction);
    arguments["amount"] = json!(amount);
    if foreground {
        arguments["foreground"] = json!("lease");
    }
    arguments
}

pub(super) struct Scene<'a> {
    pub peer: &'a mut Mcp,
    pub fixture: &'a Fixture,
    pub host: &'a Host,
    pub user: &'a (String, u32),
    /// Where the hardware pointer was before the first scroll.
    pub pointer: Value,
}
impl Scene<'_> {
    fn scroll(
        &mut self,
        target: &Value,
        direction: &str,
        amount: u32,
        foreground: bool,
    ) -> Result<Value> {
        tool(
            self.peer,
            "mcu_rust_scroll",
            arguments(target, direction, amount, foreground),
        )
    }

    /// Each direction reaches the background window as one wheel and moves what is visible.
    pub fn background(&mut self, records: &mut Vec<Value>) -> Result<()> {
        for (direction, dx, dy) in [
            ("up", 0, 137),
            ("down", 0, -137),
            ("left", 137, 0),
            ("right", -137, 0),
        ] {
            let before = clear(self.fixture)?;
            let target = target(self.peer)?;
            let result = success(&self.scroll(&target, direction, 137, false)?)?;
            let (route, wheel) = (&result["pointerRoute"], &result["scroll"]);
            ensure!(
                result["action"] == "CGEventScroll"
                    && route["route"] == "pid"
                    && route["hardwarePointerMoved"] == false
                    && wheel["direction"] == direction
                    && wheel["amount"] == 137
                    && wheel["deltaX"] == dx
                    && wheel["deltaY"] == dy
                    && wheel["wheelInversion"]
                        == json!({"inverted":false,"source":"measured","naturalScrolling":true})
                    && wheel["route"] == "wheel_event"
                    && wheel["effectDirection"] == "requested"
                    && wheel["fallbackApplied"] == false
                    && wheel["axis"]["available"] == true
                    && wheel["axis"]["settable"] == true,
                "background {direction}: unexpected result {result}"
            );
            let state = self
                .fixture
                .wait(&format!("background {direction} scroll"), |s| {
                    wheels(s).len() == 1
                })?;
            let event = wheels(&state)[0];
            // CoreGraphics selects the destination with these fields and clears them before
            // AppKit exposes the wheel. Receipt by this window plus the routed point and PIDs
            // is the durable proof; the routed id is accepted if a newer macOS keeps it.
            let routed = |field: &str| event[field] == 0 || event[field] == route["windowId"];
            ensure!(
                event["scrollingDeltaX"].as_f64() == Some(f64::from(dx))
                    && event["scrollingDeltaY"].as_f64() == Some(f64::from(dy))
                    && routed("windowId")
                    && routed("handlingWindowId")
                    && event["targetPid"] == self.fixture.pid
                    && event["sourcePid"] == self.host.pid()
                    && event["active"] == false
                    && event["continuous"] == true
                    && near(&event["eventPoint"], &route["point"])
                    && near(&state["hardwarePointer"], &self.pointer),
                "background {direction}: unexpected wheel {event}"
            );
            verify_focus(self.user).with_context(|| format!("background {direction} scroll"))?;
            // What the user would see: the content moved by exactly this wheel, once.
            let shown = self
                .fixture
                .wait(&format!("background {direction} movement"), |s| {
                    count(s, "content_scroll") >= 1
                })?;
            let (from, to) = (visible(&before)?, visible(&shown)?);
            ensure!(
                moved_by(from, to, -f64::from(dx), -f64::from(dy))
                    && count(&shown, "content_scroll") == 1
                    && count(&shown, "bar_set") == 0
                    && wheels(&shown).len() == 1,
                "background {direction}: visible position went from {from:?} to {to:?}"
            );
            records.push(json!({"direction":direction,"result":result,"event":event,"visible":{"before":from,"after":to}}));
        }
        Ok(())
    }

    /// An app that ignores or reverses the wheel is repaired through its scroll bar, once.
    pub fn repaired(&mut self, records: &mut Vec<Value>) -> Result<()> {
        for mode in ["ignored", "opposite"] {
            clear(self.fixture)?;
            let before = set_mode(self.fixture, mode)?;
            let target = target(self.peer)?;
            let result = success(&self.scroll(&target, "down", 100, false)?)?;
            let wheel = &result["scroll"];
            let axis = &wheel["axis"];
            ensure!(
                wheel["route"] == "scroll_bar"
                    && wheel["wheel"] == mode
                    && wheel["effectDirection"] == "requested"
                    && wheel["fallbackApplied"] == true
                    && axis["available"] == true
                    && axis["settable"] == true
                    && axis["afterValue"].as_f64().unwrap_or(0.0)
                        > axis["beforeValue"].as_f64().unwrap_or(1.0),
                "{mode}: unexpected result {result}"
            );
            let state = self
                .fixture
                .wait(&format!("{mode} wheel scrollbar repair"), |s| {
                    count(s, "bar_set") >= 1
                })?;
            let (from, to) = (visible(&before)?, visible(&state)?);
            ensure!(
                count(&state, "bar_set") == 1 && to.1 > from.1,
                "{mode}: {} scroll-bar writes, vertical position {} to {}",
                count(&state, "bar_set"),
                from.1,
                to.1
            );
            // The single wheel is never sent again, and only the vertical bar is written.
            let content_moves = events(&state)
                .filter(|e| e["kind"] == "content_scroll")
                .filter_map(|e| e["y"].as_f64())
                .collect::<Vec<_>>();
            ensure!(
                wheels(&state).len() == 1
                    && events(&state).any(|e| e["kind"] == "bar_set" && e["axis"] == "vertical")
                    && (to.0 - from.0).abs() <= 1.0
                    && if mode == "ignored" {
                        content_moves.is_empty()
                    } else {
                        content_moves.len() == 1 && content_moves[0] < from.1
                    },
                "{mode}: unexpected fixture record of the repair"
            );
            records.push(json!({"mode":mode,"before":before,"result":result,"state":state}));
        }
        Ok(())
    }

    /// Without a writable scroll bar the wheel stands as sent. Nothing is repaired or replayed.
    pub fn unrepairable(&mut self, records: &mut Vec<Value>) -> Result<()> {
        for mode in ["missing", "unsettable"] {
            clear(self.fixture)?;
            let before = set_mode(self.fixture, mode)?;
            let target = target(self.peer)?;
            let result = success(&self.scroll(&target, "down", 100, false)?)?;
            let wheel = &result["scroll"];
            ensure!(
                wheel["route"] == "wheel_event"
                    && wheel["effectDirection"]
                        == if mode == "missing" {
                            "unverified"
                        } else {
                            "none"
                        }
                    && wheel["fallbackApplied"] == false
                    && wheel["axis"]["available"] == (mode == "unsettable")
                    && wheel["axis"]["settable"] == false,
                "{mode}: unexpected result {result}"
            );
            let state = self.fixture.read()?;
            ensure!(
                count(&state, "bar_set") == 0,
                "{mode}: a scroll bar was written"
            );
            let arrived = self
                .fixture
                .wait(&format!("{mode} wheel arrival"), |s| !wheels(s).is_empty())?;
            let (from, to) = (visible(&before)?, visible(&arrived)?);
            ensure!(
                wheels(&arrived).len() == 1
                    && count(&arrived, "bar_set") == 0
                    && count(&arrived, "content_scroll") == 0
                    && moved_by(from, to, 0.0, 0.0),
                "{mode}: the fixture moved or was written after one ignored wheel"
            );
            records.push(json!({"mode":mode,"result":result,"state":state,"arrived":arrived}));
        }
        Ok(())
    }

    /// Refusals reach nothing. The same observation then serves the allowed foreground scroll.
    pub fn foreground(&mut self, records: &mut Vec<Value>) -> Result<()> {
        let target = target(self.peer)?;
        let quiet = self.fixture.read()?["events"].clone();
        for amount in [0, 3_001] {
            refusal(
                &self.scroll(&target, "down", amount, false)?,
                "invalid_input",
            )?;
        }
        // A wrongly dispatched wheel would be in the fixture's state within a few 20 ms ticks.
        thread::sleep(Duration::from_millis(100));
        ensure!(
            self.fixture.read()?["events"] == quiet,
            "an invalid scroll reached the fixture"
        );
        let before = clear(self.fixture)?;
        let denied = refusal(
            &self.scroll(&target, "down", 137, true)?,
            "foreground_blocked_by_policy",
        )?;
        ensure!(
            self.fixture.read()?["events"] == json!([]),
            "a scroll refused by the foreground policy reached the fixture"
        );
        verify_focus(self.user).context("foreground scroll policy refusal")?;

        self.host.command(
            &json!({"action":"set_foreground_policy","mode":"always","idle_seconds":30}),
        )?;
        eventually("always foreground policy applied", 10_000, || {
            let status = success(&tool(self.peer, "mcu_rust_operator_status", json!({}))?)?;
            Ok((status["foregroundPolicy"]["mode"] == "always").then_some(()))
        })?;
        let result = success(&self.scroll(&target, "down", 137, true)?)?;
        let (route, lease) = (&result["pointerRoute"], &result["foregroundLease"]);
        ensure!(
            route["route"] == "foreground_session"
                && route["hardwarePointerMoved"] == true
                && route["pointerRestored"] == true
                && lease["targetPid"] == self.fixture.pid
                && lease["previousPid"] == self.user.1
                && lease["restored"] == true,
            "foreground: unexpected result {result}"
        );
        let state = self
            .fixture
            .wait("foreground scroll", |s| wheels(s).len() == 1)?;
        ensure!(
            wheels(&state)[0]["active"] == true && near(&state["hardwarePointer"], &self.pointer),
            "foreground: the fixture was inactive or the pointer was not restored"
        );
        verify_focus(self.user).context("foreground scroll")?;
        let shown = self
            .fixture
            .wait("foreground movement", |s| count(s, "content_scroll") >= 1)?;
        let (from, to) = (visible(&before)?, visible(&shown)?);
        ensure!(
            moved_by(from, to, 0.0, 137.0)
                && count(&shown, "content_scroll") == 1
                && count(&shown, "bar_set") == 0
                && wheels(&shown).len() == 1,
            "foreground: visible position went from {from:?} to {to:?}"
        );
        records.push(json!({"deniedText":denied,"foregroundResult":result,"foregroundState":state,"visible":{"before":from,"after":to}}));
        Ok(())
    }

    /// A scroll cancelled after its wheel arrived restores the pointer and the user's app, and
    /// is neither sent again nor repaired when the app moves late.
    pub fn cancelled(&mut self, records: &mut Vec<Value>) -> Result<()> {
        clear(self.fixture)?;
        let before = set_mode(self.fixture, "delayed")?;
        let target = target(self.peer)?;
        // Submitted without reading: the reply to a cancelled request is suppressed by the server.
        self.peer.send(json!({"jsonrpc":"2.0","id":CANCELLED_ID,"method":"tools/call","params":{"name":"mcu_rust_scroll","arguments":arguments(&target, "down", 137, true)}}))?;
        self.fixture
            .wait("cancelled foreground scroll reached target", |s| {
                wheels(s).len() == 1
            })?;
        self.peer.send(json!({"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":CANCELLED_ID,"reason":"rust-scroll-routing cancellation"}}))?;
        let restored = self.fixture.wait("cancelled scroll restored cursor", |s| {
            near(&s["hardwarePointer"], &self.pointer)
        })?;
        ensure!(
            wheels(&restored).len() == 1,
            "cancelled scroll was sent again"
        );
        eventually("cancelled scroll restored front process", 10_000, || {
            Ok((front()?.1 == self.user.1).then_some(()))
        })?;
        let delayed = self.fixture.wait(
            "delayed target movement completed after cancellation",
            |s| count(s, "content_scroll") >= 1,
        )?;
        ensure!(
            count(&delayed, "bar_set") == 0,
            "cancelled scroll was repaired through the scroll bar"
        );
        verify_focus(self.user).context("cancelled foreground scroll")?;
        let (from, to) = (visible(&before)?, visible(&delayed)?);
        ensure!(
            to.1 > from.1 && wheels(&delayed).len() == 1,
            "cancelled: the late movement was not the one downward wheel"
        );
        records.push(json!({"cancellation":"notifications/cancelled sent after the wheel arrived","cancelledState":restored,"delayedState":delayed}));
        Ok(())
    }
}
