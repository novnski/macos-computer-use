//! JavaScript values as the frozen gate used them: `undefined` is `None`, property reads throw on
//! `undefined` and `null`, `+` concatenates when either side is a string, `<=` compares two strings
//! by UTF-16 units and anything else as numbers, and `${value}` and `Number(value)` coerce. The
//! result readers below follow the frozen helpers line by line.
use crate::eval_report::js::{self, Json};
use anyhow::{Context, Result, bail, ensure};
use std::{cell::RefCell, cmp::Ordering};

/// Lists whose JavaScript order is engine-defined (two or more items that are not numbers). The
/// first pass collects them in call order; the caller sorts them with the frozen comparator in its
/// own runtime and the second pass takes them back in the same order.
#[derive(Default)]
struct Orders {
    provided: Option<Vec<Vec<Json>>>,
    next: usize,
    wanted: Vec<Vec<Json>>,
}
thread_local! {
    static ORDERS: RefCell<Orders> = RefCell::new(Orders::default());
}

pub(super) fn begin(provided: Option<Vec<Vec<Json>>>) {
    ORDERS.with(|orders| {
        *orders.borrow_mut() = Orders {
            provided,
            ..Orders::default()
        }
    });
}

/// After a pass: the lists still to be sorted by the caller, or an error when the caller's sorted
/// lists were not all used.
pub(super) fn finish() -> Result<Vec<Vec<Json>>> {
    ORDERS.with(|orders| {
        let mut orders = orders.borrow_mut();
        if let Some(provided) = &orders.provided {
            ensure!(
                orders.next == provided.len(),
                "more sorted lists than the gate asked for"
            );
        }
        Ok(std::mem::take(&mut orders.wanted))
    })
}

/// Whether `list` holds exactly the items of `values`, in any order.
fn permutation(list: &[Json], values: &[Json]) -> bool {
    let mut left: Vec<&Json> = values.iter().collect();
    list.len() == values.len()
        && list
            .iter()
            .all(|item| match left.iter().position(|value| *value == item) {
                Some(index) => {
                    left.swap_remove(index);
                    true
                }
                None => false,
            })
}

/// The order of an engine-defined list: the caller's in the second pass, the input order (a
/// placeholder whose result is discarded) in the first.
fn engine_order(values: Vec<Json>) -> Result<Vec<Json>> {
    ORDERS.with(|orders| {
        let mut orders = orders.borrow_mut();
        let next = orders.next;
        match &orders.provided {
            Some(lists) => {
                let list = lists
                    .get(next)
                    .context("fewer sorted lists than the gate asked for")?
                    .clone();
                ensure!(
                    permutation(&list, &values),
                    "a sorted list is not the list the gate sent"
                );
                orders.next += 1;
                Ok(list)
            }
            None => {
                orders.wanted.push(values.clone());
                Ok(values)
            }
        }
    })
}

pub(super) type V = Option<Json>;

pub(super) fn num(value: f64) -> V {
    Some(Json::Number(value))
}

/// `value[key]`.
pub(super) fn prop(value: &V, key: &str) -> Result<V> {
    Ok(match value {
        None => bail!("TypeError: cannot read property {key:?} of undefined"),
        Some(Json::Null) => bail!("TypeError: cannot read property {key:?} of null"),
        Some(object @ Json::Object(_)) => object.get(key).cloned(),
        Some(Json::String(text)) if key == "length" => num(js::utf16(text).len() as f64),
        Some(Json::Array(items)) if key == "length" => num(items.len() as f64),
        Some(_) => None,
    })
}

/// An array a method like `filter` can be called on; anything else throws.
pub(super) fn array(value: &V, key: &str) -> Result<Vec<Json>> {
    match prop(value, key)? {
        Some(Json::Array(items)) => Ok(items),
        other => bail!("TypeError: result.{key} is not an array: {other:?}"),
    }
}

pub(super) fn truthy(value: &V) -> bool {
    js::truthy(value.as_ref())
}

/// `ToPrimitive`: an object becomes its `toString()` text, which throws when the object has an
/// own `toString` (JSON cannot hold a callable one); an array joins its items.
fn primitive(value: &V) -> Result<V> {
    fn check(value: &Json) -> Result<()> {
        match value {
            Json::Object(entries) => ensure!(
                !entries.iter().any(|(key, _)| key == "toString"),
                "TypeError: cannot convert object to primitive value"
            ),
            Json::Array(items) => items.iter().try_for_each(check)?,
            _ => {}
        }
        Ok(())
    }
    Ok(match value {
        Some(other @ (Json::Object(_) | Json::Array(_))) => {
            check(other)?;
            Some(Json::String(js::string(other)))
        }
        other => other.clone(),
    })
}

/// `Number(value)`.
pub(super) fn number(value: &V) -> Result<f64> {
    Ok(js::number(primitive(value)?.as_ref()))
}

/// `${value}`.
pub(super) fn text(value: &V) -> Result<String> {
    Ok(js::string_or_undefined(primitive(value)?.as_ref()))
}

/// `a + b`.
pub(super) fn add(a: &V, b: &V) -> Result<V> {
    let (a, b) = (primitive(a)?, primitive(b)?);
    let string = |v: &V| matches!(v, Some(Json::String(_)));
    if string(&a) || string(&b) {
        let joined = js::string_or_undefined(a.as_ref()) + &js::string_or_undefined(b.as_ref());
        return Ok(Some(Json::String(joined)));
    }
    Ok(num(js::number(a.as_ref()) + js::number(b.as_ref())))
}

/// `IsLessThan(a, b)`: `None` when a side is NaN.
fn less(a: &V, b: &V) -> Result<Option<bool>> {
    let (a, b) = (primitive(a)?, primitive(b)?);
    if let (Some(Json::String(a)), Some(Json::String(b))) = (&a, &b) {
        return Ok(Some(js::compare_units(a, b) == Ordering::Less));
    }
    let (a, b) = (js::number(a.as_ref()), js::number(b.as_ref()));
    Ok((!a.is_nan() && !b.is_nan()).then_some(a < b))
}

/// `a <= b`.
pub(super) fn le(a: &V, b: &V) -> Result<bool> {
    Ok(less(b, a)? == Some(false))
}

/// `a > b`.
pub(super) fn gt(a: &V, b: &V) -> Result<bool> {
    Ok(less(b, a)? == Some(true))
}

/// `Math.round`: the nearest integer, a half going toward +∞.
pub(super) fn round(value: f64) -> f64 {
    let floor = value.floor();
    if value - floor >= 0.5 {
        floor + 1.0
    } else {
        floor
    }
}

/// `fmt(value, unit)`: `–` for undefined, else one decimal at most.
pub(super) fn fmt(value: &V, unit: &str) -> Result<String> {
    Ok(match value {
        None => "–".into(),
        some => format!(
            "{}{unit}",
            js::number_text(round(number(some)? * 10.0) / 10.0)
        ),
    })
}

/// Nearest-rank percentile after `[...values].sort((a, b) => a - b)`: undefined items go last
/// without being compared, the rest are ordered stably by their numbers. A NaN among compared
/// items makes the order engine-defined, which this does not guess.
pub(super) fn percentile(values: Vec<V>, q: f64) -> Result<V> {
    if values.is_empty() {
        return Ok(None);
    }
    let count = values.len();
    let (defined, undefined): (Vec<V>, Vec<V>) = values.into_iter().partition(Option::is_some);
    let mut keyed = defined
        .into_iter()
        .map(|value| Ok((number(&value)?, value)))
        .collect::<Result<Vec<_>>>()?;
    let defined: Vec<V> = if keyed.len() >= 2 && keyed.iter().any(|(key, _)| key.is_nan()) {
        let values = keyed.into_iter().filter_map(|(_, value)| value).collect();
        engine_order(values)?.into_iter().map(Some).collect()
    } else {
        // A stable sort; -0 and +0 compare equal and keep their input order, as `a - b` does.
        keyed.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(Ordering::Equal));
        keyed.into_iter().map(|(_, value)| value).collect()
    };
    let sorted: Vec<V> = defined.into_iter().chain(undefined).collect();
    let rank = ((q * count as f64).ceil() - 1.0).clamp(0.0, (count - 1) as f64);
    Ok(sorted[rank as usize].clone())
}

fn same(value: &V, key: &str, text: &str) -> Result<bool> {
    Ok(prop(value, key)?.as_ref().and_then(Json::as_str) == Some(text))
}

/// `measured`: samples of the scenario that are not warmups and succeeded.
pub(super) fn measured(result: &V, scenario: &str) -> Result<Vec<V>> {
    let mut found = Vec::new();
    for sample in array(result, "samples")? {
        let sample = Some(sample);
        if same(&sample, "scenario", scenario)?
            && !truthy(&prop(&sample, "warmup")?)
            && truthy(&prop(&sample, "ok")?)
        {
            found.push(sample);
        }
    }
    Ok(found)
}

pub(super) fn walls(samples: &[V]) -> Result<Vec<V>> {
    samples.iter().map(|s| prop(s, "wallMs")).collect()
}

/// `status`: the scenario's raw status, or `"missing"`.
pub(super) fn status(result: &V, scenario: &str) -> Result<V> {
    for item in array(result, "scenarios")? {
        let item = Some(item);
        if same(&item, "scenario", scenario)? {
            let status = prop(&item, "status")?;
            return Ok(match status {
                None | Some(Json::Null) => Some(Json::string("missing")),
                some => some,
            });
        }
    }
    Ok(Some(Json::string("missing")))
}

/// `tokensFor`: model-visible tokens of one sample for a client profile.
pub(super) fn tokens_for(sample: &V, profile: &str) -> Result<V> {
    let visible = prop(sample, "visible")?;
    if truthy(&visible) {
        let entry = prop(&visible, profile)?;
        return match entry {
            None | Some(Json::Null) => Ok(None),
            some => prop(&some, "tokens"),
        };
    }
    let content = || prop(&prop(sample, "tokens")?, "content");
    match profile {
        "claudeCode" => content(),
        "codex" => {
            let bytes = prop(sample, "structuredBytes")?;
            if gt(&bytes, &num(0.0))? {
                Ok(num((number(&bytes)? / 4.0).ceil()))
            } else {
                content()
            }
        }
        _ => Ok(None),
    }
}

/// `samples.flatMap((s) => tokensFor(s, profile) ?? [])`: null and undefined add nothing, an array
/// adds its items (one level: a nested array or a null item stays one item), anything else itself.
pub(super) fn profile_tokens(samples: &[V], profile: &str) -> Result<Vec<V>> {
    let mut values = Vec::new();
    for sample in samples {
        match tokens_for(sample, profile)? {
            None | Some(Json::Null) => {}
            Some(Json::Array(items)) => values.extend(items.into_iter().map(Some)),
            value => values.push(value),
        }
    }
    Ok(values)
}

/// `Map` key equality (SameValueZero); every parsed object or array is its own key.
fn same_key(a: &V, b: &V) -> bool {
    match (a, b) {
        (Some(Json::Object(_) | Json::Array(_)), _)
        | (_, Some(Json::Object(_) | Json::Array(_))) => false,
        _ => a == b,
    }
}

/// `taskTokens`: per-iteration sums of a task's calls; empty when any call lacks the profile.
pub(super) fn task_tokens(result: &V, scenario: &str, profile: &str) -> Result<Vec<V>> {
    let mut sums: Vec<(V, V)> = Vec::new();
    let mut missing = false;
    for sample in array(result, "samples")? {
        let sample = Some(sample);
        if !same(&sample, "scenario", scenario)? || truthy(&prop(&sample, "warmup")?) {
            continue;
        }
        let value = tokens_for(&sample, profile)?;
        if value.is_none() {
            missing = true;
            continue;
        }
        let key = prop(&sample, "iteration")?;
        match sums.iter_mut().find(|(seen, _)| same_key(seen, &key)) {
            Some((_, sum)) => *sum = add(sum, &value)?,
            None => {
                let sum = add(&num(0.0), &value)?;
                sums.push((key, sum));
            }
        }
    }
    Ok(if missing {
        Vec::new()
    } else {
        sums.into_iter().map(|(_, sum)| sum).collect()
    })
}

/// `loadRange`: `min–max` of every load before and after, or `unknown`.
pub(super) fn load_range(result: &V) -> Result<String> {
    let mut loads = Vec::new();
    for item in array(result, "scenarios")? {
        let load = prop(&Some(item), "load")?;
        if truthy(&load) {
            loads.push(number(&prop(&load, "before")?)?);
            loads.push(number(&prop(&load, "after")?)?);
        }
    }
    if loads.is_empty() {
        return Ok("unknown".into());
    }
    let pick = |lower: bool| {
        loads.iter().copied().fold(
            if lower {
                f64::INFINITY
            } else {
                f64::NEG_INFINITY
            },
            |best, value| {
                if best.is_nan() || value.is_nan() {
                    f64::NAN
                } else if (lower && value < best) || (!lower && value > best) {
                    value
                } else {
                    best
                }
            },
        )
    };
    Ok(format!(
        "{}–{}",
        js::number_text(pick(true)),
        js::number_text(pick(false))
    ))
}
