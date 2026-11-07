use crate::{JsBridge, JsCallContext, JsError, JsResult, output::Output};
use rquickjs::{
    Context, Ctx, Exception, Function, Object, Persistent, Promise, Runtime, Value,
    object::Property,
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
                crate::isolate_setup::install(
                    ctx,
                    bridge.clone(),
                    active.clone(),
                    output.clone(),
                    clock,
                    &module_hooks,
                )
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
            let mut saved_completion = None;
            let result = (|| -> rquickjs::Result<()> {
                helpers
                    .get::<_, Function>("begin")?
                    .call::<_, ()>((control.generation > 1,))?;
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
                    saved_completion = Some(value);
                }
                Ok(())
            })();
            control.check()?;
            let render_error = |error: rquickjs::Error| {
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
            };
            let mut result = result.map_err(render_error);
            // Issued browser operations and images belong to this cell even after a throw.
            // Drain only the private owned-task tracker, never arbitrary detached continuations,
            // under the original deadline and cancellation control.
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
            let print_completion = result.is_ok() && {
                let output = self.output.lock().expect("cell output");
                !output.has_explicit_output()
            };
            if print_completion && let Some(value) = saved_completion {
                match helpers
                    .get::<_, Function>("format")
                    .and_then(|function| function.call::<_, String>((value,)))
                    .map_err(render_error)
                {
                    Ok(text) => self.output.lock().expect("cell output").write(text),
                    Err(error) => result = Err(error),
                }
            }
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
                        .diagnostic(format!("[background error] {text}"));
                }
                // Exception formatting can itself schedule work through a hostile proxy.
                // Drain that work under this same cell before deciding its terminal outcome.
            }
            let failures: usize = helpers
                .get::<_, Function>("failures")
                .and_then(|function| function.call(()))
                .map_err(runtime_error)?;
            let pending = self.asynchronous.borrow().promises.iter().any(|promise| {
                promise
                    .clone()
                    .restore(&ctx)
                    .ok()
                    .and_then(Value::into_promise)
                    .is_some_and(|promise| promise.state() == PromiseState::Pending)
            });
            let result = if pending {
                Err(JsError::new(
                    "background_work_refused",
                    "cell left unresolved promises; runtime reset to prevent later-cell effects",
                ))
            } else {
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
            };
            helpers
                .get::<_, Function>("finishCell")
                .and_then(|function| function.call::<_, ()>((result.is_err(),)))
                .map_err(runtime_error)?;
            helpers
                .get::<_, Function>("end")
                .and_then(|function| function.call::<_, ()>(()))
                .map_err(runtime_error)?;
            control.check()?;
            result
        });
        *self.asynchronous.borrow_mut() = AsyncState::default();
        *self.active.lock().expect("cell control") = None;
        self.output
            .lock()
            .expect("cell output")
            .finish(result.is_err());
        let (output, guide_bytes, protected_output_indices, explicit_observations) = {
            let mut output = self.output.lock().expect("cell output");
            let guide_bytes = output.guide_bytes();
            let (output, protected, observations) = output.take();
            (output, guide_bytes, protected, observations)
        };
        JsResult {
            output,
            guide_bytes,
            protected_output_indices,
            explicit_observations,
            publication_reset: Some(control.reset_cancellation.clone()),
            cell_id: control.cell_id,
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
        // Native facade normalization aliases this presentation code. Keep the original
        // exception/message/details while permitting that assignment.
        exception
            .as_object()
            .prop("code", Property::from(error.code).writable())?;
        if let Some(details) = &error.details {
            let json = serde_json::to_string(details).map_err(|_| rquickjs::Error::Unknown)?;
            exception
                .as_object()
                .prop("details", Property::from(ctx.json_parse(json)?).writable())?;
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
