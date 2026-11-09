//! Install the private Rust-backed bindings and source factories for a new isolate.
use crate::{JsBridge, JsCallContext, isolate::throw_bridge_error, output::Output};
use rquickjs::{Ctx, Exception, Function, Object, Persistent, function::Opt};
use std::{
    sync::{Arc, Mutex},
    time::Instant,
};

pub(crate) fn install<'js>(
    ctx: Ctx<'js>,
    bridge: Arc<dyn JsBridge>,
    active: Arc<Mutex<Option<JsCallContext>>>,
    output: Arc<Mutex<Output>>,
    clock: Instant,
    module_hooks: &crate::module_loader::Hooks,
) -> rquickjs::Result<Persistent<Object<'static>>> {
    let sink = output.clone();
    ctx.globals().set(
        "__mcuEmit",
        Function::new(
            ctx.clone(),
            move |text: String, id: Opt<Option<String>>, source_bytes: Opt<usize>| {
                sink.lock().expect("cell output").write_named_counted(
                    text,
                    id.0.flatten(),
                    source_bytes.0,
                );
            },
        )?,
    )?;
    let guide = output.clone();
    ctx.globals().set(
        "__mcuEmitGuide",
        Function::new(
            ctx.clone(),
            move |text: String, topic: String, version: String| {
                guide
                    .lock()
                    .expect("cell output")
                    .guide(text, topic, version)
            },
        )?,
    )?;
    let state = output.clone();
    ctx.globals().set(
        "__mcuEmitState",
        Function::new(
            ctx.clone(),
            move |text: String, source_bytes: Opt<usize>| {
                state
                    .lock()
                    .expect("cell output")
                    .state_counted(text, source_bytes.0)
            },
        )?,
    )?;
    let observed = output.clone();
    ctx.globals().set(
        "__mcuEmitObserved",
        Function::new(
            ctx.clone(),
            move |text: String, source_bytes: Opt<usize>| {
                observed
                    .lock()
                    .expect("cell output")
                    .observed_text(text, source_bytes.0)
            },
        )?,
    )?;
    let observation_output = output.clone();
    let observation_control = active.clone();
    ctx.globals().set(
        "__mcuStageObservation",
        Function::new(
            ctx.clone(),
            move |ctx: Ctx<'_>,
                  id: String,
                  pid: i32,
                  script: bool,
                  witness: i32,
                  second: i32|
                  -> rquickjs::Result<()> {
                let control = observation_control
                    .lock()
                    .expect("cell control")
                    .clone()
                    .ok_or_else(|| {
                        Exception::throw_message(&ctx, "background_work_refused: no active cell")
                    })?;
                control
                    .check()
                    .map_err(|error| throw_bridge_error(&ctx, &error))?;
                observation_output
                    .lock()
                    .expect("cell output")
                    .stage_observation(id, pid, script, witness, second);
                Ok(())
            },
        )?,
    )?;
    let diagnostic = output.clone();
    ctx.globals().set(
        "__mcuEmitDiagnostic",
        Function::new(ctx.clone(), move |text: String| {
            diagnostic.lock().expect("cell output").diagnostic(text)
        })?,
    )?;
    ctx.globals().set(
        "__mcuNow",
        Function::new(ctx.clone(), move || clock.elapsed().as_secs_f64() * 1000.0)?,
    )?;
    crate::media::install(&ctx, bridge.clone(), active.clone(), output.clone())?;
    crate::utilities::install(&ctx, active.clone())?;
    crate::module_loader::install(&ctx, module_hooks.clone())?;
    let call_control = active.clone();
    ctx.globals().set(
        "__mcuBridge",
        Function::new(
            ctx.clone(),
            move |ctx: Ctx<'_>,
                  method: String,
                  args: String|
                  -> rquickjs::Result<String> {
                let control = call_control
                    .lock()
                    .expect("cell control")
                    .clone()
                    .ok_or_else(|| {
                        Exception::throw_message(
                            &ctx,
                            "background_work_refused: no active cell",
                        )
                    })?;
                control.check().map_err(|error| {
                    Exception::throw_message(
                        &ctx,
                        &format!("{}: {}", error.code, error.message),
                    )
                })?;
                if method.is_empty() || method.len() > 256 {
                    return Err(Exception::throw_message(
                        &ctx,
                        "invalid_input: binding method must be a nonempty string of at most 256 UTF-8 bytes",
                    ));
                }
                if args.len() > 16 * 1024 * 1024 {
                    return Err(Exception::throw_message(
                        &ctx,
                        "invalid_input: binding arguments exceed 16 MiB",
                    ));
                }
                let parsed = serde_json::from_str(&args).map_err(|_| {
                    Exception::throw_message(
                        &ctx,
                        "invalid_input: binding arguments are not JSON",
                    )
                })?;
                let limit=bridge_budget(&method,&parsed);
                if args.len()>limit {return Err(Exception::throw_message(&ctx,"invalid_input: binding arguments exceed this method's byte limit"));}
                let value = bridge.call(&method, parsed, &control)
                    .map_err(|error| throw_bridge_error(&ctx, &error))?;
                control.check().map_err(|error| {
                    Exception::throw_message(
                        &ctx,
                        &format!("{}: {}", error.code, error.message),
                    )
                })?;
                let text = serde_json::to_string(&value).map_err(|_| {
                    Exception::throw_message(
                        &ctx,
                        "runtime_failure: binding result is not JSON",
                    )
                })?;
                let reply_limit=match method.as_str(){"native.observe"|"native.refresh"|"native.perceive"=>16*1024*1024,_=>limit};
                if text.len() > reply_limit {
                    return Err(Exception::throw_message(
                        &ctx,
                        "output_limit: binding result exceeds this method's byte limit",
                    ));
                }
                Ok(text)
            },
        )?,
    )?;
    let source = format!(
        // Parenthesize on the return line before bootstrap's leading comment. A
        // newline after a bare `return // ...` triggers ASI and yields undefined.
        "(() => {{ {}\n{}\n{}\n{}\n{}\nreturn (\n{}\n); }})()",
        include_str!("hoist.js"),
        include_str!("buffer.js"),
        include_str!("runtime-modules.js"),
        include_str!("runtime-standard.js"),
        // Owners provide their split factory modules in the integration lane.
        concat!(
            include_str!("native-errors.js"),
            "\n",
            include_str!("native-perception.js"),
            "\n",
            include_str!("native-actions.js"),
            "\n",
            include_str!("native-services.js"),
            "\n",
            include_str!("native.js"),
            "\n",
            include_str!("browser-locators.js"),
            "\n",
            include_str!("browser-page-methods.js"),
            "\n",
            include_str!("browser-files.js"),
            "\n",
            include_str!("browser-handles.js"),
            "\n",
            include_str!("browser-context.js"),
            "\n",
            include_str!("browser-playwright.js"),
            "\n",
            include_str!("browser-services.js"),
            "\n",
            include_str!("browser-ranking.js"),
            "\n",
            include_str!("browser-snapshot.js"),
            "\n",
            include_str!("browser-dom-cua.js"),
            "\n",
            include_str!("browser-emulation.js"),
            "\n",
            include_str!("browser-network-objects.js"),
            "\n",
            include_str!("browser-registry.js"),
            "\n",
            include_str!("browser.js")
        ),
        include_str!("bootstrap.js")
    );
    let object = ctx.eval::<Object, _>(source)?;
    *module_hooks.borrow_mut() = Some(Persistent::save(&ctx, object.clone()));
    Ok::<_, rquickjs::Error>(Persistent::save(&ctx, object))
}

fn bridge_budget(method: &str, args: &serde_json::Value) -> usize {
    let rich = match method {
        "browser.request" => matches!(
            args.get("operation").and_then(serde_json::Value::as_str),
            Some("clipboard_read_items" | "clipboard_write_items")
        ),
        "native.clipboard" => matches!(
            args.get("operation")
                .and_then(|value| value.get("kind"))
                .and_then(serde_json::Value::as_str),
            Some("read" | "write")
        ),
        _ => false,
    };
    if rich { 16 * 1024 * 1024 } else { 1024 * 1024 }
}
