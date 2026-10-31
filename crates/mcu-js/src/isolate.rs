use crate::{JsBridge, JsCallContext, JsError, JsResult, output::Output};
use rquickjs::{
    Context, Ctx, Exception, Function, Object, Persistent, Promise, Runtime, Value,
    function::Opt,
    promise::{PromiseHookType, PromiseState},
};
use std::{
    cell::RefCell,
    collections::{HashMap, HashSet},
    rc::Rc,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
const MEMORY_LIMIT: usize = 64 * 1024 * 1024;

#[derive(Default)]
struct AsyncState {
    promises: HashSet<Persistent<Value<'static>>>,
    rejections: HashMap<Persistent<Value<'static>>, Persistent<Value<'static>>>,
}

pub(super) struct Isolate {
    // Persistent values must be freed before Context and Runtime; hooks capture only Weak.
    asynchronous: Rc<RefCell<AsyncState>>,
    helpers: Persistent<Object<'static>>,
    context: Context,
    _runtime: Runtime,
    active: Arc<Mutex<Option<JsCallContext>>>,
    output: Arc<Mutex<Output>>,
    module_hooks: crate::module_loader::Hooks,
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
        let module_hooks = Rc::new(RefCell::new(None));
        runtime.set_loader(
            crate::module_loader::ModuleResolver(module_hooks.clone(), active.clone()),
            crate::module_loader::ModuleLoader(module_hooks.clone(), active.clone()),
        );
        let output = Arc::new(Mutex::new(Output::default()));
        let clock = Instant::now();
        let helpers = context
            .with(|ctx| {
                let sink = output.clone();
                ctx.globals().set(
                    "__mcuEmit",
                    Function::new(ctx.clone(), move |text: String, id: Opt<String>| {
                        sink.lock().expect("cell output").write_named(text, id.0);
                    })?,
                )?;
                ctx.globals().set(
                    "__mcuNow",
                    Function::new(ctx.clone(), move || clock.elapsed().as_secs_f64() * 1000.0)?,
                )?;
                crate::media::install(&ctx, bridge.clone(), active.clone(), output.clone())?;
                crate::utilities::install(&ctx, active.clone())?;
                crate::module_loader::install(&ctx,module_hooks.clone())?;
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
                            if text.len() > limit {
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
                    concat!(include_str!("native-perception.js"),"\n",include_str!("native-actions.js"),"\n",include_str!("native-services.js"),"\n",include_str!("native.js"),"\n",include_str!("browser-locators.js"),"\n",include_str!("browser-page-methods.js"),"\n",include_str!("browser-files.js"),"\n",include_str!("browser-handles.js"),"\n",include_str!("browser-context.js"),"\n",include_str!("browser-playwright.js"),"\n",include_str!("browser-services.js"),"\n",include_str!("browser-ranking.js"),"\n",include_str!("browser-snapshot.js"),"\n",include_str!("browser.js")),
                    include_str!("bootstrap.js")
                );
                let object = ctx.eval::<Object, _>(source)?;
                *module_hooks.borrow_mut()=Some(Persistent::save(&ctx,object.clone()));
                Ok::<_, rquickjs::Error>(Persistent::save(&ctx, object))
            })
            .map_err(runtime_error)?;
        let asynchronous = Rc::new(RefCell::new(AsyncState::default()));
        let promises = Rc::downgrade(&asynchronous);
        runtime.set_promise_hook(Some(Box::new(move |ctx, event, promise, _parent| {
            if let Some(state) = promises.upgrade() {
                let promise = Persistent::save(&ctx, promise);
                match event {
                    PromiseHookType::Init => {
                        state.borrow_mut().promises.insert(promise);
                    }
                    PromiseHookType::Resolve => {
                        state.borrow_mut().promises.remove(&promise);
                    }
                    _ => {}
                }
            }
        })));
        let rejections = Rc::downgrade(&asynchronous);
        runtime.set_host_promise_rejection_tracker(Some(Box::new(
            move |ctx, promise, reason, handled| {
                if let Some(state) = rejections.upgrade() {
                    let mut state = state.borrow_mut();
                    let promise = Persistent::save(&ctx, promise);
                    state.promises.remove(&promise);
                    if handled {
                        state.rejections.remove(&promise);
                    } else {
                        state
                            .rejections
                            .insert(promise, Persistent::save(&ctx, reason));
                    }
                }
            },
        )));
        Ok(Self {
            asynchronous,
            helpers,
            context,
            _runtime: runtime,
            active,
            output,
            module_hooks,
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
                let completion =
                    settle_promise(&ctx, promise, &helpers, &control, &self.asynchronous)?;
                let value = completion
                    .as_object()
                    .ok_or(rquickjs::Error::Unknown)?
                    .get::<_, Value>("value")?;
                // Promise.resolve assimilates arbitrary thenables, including throwing proxies.
                let promise: Promise = helpers.get::<_, Function>("settle")?.call((value,))?;
                let value = settle_promise(&ctx, promise, &helpers, &control, &self.asynchronous)?;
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
            // Issued output belongs to this cell even when the cell's own code throws.
            // Retained emitImage inputs may resolve on a timer; await only tracked output,
            // never arbitrary detached continuations, under the original cancellation control.
            loop {
                while ctx.execute_pending_job() {
                    control.check()?;
                }
                let pending: usize = helpers
                    .get::<_, Function>("outputsPending")
                    .and_then(|function| function.call(()))
                    .map_err(runtime_error)?;
                if pending == 0 {
                    break;
                }
                control.check()?;
                helpers
                    .get::<_, Function>("poll")
                    .and_then(|function| function.call::<_, ()>(()))
                    .map_err(runtime_error)?;
                std::thread::sleep(Duration::from_millis(1));
            }
            helpers
                .get::<_, Function>("finishOutputs")
                .and_then(|function| function.call::<_, ()>(()))
                .map_err(runtime_error)?;
            // A failed cell also drains its microtasks before returning. A nonterminating chain
            // is interrupted and resets the epoch; none can spill into a subsequent cell.
            let mut unhandled = false;
            loop {
                while ctx.execute_pending_job() {
                    control.check()?;
                }
                let rejections = std::mem::take(&mut self.asynchronous.borrow_mut().rejections);
                if rejections.is_empty() {
                    break;
                }
                unhandled = true;
                for reason in rejections.into_values() {
                    control.check()?;
                    let reason = reason.restore(&ctx).map_err(runtime_error)?;
                    let text: String = helpers
                        .get::<_, Function>("error")
                        .and_then(|function| function.call((reason,)))
                        .map_err(runtime_error)?;
                    self.output
                        .lock()
                        .expect("cell output")
                        .write(format!("[background error] {text}"));
                }
                // Exception formatting can itself schedule work through a hostile proxy.
                // Drain that work under this same cell before deciding its terminal outcome.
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
            let pending = self.asynchronous.borrow().promises.iter().any(|promise| {
                promise
                    .clone()
                    .restore(&ctx)
                    .ok()
                    .and_then(Value::into_promise)
                    .is_some_and(|promise| promise.state() == PromiseState::Pending)
            });
            if pending {
                return Err(JsError::new(
                    "background_work_refused",
                    "cell left unresolved promises; runtime reset to prevent later-cell effects",
                ));
            }
            result.and_then(|()| {
                if failures > 0 || unhandled {
                    Err(JsError::new(
                        "javascript_exception",
                        "cell completed with background callback errors (see output)",
                    ))
                } else {
                    Ok(())
                }
            })
        });
        *self.asynchronous.borrow_mut() = AsyncState::default();
        *self.active.lock().expect("cell control") = None;
        JsResult {
            output: self.output.lock().expect("cell output").take(),
            error: result.err(),
            generation: control.generation,
            effects: control.effects.snapshot(),
            read_app_content: control
                .app_content
                .load(std::sync::atomic::Ordering::Relaxed),
        }
    }
}

impl Drop for Isolate {
    fn drop(&mut self) {
        // Runtime-owned loader callbacks must release their persistent values first.
        self.module_hooks.borrow_mut().take();
    }
}

pub(crate) fn throw_bridge_error(ctx: &Ctx<'_>, error: &JsError) -> rquickjs::Error {
    let message = format!("{}: {}", error.code, error.message);
    let build = || -> rquickjs::Result<Exception<'_>> {
        let exception = Exception::from_message(ctx.clone(), &message)?;
        exception.as_object().prop("code", error.code)?;
        if let Some(details) = &error.details {
            let json = serde_json::to_string(details).map_err(|_| rquickjs::Error::Unknown)?;
            exception
                .as_object()
                .prop("details", ctx.json_parse(json)?)?;
        }
        Ok(exception)
    };
    match build() {
        Ok(exception) => exception.throw(),
        Err(_) => Exception::throw_message(ctx, &message),
    }
}

fn settle_promise<'js>(
    ctx: &Ctx<'js>,
    promise: Promise<'js>,
    helpers: &Object<'js>,
    control: &JsCallContext,
    asynchronous: &RefCell<AsyncState>,
) -> rquickjs::Result<Value<'js>> {
    loop {
        if control.check().is_err() {
            return Err(rquickjs::Error::WouldBlock);
        }
        if let Some(result) = promise.result::<Value>() {
            // Reading via the embedding API is the cell's own rejection handler.
            asynchronous
                .borrow_mut()
                .rejections
                .remove(&Persistent::save(ctx, promise.as_value().clone()));
            return result;
        }
        if !ctx.execute_pending_job() {
            helpers.get::<_, Function>("poll")?.call::<_, ()>(())?;
            std::thread::sleep(Duration::from_millis(1));
        }
    }
}

fn runtime_error(error: rquickjs::Error) -> JsError {
    JsError::new("runtime_failure", format!("JavaScript engine: {error}"))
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
