//! Native QuickJS module loading shares the session CommonJS resolver and IO authority.
use crate::{JsCallContext, isolate::throw_bridge_error, utilities::checked};
use rquickjs::{
    Ctx, Function, Module, Persistent, Value,
    loader::{ImportAttributes, Loader, Resolver},
};
use std::{
    cell::RefCell,
    rc::Rc,
    sync::{Arc, Mutex},
};

pub(crate) type Hooks = Rc<RefCell<Option<Persistent<rquickjs::Object<'static>>>>>;
pub(crate) struct ModuleResolver(pub Hooks, pub Arc<Mutex<Option<JsCallContext>>>);
pub(crate) struct ModuleLoader(pub Hooks, pub Arc<Mutex<Option<JsCallContext>>>);

impl Resolver for ModuleResolver {
    fn resolve<'js>(
        &mut self,
        ctx: &Ctx<'js>,
        base: &str,
        name: &str,
        _attributes: Option<ImportAttributes<'js>>,
    ) -> rquickjs::Result<String> {
        checked(&self.1).map_err(|error| throw_bridge_error(ctx, &error))?;
        let hooks = self
            .0
            .borrow()
            .as_ref()
            .cloned()
            .ok_or(rquickjs::Error::Unknown)?
            .restore(ctx)?;
        hooks
            .get::<_, Function>("resolveModule")?
            .call((name, base))
    }
}
impl Loader for ModuleLoader {
    fn load<'js>(
        &mut self,
        ctx: &Ctx<'js>,
        name: &str,
        _attributes: Option<ImportAttributes<'js>>,
    ) -> rquickjs::Result<Module<'js>> {
        checked(&self.1).map_err(|error| throw_bridge_error(ctx, &error))?;
        let hooks = self
            .0
            .borrow()
            .as_ref()
            .cloned()
            .ok_or(rquickjs::Error::Unknown)?
            .restore(ctx)?;
        let source: String = hooks.get::<_, Function>("moduleSource")?.call((name,))?;
        let module = Module::declare(ctx.clone(), name, source)?;
        let url = if name.starts_with("/") {
            url::Url::from_file_path(name)
                .map(|value| value.to_string())
                .unwrap_or_else(|_| name.to_owned())
        } else {
            name.to_owned()
        };
        module.meta()?.set("url", url)?;
        Ok(module)
    }
}

/// Bridges generated CJS/builtin module wrappers without exposing the private resolver hooks.
fn module_value<'js>(ctx: Ctx<'js>, hooks: &Hooks, name: String) -> rquickjs::Result<Value<'js>> {
    let object = hooks
        .borrow()
        .as_ref()
        .cloned()
        .ok_or(rquickjs::Error::Unknown)?
        .restore(&ctx)?;
    object.get::<_, Function>("requireModule")?.call((name,))
}

pub(crate) fn install<'js>(ctx: &Ctx<'js>, hooks: Hooks) -> rquickjs::Result<()> {
    ctx.globals().set(
        "__mcuModuleValue",
        Function::new(ctx.clone(), move |ctx: Ctx<'js>, name: String| {
            module_value(ctx, &hooks, name)
        })?,
    )
}
