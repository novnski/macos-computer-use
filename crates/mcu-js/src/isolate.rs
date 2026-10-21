use crate::{JsBridge, JsCallContext, JsError, JsResult, TEXT_LIMIT};
use rquickjs::{Context, Ctx, Exception, Function, Object, Persistent, Runtime, Value};
use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
const MEMORY_LIMIT: usize = 64 * 1024 * 1024;

#[derive(Default)]
struct Output {
    items: Vec<String>,
    bytes: usize,
    truncated: bool,
}
impl Output {
    fn write(&mut self, text: String) {
        let remaining = TEXT_LIMIT.saturating_sub(self.bytes);
        let length = text.len().min(remaining);
        let mut end = length;
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        if end > 0 {
            self.items.push(text[..end].to_string());
            self.bytes += end;
        }
        self.truncated |= end < text.len();
    }
    fn take(&mut self) -> Vec<String> {
        if self.truncated {
            self.items.push(
                "[output truncated: first 24,576 bytes shown; write a summary or a slice]".into(),
            );
        }
        std::mem::take(self).items
    }
}

pub(super) struct Isolate {
    helpers: Persistent<Object<'static>>,
    context: Context,
    _runtime: Runtime,
    active: Arc<Mutex<Option<JsCallContext>>>,
    output: Arc<Mutex<Output>>,
}
impl Isolate {
    pub(super) fn new(bridge: Arc<dyn JsBridge>) -> Result<Self, JsError> {
        let runtime = Runtime::new().map_err(runtime_error)?;
        runtime.set_memory_limit(MEMORY_LIMIT);
        runtime.set_max_stack_size(512 * 1024);
        let active = Arc::new(Mutex::new(None::<JsCallContext>));
        let interrupt = active.clone();
        runtime.set_interrupt_handler(Some(Box::new(move || {
            interrupt
                .lock()
                .expect("cell control")
                .as_ref()
                .is_some_and(|control| control.check().is_err())
        })));
        let context = Context::full(&runtime).map_err(runtime_error)?;
        let output = Arc::new(Mutex::new(Output::default()));
        let clock = Instant::now();
        let helpers = context
            .with(|ctx| {
                let sink = output.clone();
                ctx.globals().set(
                    "__mcuEmit",
                    Function::new(ctx.clone(), move |text: String| {
                        sink.lock().expect("cell output").write(text);
                    })?,
                )?;
                ctx.globals().set(
                    "__mcuNow",
                    Function::new(ctx.clone(), move || clock.elapsed().as_secs_f64() * 1000.0)?,
                )?;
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
                            if args.len() > 1024 * 1024 {
                                return Err(Exception::throw_message(
                                    &ctx,
                                    "invalid_input: binding arguments exceed 1 MiB",
                                ));
                            }
                            let args = serde_json::from_str(&args).map_err(|_| {
                                Exception::throw_message(
                                    &ctx,
                                    "invalid_input: binding arguments are not JSON",
                                )
                            })?;
                            let value = bridge.call(&method, args, &control).map_err(|error| {
                                Exception::throw_message(
                                    &ctx,
                                    &format!("{}: {}", error.code, error.message),
                                )
                            })?;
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
                            if text.len() > 1024 * 1024 {
                                return Err(Exception::throw_message(
                                    &ctx,
                                    "output_limit: binding result exceeds 1 MiB",
                                ));
                            }
                            Ok(text)
                        },
                    )?,
                )?;
                let source = format!(
                    "(() => {{ {}\nreturn {}; }})()",
                    include_str!("hoist.js"),
                    include_str!("bootstrap.js")
                );
                let object = ctx.eval::<Object, _>(source)?;
                Ok::<_, rquickjs::Error>(Persistent::save(&ctx, object))
            })
            .map_err(runtime_error)?;
        Ok(Self {
            helpers,
            context,
            _runtime: runtime,
            active,
            output,
        })
    }

    pub(super) fn run(&mut self, code: &str, control: JsCallContext) -> JsResult {
        *self.active.lock().expect("cell control") = Some(control.clone());
        *self.output.lock().expect("cell output") = Output::default();
        let result = self.context.with(|ctx| {
            let helpers = self.helpers.clone().restore(&ctx).map_err(runtime_error)?;
            let result = (|| -> rquickjs::Result<()> {
                helpers.get::<_, Function>("begin")?.call::<_, ()>(())?;
                let source: String = helpers.get::<_, Function>("prepare")?.call((code,))?;
                let promise = ctx.eval_promise(source)?;
                // QuickJS-NG's async-global evaluator wraps the completion value so that a
                // final promise is not implicitly assimilated. This is the pinned engine ABI.
                let completion = loop {
                    if control.check().is_err() {
                        return Err(rquickjs::Error::WouldBlock);
                    }
                    if let Some(result) = promise.result::<Value>() {
                        break result?;
                    }
                    if !ctx.execute_pending_job() {
                        helpers.get::<_, Function>("poll")?.call::<_, ()>(())?;
                        std::thread::sleep(Duration::from_millis(1));
                    }
                };
                let value = completion
                    .as_object()
                    .ok_or(rquickjs::Error::Unknown)?
                    .get::<_, Value>("value")?;
                // Resolve a final promise as well as a top-level awaited expression.
                let value = if let Some(promise) = value.as_promise() {
                    loop {
                        if control.check().is_err() {
                            return Err(rquickjs::Error::WouldBlock);
                        }
                        if let Some(result) = promise.result::<Value>() {
                            break result?;
                        }
                        if !ctx.execute_pending_job() {
                            helpers.get::<_, Function>("poll")?.call::<_, ()>(())?;
                            std::thread::sleep(Duration::from_millis(1));
                        }
                    }
                } else {
                    value
                };
                if !value.is_undefined() {
                    let text: String = helpers.get::<_, Function>("format")?.call((value,))?;
                    self.output.lock().expect("cell output").write(text);
                }
                Ok(())
            })();
            control.check()?;
            let result = result.map_err(|error| {
                if error.is_exception() {
                    let thrown = ctx.catch();
                    let text = helpers
                        .get::<_, Function>("error")
                        .and_then(|function| function.call::<_, String>((thrown,)))
                        .unwrap_or_else(|_| "Uncaught [unprintable exception]".into());
                    JsError::new("javascript_exception", text)
                } else {
                    runtime_error(error)
                }
            });
            // A failed cell also drains its microtasks before returning. A nonterminating chain
            // is interrupted and resets the epoch; none can spill into a subsequent cell.
            while ctx.execute_pending_job() {
                control.check()?;
            }
            let failures: usize = helpers
                .get::<_, Function>("failures")
                .and_then(|function| function.call(()))
                .map_err(runtime_error)?;
            helpers
                .get::<_, Function>("end")
                .and_then(|function| function.call::<_, ()>(()))
                .map_err(runtime_error)?;
            control.check()?;
            result.and_then(|()| {
                if failures > 0 {
                    Err(JsError::new(
                        "javascript_exception",
                        "cell completed with background callback errors (see output)",
                    ))
                } else {
                    Ok(())
                }
            })
        });
        *self.active.lock().expect("cell control") = None;
        JsResult {
            output: self.output.lock().expect("cell output").take(),
            error: result.err(),
            generation: control.generation,
        }
    }
}

fn runtime_error(error: rquickjs::Error) -> JsError {
    JsError::new("runtime_failure", format!("JavaScript engine: {error}"))
}
